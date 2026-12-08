import { isUseGoodAIManagedId, USEGOODAI_API_URL, useGoodAIModelRequestUrl } from "@workbench/constant/usegoodai";
import { blobSha256 } from "@infinite-canvas/shared/utils/sha256";
import { findModelGroup, useConfigStore } from "@workbench/stores/use-config-store";
import { isPublicMediaUrl } from "@infinite-canvas/model-runtime/object-storage";
import { executeModel, toModelError } from "@infinite-canvas/model-runtime/execute";
import type { ModelCall } from "@infinite-canvas/shared/model-execution";
import { useCallScriptStore } from "@workbench/stores/use-call-script-store";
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

export function createBrowserModels(): ModelAdapter {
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
        async generateImages({ call, images, ...request }, options) {
            const run = await browserRun(call, options);
            return executeModel({ ...run, ...request, action: "image", inputs: async (signal) => ({
                images: await readReferences(images.map((media) => ({ media, kind: "image" as const })), signal),
            }) }, createBrowserScriptHost(run.signal, run.config));
        },
        async generateText({ call, messages }, { signal, onEvent }) {
            const run = await browserRun(call, { signal });
            return executeModel({ ...run, action: "text", onDelta: (text) => onEvent({ type: "text", text }), inputs: async (signal) => {
                const images = await readReferences(messages.flatMap((message) => typeof message.content === "string" ? [] : message.content.flatMap((part) => part.type === "image_url" ? [{ media: part.image_url, kind: "image" as const }] : [])), signal);
                let index = 0;
                return { messages: messages.map((message) => typeof message.content === "string" ? message : { ...message, content: message.content.map((part) => part.type === "image_url" ? { ...part, image_url: { url: images[index++] } } : part) }) };
            } }, createBrowserScriptHost(run.signal, run.config));
        },
        async generateAudio({ call, ...request }, options) {
            const run = await browserRun(call, options);
            return executeModel({ ...run, ...request, action: "audio" }, createBrowserScriptHost(run.signal, run.config));
        },
        async createVideoTask({ call, images, videos, audios, ...request }, options) {
            const temporaryUrls = new Map<string, Blob>();
            let validateReferences: (() => void) | undefined;
            let requestStarted = false;
            let connectionReady = false;
            let runSignal: AbortSignal | undefined;
            const mainRelay = call.scriptId === "usegoodai-video";
            try {
                const run = await browserRun(call, options);
                connectionReady = true;
                runSignal = run.signal;
                const host = createBrowserScriptHost(run.signal, run.config);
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
                const submission = await executeModel({ ...run, ...request, action: "video", inputs: async (signal) => {
                    const sources = await readReferences([
                        ...images.map((media) => ({ media, kind: "image" as const })),
                        ...(videos?.map((media) => ({ media, kind: "media" as const, temporaryUrls })) ?? []),
                        ...(audios?.map((media) => ({ media, kind: "media" as const, temporaryUrls })) ?? []),
                    ], signal);
                    const audioIndex = images.length + (videos?.length ?? 0);
                    if (mainRelay) {
                        if (request.options.mode === "frames" && (images.length > 2 || videos?.length || audios?.length)) {
                            throw new ModelExecutionError("SCRIPT_REFERENCE_IMAGE_LIMIT", "指定帧不能与参考视频、音频混用，请在高级设置调整图片用途或移除冲突素材。");
                        }
                        try {
                            for (let index = 0; index < images.length; index++) {
                                if (!isPublicMediaUrl(sources[index])) sources[index] = await host.toDataUrl(sources[index]);
                            }
                        } catch (error) { signal?.throwIfAborted(); throw toModelError(error); }
                        const referenceImages = sources.slice(0, images.length);
                        // 复核当前目录已知的组合与传输上限，不因缺少目录拒绝请求。
                        const checkReferences = () => {
                            const spec = cachedUseGoodAIVideoSpec(findModelGroup(useConfigStore.getState().config.channels, run.call.groupId)?.group.models.find((item) => item.name === run.call.model));
                            validateUseGoodAIReferences(spec, referenceImages, videos?.length ?? 0, audios?.length ?? 0, request.options, Boolean(options?.validateBeforeVideoSubmit));
                        };
                        checkReferences();
                        if (options?.validateBeforeVideoSubmit) validateReferences = checkReferences;
                        const local = sources.flatMap((source, index) => index >= images.length && !isPublicMediaUrl(source) ? [{ source, index }] : []);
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
                        await options?.beforeSubmit?.();
                        checkCurrent();
                    }
                    return { images: sources.slice(0, images.length), videos: videos && sources.slice(images.length, audioIndex), audios: audios && sources.slice(audioIndex) };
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
            const run = await browserRun(call, options);
            const state = await executeModel({ ...run, action: "video-query", taskId }, createBrowserScriptHost(run.signal, run.config));
            return state.status === "failed" ? { status: "failed", error: state.message ?? modelErrorMessages.MODEL_TASK_FAILED } : state;
        },
    });
}

