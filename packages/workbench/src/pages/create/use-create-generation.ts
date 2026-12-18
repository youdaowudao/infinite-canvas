import { ModelExecutionError, modelAssetUrl, modelErrorMessages, type ModelAsset } from "@infinite-canvas/shared/model-http";
import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { toast } from "sonner";

import { notifyCreateSessionsChanged } from "@workbench/lib/create-sessions-events";
import { models } from "@workbench/services/api/models/runtime";
import { requestAudioGeneration } from "@workbench/services/api/audio";
import { requestEdit, requestGeneration } from "@workbench/services/api/image";
import { prepareWebImageTask, withImageTaskLock } from "@workbench/services/api/image-task";
import type { ImageModelRequest } from "@infinite-canvas/shared/model-execution";
import { prepareVideoGeneration, type PreparedVideoGeneration, createVideoGenerationTask, isLocalVideoPending, isVideoTaskFailed, videoChannelFingerprint, waitForLocalVideo, waitForVideoGenerationTask } from "@workbench/services/api/video";
import type { VideoGenerationResult, VideoGenerationTask } from "@workbench/services/api/models/types";
import { storage } from "@workbench/services/storage/runtime";
import { hasUnverifiedVideoTask, imageRecordObservers, submittingRecords, updateGenerationRecord } from "@workbench/services/generation-records";
import { registerMediaAsset } from "@workbench/stores/use-asset-store";
import { boolConfig, channelWrites, defaultVideoReferenceMode, findGroupModel, getModelConfigIssue, useConfigStore, type AiConfig } from "@workbench/stores/use-config-store";
import { readGenerationCount } from "@workbench/lib/generation-options";
import { normalizeVideoSeconds } from "@workbench/lib/media-size";
import { normalizeVideoModeValue } from "@workbench/lib/video-relay";
import { videoReferencePreference, getUseGoodAIVideoCatalog } from "@workbench/services/api/usegoodai-video-references";
import { workbenchMessageOptions } from "@workbench/components/ui/sonner";
import type { ReferenceImage } from "@workbench/types/image";
import { buildAudioLog, buildImageLog, buildVideoLog, imageSlotState, serializeLog, type AudioLog, type CreateLog, type ImageLog, type ImageLogSlot, type VideoLog } from "@workbench/services/create/logs";
import { prepareImageResult } from "./image-result";
import { observeWebImageSlot, updateImageLogSlot } from "./web-image-log";
import { prepareVideoResult, saveVideoChange, type VideoChange, type VideoDelivery } from "./video-result";
import { prepareAudioResult, saveAudioChange } from "./audio-result";

type RecordsApi = {
    upsert: (log: CreateLog) => void;
    update: (id: string, updater: (log: CreateLog) => CreateLog) => void;
    remove: (ids: string[]) => void;
};

export type LogOptions = { prompt: string; sessionId: string; references: ReferenceImage[]; onStarted?: () => void; onLog?: (log: CreateLog) => void; overrides?: Partial<AiConfig> };
type ImageOutcome = { image: ImageLog["images"][number] } | { error: string; resultUncertain?: boolean };
const savingVideoResults = new Set<string>();

function applyImageOutcome(log: ImageLog, slotId: string, outcome: ImageOutcome, durationMs: number): ImageLog {
    const slots = log.slots.map((slot) => slot.id === slotId ? { id: slot.id, ...("error" in outcome ? outcome : {}) } : slot);
    const images = slots.flatMap((slot) => "image" in outcome && outcome.image.id === slot.id ? [outcome.image] : log.images.filter((image) => image.id === slot.id));
    const successCount = images.length, failCount = slots.filter((slot) => slot.error).length;
    return {
        ...log, slots, images, successCount, failCount, durationMs: Math.max(log.durationMs, durationMs),
        status: successCount + failCount < slots.length ? "pending" : successCount ? "success" : "failed",
    };
}

function buildVideoConfig(config: AiConfig, model: string): AiConfig {
    const { mainRelay } = getUseGoodAIVideoCatalog(findGroupModel(config, model)?.model);
    return {
        ...config, model, videoModel: model,
        size: config.size || "auto",
        videoSeconds: normalizeVideoSeconds(config.videoSeconds),
        vquality: config.vquality,
        videoGenerateAudio: String(boolConfig(config.videoGenerateAudio, true)),
        videoWatermark: String(boolConfig(config.videoWatermark, false)),
        videoMode: normalizeVideoModeValue(config.videoMode, mainRelay),
    };
}

export function useCreateGeneration(records: RecordsApi, pageSignal: { current: AbortController }, config: AiConfig) {
    const latestConfig = useRef(config);
    useLayoutEffect(() => { latestConfig.current = config; }, [config]);
    const openConfigDialog = useConfigStore((state) => state.openConfigDialog);
    const [runningSessions, setRunningSessions] = useState<Record<string, number>>({});
    const unconfirmed = useRef(new Map<string, VideoDelivery>());
    const generating = useRef(false);
    const activeVideoLogs = useRef(new Set<string>());
    const imageReceipts = useRef(new Map<string, NonNullable<ImageLogSlot["task"]>>());
    const generatingImages = useRef(new Set<string>());
    const uncertainImages = useRef(new Map<string, string>());
    const imageHandoffs = useRef(new Set<string>());

    const startSession = useCallback((sessionId: string) => setRunningSessions((value) => ({ ...value, [sessionId]: (value[sessionId] || 0) + 1 })), []);
    const finishSession = useCallback((sessionId: string) => setRunningSessions((value) => {
        const count = (value[sessionId] || 0) - 1;
        const next = { ...value };
        if (count > 0) next[sessionId] = count;
        else delete next[sessionId];
        return next;
    }), []);

    const readImageLog = async (id: string) => {
        const stored = await storage.imageRecords.getItem<ImageLog>(id);
        return stored ? { ...stored, kind: "image" as const } : null;
    };
    const readVideoLog = async (id: string) => {
        const stored = await storage.videoRecords.getItem<VideoLog>(id);
        return stored ? { ...stored, kind: "video" as const } : null;
    };
    const readAudioLog = async (id: string) => {
        const stored = await storage.audioRecords.getItem<AudioLog>(id);
        return stored ? { ...stored, kind: "audio" as const } : null;
    };
    const syncLog = async (log: CreateLog) => {
        const stored = log.kind === "image" ? await readImageLog(log.id) : log.kind === "video" ? await readVideoLog(log.id) : await readAudioLog(log.id);
        if (stored?.kind === "image") {
            let view = { ...stored, slots: stored.slots.map((slot) => {
                const task = imageReceipts.current.get(slot.id);
                return task && !slot.task ? { id: slot.id, task, waitError: slot.waitError || "图片任务编号尚未保存，请查询原任务重试。" } : slot;
            }) };
            for (const slot of stored.slots) {
                const error = uncertainImages.current.get(slot.id);
                if (!error) continue;
                if (["success", "failed"].includes(imageSlotState(stored, slot))) uncertainImages.current.delete(slot.id);
                else view = applyImageOutcome(view, slot.id, { error, resultUncertain: true }, stored.durationMs);
            }
            records.upsert(view);
        } else if (stored) records.upsert(stored);
        else {
            if (log.kind === "image") for (const slot of log.slots) {
                imageReceipts.current.delete(slot.id);
                uncertainImages.current.delete(slot.id);
            }
            records.remove([log.id]);
        }
    };

    async function runImageLog(log: ImageLog, options: {
        submit?: (slotId: string, signal: AbortSignal | undefined) => Promise<string>;
        web?: ImageModelRequest; onStarted?: () => void; resumeSlot?: string;
    } = {}) {
        const { submit, web, onStarted, resumeSlot } = options;
        if (submittingRecords.has(log.id)) return;
        const starting = Boolean(submit || web);
        const observer = log.webAsync ? new AbortController() : undefined;
        const signal = observer ? AbortSignal.any([pageSignal.current.signal, observer.signal]) : pageSignal.current.signal;
        let finishObserver: (() => void) | undefined;
        if (observer) imageRecordObservers.set(log.id, { controller: observer, signal, done: new Promise<void>((resolve) => { finishObserver = resolve; }) });
        if (starting) records.upsert(log);
        else startSession(log.sessionId || "");
        submittingRecords.add(log.id);
        try {
            if (submit || web) try {
                await storage.imageRecords.setItem(log.id, serializeLog(log));
                notifyCreateSessionsChanged();
                onStarted?.();
            } catch {
                if (!signal.aborted) {
                    const error = "生成记录尚未确认，尚未请求生成。请检查存储后重试。";
                    records.update(log.id, (current) => current.kind === "image" ? { ...current, status: "failed", slots: current.slots.map((slot) => ({ ...slot, error: slot.error || error })) } : current);
                    toast.error(error, workbenchMessageOptions.error);
                }
                return;
            }
            await Promise.allSettled(log.slots.map(async (slot) => {
                const state = imageSlotState(log, slot);
                if (resumeSlot && resumeSlot !== slot.id || state === "success" || state === "failed") return;
                const started = performance.now();
                const commit = async (outcome: ImageOutcome) => {
                    const durationMs = Date.now() - log.createdAt;
                    let applied = false;
                    if (!await updateGenerationRecord<ImageLog>("image", log.id, log.generationId, (row) => {
                        const current = row.slots.find((item) => item.id === slot.id);
                        if (!current || ["success", "failed"].includes(imageSlotState(row, current))) return row;
                        applied = true;
                        return applyImageOutcome(row, slot.id, outcome, durationMs);
                    })) {
                        records.remove([log.id]);
                        return;
                    }
                    await syncLog(log);
                    if (applied && "image" in outcome) await registerMediaAsset({
                        kind: "image", storageKey: outcome.image.storageKey, url: outcome.image.dataUrl,
                        width: outcome.image.width, height: outcome.image.height, bytes: outcome.image.bytes, mimeType: outcome.image.mimeType,
                        title: log.title || "生成图片", source: "创作", metadata: { source: "create-page", prompt: log.prompt, recordId: log.id },
                    }).catch((error) => console.error("[assets] register generated image", error));
                };
                const fail = async (error: unknown, retain: boolean, binding?: ImageLogSlot["task"]) => {
                    if ((log.tasks || log.webAsync) && signal.aborted) return;
                    const message = error instanceof ModelExecutionError ? error.message : "图片生成未完成，请检查生成设置后重试。";
                    const resultUncertain = error instanceof ModelExecutionError && error.code === "MODEL_RESULT_UNCERTAIN";
                    if (resultUncertain) uncertainImages.current.set(slot.id, message);
                    try {
                        if (retain) {
                            await updateImageLogSlot(log, slot.id, (current) => ({ ...current, waitError: message }));
                            await syncLog(log);
                        } else await commit({ error: message, resultUncertain: resultUncertain || undefined });
                    } catch (writeError) {
                        console.error("[create] save image result", writeError);
                        records.update(log.id, (current) => {
                            if (current.kind !== "image") return current;
                            if (!retain) return applyImageOutcome(current, slot.id, { error: message, resultUncertain: resultUncertain || undefined }, Date.now() - log.createdAt);
                            return { ...current, slots: current.slots.map((item) => item.id === slot.id ? { ...item,
                                task: binding ?? imageReceipts.current.get(item.id) ?? item.task, waitError: "生成结果尚未保存。" } : item) };
                        });
                    }
                };
                try {
                    if (observer) {
                        if (!web && state !== "bound" && !imageReceipts.current.has(slot.id)) {
                            let outcome: Extract<ImageOutcome, { error: string }> | undefined;
                            try {
                                await withImageTaskLock(slot.id, signal, () => updateGenerationRecord<ImageLog>("image", log.id, log.generationId, (row) => {
                                    const current = row.slots.find((item) => item.id === slot.id);
                                    if (!current) return row;
                                    const state = imageSlotState(row, current);
                                    if (state !== "preparing" && state !== "submitting") return row;
                                    outcome = state === "submitting" ? { error: modelErrorMessages.MODEL_RESULT_UNCERTAIN, resultUncertain: true }
                                        : { error: "页面刷新后生成已中断，可直接重试。" };
                                    if (outcome.resultUncertain) uncertainImages.current.set(slot.id, outcome.error);
                                    return applyImageOutcome(row, slot.id, outcome, Date.now() - row.createdAt);
                                }));
                                await syncLog(log);
                            } catch (error) {
                                if (signal.aborted) return;
                                console.error("[create] archive image slot", error);
                                const failure = outcome;
                                if (failure) records.update(log.id, (current) => current.kind === "image"
                                    ? applyImageOutcome(current, slot.id, failure, Date.now() - log.createdAt) : current);
                            }
                            return;
                        }
                        await observeWebImageSlot(log, slot, () => latestConfig.current, signal, {
                            initial: web, fail, receipts: imageReceipts.current, recordSignal: observer.signal, sync: () => syncLog(log),
                            apply: async (source, key) => commit({ image: await prepareImageResult(slot.id, source, started, signal, key) }),
                        });
                        return;
                    }
                    const observation = log.tasks ? signal : undefined;
                    observation?.throwIfAborted();
                    const url = submit ? await submit(slot.id, observation)
                        : modelAssetUrl(((await models.tasks!.wait(slot.id, { signal, resume: Boolean(resumeSlot), target: { page: "image", recordId: log.id } })).result as ModelAsset[])[0]);
                    await commit({ image: await prepareImageResult(slot.id, url, started, observation) });
                } catch (error) {
                    await fail(error, Boolean(log.tasks && isLocalVideoPending(error)));
                }
            }));
            if (signal.aborted) return;
            if (!log.tasks && (submit || web)) {
                const stored = await readImageLog(log.id).catch(() => null);
                if (stored?.images.length) toast.success("图片已生成", workbenchMessageOptions.success);
                else toast.error("图片生成未完成。", workbenchMessageOptions.error);
            }
        } finally {
            submittingRecords.delete(log.id);
            if (observer) {
                imageRecordObservers.delete(log.id);
                if (observer.signal.aborted) for (const slot of log.slots) {
                    imageReceipts.current.delete(slot.id);
                    uncertainImages.current.delete(slot.id);
                }
                finishObserver?.();
            }
            if (!starting) finishSession(log.sessionId || "");
        }
    }

    async function generateImage(options: LogOptions) {
        const activeConfig = { ...config, ...options.overrides };
        const model = activeConfig.imageModel || activeConfig.model;
        if (getModelConfigIssue(activeConfig, model)) {
            openConfigDialog(true, "builtin:channels", model);
            return;
        }
        let count: number;
        try { count = readGenerationCount(activeConfig.count || "1", 10); }
        catch (error) { toast.error((error as Error).message, workbenchMessageOptions.error); return; }
        const { sessionId } = options;
        if (generatingImages.current.has(sessionId)) return;
        generatingImages.current.add(sessionId);
        startSession(sessionId);
        const signal = pageSignal.current.signal;
        try {
            const log = buildImageLog(options.prompt, model, activeConfig, options.references, sessionId, count);
            const requestConfig = { ...activeConfig, model, count: "1" };
            if (models.tasks) log.tasks = log.slots.map((slot) => ({ taskId: slot.id }));
            const web = await prepareWebImageTask(requestConfig, options.prompt, log.references);
            signal.throwIfAborted();
            options.onLog?.(log);
            if (web) {
                log.webAsync = true;
                await runImageLog(log, { web, onStarted: options.onStarted });
                return;
            }
            await runImageLog(log, { onStarted: options.onStarted, submit: async (slotId, signal) => {
                const requestOptions = log.tasks ? { taskId: slotId, signal, target: { page: "image" as const, recordId: log.id } } : undefined;
                const images = log.references.length
                    ? await requestEdit(requestConfig, options.prompt, log.references, requestOptions)
                    : await requestGeneration(requestConfig, options.prompt, requestOptions);
                return images[0].dataUrl;
            } });
        } catch (error) {
            if (!signal.aborted) toast.error(error instanceof ModelExecutionError ? error.message : "图片生成未完成，请检查生成设置后重试。", workbenchMessageOptions.error);
        } finally {
            generatingImages.current.delete(sessionId);
            finishSession(sessionId);
        }
    }

    async function pollVideoLog(log: VideoLog, justSubmitted = false, immediate?: VideoGenerationResult) {
        const signal = pageSignal.current.signal;
        if ((!immediate && (signal.aborted || !(log.taskId && models.tasks || log.task))) || activeVideoLogs.current.has(log.id) || savingVideoResults.has(log.id)) return false;
        if (hasUnverifiedVideoTask(log)) return false;
        activeVideoLogs.current.add(log.id);
        startSession(log.sessionId || "");
        let received = false;
        try {
            let delivery: VideoDelivery;
            try {
                const result = immediate ?? (log.taskId
                    ? await waitForLocalVideo(log.taskId, { signal, resume: !justSubmitted, target: { page: "video", recordId: log.id } })
                    : await waitForVideoGenerationTask(async () => {
                        await channelWrites.flush();
                        const next = buildVideoConfig({ ...useConfigStore.getState().config, ...log.config }, log.task!.model);
                        if (await videoChannelFingerprint(next, log.task!.model, log.generationId) !== log.task!.channelFingerprint) throw new ModelExecutionError("MODEL_VIDEO_CONNECTION_CHANGED");
                        return next;
                    }, log.task!, { signal }));
                savingVideoResults.add(log.id);
                received = true;
                delivery = makeVideoDelivery(log, { status: "success", video: await prepareVideoResult(log.generationId, result, log.createdAt) });
            } catch (error) {
                if (signal.aborted && !received) return false;
                const pending = Boolean(log.task && !isVideoTaskFailed(error)) || Boolean(log.taskId && (received || isLocalVideoPending(error)));
                const detail = error instanceof ModelExecutionError || isVideoTaskFailed(error) ? (error as Error).message : "视频生成未完成，请检查生成设置后重试。";
                delivery = makeVideoDelivery(log, pending ? { status: "waiting", error: detail } : { status: "failed", error: detail });
            }
            const persisted = await deliverVideo(log, delivery);
            if (!persisted) return false;
            const { change } = delivery;
            if (change.status === "success") {
                await registerMediaAsset({
                    kind: "video", storageKey: change.video.storageKey, url: change.video.url,
                    width: change.video.width, height: change.video.height, bytes: change.video.bytes, mimeType: change.video.mimeType,
                    title: log.title || "生成视频", source: "创作", metadata: { source: "create-page", prompt: log.prompt, recordId: log.id },
                }).catch((error) => console.error("[assets] register generated video", error));
                toast.success("视频已生成", workbenchMessageOptions.success);
            }
            else if (change.status !== "submitted") toast.error(change.error, workbenchMessageOptions.error);
            return true;
        } catch (error) {
            console.error("[create] save video result", error);
            toast.error("视频生成记录未能保存，请重新打开页面查看。", workbenchMessageOptions.error);
            return false;
        } finally {
            activeVideoLogs.current.delete(log.id);
            if (received) savingVideoResults.delete(log.id);
            if (!signal.aborted) finishSession(log.sessionId || "");
        }
    }

    async function deliverVideo(log: VideoLog, delivery: VideoDelivery) {
        try {
            const accepted = await saveVideoChange(delivery);
            unconfirmed.current.delete(log.id);
            await syncLog(log);
            return accepted;
        } catch (error) {
            console.error("[create] save video receipt", error);
            unconfirmed.current.set(log.id, delivery);
            records.update(log.id, (current) => current.kind === "video" ? { ...current, error: "视频生成记录尚未确认，请重试保存。" } : current);
            return false;
        }
    }

    async function generateVideo(options: LogOptions) {
        const activeConfig = { ...config, ...options.overrides };
        const model = activeConfig.videoModel || activeConfig.model;
        if (getModelConfigIssue(activeConfig, model)) {
            openConfigDialog(true, "builtin:channels", model);
            return;
        }
        if (generating.current) return;
        const requestConfig = buildVideoConfig({ ...activeConfig, size: activeConfig.videoSize }, model);
        if (getUseGoodAIVideoCatalog(findGroupModel(requestConfig, model)?.model).candidate) {
            requestConfig.videoMode = defaultVideoReferenceMode(useConfigStore.getState().config, config.videoModel || config.model);
        }
        const preference = videoReferencePreference(requestConfig, model, options.references.length, options.overrides?.videoMode);
        requestConfig.videoMode = preference.mode;
        generating.current = true;
        startSession(options.sessionId || "");
        let prepared: PreparedVideoGeneration | undefined;
        try {
            if (preference.candidate) {
                prepared = await prepareVideoGeneration(requestConfig, options.prompt, options.references, { signal: pageSignal.current.signal, protectVideoMode: true, strictVideoMode: preference.protect });
                const assertCurrent = prepared.assertCurrent;
                prepared.assertCurrent = () => {
                    assertCurrent();
                    const latest = { ...latestConfig.current, ...options.overrides };
                    if ((latest.videoModel || latest.model) !== model) throw new ModelExecutionError("SCRIPT_REFERENCE_UPLOAD_FAILED", "当前模型已改变，本次未提交。请按当前设置重新生成。");
                };
                prepared.assertCurrent();
            }
        } catch (error) {
            generating.current = false;
            finishSession(options.sessionId || "");
            if (!pageSignal.current.signal.aborted) toast.error(error instanceof Error ? error.message : "视频参数准备失败", workbenchMessageOptions.error);
            return;
        }
        if (prepared) requestConfig.videoMode = prepared.actualMode;
        const log = buildVideoLog(options.prompt, model, requestConfig, options.references, options.sessionId);
        options.onLog?.(log);
        const signal = models.tasks ? pageSignal.current.signal : undefined;
        const taskId = models.tasks ? log.id : undefined;
        log.taskId = taskId;
        records.upsert(log);
        submittingRecords.add(log.id);
        try {
            await storage.videoRecords.setItem(log.id, serializeLog(log));
            notifyCreateSessionsChanged();
            records.upsert(log);
            options.onStarted?.();
            const fingerprint = taskId ? undefined : await videoChannelFingerprint(requestConfig, requestConfig.model, log.generationId);
            let task: VideoGenerationTask;
            let submittingMainRelay = false;
            try {
                task = await createVideoGenerationTask(requestConfig, options.prompt, options.references, {
                    signal, taskId, protectVideoMode: preference.candidate, target: { page: "video", recordId: log.id },
                    ...(!taskId ? { beforeSubmit: async () => { submittingMainRelay = true; } } : {}),
                }, prepared);
            } catch (error) {
                if (signal?.aborted) return;
                const pending = models.tasks && isLocalVideoPending(error);
                const detail = error instanceof ModelExecutionError || isVideoTaskFailed(error) ? (error as Error).message : "视频生成未完成，请检查生成设置后重试。";
                const change: VideoChange = pending ? { status: "waiting", error: detail } : submittingMainRelay && !(error instanceof ModelExecutionError && error.code === "SCRIPT_REFERENCE_UPLOAD_FAILED")
                    ? { status: "interrupted", error: detail + "。提交结果未确认，请先在主站核对原任务。" } : { status: "failed", error: detail };
                await deliverVideo(log, makeVideoDelivery(log, change));
                toast.error(detail, workbenchMessageOptions.error);
                return;
            }
            if (!taskId && !task.result) {
                const remote = { id: task.id, model: task.model, scriptId: task.scriptId, script: task.script, channelFingerprint: fingerprint! };
                await deliverVideo(log, makeVideoDelivery(log, { status: "submitted", task: remote }));
                log.task = remote;
                records.update(log.id, (current) => current.kind === "video" ? { ...current, task: remote } : current);
            }
            if (!task.result) submittingRecords.delete(log.id);
            await pollVideoLog(log, true, task.result);
        } catch (error) {
            if (!pageSignal.current.signal.aborted) {
                console.error("[create] save video submission", error);
                records.update(log.id, (current) => current.kind === "video" ? { ...current, status: "failed", error: "生成记录尚未确认，请重新生成。" } : current);
                toast.error("视频生成记录未能保存，请重新打开页面查看。", workbenchMessageOptions.error);
            }
        } finally {
            generating.current = false;
            submittingRecords.delete(log.id);
            finishSession(log.sessionId || "");
        }
    }

    async function generateAudio(options: LogOptions) {
        const activeConfig = { ...config, ...options.overrides };
        const model = activeConfig.audioModel || activeConfig.model;
        if (getModelConfigIssue(activeConfig, model)) {
            openConfigDialog(true, "builtin:channels", model);
            return;
        }
        if (generating.current) return;
        const log = buildAudioLog(options.prompt, model, activeConfig, options.sessionId);
        options.onLog?.(log);
        generating.current = true;
        startSession(log.sessionId || "");
        records.upsert(log);
        submittingRecords.add(log.id);
        const signal = pageSignal.current.signal;
        try {
            await storage.audioRecords.setItem(log.id, serializeLog(log));
            notifyCreateSessionsChanged();
            options.onStarted?.();
            const result = await requestAudioGeneration({ ...activeConfig, model }, options.prompt, { signal });
            const audio = await prepareAudioResult(log.generationId, result);
            await saveAudioChange(log.id, log.generationId, Date.now() - log.createdAt, { status: "success", audio });
            await syncLog(log);
            await registerMediaAsset({
                kind: "audio", storageKey: audio.storageKey, url: audio.url,
                width: audio.width, height: audio.height, bytes: audio.bytes, mimeType: audio.mimeType,
                title: log.title || "生成音频", source: "创作", metadata: { source: "create-page", prompt: log.prompt, recordId: log.id },
            }).catch((error) => console.error("[assets] register generated audio", error));
            if (!signal.aborted) toast.success("音频已生成", workbenchMessageOptions.success);
        } catch (error) {
            if (signal.aborted) return;
            const detail = error instanceof ModelExecutionError ? error.message : "音频生成未完成，请检查生成设置后重试。";
            try {
                await saveAudioChange(log.id, log.generationId, Date.now() - log.createdAt, { status: "failed", error: detail });
                await syncLog(log);
            } catch (saveError) {
                console.error("[create] save audio result", saveError);
            }
            toast.error(detail, workbenchMessageOptions.error);
        } finally {
            generating.current = false;
            submittingRecords.delete(log.id);
            finishSession(log.sessionId || "");
        }
    }

    function resume(log: CreateLog) {
        if (log.status !== "pending" || unconfirmed.current.has(log.id)) return;
        if (log.kind === "image") {
            if (!log.webAsync) {
                if (log.tasks?.length && models.tasks && !submittingRecords.has(log.id)) void runImageLog(log);
                return;
            }
            const previous = imageRecordObservers.get(log.id);
            if (imageHandoffs.current.has(log.id) || previous && !previous.signal.aborted) return;
            imageHandoffs.current.add(log.id);
            startSession(log.sessionId || "");
            const signal = pageSignal.current.signal;
            void Promise.resolve(previous?.done).then(async () => {
                if (signal.aborted) return;
                const stored = await readImageLog(log.id);
                if (!signal.aborted && stored) {
                    records.upsert(stored);
                    if (stored.status === "pending") await runImageLog(stored);
                }
            }).catch((error) => console.error("[create] restore image record", error)).finally(() => {
                imageHandoffs.current.delete(log.id);
                finishSession(log.sessionId || "");
            });
            return;
        }
        if (log.kind === "audio" || submittingRecords.has(log.id)) return;
        if (!(log.taskId && models.tasks || log.task)) return;
        void pollVideoLog(log);
    }

    return {
        runningSessions,
        generateImage,
        generateVideo,
        generateAudio,
        resume,
        waitVideoResult(log: VideoLog) { void pollVideoLog(log); },
        waitImageResult(log: ImageLog, slotId: string) {
            if (!imageHandoffs.current.has(log.id)) void runImageLog(log, { resumeSlot: slotId });
        },
    };
}

function makeVideoDelivery(log: VideoLog, change: VideoChange): VideoDelivery {
    return { id: log.id, generationId: log.generationId, durationMs: Date.now() - log.createdAt, change };
}

export type CreateGeneration = ReturnType<typeof useCreateGeneration>;
