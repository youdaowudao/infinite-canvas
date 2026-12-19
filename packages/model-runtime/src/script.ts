import axios, { type AxiosRequestConfig, type AxiosResponse } from "axios";
import { createParser } from "eventsource-parser";
import type { ModelCapability } from "@infinite-canvas/shared/models";
import { DEFAULT_IMAGE_WAIT_MS, modelTimingMs } from "@infinite-canvas/shared/model-execution";
import type { ModelExecutionConfig } from "@infinite-canvas/shared/model-execution";
import type { ModelCallUpstream } from "@infinite-canvas/shared/model-calls";
import { ModelExecutionError } from "@infinite-canvas/shared/model-http";
import { imageMimeType, mediaDataUrlRanges } from "./image-data.js";

type TraceLinks = boolean | "image-task";
type RequestOptions = { redactReferenceLinks?: TraceLinks; timeout?: number; signal?: AbortSignal; onUpstream?: (entry: ModelCallUpstream) => void; beforeVideoSubmit?: (bytes: number) => Promise<void> };

export type PluginHttpOptions = {
    headers?: Record<string, string>;
    params?: Record<string, unknown>;
    responseType?: "json" | "blob" | "text" | "arraybuffer";
};

export type PluginHttp = {
    url: (path: string) => string;
    post: (path: string, body?: unknown, options?: PluginHttpOptions) => Promise<unknown>;
    get: (path: string, options?: PluginHttpOptions) => Promise<unknown>;
};

export type PluginPollOptions = { intervalMs?: number; timeoutMs?: number };

export type ScriptArgs = {
    capability: ModelCapability;
    redactReferenceLinks?: TraceLinks;
    script: string;
    config: ModelExecutionConfig;
    prompt?: string;
    images?: string[];
    videos?: string[];
    audios?: string[];
    firstFrame?: string;
    lastFrame?: string;
    previousVideo?: string;
    messages?: unknown[];
    tools?: unknown;
    options?: Record<string, unknown>;
    signal?: AbortSignal;
    onDelta?: (text: string) => void;
    /** 记录脚本实际发给模型服务的请求与返回。 */
    onUpstream?: (entry: ModelCallUpstream) => void;
    taskId?: string;
    beforeSubmit?: () => Promise<void>;
    beforeVideoSubmit?: (bytes: number) => Promise<void>;
};

export type ScriptHost = {
    mapUrl: (url: string) => string;
    toBlob: (source: string | Blob) => Promise<Blob>;
    toDataUrl: (source: string | Blob) => Promise<string>;
    toPublicUrl: (source: string | Blob) => Promise<string>;
    runTextAgent?: (protocol: string, settings?: Record<string, unknown>) => Promise<unknown>;
    /** 请求地址是否经过本地代理，用于提示代理无法连接。 */
    proxied?: (url: string) => boolean;
    /** 浏览器可在真实 HTTP 失败、错误映射前核对本网关拒绝的凭据。 */
    onHttpError?: (url: string, status: number, headers: unknown, data: unknown) => Promise<void>;
};

export function buildModelApiUrl(baseUrl: string, path: string) {
    const base = baseUrl.replace(/\/+$/, "");
    return `${base.toLowerCase().endsWith("/v1") ? base : `${base}/v1`}${path}`;
}

function pluginHeaders(extra?: Record<string, string>, hasJsonBody = false): Record<string, string> {
    const headers: Record<string, string> = {};
    if (hasJsonBody) headers["Content-Type"] = "application/json";
    return { ...headers, ...extra };
}

const secretName = /authorization|api-key|apikey|token|secret|^key$/i;

function kilobytes(bytes: number) {
    return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

/** 编码数据只保留类型和大小，避免把图片、音视频内容写进调用记录。 */
// 原始 Unicode 标点或符号属于错误正文；URL 中的同类字符应为百分号编码。
const imageLinkChar = String.raw`(?:(?![\s"'<>,;()]|(?=[^\x00-\x7f])[\p{P}\p{S}]).)`;
const imageTaskLinks = new RegExp(String.raw`(?:https?://${imageLinkChar}+|(?:\.{1,2}/|/|\bv1/images/tasks/)(?:(?!\?)${imageLinkChar})*\?${imageLinkChar}+)`, "giu");
const imageTaskTokens = new RegExp(`([?&]token=)(?:(?![&#])${imageLinkChar})+`, "giu");

export function redactReferenceLinks(value: string, mode: TraceLinks = true) {
    if (mode === "image-task") return value.replace(imageTaskLinks, "[参考素材链接]").replace(imageTaskTokens, "$1***");
    return value.replace(/https?:\/\/[^\s"'<>]+/gi, "[参考素材链接]");
}
/** 仅对记录副本处理，原回包和原始异常仍由调用方使用。 */
export function redactMediaText(value: string) {
    let result = "";
    let cursor = 0;
    for (const range of mediaDataUrlRanges(value)) {
        const type = range.value.slice(5).split(/[;,]/, 1)[0] || "数据";
        result += value.slice(cursor, range.start) + `[${type}，${kilobytes(range.value.length * 0.75)}]`;
        cursor = range.end;
    }
    return result + value.slice(cursor);
}

export function traceValue(value: unknown, redact: TraceLinks = false, imageField = false): unknown {
    if (typeof value === "string") {
        if (redact) value = redactReferenceLinks(value, redact);
        const dataUrl = value.match(/^data:([^;,]*)[;,]/);
        if (dataUrl) return value.includes(",") ? redactMediaText(value) : `[${dataUrl[1] || "数据"}，${kilobytes(value.length * 0.75)}]`;
        if ((imageField && /^[A-Za-z0-9+/=_%\s-]+$/.test(value)) || (value.length > 1000 && /^[A-Za-z0-9+/=_-]+$/.test(value))) {
            return `[base64 数据，${kilobytes(value.length * 0.75)}]`;
        }
        return redactMediaText(value);
    }
    if (typeof Blob !== "undefined" && value instanceof Blob) return `[文件 ${value.type || "未知类型"}，${kilobytes(value.size)}]`;
    if (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) return `[二进制数据，${kilobytes(value.byteLength)}]`;
    if (typeof FormData !== "undefined" && value instanceof FormData) {
        // 表单按字段名展开成普通对象，同名字段（如多张参考图）合并为数组。
        const fields: Record<string, unknown> = {};
        for (const [name, item] of value.entries()) {
            const traced = traceValue(item, redact);
            fields[name] = name in fields ? [fields[name], traced].flat() : traced;
        }
        return fields;
    }
    if (Array.isArray(value)) return value.map((item) => traceValue(item, redact));
    if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([name, item]) => [name,
        redact === "image-task" && ["url", "image_url", "poll_url"].includes(name) && typeof item === "string" ? "[参考素材链接]" :
        traceValue(item, redact, name === "b64_json" || name === "image_base64" ||
            (["data", "url", "image_url"].includes(name) && typeof item === "string" &&
                /^(?:iVBORw0KGgo|\/9j\/|UklGR|R0lGOD)/.test(decodeMediaValue(item)))),
    ]));
    return value;
}

function decodeMediaValue(value: string) {
    try { return decodeURIComponent(value).replace(/\s/g, ""); }
    catch { return value.replace(/\s/g, ""); }
}

function traceUrl(url: string) {
    const parsed = new URL(url);
    for (const name of [...parsed.searchParams.keys()]) if (secretName.test(name)) parsed.searchParams.set(name, "***");
    return parsed.toString();
}

function traceHeaders(headers: unknown) {
    return Object.fromEntries(Object.entries({ ...(headers as Record<string, unknown>) }).map(([name, value]) => [name, secretName.test(name) ? "***" : String(value)]));
}

async function traceRequest(request: AxiosRequestConfig, onUpstream: RequestOptions["onUpstream"], redact: TraceLinks = false, onHttpError?: ScriptHost["onHttpError"]) {
    const entry: ModelCallUpstream | undefined = onUpstream && { method: (request.method || "get").toUpperCase(), url: traceUrl(axios.getUri(request)), headers: traceHeaders(request.headers), body: traceValue(request.data, redact) };
    let response: AxiosResponse;
    try {
        response = await axios.request(request);
    } catch (error) {
        const failed = axios.isAxiosError(error) ? error.response : undefined;
        if (failed && onHttpError) await onHttpError(failed.request?.responseURL || axios.getUri(failed.config), failed.status, failed.config.headers, failed.data);
        if (entry) {
            const message = error instanceof Error ? error.message : String(error);
            onUpstream?.({ ...entry, status: failed?.status, response: traceValue(failed?.data, redact), error: redactMediaText(redact ? redactReferenceLinks(message, redact) : message) });
        }
        throw error;
    }
    if (response.status >= 400 && onHttpError) await onHttpError(response.request?.responseURL || axios.getUri(response.config), response.status, response.config.headers, response.data);
    if (entry) onUpstream?.({ ...entry, status: response.status, response: traceValue(response.data, redact) });
    return response;
}

function pluginUrl(config: ModelExecutionConfig, path: string, host: ScriptHost) {
    if (/^https?:/i.test(path)) return host.mapUrl(path);
    return host.mapUrl(buildModelApiUrl(config.baseUrl, path.startsWith("/") ? path : `/${path}`));
}

function createPluginHttp(config: ModelExecutionConfig, host: ScriptHost, options?: RequestOptions): PluginHttp {
    const run = async (method: "get" | "post", path: string, body: unknown, opts?: PluginHttpOptions) => {
        const isForm = typeof FormData !== "undefined" && body instanceof FormData;
        const json = method === "post" && options?.beforeVideoSubmit && !isForm ? JSON.stringify(body) : undefined;
        if (json !== undefined) await options?.beforeVideoSubmit?.(new TextEncoder().encode(json).byteLength);
        const response = await traceRequest({
            method,
            url: pluginUrl(config, path, host),
            data: method === "post" ? body : undefined,
            ...(json !== undefined ? { transformRequest: [() => json] } : {}),
            params: opts?.params,
            headers: pluginHeaders({ Authorization: `Bearer ${config.apiKey}`, ...opts?.headers }, method === "post" && !isForm && body !== undefined),
            responseType: opts?.responseType === "blob" ? "arraybuffer" : opts?.responseType || "json",
            signal: options?.signal,
            timeout: options?.timeout,
        }, options?.onUpstream, options?.redactReferenceLinks, host.onHttpError);
        if (response.data?.error) throw new axios.AxiosError("Model request failed", undefined, response.config, response.request, response);
        return opts?.responseType === "blob" && !(response.data instanceof Blob) ? new Blob([response.data], { type: response.headers["content-type"] as string }) : response.data;
    };
    return {
        url: (path) => pluginUrl(config, path, host),
        post: (path, body, opts) => run("post", path, body, opts),
        get: (path, opts) => run("get", path, undefined, opts),
    };
}

/** Raw request with no automatic auth header — the script controls method, url, headers, body entirely. */
function createPluginRequest(config: ModelExecutionConfig, host: ScriptHost, options?: RequestOptions) {
    return async (requestConfig: AxiosRequestConfig & { url: string }) => {
        const url = /^https?:/i.test(requestConfig.url) ? requestConfig.url : config.baseUrl.replace(/\/+$/, "") + "/" + requestConfig.url.replace(/^\//, "");
        const deadline = options?.redactReferenceLinks === "image-task" && options.timeout ? AbortSignal.timeout(options.timeout) : undefined;
        const signal = deadline && options?.signal ? AbortSignal.any([options.signal, deadline]) : deadline ?? options?.signal;
        let response: AxiosResponse;
        try {
            response = await traceRequest({
                timeout: deadline ? undefined : options?.timeout,
                ...requestConfig,
                responseType: requestConfig.responseType === "blob" ? "arraybuffer" : requestConfig.responseType,
                url: host.mapUrl(url),
                signal,
            }, options?.onUpstream, options?.redactReferenceLinks, host.onHttpError);
        } catch (error) {
            if (deadline?.aborted && !options?.signal?.aborted && axios.isCancel(error)) throw new axios.AxiosError("Request timed out", "ETIMEDOUT");
            throw error;
        }
        if (response.data?.error) throw new axios.AxiosError("Model request failed", undefined, response.config, response.request, response);
        return requestConfig.responseType === "blob" && !(response.data instanceof Blob) ? new Blob([response.data], { type: response.headers["content-type"] as string }) : response.data;
    };
}

type ScriptStreamOptions = { url: string; headers?: Record<string, string>; data: unknown };

async function streamModelEvents(config: ModelExecutionConfig, host: ScriptHost, options: ScriptStreamOptions, onEvent: (event: Record<string, unknown>) => void, { signal, onUpstream }: RequestOptions) {
    const url = /^https?:/i.test(options.url) ? options.url : config.baseUrl.replace(/\/+$/, "") + "/" + options.url.replace(/^\//, "");
    const headers = { "Content-Type": "application/json", Accept: "text/event-stream", ...options.headers };
    const entry: ModelCallUpstream = { method: "POST", url: traceUrl(host.mapUrl(url)), headers: traceHeaders(headers), body: traceValue(options.data) };
    let response: Response;
    try {
        response = await fetch(host.mapUrl(url), { method: "POST", headers, body: JSON.stringify(options.data), signal });
    } catch (error) {
        onUpstream?.({ ...entry, error: error instanceof Error ? error.message : String(error) });
        throw error;
    }
    if (!response.ok) {
        const data = response.headers.get("content-type")?.includes("json") ? await response.json() : undefined;
        await host.onHttpError?.(response.url || host.mapUrl(url), response.status, headers, data);
        onUpstream?.({ ...entry, status: response.status, response: traceValue(data) });
        throw new Error("Stream request failed", { cause: { status: response.status, data } });
    }
    onUpstream?.({ ...entry, status: response.status });
    const emitEvent = (event: Record<string, unknown>) => {
        const nested = event.response as { error?: unknown } | undefined;
        if (event.error || nested?.error || event.type === "error") {
            throw new Error("Stream request failed", { cause: { data: nested?.error ? nested : event } });
        }
        onEvent(event);
    };
    if (!response.headers.get("content-type")?.includes("text/event-stream")) {
        emitEvent(await response.json());
        return;
    }
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    const parser = createParser({ onEvent: ({ data }) => { if (data && data !== "[DONE]") emitEvent(JSON.parse(data)); } });
    try {
        for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            parser.feed(decoder.decode(value, { stream: true }));
        }
        parser.feed(decoder.decode());
        parser.reset({ consume: true });
    } finally {
        await reader.cancel();
        reader.releaseLock();
    }
}

export function sleep(ms: number, signal?: AbortSignal) {
    return new Promise<void>((resolve, reject) => {
        if (signal?.aborted) {
            reject(new DOMException("Aborted", "AbortError"));
            return;
        }
        const abort = () => { clearTimeout(timer); reject(new DOMException("Aborted", "AbortError")); };
        const timer = setTimeout(() => { signal?.removeEventListener("abort", abort); resolve(); }, ms);
        signal?.addEventListener("abort", abort, { once: true });
    });
}

function createPoll(signal?: AbortSignal) {
    return async function poll<T, R>(request: () => Promise<T>, extract: (value: T) => R | null | undefined | false, options?: PluginPollOptions): Promise<R> {
        const intervalMs = options?.intervalMs ?? 2500;
        const timeoutMs = options?.timeoutMs ?? 300000;
        const deadline = performance.now() + timeoutMs;
        for (;;) {
            if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
            const result = extract(await request());
            if (result !== null && result !== undefined && result !== false) return result;
            if (performance.now() >= deadline) throw new Error("插件轮询超时，请检查调用脚本或稍后重试");
            await sleep(intervalMs, signal);
        }
    };
}

export async function runScript<T = unknown>(args: ScriptArgs, host: ScriptHost): Promise<T> {
    const { config, signal } = args;
    if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
    const main = new Function(`"use strict";\n${args.script}\nreturn typeof main === "function" ? main : undefined;`)();
    if (typeof main !== "function") throw new Error("SCRIPT_ENTRY_REQUIRED");
    const requestOptions = { signal, onUpstream: args.onUpstream, redactReferenceLinks: args.redactReferenceLinks, beforeVideoSubmit: args.beforeVideoSubmit, timeout: args.capability === "image" ? modelTimingMs(args.options?.timeoutMs, DEFAULT_IMAGE_WAIT_MS) : undefined };
    return await main({
        capability: args.capability,
        model: config.model,
        baseUrl: config.baseUrl,
        apiKey: config.apiKey,
        systemPrompt: config.systemPrompt,
        reasoningEffort: config.reasoningEffort,
        prompt: args.prompt ?? "",
        images: args.images ?? [],
        videos: args.videos ?? [],
        audios: args.audios ?? [],
        firstFrame: args.firstFrame,
        lastFrame: args.lastFrame,
        previousVideo: args.previousVideo,
        messages: args.messages ?? [],
        tools: args.tools,
        options: args.options ?? {},
        taskId: args.taskId,
        signal,
        utils: {
            beforeSubmit: args.beforeSubmit,
            http: createPluginHttp(config, host, requestOptions),
            request: createPluginRequest(config, host, requestOptions),
            stream: (options: ScriptStreamOptions, onEvent: (event: Record<string, unknown>) => void) => streamModelEvents(config, host, options, onEvent, { signal, onUpstream: args.onUpstream }),
            onDelta: args.onDelta,
            runTextAgent: host.runTextAgent,
            poll: createPoll(signal),
            sleep: (ms: number) => sleep(ms, signal),
            toBlob: host.toBlob,
            toDataUrl: host.toDataUrl,
            toPublicUrl: host.toPublicUrl,
            markdownImages: async (source: string) => {
                const { lexer, walkTokens } = await import("marked");
                const urls: string[] = [];
                walkTokens(lexer(source), (token) => { if (token.type === "image") urls.push(token.href); });
                return urls;
            },
            markdownLinks: async (source: string) => {
                const { lexer, walkTokens } = await import("marked");
                const urls: string[] = [];
                walkTokens(lexer(source), (token) => { if (token.type === "link") urls.push(token.href); });
                return urls;
            },
        },
    });
}

/** Normalize whatever an image script returns into the app's generated-image shape. */
export async function normalizePluginImages(result: unknown): Promise<string[]> {
    const items = Array.isArray(result) ? result : [result];
    const urls = (await Promise.all(items
        .map(async (item) => {
            if (typeof item === "string") return item;
            if (item && typeof item === "object") {
                const record = item as Record<string, unknown>;
                if (typeof record.dataUrl === "string") return record.dataUrl;
                if (typeof record.url === "string") return record.url;
                if (typeof record.b64_json === "string") {
                    const base64 = record.b64_json;
                    let type = typeof record.mime_type === "string" && record.mime_type.startsWith("image/") ? record.mime_type : "image/png";
                    const prefix = base64.match(/^(?:\s*[A-Za-z0-9+/=]){1,16}/)?.[0];
                    if (prefix) {
                        try { type = await imageMimeType(Uint8Array.from(atob(prefix), (character) => character.charCodeAt(0))) ?? type; }
                        catch { /* 保留服务声明或原回退，交给图片读取处理。 */ }
                    }
                    return `data:${type};base64,${base64}`;
                }
            }
            return "";
        })))
        .filter(Boolean);
    if (!urls.length) throw new ModelExecutionError("MODEL_RESULT_MISSING");
    return urls;
}
