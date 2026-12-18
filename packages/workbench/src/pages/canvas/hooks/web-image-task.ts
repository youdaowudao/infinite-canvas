import { isWebImageTaskOwner, sameCanvasImageRun, type CanvasDocument, type CanvasNodeMetadata, type CanvasWebImageTask } from "@infinite-canvas/shared/canvas/schema/canvas";
import type { ImageModelRequest } from "@infinite-canvas/shared/model-execution";
import { ImageSubmissionRejected } from "@infinite-canvas/model-runtime/execute";
import { modelAssetUrl, ModelExecutionError, modelErrorMessages } from "@infinite-canvas/shared/model-http";
import { sha256 } from "@infinite-canvas/shared/utils/sha256";
import type { CanvasSession } from "@workbench/lib/canvas/canvas-session";
import { imageTaskStorageKey, waitForImageTask, withImageTaskLock } from "@workbench/services/api/image-task";
import { models } from "@workbench/services/api/models/runtime";
import { videoChannelFingerprint } from "@workbench/services/api/video";
import { getImageBlob } from "@workbench/services/image-storage";
import { storage } from "@workbench/services/storage/runtime";
import { channelWrites, resolveModelRequestConfig, type AiConfig } from "@workbench/stores/use-config-store";

type Target = Pick<CanvasWebImageTask, "projectId" | "nodeId" | "nodeType" | "sourceId" | "slotId" | "runId">;
type Patch = Pick<CanvasNodeMetadata, "imageSubmissionId" | "imageResultUncertain" | "status" | "errorDetails">;
const unsaved = new WeakMap<CanvasSession, Map<string, { binding: CanvasWebImageTask; fingerprint: string }>>();

export function pendingWebImageTasks(session: CanvasSession, nodeId: string) {
    const node = session.getSnapshot().nodes.find((item) => item.id === nodeId);
    return [...(unsaved.get(session)?.values() ?? [])].map(({ binding }) => binding).filter((task) => {
        if (!node || !isWebImageTaskOwner(session.projectId, node, task)) return false;
        const current = node.metadata?.webImageTasks?.find((item) => item.slotId === task.slotId);
        return current ? sameCanvasImageRun(current, task) : webImageSlot(node.metadata, task.slotId)?.imageSubmissionId === task.runId;
    });
}

export function imageResultUncertain(metadata: CanvasNodeMetadata | undefined, slotId?: string, active = false) {
    const uncertain = (id?: string) => {
        const slot = webImageSlot(metadata, id);
        return Boolean(slot?.imageResultUncertain || !active && slot?.imageSubmissionId &&
            !metadata?.webImageTasks?.some((task) => task.slotId === id && task.runId === slot.imageSubmissionId));
    };
    return slotId === undefined ? uncertain() || Boolean(metadata?.images?.some((slot) => uncertain(slot.id))) : uncertain(slotId);
}

export function webImageSlot(metadata: CanvasNodeMetadata | undefined, slotId?: string) {
    return slotId === undefined ? metadata : metadata?.images?.find((image) => image.id === slotId);
}

export function patchWebImageSlot(meta: CanvasNodeMetadata, slotId: string | undefined, patch: Patch): CanvasNodeMetadata {
    if (slotId === undefined) return { ...meta, ...patch };
    const images = meta.images?.map((image) => image.id === slotId ? { ...image, ...patch, status: patch.status ?? image.status } : image);
    const status = images?.some((slot) => slot.status === "loading") ? "loading" : images?.some((slot) => slot.status === "success") ? "success"
        : images?.some((slot) => slot.status === "error") ? "error" : "idle";
    return { ...meta, images, status, errorDetails: status === "error" ? images?.find((slot) => slot.errorDetails)?.errorDetails : undefined };
}

export function runWebImageTask(session: CanvasSession, target: Target, options: {
    owner: AbortSignal; signal: AbortSignal; current: () => boolean; config: () => AiConfig;
    initial?: ImageModelRequest; binding?: CanvasWebImageTask; mode?: "auto" | "manual" | "redo";
    apply: (image: Blob | string, key: string) => Promise<boolean>;
}): Promise<boolean> {
    const { nodeId, slotId, runId } = target;
    const { owner, signal, config, mode } = options;
    const stopping = () => owner.reason?.message === "task-stop";
    const check = (requireRun = true) => {
        session.signal.throwIfAborted();
        if (!stopping()) signal.throwIfAborted();
        const node = session.getSnapshot().nodes.find((item) => item.id === nodeId);
        const current = node?.metadata?.webImageTasks?.find((item) => item.slotId === slotId);
        if (!options.current() || !node || node.type !== target.nodeType || target.projectId !== session.projectId ||
            !session.getSnapshot().nodes.some((item) => item.id === target.sourceId) || !webImageSlot(node.metadata, slotId) ||
            current && current.runId !== runId || requireRun && !current && webImageSlot(node.metadata, slotId)?.imageSubmissionId !== runId && mode !== "redo") {
            throw new ModelExecutionError("MODEL_TASK_CONFLICT");
        }
        return node;
    };
    const patch = (value: Patch, binding?: CanvasWebImageTask | null, persist = true) => {
        const node = check(binding !== undefined || value.imageSubmissionId !== runId);
        const previous = node.metadata?.webImageTasks?.find((item) => item.slotId === slotId && item.runId === runId);
        const generationHistory = previous ? session.generationForImageTask(previous) : undefined;
        session.updateDocument((document) => ({ ...document, nodes: document.nodes.map((node) => {
            if (node.id !== nodeId) return node;
            const metadata = patchWebImageSlot(node.metadata!, slotId, value);
            if (binding !== undefined) metadata.webImageTasks = [...(metadata.webImageTasks?.filter((item) => item.slotId !== slotId) ?? []), ...(binding ? [binding] : [])];
            return { ...node, metadata };
        }) }), { source: { kind: "system", id: "web-image-task" }, history: false, generationOwner: owner, generationHistory, persist });
        if (binding === null) {
            map.delete(runId);
            generationHistory?.images?.delete(slotId);
            session.generationEntry(owner)?.images?.delete(slotId);
        }
    };
    const savedNode = async () => (await storage.projects.getItem<CanvasDocument>(target.projectId))?.nodes.find((node) => node.id === nodeId);
    const savedBinding = (node: Awaited<ReturnType<typeof savedNode>>) => node?.metadata?.webImageTasks?.find((item) => item.runId === runId);
    const map = unsaved.get(session) ?? new Map<string, { binding: CanvasWebImageTask; fingerprint: string }>();
    unsaved.set(session, map);
    return (async () => {
        let binding = options.binding;
        let published = false;
        let enteredLock = false;
        let savedResult = false;
        const fail = async (error: unknown) => {
            if (published || signal.aborted && !stopping() || session.signal.aborted || !options.current()) throw error;
            if (savedResult && !stopping()) {
                if (binding) patch({ status: "error", errorDetails: error instanceof Error ? error.message : "图片暂时无法挂回，请查询原任务重试。" }, binding, false);
                throw error;
            }
            if (stopping() && (savedResult || !enteredLock && !options.initial)) {
                if (binding) patch({ status: "idle", errorDetails: undefined }, savedResult ? binding : undefined, false);
                return false;
            }
            const marked = webImageSlot(session.getSnapshot().nodes.find((node) => node.id === nodeId)?.metadata, slotId)?.imageSubmissionId === runId;
            const code = error instanceof ModelExecutionError ? error.code : undefined;
            const uncertain = code === "MODEL_RESULT_UNCERTAIN" || !binding && marked && !(error instanceof ImageSubmissionRejected);
            if (marked || binding) {
                patch({ status: "error", errorDetails: uncertain && code !== "MODEL_RESULT_UNCERTAIN" ? modelErrorMessages.MODEL_RESULT_UNCERTAIN : error instanceof Error ? error.message : "图片生成失败。",
                    imageSubmissionId: !uncertain && code !== "MODEL_TASK_FAILED" && map.has(runId) && marked ? runId : undefined,
                    imageResultUncertain: uncertain || undefined }, uncertain || code === "MODEL_TASK_FAILED" ? null : undefined);
                await session.flush();
            }
            if (!stopping() || binding) throw error;
            return false;
        };
        try {
            if (options.initial) {
                const request = options.initial;
                const model = config().model || config().imageModel;
                const fingerprint = await videoChannelFingerprint(config(), model, runId);
                const receipt = await models.createImageTask!(request, { signal, beforeSubmit: async () => {
                    signal.throwIfAborted();
                    const current = resolveModelRequestConfig(config(), model);
                    if (await videoChannelFingerprint(config(), model, runId) !== fingerprint || current.apiKey !== request.call.apiKey ||
                        current.baseUrl !== request.call.baseUrl || current.script !== request.call.script) throw new ModelExecutionError("MODEL_CONFIG_MISSING");
                    signal.throwIfAborted();
                    patch({ imageSubmissionId: runId, imageResultUncertain: undefined, status: "loading", errorDetails: undefined });
                    await session.flush();
                } });
                binding = { ...target, ...receipt, model, scriptId: request.call.scriptId, script: request.call.script, timeoutMs: Number(request.options.timeoutMs), paused: false };
                map.set(runId, { binding, fingerprint });
                const history = session.generationEntry(owner);
                if (history) (history.images ??= new Map()).set(slotId, binding);
            }
            if (!binding) throw new ModelExecutionError("MODEL_TASK_CONFLICT");
            return await withImageTaskLock(runId, options.initial || mode === "redo" || map.has(runId) ? session.signal : signal, () => {
                enteredLock = true;
                return observe().catch(fail);
            });
        } catch (error) {
            if (enteredLock) throw error;
            return fail(error);
        }

        async function observe() {
                if (!binding) throw new ModelExecutionError("MODEL_TASK_CONFLICT");
                const original = binding;
                const node = check();
                if (!isWebImageTaskOwner(target.projectId, node, original)) throw new ModelExecutionError("MODEL_TASK_CONFLICT");
                const key = imageTaskStorageKey(runId);
                if (!stopping() && await getImageBlob(key)) {
                    savedResult = true;
                    if (stopping()) {
                        patch({ status: "idle", errorDetails: undefined }, original, false);
                        return false;
                    }
                    check();
                    published = await options.apply(modelAssetUrl({ collection: "images", key, mimeType: "" }), key);
                    if (published) await session.flush();
                    return published;
                }
                const pending = map.get(runId);
                const storedNode = pending || mode === "redo" ? undefined : await savedNode();
                const latest = pending || mode === "redo" ? original : savedBinding(storedNode);
                if (!latest || !sameCanvasImageRun(latest, original)) {
                    if (stopping()) return false;
                    check();
                    if (storedNode) {
                        // 撤销可能恢复了另一组槽；按已存节点显示，但不能把这次观察接到其他任务或写回磁盘。
                        session.updateDocument((document) => ({ ...document, nodes: document.nodes.map((node) => node.id === nodeId ? storedNode : node) }),
                            { source: { kind: "system", id: "web-image-task" }, history: false, persist: false });
                    } else {
                        patch({ status: "error", imageSubmissionId: undefined, imageResultUncertain: true,
                            errorDetails: "已保存的图片任务已变更，请重新打开画布核对当前状态。" }, null, false);
                    }
                    return false;
                }
                const setBinding = async (paused: boolean) => {
                    const next = binding = { ...latest, paused };
                    patch({ status: paused ? "idle" : "loading", errorDetails: undefined, imageSubmissionId: undefined, imageResultUncertain: undefined }, next);
                    await session.flush();
                    const stored = savedBinding(await savedNode());
                    if (!stored || !sameCanvasImageRun(stored, next) || stored.paused !== paused) throw new ModelExecutionError("MODEL_TASK_CONFLICT");
                    const history = session.generationForImageTask(original) ?? session.generationEntry(owner);
                    if (history) (history.images ??= new Map()).set(slotId, next);
                };
                if (latest.paused && mode !== "manual" && !pending && mode !== "redo") {
                    patch({ status: "idle", errorDetails: undefined }, latest, false);
                    session.generationForImageTask(original)?.images?.set(slotId, latest);
                    return false;
                }
                const firstPause = stopping() || latest.paused && mode !== "manual";
                let fingerprint: string | null | undefined;
                try {
                    await setBinding(firstPause);
                    check();
                    const { projectId, nodeId, nodeType, slotId, sourceId, runId, id, model, scriptId, script, timeoutMs, originCallId } = original;
                    const identity = await sha256(new TextEncoder().encode(JSON.stringify([projectId, nodeId, nodeType, slotId, sourceId, runId, id, model, scriptId, script, timeoutMs, originCallId])).buffer);
                    fingerprint = await storage.canvasVideoConnection?.(original, identity, pending?.fingerprint);
                    if (fingerprint) map.delete(runId);
                } catch (error) {
                    if (error instanceof ModelExecutionError) throw error;
                    throw new ModelExecutionError("MODEL_VIDEO_RECEIPT_UNSAVED");
                }
                if (!fingerprint) throw new ModelExecutionError("MODEL_VIDEO_CONNECTION_UNVERIFIED");
                try {
                    if (!firstPause && !stopping()) {
                        const blob = await waitForImageTask(async () => {
                            await channelWrites.flush();
                            check();
                            signal.throwIfAborted();
                            const current = config();
                            if (await videoChannelFingerprint(current, original.model, runId) !== fingerprint) throw new ModelExecutionError("MODEL_VIDEO_CONNECTION_CHANGED");
                            const call = resolveModelRequestConfig(current, original.model, original.scriptId);
                            return { call: { ...call, script: original.script }, taskId: original.id, timeoutMs: original.timeoutMs, originCallId: original.originCallId };
                        }, signal);
                        check();
                        signal.throwIfAborted();
                        published = await options.apply(blob, key);
                        if (published) await session.flush();
                    }
                } catch (error) {
                    if (!stopping() || published) throw error;
                }
                if (!published && stopping() && !firstPause) await setBinding(true);
                return published;
        }
    })();
}
