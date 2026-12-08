import { nanoid } from "nanoid";
import { modelAssetUrl, type ModelAsset, ModelExecutionError, isTemporaryVideoQueryError } from "@infinite-canvas/shared/model-http";
import { DEFAULT_VIDEO_POLL_MS, modelTimingMs } from "@infinite-canvas/shared/model-execution";
import { modelConnectionFingerprint } from "@infinite-canvas/shared/channels";

import { normalizeVideoSeconds, computeVideoSize, inferVideoRatio, parsePixelSize, parseAspectRatio, parseVideoResolution, isVideoResolution } from "@workbench/lib/media-size";
import { readMediaBlob, uploadMediaFile, type UploadedFile } from "@workbench/services/file-storage";
import { boolConfig, channelWrites, encodeGroupModel, findGroupModel, resolveModelRequestConfig, type AiConfig } from "@workbench/stores/use-config-store";
import { callScriptsReady, callScriptSource } from "@workbench/stores/use-call-script-store";
import { models } from "./models/runtime";
import { network } from "@workbench/services/network/runtime";
import { defaultCallScriptId } from "@workbench/lib/model-utils";
import { cachedUseGoodAIVideoSpec, readUseGoodAIVideoSpec } from "./usegoodai-video-references";
import { normalizeUseGoodAIVideoMode, videoCatalogMismatch } from "@workbench/lib/video-relay";
import type { ModelRequestOptions, VideoGenerationResult, VideoGenerationTask, VideoGenerationTaskState } from "./models/types";
import type { ReferenceImage } from "@workbench/types/image";
import type { ReferenceAudio, ReferenceVideo } from "@workbench/types/media";

type VideoMediaOptions = ModelRequestOptions & { videos?: ReferenceVideo[]; audios?: ReferenceAudio[] };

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

export async function createVideoGenerationTask(config: AiConfig, prompt: string, references: ReferenceImage[] = [], options?: VideoMediaOptions): Promise<VideoGenerationTask> {
    await Promise.all([callScriptsReady, channelWrites.flush()]);
    const model = config.model || config.videoModel;
    let requestConfig = resolveModelRequestConfig(config, model);
    const item = findGroupModel(config, model)?.model;
    let spec = cachedUseGoodAIVideoSpec(item);
    if (network.kind === "browser" && callScriptSource(requestConfig.scriptId) === "builtin") {
        if (item && (requestConfig.scriptId === "usegoodai-video" || requestConfig.scriptId === defaultCallScriptId(item.name, "video"))) {
            if (!spec) {
                try { spec = await readUseGoodAIVideoSpec(requestConfig, options?.signal); }
                catch (error) {
                    if (requestConfig.scriptId !== "usegoodai-video" || !(error instanceof ModelExecutionError) || error.code !== "SCRIPT_REFERENCE_IMAGE_LIMIT") throw error;
                }
            }
            if (spec && callScriptSource("usegoodai-video") === "builtin") requestConfig = resolveModelRequestConfig(config, model, "usegoodai-video");
        }
    }
    const mainRelay = requestConfig.scriptId === "usegoodai-video" && callScriptSource(requestConfig.scriptId) === "builtin";
    const seconds = normalizeVideoSeconds(config.videoSeconds);
    const duration = Number(seconds);
    if (!Number.isFinite(duration) || duration <= 0 || (mainRelay && !Number.isInteger(duration))) {
        throw new ModelExecutionError("MODEL_PARAMETER_INVALID", mainRelay ? "主站视频接口的秒数须为正整数。" : "视频时长须为正数。");
    }
    const ratio = inferVideoRatio(config.size);
    const resolution = normalizeVideoResolution(config.vquality);
    const mode = mainRelay ? normalizeUseGoodAIVideoMode(config.videoMode) : resolveVideoMode(config.videoMode, references.length);
    if (mainRelay) {
        const mismatch = videoCatalogMismatch(spec, resolution, duration, { images: references.length, videos: options?.videos?.length ?? 0, audios: options?.audios?.length ?? 0 }, mode);
        if (mismatch) throw new ModelExecutionError("MODEL_PARAMETER_INVALID", mismatch);
    }
    const result = await models.createVideoTask({
        call: requestConfig, prompt,
        images: references.map((image) => ({ url: image.url || image.dataUrl, storageKey: image.storageKey })),
        videos: options?.videos?.map((video) => ({ url: video.url, storageKey: video.storageKey })),
        audios: options?.audios?.map((audio) => ({ url: audio.url, storageKey: audio.storageKey })),
        options: { pollIntervalMs: modelTimingMs(Number(config.videoPollSeconds) * 1000, DEFAULT_VIDEO_POLL_MS), seconds, size: normalizeVideoSize(config.size, config.vquality), resolution, ratio: ratio === "auto" && !mainRelay ? "16:9" : ratio, generateAudio: boolConfig(config.videoGenerateAudio, true), watermark: boolConfig(config.videoWatermark, false), mode },
    }, options);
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
