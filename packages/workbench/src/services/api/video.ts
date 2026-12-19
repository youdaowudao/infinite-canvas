import { nanoid } from "nanoid";
import { modelAssetUrl, type ModelAsset, ModelExecutionError, isTemporaryVideoQueryError } from "@infinite-canvas/shared/model-http";
import { DEFAULT_VIDEO_POLL_MS, modelTimingMs } from "@infinite-canvas/shared/model-execution";
import { modelConnectionFingerprint } from "@infinite-canvas/shared/channels";
import type { VideoModelRequest } from "@infinite-canvas/shared/model-execution";

import { normalizeVideoSeconds, computeVideoSize, inferVideoRatio, parsePixelSize, parseAspectRatio, parseVideoResolution, isVideoResolution } from "@workbench/lib/media-size";
import { readMediaBlob, uploadMediaFile, type UploadedFile } from "@workbench/services/file-storage";
import { boolConfig, channelWrites, encodeGroupModel, findGroupModel, modelCapabilityOf, resolveModelRequestConfig, useConfigStore, type AiConfig } from "@workbench/stores/use-config-store";
import { callScriptsReady, callScriptSource } from "@workbench/stores/use-call-script-store";
import { models } from "./models/runtime";
import { network } from "@workbench/services/network/runtime";
import { defaultCallScriptId } from "@workbench/lib/model-utils";
import { cachedUseGoodAIVideoSpec, getUseGoodAIVideoCatalog, readUseGoodAIVideoSpec } from "./usegoodai-video-references";
import { hasVideoExtensions, normalizeUseGoodAIVideoMode, videoCatalogMismatch, videoScriptMismatch, type VideoReferenceCounts } from "@workbench/lib/video-relay";
import { validateUseGoodAIReferences } from "./usegoodai-reference-validation";
import type { ModelRequestOptions, VideoGenerationResult, VideoGenerationTask, VideoGenerationTaskState } from "./models/types";
import type { ReferenceImage } from "@workbench/types/image";
import type { ReferenceAudio, ReferenceVideo } from "@workbench/types/media";

export type VideoMediaOptions = ModelRequestOptions & {
    videos?: ReferenceVideo[]; audios?: ReferenceAudio[]; firstFrame?: ReferenceImage; lastFrame?: ReferenceImage; previousVideo?: ReferenceVideo; muteVoice?: boolean;
    protectVideoMode?: boolean; strictVideoMode?: boolean;
};

export async function requestVideoGeneration(config: AiConfig, prompt: string, references: ReferenceImage[] = [], options?: VideoMediaOptions): Promise<VideoGenerationResult> {
    return waitForVideoGenerationTask(config, await createVideoGenerationTask(config, prompt, references, options), options);
}

// 每笔任务的随机标识参与摘要，待查记录不保存渠道凭据。
export function videoChannelFingerprint(config: AiConfig, model: string, token: string) {
    const target = findGroupModel(config, model);
    if (!target?.model) throw new ModelExecutionError("MODEL_VIDEO_CONNECTION_CHANGED");
    return modelConnectionFingerprint(token, target.channel, target.group);
}

export async function waitForVideoGenerationTask(config: AiConfig | (() => Promise<AiConfig>), task: VideoGenerationTask, options?: ModelRequestOptions): Promise<VideoGenerationResult> {
    for (;;) {
        if (options?.signal?.aborted) throw new DOMException("Aborted", "AbortError");
        const current = typeof config === "function" ? await config() : config;
        options?.signal?.throwIfAborted();
        let state: VideoGenerationTaskState;
        try { state = await pollVideoGenerationTask(current, task, options); }
        catch (error) {
            options?.signal?.throwIfAborted();
            if (!isTemporaryVideoQueryError(error) || models.tasks) throw error;
            await delay(Math.max(modelTimingMs(Number(current.videoPollSeconds) * 1000, DEFAULT_VIDEO_POLL_MS), error.retryAfterMs ?? 0), options?.signal);
            continue;
        }
        if (state.status === "completed") return state.result;
        if (state.status === "failed") {
            const error = new Error(state.error);
            error.name = "VideoTaskFailed";
            throw error;
        }
        await delay(modelTimingMs(Number(current.videoPollSeconds) * 1000, DEFAULT_VIDEO_POLL_MS), options?.signal);
    }
}

export function isVideoTaskFailed(error: unknown) {
    return error instanceof Error && error.name === "VideoTaskFailed";
}

export function isLocalVideoPending(error: unknown) {
    return error instanceof ModelExecutionError && ["MODEL_UNAVAILABLE", "MODEL_TASK_PAUSED", "MODEL_VIDEO_CONNECTION_CHANGED", "MODEL_LOCAL_VIDEO_CONNECTION_UNVERIFIED"].includes(error.code);
}

export type PreparedVideoGeneration = Awaited<ReturnType<typeof prepareVideoGeneration>>;

export async function prepareVideoGeneration(config: AiConfig, prompt: string, references: ReferenceImage[] = [], options?: VideoMediaOptions) {
    await Promise.all([callScriptsReady, channelWrites.flush()]);
    const imageUrl = (image: ReferenceImage) => image.storageKey ? "" : image.url || image.dataUrl || "";
    const imageInput = (image: ReferenceImage) => ({ url: image.url || image.dataUrl, storageKey: image.storageKey });
    const details = {
        firstFrame: options?.firstFrame && imageUrl(options.firstFrame), lastFrame: options?.lastFrame && imageUrl(options.lastFrame),
        previousVideo: Boolean(options?.previousVideo), videoDurations: [...(options?.videos ?? []), ...(options?.previousVideo ? [options.previousVideo] : [])].map((video) => video.durationMs), audioDurations: options?.audios?.map((audio) => audio.durationMs),
    };
    const counts: VideoReferenceCounts = { images: references.length, videos: options?.videos?.length ?? 0, audios: options?.audios?.length ?? 0,
        ...details, firstFrame: Boolean(options?.firstFrame), lastFrame: Boolean(options?.lastFrame), muteVoice: options?.muteVoice };
    const extensions = hasVideoExtensions(counts);
    const protect = options?.protectVideoMode || extensions;
    const model = config.model || config.videoModel;
    const capability = modelCapabilityOf(config, model);
    if (capability && capability !== "video") throw new ModelExecutionError("MODEL_CONFIG_MISSING");
    let requestConfig = resolveModelRequestConfig(config, model);
    const initial = requestConfig;
    const assertCurrent = (): void => {
        options?.signal?.throwIfAborted();
        if (network.kind !== "browser") return;
        try {
            const current = resolveModelRequestConfig(useConfigStore.getState().config, model);
            const final = resolveModelRequestConfig(useConfigStore.getState().config, model, requestConfig.scriptId);
            if (current.groupId === initial.groupId && current.model === initial.model && current.apiKey === initial.apiKey &&
                current.baseUrl === initial.baseUrl && current.scriptId === initial.scriptId && current.script === initial.script &&
                final.script === requestConfig.script) {
                const currentModel = findGroupModel(useConfigStore.getState().config, model)?.model;
                const catalog = getUseGoodAIVideoCatalog(currentModel);
                if (currentModel !== item && !catalog.resolved) throw new Error("VIDEO_CATALOG_CHANGED");
                const latest = catalog.resolved ? catalog.spec : currentModel === item ? spec : undefined;
                const effectiveScript = latest && callScriptSource(current.scriptId) === "builtin" && callScriptSource("usegoodai-video") === "builtin" && (current.scriptId === "usegoodai-video" || current.scriptId === defaultCallScriptId(current.model, "video")) ? "usegoodai-video" : current.scriptId;
                if (effectiveScript !== requestConfig.scriptId) throw new Error("VIDEO_ROUTE_CHANGED");
                if (latest || extensions) {
                    validateUseGoodAIReferences(latest, references.map(imageUrl), counts.videos, counts.audios, request.options, true, details);
                }
                return;
            }
        } catch (error) {
            if (error instanceof ModelExecutionError && ["MODEL_PARAMETER_INVALID", "SCRIPT_REFERENCE_IMAGE_LIMIT"].includes(error.code)) throw error;
            // 缺少模型或调用脚本同样表示准备结果已失效。
        }
        throw new ModelExecutionError("SCRIPT_REFERENCE_UPLOAD_FAILED", "模型连接或调用方式已改变，本次未提交。请重新生成。");
    };
    const item = findGroupModel(protect ? useConfigStore.getState().config : config, model)?.model;
    let spec = cachedUseGoodAIVideoSpec(item);
    if (network.kind === "browser" && callScriptSource(requestConfig.scriptId) === "builtin") {
        if (item && (requestConfig.scriptId === "usegoodai-video" || requestConfig.scriptId === defaultCallScriptId(item.name, "video"))) {
            if (!spec) {
                try { spec = await readUseGoodAIVideoSpec(requestConfig, options?.signal); }
                catch (error) {
                    if (requestConfig.scriptId !== "usegoodai-video" || !(error instanceof ModelExecutionError) || error.code !== "SCRIPT_REFERENCE_IMAGE_LIMIT") throw error;
                }
            }
            if (protect) {
                const currentModel = findGroupModel(useConfigStore.getState().config, model)?.model;
                const currentCatalog = getUseGoodAIVideoCatalog(currentModel);
                if (currentModel !== item && !currentCatalog.resolved) throw new ModelExecutionError("SCRIPT_REFERENCE_UPLOAD_FAILED", "模型目录已更新，本次未提交。请重新生成以核实当前规格。");
                if (currentCatalog.resolved || currentModel !== item) spec = currentCatalog.spec;
            }
            if (spec && callScriptSource("usegoodai-video") === "builtin") requestConfig = resolveModelRequestConfig(config, model, "usegoodai-video");
        }
    }
    const mainRelay = requestConfig.scriptId === "usegoodai-video" && callScriptSource(requestConfig.scriptId) === "builtin";
    if (extensions && (!mainRelay || network.kind !== "browser")) throw new ModelExecutionError("MODEL_PARAMETER_INVALID", "当前调用方式不支持指定的素材角色或人物静音。本次未提交。");
    const seconds = normalizeVideoSeconds(config.videoSeconds);
    const duration = Number(seconds);
    if (!Number.isFinite(duration) || duration <= 0 || (mainRelay && !Number.isInteger(duration))) {
        throw new ModelExecutionError("MODEL_PARAMETER_INVALID", mainRelay ? "主站视频接口的秒数须为正整数。" : "视频时长须为正数。");
    }
    const ratio = inferVideoRatio(config.size);
    if (mainRelay && ratio !== "auto" && (!/^\d+:\d+$/.test(ratio) || !parseAspectRatio(ratio))) {
        throw new ModelExecutionError("MODEL_PARAMETER_INVALID", "主站视频比例须为两个正整数，例如 16:9。本次未提交。");
    }
    const resolution = normalizeVideoResolution(config.vquality);
    const requestedMode = options?.firstFrame || options?.lastFrame || options?.previousVideo ? "reference" : normalizeUseGoodAIVideoMode(config.videoMode);
    const mode = mainRelay ? requestedMode : resolveVideoMode(config.videoMode, references.length);
    if (protect || options?.strictVideoMode) {
        const reason = videoScriptMismatch(requestConfig.scriptId, requestedMode, counts, options?.strictVideoMode);
        if (reason) throw new ModelExecutionError("MODEL_PARAMETER_INVALID", `${reason}。本次未提交。`);
    }
    if (mainRelay) {
        const mismatch = videoCatalogMismatch(spec, resolution, duration, counts, mode, protect, ratio);
        if (mismatch) throw new ModelExecutionError("MODEL_PARAMETER_INVALID", mismatch);
    }
    const request: VideoModelRequest = {
        call: requestConfig, prompt,
        images: references.map(imageInput),
        videos: options?.videos?.map((video) => ({ url: video.url, storageKey: video.storageKey, durationMs: video.durationMs })),
        audios: options?.audios?.map((audio) => ({ url: audio.url, storageKey: audio.storageKey, durationMs: audio.durationMs })),
        ...(options?.firstFrame ? { firstFrame: imageInput(options.firstFrame) } : {}),
        ...(options?.lastFrame ? { lastFrame: imageInput(options.lastFrame) } : {}),
        ...(options?.previousVideo ? { previousVideo: { url: options.previousVideo.url, storageKey: options.previousVideo.storageKey, durationMs: options.previousVideo.durationMs } } : {}),
        options: { pollIntervalMs: modelTimingMs(Number(config.videoPollSeconds) * 1000, DEFAULT_VIDEO_POLL_MS), seconds, size: normalizeVideoSize(config.size, config.vquality), resolution, ratio: ratio === "auto" && !mainRelay ? "16:9" : ratio, generateAudio: boolConfig(config.videoGenerateAudio, true), watermark: boolConfig(config.videoWatermark, false), mode: protect && requestConfig.scriptId === "openai-video" ? "reference" : mode,
            ...(typeof options?.muteVoice === "boolean" ? { muteVoice: options.muteVoice } : {}) },
    };
    const actualMode = requestConfig.scriptId === "openai-video" ? "reference" : mode;
    if (protect && mainRelay) {
        validateUseGoodAIReferences(spec, references.map(imageUrl), counts.videos, counts.audios, request.options, true, details);
    }
    if (protect) assertCurrent();
    return { request, actualMode, assertCurrent, protect };
}

export async function createVideoGenerationTask(config: AiConfig, prompt: string, references: ReferenceImage[] = [], options?: VideoMediaOptions, prepared?: PreparedVideoGeneration): Promise<VideoGenerationTask> {
    const ready = prepared ?? await prepareVideoGeneration(config, prompt, references, options);
    if (ready.protect) ready.assertCurrent();
    const result = await models.createVideoTask(ready.request, {
        ...options,
        ...(ready.protect ? { validateBeforeVideoSubmit: ready.assertCurrent } : {}),
    });
    const requestConfig = ready.request.call;
    const identity = { model: encodeGroupModel(requestConfig.groupId, requestConfig.model), scriptId: requestConfig.scriptId, script: requestConfig.script };
    return "id" in result ? { ...identity, id: result.id } : { ...identity, id: nanoid(), result: result.result };
}

export async function waitForLocalVideo(taskId: string, options?: ModelRequestOptions & { resume?: boolean }): Promise<VideoGenerationResult> {
    const snapshot = await models.tasks!.wait(taskId, { signal: options?.signal, target: options?.target, resume: options?.resume, onTerminalFailure: options?.onTerminal });
    const asset = snapshot.result as ModelAsset;
    return { url: modelAssetUrl(asset), mimeType: asset.mimeType };
}

export async function pollVideoGenerationTask(config: AiConfig, task: VideoGenerationTask, options?: ModelRequestOptions): Promise<VideoGenerationTaskState> {
    if (models.tasks && !task.result) return { status: "completed", result: await waitForLocalVideo(task.id, options) };
    await Promise.all([callScriptsReady, channelWrites.flush()]);
    if (!task.scriptId) throw new ModelExecutionError("MODEL_CONFIG_MISSING");
    const requestConfig = resolveModelRequestConfig(config, task.model, task.scriptId);
    if (task.result) return { status: "completed", result: task.result };
    return models.queryVideoTask({ call: { ...requestConfig, script: task.script }, taskId: task.id }, options);
}

export async function storeGeneratedVideo(result: VideoGenerationResult, signal?: AbortSignal): Promise<UploadedFile> {
    const source = await resolveGeneratedVideo(result, signal);
    return "external" in source ? source.external : uploadMediaFile(source.input, "video", signal);
}

export async function resolveGeneratedVideo(result: VideoGenerationResult, signal?: AbortSignal): Promise<{ input: string | Blob } | { external: UploadedFile & { url: string } }> {
    signal?.throwIfAborted();
    if (result.blob) return { input: result.blob };
    if (result.url) {
        if (!/^https?:\/\//i.test(result.url) || !URL.canParse(result.url)) return { input: result.url };
        try {
            return { input: await readMediaBlob(undefined, result.url, { signal }) };
        } catch (error) {
            signal?.throwIfAborted();
            if (!(error instanceof TypeError)) throw new ModelExecutionError("MODEL_RESULT_MISSING");
            return { external: { url: result.url, bytes: 0, mimeType: result.mimeType || "video/mp4" } };
        }
    }
    throw new Error("视频接口没有返回可播放的视频");
}

function resolveVideoMode(mode: string | undefined, imageCount: number): "frames" | "reference" {
    if (mode === "reference" || imageCount > 2) return "reference";
    return "frames";
}

function normalizeVideoSize(value: string, resolution?: string) {
    if (!value || value === "auto") return null;
    const pixels = parsePixelSize(value);
    if (pixels) {
        if (!Number.isSafeInteger(pixels.width) || !Number.isSafeInteger(pixels.height) || pixels.width <= 0 || pixels.height <= 0) {
            throw new ModelExecutionError("MODEL_PARAMETER_INVALID", "视频宽高须为正整数。");
        }
        return value;
    }
    if (!parseAspectRatio(value)) throw new ModelExecutionError("MODEL_PARAMETER_INVALID", "视频比例须为正数，例如 16:9。");
    return computeVideoSize(resolution || "720", value);
}

function normalizeVideoResolution(value: string) {
    const resolution = parseVideoResolution(value);
    if (!isVideoResolution(resolution)) throw new ModelExecutionError("MODEL_PARAMETER_INVALID", "视频清晰度须为正整数档位。");
    return `${resolution}p`;
}

function delay(ms: number, signal?: AbortSignal) {
    return new Promise<void>((resolve, reject) => {
        if (signal?.aborted) {
            reject(new DOMException("Aborted", "AbortError"));
            return;
        }
        const abort = () => {
            clearTimeout(timer);
            reject(new DOMException("Aborted", "AbortError"));
        };
        const timer = setTimeout(() => {
            signal?.removeEventListener("abort", abort);
            resolve();
        }, ms);
        signal?.addEventListener("abort", abort, { once: true });
    });
}
