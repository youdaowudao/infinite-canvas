import axios from "axios";
import { ModelExecutionError, modelErrorMessages, type ModelErrorCode } from "@infinite-canvas/shared/model-http";
import type { CallScript, ModelCapability } from "@infinite-canvas/shared/models";
import type { ModelExecutionConfig } from "@infinite-canvas/shared/model-execution";
import { builtinCallScripts } from "./call-scripts/builtin.js";
import { normalizePluginImages, redactReferenceLinks, runScript, sleep, type ScriptArgs, type ScriptHost } from "./script.js";
import { audioPluginBlob, videoPluginResult, type VideoScriptResult } from "./media.js";
import { downloadImageTask, IMAGE_TASK_POLL_MS, imageRetryAfter, isUseGoodAIImageScript, verifiedImageBlob, type ImageQueryResult } from "./usegoodai-image-task.js";

export type ModelAction = "image" | "image-query" | "audio" | "text" | "video" | "video-query";
export type SavedCallScripts = { scripts: CallScript[]; removedBuiltinIds: string[]; pluginScripts: CallScript[] };
export type ModelInputs = Pick<ScriptArgs, "images" | "videos" | "audios" | "firstFrame" | "lastFrame" | "previousVideo" | "messages">;
export type ModelRun = Pick<ScriptArgs, "prompt" | "options" | "signal" | "onDelta" | "onUpstream" | "beforeVideoSubmit"> & {
    action: ModelAction;
    call: { scriptId: string; script: string };
    config: ModelExecutionConfig;
    /** 提交生成时校验调用方式仍可用；查询原任务继续使用提交时的源码。 */
    scripts: SavedCallScripts;
    /** 远端视频任务标识，仅查询时使用。 */
    taskId?: string;
    /** 校验通过后再读取参考素材。 */
    inputs?: (signal?: AbortSignal) => Promise<ModelInputs>;
};
export type ModelResults = {
    image: string[];
    "image-query": ImageQueryResult;
    audio: Blob;
    text: string;
    video: { id: string } | { result: VideoScriptResult };
    "video-query": { status: "pending" } | { status: "completed"; result: VideoScriptResult } | { status: "failed"; message?: string };
};

/** 读取服务提供的错误说明；纯文本响应直接作为说明，HTML 错误页不展示。 */
export function getModelErrorMessage(data: unknown): string | undefined {
    // Speech/媒体下载使用 arraybuffer，错误仍可能是上游 JSON 或纯文本。
    if (data instanceof ArrayBuffer || ArrayBuffer.isView(data)) {
        const text = new TextDecoder().decode(data).trim();
        try { return getModelErrorMessage(JSON.parse(text)); }
        catch { return getModelErrorMessage(text); }
    }
    if (typeof data === "string") return data && !data.startsWith("<") ? data : undefined;
    if (!data || typeof data !== "object") return undefined;
    const payload = data as { error?: { message?: unknown } | string; message?: unknown };
    const message = typeof payload.error === "string" ? payload.error : payload.error?.message ?? payload.message;
    return typeof message === "string" && message ? message : undefined;
}

function isAbort(error: unknown) {
    return axios.isCancel(error) || (error instanceof DOMException && error.name === "AbortError");
}

/** 尽量展示上游原始报错：服务错误说明 > 纯文本响应 > 请求失败原因；都拿不到时才用错误码的固定文案。 */
export function toModelError(error: unknown, proxied?: ScriptHost["proxied"]) {
    if (error instanceof ModelExecutionError || isAbort(error)) return error;
    if (axios.isAxiosError(error) && !error.response && error.code === "ERR_NETWORK" && error.config?.url && proxied?.(error.config.url)) return new ModelExecutionError("MODEL_PROXY");
    const response = axios.isAxiosError(error) ? error.response : error instanceof Error ? error.cause as { status?: number; data?: unknown } | undefined : undefined;
    const status = response?.status;
    const contentType = axios.isAxiosError(error) ? String(error.response?.headers?.["content-type"] ?? "") : "";
    const data = response?.data;
    const detail = (data instanceof ArrayBuffer || ArrayBuffer.isView(data)) && contentType && !/json|^text\//i.test(contentType)
        ? undefined : getModelErrorMessage(data);
    const networkCode = axios.isAxiosError(error) ? error.code : undefined;
    console.warn("Model call failed", { status, code: networkCode, name: error instanceof Error ? error.name : "Error" });
    const message = error instanceof Error ? error.message : "";
    let code: ModelErrorCode = "MODEL_FAILED";
    if (Object.hasOwn(modelErrorMessages, message)) code = message as ModelErrorCode;
    else if (axios.isAxiosError(error) && error.response?.data?.error?.code === "invalid_api_key") code = "MODEL_INVALID_KEY";
    else if (status === 401 || status === 403) code = "MODEL_AUTH";
    else if (status === 429) code = "MODEL_LIMITED";
    else if (status === 404) code = "MODEL_NOT_FOUND";
    else if (status === 502) code = "MODEL_BAD_GATEWAY";
    else if (status === 503) code = "MODEL_BUSY";
    else if (networkCode === "ECONNABORTED" || networkCode === "ETIMEDOUT") code = "MODEL_TIMEOUT";
    else if (axios.isAxiosError(error) && !error.response) code = "MODEL_NETWORK";
    const retryAfter = axios.isAxiosError(error) && status === 429 ? String(error.response?.headers?.["retry-after"] ?? "") : "";
    const delay = /^\d+$/.test(retryAfter) ? Number(retryAfter) * 1000 : Date.parse(retryAfter) - Date.now();
    return new ModelExecutionError(code, detail ?? (axios.isAxiosError(error) ? error.message : undefined),
        Number.isFinite(delay) && delay > 0 && delay <= 2_147_483_647 ? delay : undefined);
}

export function assertCallScript(saved: SavedCallScripts, call: ModelRun["call"], capability: ModelCapability) {
    const custom = saved.scripts.find((item) => item.id === call.scriptId) ?? saved.pluginScripts.find((item) => item.id === call.scriptId);
    const script = custom ?? (saved.removedBuiltinIds.includes(call.scriptId) ? undefined : builtinCallScripts.find((item) => item.id === call.scriptId));
    if (!script || script.capability !== capability || script.source !== call.script) throw new ModelExecutionError("MODEL_CONFIG_MISSING");
}

/** 浏览器与本地服务共用的执行入口：校验调用方式、运行脚本、整理返回结果并映射错误码。 */
export async function executeModel<A extends ModelAction>(run: ModelRun & { action: A }, host: ScriptHost): Promise<ModelResults[A]> {
    const { action, signal } = run;
    if (action === "image-query") return await queryImageTask(run, host) as ModelResults[A];
    const capability = (action === "video-query" ? "video" : action) as ModelCapability;
    signal?.throwIfAborted();
    if (action !== "video-query") assertCallScript(run.scripts, run.call, capability);
    const inputs = await run.inputs?.(signal);
    signal?.throwIfAborted();
    const onDelta = run.onDelta && ((text: string) => { signal?.throwIfAborted(); run.onDelta!(text); });
    if (action === "image" && isUseGoodAIImageScript(run.call)) {
        const prepared = { ...run, inputs: async () => inputs ?? {} };
        const images = await waitForImageTasks(prepared, host);
        return await Promise.all(images.map((blob) => host.toDataUrl(blob))) as ModelResults[A];
    }
    let result: unknown;
    try {
        result = await runScript({
            ...inputs,
            capability,
            redactReferenceLinks: run.call.scriptId === "usegoodai-video",
            script: run.call.script,
            config: run.config,
            prompt: run.prompt,
            options: run.options,
            signal,
            onDelta,
            onUpstream: run.onUpstream,
            beforeVideoSubmit: run.beforeVideoSubmit,
            taskId: action === "video-query" ? run.taskId : undefined,
        }, host);
    } catch (error) {
        if (action === "video-query" && axios.isAxiosError(error) && error.response?.status === 200 && error.response.data?.error) {
            const message = getModelErrorMessage(error.response.data);
            return { status: "failed", message: message && run.call.scriptId === "usegoodai-video" ? redactReferenceLinks(message) : message } as ModelResults[A];
        }
        const mapped = toModelError(error, host.proxied);
        if (run.call.scriptId === "usegoodai-video" && mapped instanceof ModelExecutionError && mapped.detail) {
            throw new ModelExecutionError(mapped.code, redactReferenceLinks(mapped.detail), mapped.retryAfterMs);
        }
        throw mapped;
    }
    signal?.throwIfAborted();
    return await normalizeResult(action, result, run, host) as ModelResults[A];
}

export async function waitForImageTasks(run: Omit<ModelRun, "action">, host: ScriptHost) {
    const observer = new AbortController();
    const signal = run.signal ? AbortSignal.any([run.signal, observer.signal]) : observer.signal;
    try {
        return await Promise.all(Array.from({ length: Number(run.options?.count ?? 1) }, async () => {
            const { id } = await submitImageTask({ ...run, signal }, host);
            for (;;) {
                signal.throwIfAborted();
                const result = await queryImageTask({ ...run, signal, taskId: id, onUpstream: undefined }, host);
                if (result.status === "completed") return result.blob;
                await sleep(Math.max(IMAGE_TASK_POLL_MS, result.retryAfterMs ?? 0), signal);
            }
        }));
    } finally { observer.abort(); }
}

export class ImageSubmissionRejected extends ModelExecutionError {}

function imageResultUncertain(reason?: string) {
    return new ModelExecutionError("MODEL_RESULT_UNCERTAIN", reason && `${modelErrorMessages.MODEL_RESULT_UNCERTAIN}\n${redactReferenceLinks(reason, "image-task")}`);
}

export async function submitImageTask(run: Omit<ModelRun, "action"> & { beforeSubmit?: () => Promise<void> }, host: ScriptHost) {
    if (!isUseGoodAIImageScript(run.call)) throw new ModelExecutionError("MODEL_CONFIG_MISSING");
    assertCallScript(run.scripts, run.call, "image");
    const { signal } = run;
    signal?.throwIfAborted();
    const inputs = await run.inputs?.(signal);
    let submitting = false;
    let receipt: { id?: unknown };
    try {
        receipt = await runScript({
            ...inputs, capability: "image", redactReferenceLinks: "image-task", script: run.call.script,
            config: run.config, prompt: run.prompt, options: run.options, signal, onUpstream: run.onUpstream,
            beforeSubmit: async () => {
                await run.beforeSubmit?.();
                submitting = true;
            },
        }, { ...host, toBlob: async (source) => verifiedImageBlob(await host.toBlob(source), signal) });
    } catch (error) {
        const response = axios.isAxiosError(error) ? error.response : undefined;
        const status = response?.status ?? 0;
        const rejected = status >= 400 && status < 500 || status === 503 && response?.data?.error?.type === "IMAGE_TASK_UNAVAILABLE";
        if (submitting && !rejected && !isAbort(error)) {
            throw imageResultUncertain(getModelErrorMessage(response?.data));
        }
        const mapped = toModelError(error, host.proxied);
        if (rejected && mapped instanceof ModelExecutionError) {
            const detail = mapped.detail && redactReferenceLinks(mapped.detail, "image-task");
            throw new ImageSubmissionRejected(mapped.code, detail, mapped.retryAfterMs);
        }
        throw mapped;
    }
    if (typeof receipt?.id !== "string" || !receipt.id.trim()) throw new ModelExecutionError("MODEL_RESULT_UNCERTAIN");
    return { id: receipt.id };
}

export async function queryImageTask(run: Omit<ModelRun, "action">, host: ScriptHost): Promise<ImageQueryResult> {
    if (!isUseGoodAIImageScript(run.call) || !run.taskId) throw new ModelExecutionError("MODEL_CONFIG_MISSING");
    const { signal } = run;
    let state: { status: string; type?: string; message?: string; urls?: unknown[] };
    try {
        state = await runScript({
            capability: "image", redactReferenceLinks: "image-task", script: run.call.script, config: run.config,
            options: run.options, signal, taskId: run.taskId, onUpstream: run.onUpstream,
        }, host);
    } catch (error) {
        signal?.throwIfAborted();
        const response = axios.isAxiosError(error) ? error.response : undefined;
        const status = response?.status ?? 0;
        if (axios.isAxiosError(error) && (status < 400 || status === 429 || status >= 500)) {
            return { status: "pending", retryAfterMs: imageRetryAfter(String(response?.headers?.["retry-after"] ?? "")) };
        }
        const mapped = toModelError(error, host.proxied);
        const message = mapped instanceof ModelExecutionError ? redactReferenceLinks(mapped.message, "image-task") : undefined;
        throw new ModelExecutionError("MODEL_TASK_PAUSED", message && `原任务已受理：${message}`);
    }
    signal?.throwIfAborted();
    const message = typeof state.message === "string" ? redactReferenceLinks(state.message, "image-task") : undefined;
    if (state.status === "unknown" || state.status === "failed" && ["result_unknown", "image_result_unavailable"].includes(state.type ?? "")) {
        throw imageResultUncertain(message);
    }
    if (state.status === "failed") throw new ModelExecutionError("MODEL_TASK_FAILED", message || "图片生成失败。");
    if (state.status === "completed") return downloadImageTask(state.urls ?? [], host, run.options?.timeoutMs, signal);
    return { status: "pending" };
}

async function normalizeResult(action: ModelAction, result: unknown, run: ModelRun, host: ScriptHost): Promise<ModelResults[ModelAction]> {
    if (action === "image") return normalizePluginImages(result);
    if (action === "text") {
        if (typeof result !== "string" || !result) throw new ModelExecutionError("MODEL_RESULT_MISSING");
        run.onDelta?.(result);
        return result;
    }
    if (action === "audio") {
        try {
            return await audioPluginBlob(result, run.options!.format as string, host.toBlob);
        } catch (error) {
            run.signal?.throwIfAborted();
            throw error instanceof ModelExecutionError || isAbort(error) ? error : new ModelExecutionError("MODEL_RESULT_MISSING");
        }
    }
    if (action === "video") {
        if (result && typeof result === "object" && "id" in result) {
            if (typeof result.id !== "string" || !result.id) throw new ModelExecutionError("MODEL_RESULT_MISSING");
            return { id: result.id };
        }
        return { result: videoPluginResult(result) };
    }
    const state = result as { status?: string; result?: unknown };
    if (state?.status === "pending") return { status: "pending" };
    if (state?.status === "failed") {
        const message = getModelErrorMessage(state);
        return { status: "failed", message: message && run.call.scriptId === "usegoodai-video" ? redactReferenceLinks(message) : message };
    }
    if (state?.status === "completed") return { status: "completed", result: videoPluginResult(state.result) };
    throw new ModelExecutionError("MODEL_RESULT_MISSING");
}
