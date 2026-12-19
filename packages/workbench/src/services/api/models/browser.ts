import { isUseGoodAIManagedId, USEGOODAI_API_URL, useGoodAIModelRequestUrl } from "@workbench/constant/usegoodai";
import axios from "axios";
import { builtinCallScripts } from "@infinite-canvas/model-runtime/call-scripts/builtin";
import { blobSha256 } from "@infinite-canvas/shared/utils/sha256";
import { findModelGroup, useConfigStore } from "@workbench/stores/use-config-store";
import { isPublicMediaUrl } from "@infinite-canvas/model-runtime/object-storage";
import { executeModel, submitImageTask, toModelError } from "@infinite-canvas/model-runtime/execute";
import type { ModelCall } from "@infinite-canvas/shared/model-execution";
import { callScriptSource, useCallScriptStore } from "@workbench/stores/use-call-script-store";
import { createBrowserScriptHost, observeUseGoodAIKeyError } from "../model-plugin";
import type { ModelAdapter, ModelRequestOptions } from "./types";
import { observeModels } from "./observe";
import { ModelExecutionError, modelErrorMessages, type ModelMediaInput } from "@infinite-canvas/shared/model-http";
import { imageToDataUrl } from "@workbench/services/image-storage";
import { cachedUseGoodAIVideoSpec } from "../usegoodai-video-references";
import { validateUseGoodAIReferences } from "../usegoodai-reference-validation";
import { uploadUseGoodAIReferences } from "../usegoodai-media";
import { useWorkspaceConfigStore, workspaceConfigWrites } from "@workbench/stores/use-workspace-config-store";
import { readMediaBlob } from "@workbench/services/file-storage";
import { assertUseGoodAIConnection, getUseGoodAIAccountSignal } from "@workbench/services/channels/usegoodai";
import { useGoodAIScriptIssue } from "@workbench/lib/model-utils";

type ModelReference = { kind: "image"; media: ModelMediaInput } | { kind: "media"; media: ModelMediaInput; temporaryUrls: Map<string, Blob> };

async function readReferences(references: ModelReference[], signal?: AbortSignal) {
    signal?.throwIfAborted();
    const results = await Promise.allSettled(references.map(async (reference) => {
        signal?.throwIfAborted();
        const { media } = reference;
        let url = media.url;
        if (media.storageKey) {
            if (reference.kind === "image") url = await imageToDataUrl(media, { signal });
            else {
                const blob = await readMediaBlob(media.storageKey, media.url, { signal });
                signal?.throwIfAborted();
                url = URL.createObjectURL(blob);
                reference.temporaryUrls.set(url, blob);
            }
        }
        signal?.throwIfAborted();
        if (!url) throw new ModelExecutionError("MODEL_REFERENCE_MISSING");
        return url;
    }));
    signal?.throwIfAborted();
    const failed = results.find((result) => result.status === "rejected");
    if (failed?.status === "rejected") {
        console.error("[models] read reference", failed.reason);
        throw new ModelExecutionError("MODEL_REFERENCE_MISSING");
    }
    return results.map((result) => (result as PromiseFulfilledResult<string>).value);
}

function withAccountSignal(groupId: string | undefined, signal?: AbortSignal | null) {
    if (!groupId || !isUseGoodAIManagedId(groupId)) return signal ?? undefined;
    const account = getUseGoodAIAccountSignal();
    return signal ? AbortSignal.any([signal, account]) : account;
}

async function browserRun(call: ModelCall, options?: ModelRequestOptions) {
    const signal = withAccountSignal(call.groupId, options?.signal);
    await assertUseGoodAIConnection(call);
    signal?.throwIfAborted();
    const fixedCall = { ...call, baseUrl: USEGOODAI_API_URL };
    return { call: fixedCall, config: fixedCall, scripts: useCallScriptStore.getState(), signal, onUpstream: options?.onUpstream };
}

/** 只给原任务的主站成片地址附带 Key，公开外站链接仍走原读取路径。 */
export function grokContentUrl(value: string, taskId: string) {
    let url: URL;
    try { url = new URL(value, USEGOODAI_API_URL); }
    catch { throw new ModelExecutionError("MODEL_RESULT_MISSING"); }
    if (url.username || url.password) throw new ModelExecutionError("MODEL_RESULT_MISSING");
    if (/^https?:\/\//i.test(value) && url.origin !== USEGOODAI_API_URL) return;
    const rawPath = /^(?:https?:\/\/[^/?#]+)?(\/v1\/videos\/[^/?#]+\/content)$/.exec(value)?.[1];
    const path = /^\/v1\/videos\/([^/]+)\/content$/.exec(url.pathname);
    let id: string | undefined;
    try { id = path && decodeURIComponent(path[1]) || undefined; } catch { /* 非法编码不是本任务地址。 */ }
    if (!value.startsWith("/") && !/^https?:\/\//i.test(value) || value.startsWith("//") ||
        url.origin !== USEGOODAI_API_URL || rawPath !== url.pathname || url.search || url.hash || id !== taskId) {
        throw new ModelExecutionError("MODEL_RESULT_MISSING");
    }
    return `${USEGOODAI_API_URL}/v1/videos/${encodeURIComponent(taskId)}/content`;
}

async function downloadGrokVideo(call: ModelCall, url: string, options: ModelRequestOptions | undefined, checkCurrent: () => void) {
    const headers = { Authorization: `Bearer ${call.apiKey}` };
    let status: number | undefined;
    checkCurrent();
    try {
        const response = await fetch(url, { headers, redirect: "error", signal: options?.signal });
        status = response.status;
        if (!response.ok) {
            const text = await response.text();
            let data: unknown = text;
            try { data = JSON.parse(text); } catch { /* 保留上游纯文本说明。 */ }
            await observeUseGoodAIKeyError(call, url, status, headers, data, options?.signal);
            throw new axios.AxiosError(`Request failed with status code ${status}`, undefined, undefined, undefined, {
                status, statusText: response.statusText, data,
                headers: Object.fromEntries(response.headers), config: { headers: new axios.AxiosHeaders() },
            });
        }
        const blob = await response.blob();
        checkCurrent();
        let preview = "";
        let plainText = false;
        const previewBytes = await blob.slice(0, 512).arrayBuffer();
        try {
            preview = new TextDecoder("utf-8", { fatal: true }).decode(previewBytes, { stream: blob.size > 512 });
            plainText = !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/u.test(preview);
        } catch {
            // 非 UTF-8 的二进制文件继续走媒体判断。
        }
        checkCurrent();
        let json = false;
        if (/^\s*(?:[\[{"]|null\s*$|true\s*$|false\s*$|-?\d)/.test(preview)) {
            const text = await blob.text();
            try { JSON.parse(text); json = true; } catch { /* 非 JSON 二进制继续原媒体流程。 */ }
        }
        checkCurrent();
        if (!blob.size || plainText || json || /^(?:text\/|application\/(?:json|xml|[^;]+\+json|[^;]+\+xml))/i.test(blob.type) ||
            /^\s*(?:<!doctype html|<html[\s>]|<\?xml|<error(?:response)?[\s>])/i.test(preview)) {
            throw new ModelExecutionError("MODEL_RESULT_MISSING");
        }
        options?.onUpstream?.({ method: "GET", url, status, response: { type: blob.type, bytes: blob.size } });
        return blob;
    } catch (error) {
        options?.onUpstream?.({ method: "GET", url, status, error: "成片读取失败" });
        options?.signal?.throwIfAborted();
        if (error instanceof TypeError) throw toModelError(axios.AxiosError.from(error, "ERR_NETWORK"));
        throw toModelError(error);
    }
}

export function createBrowserModels(): ModelAdapter {
    const assertSupported = (call: ModelCall) => {
        const issue = useGoodAIScriptIssue(call.model, { id: call.scriptId, source: call.script }, callScriptSource(call.scriptId) === "builtin");
        if (issue) throw new ModelExecutionError("MODEL_PARAMETER_INVALID", issue);
    };
    return observeModels({
        async fetchText(config, _protocol, url, init) {
            const signal = withAccountSignal(config.groupId, init?.signal);
            await assertUseGoodAIConnection(config);
            signal?.throwIfAborted();
            const target = useGoodAIModelRequestUrl(url);
            try {
                const response = await fetch(target, { ...init, signal });
                if (response.status === 401 && response.headers.get("content-type")?.includes("json")) {
                    const data = await response.clone().json().catch(() => undefined);
                    await observeUseGoodAIKeyError(config, response.url || target, response.status, init?.headers, data, signal);
                }
                return response;
            }
            catch (error) {
                if (signal?.aborted) throw error;
                throw new Error("TEXT_NETWORK_FAILED", { cause: error });
            }
        },
        async createImageTask({ call, images, ...request }, options) {
            assertSupported(call);
            const run = await browserRun(call, options);
            return submitImageTask({ ...run, ...request, beforeSubmit: options?.beforeSubmit, inputs: async (signal) => ({
                images: await readReferences(images.map((media) => ({ media, kind: "image" as const })), signal),
            }) }, createBrowserScriptHost(run.signal, run.config));
        },
        async queryImageTask({ call, taskId, timeoutMs }, options) {
            const run = await browserRun(call, options);
            return executeModel({ ...run, action: "image-query", taskId, options: { timeoutMs } }, createBrowserScriptHost(run.signal, run.config));
        },
        async generateImages({ call, images, ...request }, options) {
            assertSupported(call);
            const run = await browserRun(call, options);
            return executeModel({ ...run, ...request, action: "image", inputs: async (signal) => ({
                images: await readReferences(images.map((media) => ({ media, kind: "image" as const })), signal),
            }) }, createBrowserScriptHost(run.signal, run.config));
        },
        async generateText({ call, messages }, { signal, onEvent }) {
            assertSupported(call);
            const run = await browserRun(call, { signal });
            return executeModel({ ...run, action: "text", onDelta: (text) => onEvent({ type: "text", text }), inputs: async (signal) => {
                const images = await readReferences(messages.flatMap((message) => typeof message.content === "string" ? [] : message.content.flatMap((part) => part.type === "image_url" ? [{ media: part.image_url, kind: "image" as const }] : [])), signal);
                let index = 0;
                return { messages: messages.map((message) => typeof message.content === "string" ? message : { ...message, content: message.content.map((part) => part.type === "image_url" ? { ...part, image_url: { url: images[index++] } } : part) }) };
            } }, createBrowserScriptHost(run.signal, run.config));
        },
        async generateAudio({ call, ...request }, options) {
            assertSupported(call);
            const run = await browserRun(call, options);
            return executeModel({ ...run, ...request, action: "audio" }, createBrowserScriptHost(run.signal, run.config));
        },
        async createVideoTask({ call, images, videos, audios, firstFrame, lastFrame, previousVideo, ...request }, options) {
            assertSupported(call);
            const temporaryUrls = new Map<string, Blob>();
            let validateReferences: (() => void) | undefined;
            let bodyBytes: number | undefined;
            let requestStarted = false;
            let connectionReady = false;
            let runSignal: AbortSignal | undefined;
            const mainRelay = call.scriptId === "usegoodai-video" && callScriptSource(call.scriptId) === "builtin";
            const extensions = Boolean(firstFrame || lastFrame || previousVideo || typeof request.options.muteVoice === "boolean");
            if (extensions && !mainRelay) throw new ModelExecutionError("MODEL_PARAMETER_INVALID", "当前调用方式不支持指定的素材角色或人物静音。本次未提交。");
            try {
                const run = await browserRun(call, options);
                connectionReady = true;
                runSignal = run.signal;
                const host = createBrowserScriptHost(run.signal, run.config);
                const currentSpec = () => cachedUseGoodAIVideoSpec(findModelGroup(useConfigStore.getState().config.channels, run.call.groupId)?.group.models.find((item) => item.name === run.call.model));
                const checkBody = () => {
                    const limit = currentSpec()?.max_create_body_bytes;
                    if (limit !== undefined && bodyBytes !== undefined && bodyBytes > limit) {
                        throw new ModelExecutionError("SCRIPT_REFERENCE_IMAGE_LIMIT", `当前主站视频请求体最多 ${limit} 字节，请减少或压缩参考图片。本次未提交。`);
                    }
                };
                const checkCurrent = () => {
                    run.signal?.throwIfAborted();
                    const target = findModelGroup(useConfigStore.getState().config.channels, run.call.groupId);
                    if (!target || target.group.apiKey !== run.call.apiKey || !target.group.models.some((item) => item.name === run.call.model)) {
                        throw new ModelExecutionError("SCRIPT_REFERENCE_UPLOAD_FAILED", "主站模型连接已改变，视频尚未提交。");
                    }
                };
                if (mainRelay || options?.validateBeforeVideoSubmit) {
                    const mapUrl = host.mapUrl;
                    host.mapUrl = (url) => {
                        try {
                            options?.validateBeforeVideoSubmit?.();
                            if (mainRelay) checkCurrent();
                            validateReferences?.();
                            if (mainRelay) checkBody();
                        } catch (error) {
                            if (error instanceof ModelExecutionError) throw new ModelExecutionError("SCRIPT_REFERENCE_UPLOAD_FAILED", error.message);
                            throw error;
                        }
                        const target = mapUrl(url);
                        // 通用主站脚本在此映射实际提交请求，之前的取消仍是明确未发单。
                        requestStarted = true;
                        return target;
                    };
                }
                const firstIndex = firstFrame ? images.length : undefined;
                const lastIndex = lastFrame ? images.length + Number(Boolean(firstFrame)) : undefined;
                const imageEnd = images.length + Number(Boolean(firstFrame)) + Number(Boolean(lastFrame));
                const audioIndex = imageEnd + (videos?.length ?? 0);
                const previousIndex = previousVideo ? audioIndex + (audios?.length ?? 0) : undefined;
                const submission = await executeModel({ ...run, ...request, action: "video", beforeVideoSubmit: mainRelay ? async (bytes) => {
                    bodyBytes = bytes;
                    options?.validateBeforeVideoSubmit?.();
                    checkCurrent();
                    validateReferences?.();
                    checkBody();
                    await options?.beforeSubmit?.();
                    checkCurrent();
                } : undefined, inputs: async (signal) => {
                    const sources = await readReferences([
                        ...images.map((media) => ({ media, kind: "image" as const })),
                        ...(firstFrame ? [{ media: firstFrame, kind: "image" as const }] : []),
                        ...(lastFrame ? [{ media: lastFrame, kind: "image" as const }] : []),
                        ...(videos?.map((media) => ({ media, kind: "media" as const, temporaryUrls })) ?? []),
                        ...(audios?.map((media) => ({ media, kind: "media" as const, temporaryUrls })) ?? []),
                        ...(previousVideo ? [{ media: previousVideo, kind: "media" as const, temporaryUrls }] : []),
                    ], signal);
                    if (mainRelay) {
                        if (request.options.mode === "frames" && (images.length > 2 || videos?.length || audios?.length || firstFrame || lastFrame || previousVideo)) {
                            throw new ModelExecutionError("SCRIPT_REFERENCE_IMAGE_LIMIT", "指定帧不能与参考视频、音频混用，请在高级设置调整图片用途或移除冲突素材。");
                        }
                        try {
                            for (let index = 0; index < imageEnd; index++) {
                                if (!isPublicMediaUrl(sources[index])) sources[index] = await host.toDataUrl(sources[index]);
                            }
                        } catch (error) { signal?.throwIfAborted(); throw toModelError(error); }
                        // 复核实际普通素材与独立角色，同一条目录组合满足传输上限。
                        const checkReferences = () => {
                            validateUseGoodAIReferences(currentSpec(), sources.slice(0, images.length), videos?.length ?? 0, audios?.length ?? 0, request.options, Boolean(options?.validateBeforeVideoSubmit), {
                                firstFrame: firstIndex === undefined ? undefined : sources[firstIndex], lastFrame: lastIndex === undefined ? undefined : sources[lastIndex],
                                previousVideo: Boolean(previousVideo), videoDurations: [...(videos ?? []), ...(previousVideo ? [previousVideo] : [])].map((video) => video.durationMs), audioDurations: audios?.map((audio) => audio.durationMs),
                            });
                        };
                        checkReferences();
                        if (options?.validateBeforeVideoSubmit || extensions) validateReferences = checkReferences;
                        const local = sources.flatMap((source, index) => index >= imageEnd && !isPublicMediaUrl(source) ? [{ source, index }] : []);
                        if (local.length) {
                            await workspaceConfigWrites.flush();
                            signal?.throwIfAborted();
                            if (useWorkspaceConfigStore.getState().objectStorage.source === "custom") {
                                for (const item of local) {
                                    try { sources[item.index] = await host.toPublicUrl(item.source); }
                                    catch (error) { throw toModelError(error); }
                                }
                            } else {
                                let files: Blob[];
                                try { files = await Promise.all(local.map(({ source }) => temporaryUrls.get(source) ?? host.toBlob(source))); }
                                catch (error) { signal?.throwIfAborted(); throw toModelError(error); }
                                files = files.map((file) => file.type === "audio/x-wav" ? file.slice(0, file.size, "audio/wav") : file);
                                const fileDigests: string[] = [];
                                if (options?.onReferenceUpload) {
                                    for (const file of files) {
                                        signal?.throwIfAborted();
                                        fileDigests.push(file.type + ":" + file.size + ":" + await blobSha256(file));
                                    }
                                }
                                const receipt = await options?.onReferenceUpload?.(fileDigests) ?? { id: crypto.randomUUID(), resume: false };
                                checkCurrent();
                                const urls = await uploadUseGoodAIReferences(files, run.call.apiKey, receipt, signal);
                                local.forEach(({ index }, i) => { sources[index] = urls[i]; });
                            }
                        }
                        signal?.throwIfAborted();
                        if (local.length) {
                            try { await assertUseGoodAIConnection(run.call); }
                            catch { signal?.throwIfAborted(); throw new ModelExecutionError("SCRIPT_REFERENCE_UPLOAD_FAILED", "主站模型连接已改变，视频尚未提交。"); }
                        }
                        checkCurrent();
                    }
                    return { images: sources.slice(0, images.length), videos: videos && sources.slice(imageEnd, audioIndex), audios: audios && sources.slice(audioIndex, previousIndex),
                        firstFrame: firstIndex === undefined ? undefined : sources[firstIndex], lastFrame: lastIndex === undefined ? undefined : sources[lastIndex], previousVideo: previousIndex === undefined ? undefined : sources[previousIndex] };
                } }, host);
                if ("id" in submission) return submission;
                const inputBlob = submission.result.url && temporaryUrls.get(submission.result.url);
                return inputBlob ? { result: { blob: inputBlob } } : submission;
            } catch (error) {
                if (options?.validateBeforeVideoSubmit && !connectionReady && !options.signal?.aborted) {
                    throw new ModelExecutionError("SCRIPT_REFERENCE_UPLOAD_FAILED", "模型连接检查未完成，视频尚未提交。请检查连接后重新生成。");
                }
                if ((mainRelay || options?.validateBeforeVideoSubmit) && !requestStarted && runSignal?.aborted && !options?.signal?.aborted) {
                    throw new ModelExecutionError("SCRIPT_REFERENCE_UPLOAD_FAILED", "主站账号连接已改变，视频尚未提交，可恢复原连接后继续上传。");
                }
                throw error;
            } finally {
                for (const url of temporaryUrls.keys()) URL.revokeObjectURL(url);
            }
        },
        async queryVideoTask({ call, taskId }, options) {
            const original = findModelGroup(useConfigStore.getState().config.channels, call.groupId);
            const baseUrl = original?.channel.baseUrl;
            const run = await browserRun(call, options);
            const state = await executeModel({ ...run, action: "video-query", taskId }, createBrowserScriptHost(run.signal, run.config));
            if (["grok-video-generations", "grok2api-video"].includes(call.scriptId) &&
                builtinCallScripts.some((script) => script.id === call.scriptId && script.source === call.script) && state.status === "completed" && !state.result.blob && state.result.url) {
                const url = grokContentUrl(state.result.url, taskId);
                if (url) {
                    const checkCurrent = () => {
                        run.signal?.throwIfAborted();
                        const current = findModelGroup(useConfigStore.getState().config.channels, call.groupId);
                        if (!original || !current || current.channel.baseUrl !== baseUrl || current.group.apiKey !== call.apiKey ||
                            !current.group.models.some((model) => model.name === call.model)) {
                            throw new ModelExecutionError("MODEL_VIDEO_CONNECTION_CHANGED");
                        }
                    };
                    const blob = await downloadGrokVideo(run.call, url, { ...options, signal: run.signal }, checkCurrent);
                    return { status: "completed", result: { blob, mimeType: blob.type } };
                }
            }
            return state.status === "failed" ? { status: "failed", error: state.message ?? modelErrorMessages.MODEL_TASK_FAILED } : state;
        },
    });
}

