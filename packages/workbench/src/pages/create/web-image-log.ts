import type { ImageModelRequest } from "@infinite-canvas/shared/model-execution";
import { ImageSubmissionRejected } from "@infinite-canvas/model-runtime/execute";
import { modelAssetUrl, ModelExecutionError } from "@infinite-canvas/shared/model-http";
import { imageTaskStorageKey, waitForImageTask, withImageTaskLock } from "@workbench/services/api/image-task";
import { models } from "@workbench/services/api/models/runtime";
import { videoChannelFingerprint } from "@workbench/services/api/video";
import { imageSlotState, type ImageLog, type ImageLogSlot } from "@workbench/services/create/logs";
import { updateGenerationRecord } from "@workbench/services/generation-records";
import { getImageBlob } from "@workbench/services/image-storage";
import { storage } from "@workbench/services/storage/runtime";
import { channelWrites, resolveModelRequestConfig, type AiConfig } from "@workbench/stores/use-config-store";

export async function updateImageLogSlot(log: ImageLog, id: string, update: (slot: ImageLogSlot, row: ImageLog) => ImageLogSlot) {
    let found = false;
    const saved = await updateGenerationRecord<ImageLog>("image", log.id, log.generationId, (row) => {
        const previous = row.slots.find((slot) => slot.id === id);
        if (!previous) return row;
        found = true;
        const next = update(previous, row);
        const slots = row.slots.map((slot) => slot === previous ? next : slot);
        return { ...row, slots, ...(next.task && !previous.task && { status: "pending", failCount: slots.filter((slot) => slot.error).length }) };
    });
    if (!saved || !found) throw new ModelExecutionError("MODEL_TASK_CONFLICT");
}

export async function observeWebImageSlot(log: ImageLog, slot: ImageLogSlot, config: () => AiConfig, signal: AbortSignal, hooks: {
    initial?: ImageModelRequest;
    receipts: Map<string, NonNullable<ImageLogSlot["task"]>>;
    recordSignal: AbortSignal;
    sync: () => Promise<void>;
    apply: (source: string | Blob, storageKey: string) => Promise<void>;
    fail: (error: unknown, retain: boolean, task: NonNullable<ImageLogSlot["task"]>) => Promise<void>;
}) {
    const { initial, receipts } = hooks;
    let task = receipts.get(slot.id) ?? slot.task;
    if (initial) {
        const model = log.model;
        const channelFingerprint = await videoChannelFingerprint(config(), model, slot.id);
        let marked = false;
        try {
            const receipt = await models.createImageTask!(initial, { signal, beforeSubmit: async () => {
                signal.throwIfAborted();
                const current = config();
                const call = resolveModelRequestConfig(current, model);
                if (await videoChannelFingerprint(current, model, slot.id) !== channelFingerprint || call.apiKey !== initial.call.apiKey ||
                    call.baseUrl !== initial.call.baseUrl || call.script !== initial.call.script) throw new ModelExecutionError("MODEL_CONFIG_MISSING");
                signal.throwIfAborted();
                await withImageTaskLock(slot.id, signal, () => updateImageLogSlot(log, slot.id, (current, row) => {
                    signal.throwIfAborted();
                    if (imageSlotState(row, current) !== "preparing") throw new ModelExecutionError("MODEL_TASK_CONFLICT");
                    return { ...current, submitting: true };
                }));
                marked = true;
            } });
            task = { ...receipt, model, scriptId: initial.call.scriptId, script: initial.call.script, timeoutMs: Number(initial.options.timeoutMs), channelFingerprint };
            receipts.set(slot.id, task);
        } catch (error) {
            if (marked && !(error instanceof ImageSubmissionRejected) && !(error instanceof ModelExecutionError && error.code === "MODEL_RESULT_UNCERTAIN")) {
                throw new ModelExecutionError("MODEL_RESULT_UNCERTAIN");
            }
            throw error;
        }
    }
    if (!task) return;
    const binding = task;
    await withImageTaskLock(slot.id, initial ? hooks.recordSignal : signal, async () => {
        try {
            const pending = receipts.has(slot.id);
            if (pending) await updateImageLogSlot(log, slot.id, (current) => ({ id: current.id, task: binding }));
            const row = await storage.imageRecords.getItem<ImageLog>(log.id);
            const current = row?.generationId === log.generationId ? row.slots.find(({ id }) => id === slot.id) : undefined;
            if (!current) { receipts.delete(slot.id); await hooks.sync(); return; }
            const stored = current.task;
            const confirmed = stored?.id === binding.id && stored.channelFingerprint === binding.channelFingerprint &&
                stored.script === binding.script && stored.scriptId === binding.scriptId && stored.model === binding.model &&
                stored.timeoutMs === binding.timeoutMs && stored.originCallId === binding.originCallId;
            if (pending) {
                if (!confirmed) throw new ModelExecutionError("MODEL_VIDEO_RECEIPT_UNSAVED");
                receipts.delete(slot.id);
            }
            signal.throwIfAborted();
            const key = imageTaskStorageKey(slot.id);
            if (await getImageBlob(key)) {
                await hooks.apply(modelAssetUrl({ collection: "images", key, mimeType: "" }), key);
                return;
            }
            if (!confirmed || !stored) { await hooks.sync(); return; }
            const blob = await waitForImageTask(async () => {
                await channelWrites.flush();
                const current = config();
                if (await videoChannelFingerprint(current, stored.model, slot.id) !== stored.channelFingerprint) {
                    throw new ModelExecutionError("MODEL_VIDEO_CONNECTION_CHANGED", "图片任务的连接已更改。请恢复原渠道地址和凭据后，再查询原任务。");
                }
                const call = resolveModelRequestConfig(current, stored.model, stored.scriptId);
                return { call: { ...call, script: stored.script }, taskId: stored.id, timeoutMs: stored.timeoutMs, originCallId: stored.originCallId };
            }, signal);
            await hooks.apply(blob, key);
        } catch (error) {
            if (signal.aborted) return;
            const terminal = error instanceof ModelExecutionError && ["MODEL_TASK_FAILED", "MODEL_RESULT_UNCERTAIN"].includes(error.code);
            await hooks.fail(receipts.has(slot.id)
                ? new ModelExecutionError("MODEL_VIDEO_RECEIPT_UNSAVED", "图片任务已提交，暂时无法确认保存，请查询原任务重试。") : error, !terminal, binding);
        }
    });
}
