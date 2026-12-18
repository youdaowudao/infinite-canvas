import { useEffect, useRef } from "react";
import { assertModelTaskTarget, ModelExecutionError, modelAssetUrl, type ModelTask, type ModelTaskTarget } from "@infinite-canvas/shared/model-http";
import { CanvasNodeType, isCanvasTaskBinding, type CanvasNodeData, type CanvasNodeMetadata, type CanvasTaskBinding } from "@infinite-canvas/shared/canvas/schema/canvas";
import { imageMetadata, audioMetadata, videoMetadata } from "@workbench/lib/canvas/canvas-node-factory";
import { invalidatedCanvasTask, sameCanvasTaskBinding, updateRecoveredCanvasTask, wasCanvasTaskSlotRemoved, type RemovedCanvasTaskSlot } from "@workbench/lib/canvas/node-generation-state";
import { assertImageEditTaskSource, settleMissingSourceTasks } from "@workbench/lib/canvas/canvas-generation-helpers";
import { uploadMediaFile } from "@workbench/services/file-storage";
import { models } from "@workbench/services/api/models/runtime";
import type { ModelRequestOptions } from "@workbench/services/api/models/types";
import type { CanvasGenerationHistory, CanvasSession } from "@workbench/lib/canvas/canvas-session";
import { prepareImage } from "@workbench/lib/canvas/canvas-session-media";
import { emitPluginEvent } from "@workbench/lib/plugins/runtime";
import { useCanvasStore } from "@workbench/stores/canvas/use-canvas-store";

type Binding = CanvasTaskBinding;
type LiveTask = { binding: Binding; signal: AbortSignal; owner: AbortSignal; nodeType: string; sourceType: string; revision: number; history?: CanvasGenerationHistory; slot?: AbortController; terminal: boolean; restoring: boolean; submission?: Promise<ModelTask> };

function targetOf({ projectId, nodeId, slotId }: Binding): ModelTaskTarget {
    return { page: "canvas", projectId, nodeId, slotId };
}

function hasBinding(nodes: readonly CanvasNodeData[], projectId: string, binding: Binding) {
    const node = nodes.find((item) => item.id === binding.nodeId);
    return !!node && isCanvasTaskBinding(projectId, node, binding) && !!node.metadata?.tasks?.some((item) => sameCanvasTaskBinding(item, binding));
}

function ownsBinding(nodes: readonly CanvasNodeData[], projectId: string, item: LiveTask) {
    const { binding, sourceType, nodeType } = item;
    return hasBinding(nodes, projectId, binding) && nodes.find((node) => node.id === binding.nodeId)?.type === nodeType &&
        nodes.find((node) => node.id === binding.sourceId)?.type === sourceType;
}

function taskSlot(node: CanvasNodeData | undefined, slotId: string) {
    return node?.metadata?.images?.find((slot) => slot.id === slotId) ?? node?.metadata?.texts?.find((slot) => slot.id === slotId);
}

async function resultMetadata(session: CanvasSession, task: ModelTask, signal: AbortSignal): Promise<CanvasNodeMetadata> {
    if (task.action === "text") {
        if (typeof task.result !== "string") throw new ModelExecutionError("MODEL_RESULT_MISSING");
        return { content: task.result };
    }
    if (task.action === "image") {
        const asset = Array.isArray(task.result) && task.result[0];
        if (!asset || asset.collection !== "images" || !asset.key) throw new ModelExecutionError("MODEL_RESULT_MISSING");
        const image = await prepareImage(modelAssetUrl(asset), signal);
        return { ...imageMetadata(image), content: "" };
    }
    const asset = task.result;
    if (!asset || typeof asset === "string" || Array.isArray(asset) || asset.collection !== "media" || !asset.key) throw new ModelExecutionError("MODEL_RESULT_MISSING");
    const media = await uploadMediaFile(modelAssetUrl(asset), task.action, signal);
    return task.action === "video" ? videoMetadata(media) : audioMetadata(media);
}

export function useCanvasTasks(session: CanvasSession, cancel: (signal: AbortSignal) => void) {
    const projectId = session.projectId;
    const live = useRef(new Map<string, LiveTask>());
    const setNodes = (update: (nodes: CanvasNodeData[]) => CanvasNodeData[], generationOwner?: AbortSignal, generationHistory?: CanvasGenerationHistory) =>
        session.updateDocument((document) => ({ ...document, nodes: update(document.nodes) }), { source: { kind: "system", id: "model-task" }, history: false, generationOwner, generationHistory });
    function invalidate(bindings: Binding[], awaitingReceipt = false) {
        const nodes = session.getSnapshot().nodes;
        const expired = bindings.filter((binding) => {
            if (hasBinding(nodes, projectId, binding)) return true;
            if (!awaitingReceipt) return false;
            const node = nodes.find((node) => node.id === binding.nodeId);
            const meta = node?.metadata;
            const status = binding.slotId === undefined ? meta?.status : taskSlot(node, binding.slotId)?.status;
            return status === "idle" && !meta?.tasks?.some((item) => item.slotId === binding.slotId);
        });
        if (expired.length) setNodes((nodes) => nodes.map((node) => expired.reduce((current, binding) =>
            binding.nodeId === current.id ? invalidatedCanvasTask(current, binding) : current, node)));
    }

    useEffect(() => session.on("task-targets.changed", ({ nodes, revision, removedNodeIds, removedSlots }) => {
        for (const item of live.current.values()) {
            if (item.signal.aborted || item.revision >= revision) continue;
            const { binding } = item;
            const source = nodes.find((node) => node.id === binding.sourceId);
            const target = nodes.find((node) => node.id === binding.nodeId);
            const replaced = !!source && (source.type !== item.sourceType || removedNodeIds?.includes(source.id)) ||
                !!target && (target.type !== item.nodeType || removedNodeIds?.includes(target.id)) ||
                wasCanvasTaskSlotRemoved(removedSlots, binding.nodeId, binding.slotId);
            if (!replaced && ownsBinding(nodes, projectId, item)) continue;
            if (item.slot) item.slot.abort(new ModelExecutionError("MODEL_TASK_CANCELLED"));
            else cancel(item.signal);
            if (replaced) (item.history ?? session.generationEntry(item.owner))?.local.delete(binding.taskId);
        }
        // 观察者及其写入回调均绑定当前画布。
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }), [cancel, projectId, session]);

    // 回执确认前还没有图上的绑定，持续核对源、目标和槽位是否仍然有效。
    function watchSubmittedBindings(history: CanvasGenerationHistory, signal: AbortSignal) {
        const initial = session.getSnapshot();
        const targetType = initial.nodes.find((node) => node.id === history.nodeId)?.type;
        const check = ({ nodes, removedNodeIds = [], removedSlots }: {
            nodes: CanvasNodeData[]; removedNodeIds?: readonly string[]; removedSlots?: readonly RemovedCanvasTaskSlot[];
        }) => {
            if (signal.aborted || session.signal.aborted) return;
            const current = new Map(nodes.map((node) => [node.id, node]));
            const expired: Binding[] = [];
            for (const [id, { binding, sourceType }] of history.local) {
                const target = current.get(binding.nodeId);
                const targetStillOwnsSlot = target && target.type === targetType && !removedNodeIds.includes(binding.nodeId) &&
                    !wasCanvasTaskSlotRemoved(removedSlots, binding.nodeId, binding.slotId) && isCanvasTaskBinding(projectId, target, binding);
                if (targetStillOwnsSlot && current.get(binding.sourceId)?.type === sourceType && !removedNodeIds.includes(binding.sourceId)) continue;
                history.local.delete(id);
                if (targetStillOwnsSlot) expired.push(binding);
            }
            if (!expired.length) return;
            const latest = session.getSnapshot().nodes;
            invalidate(expired.filter(({ nodeId, slotId }) => {
                const previous = current.get(nodeId);
                const target = latest.find((node) => node.id === nodeId);
                if (target === previous) return true;
                if (!target || target.type !== previous?.type || slotId === undefined) return false;
                const slot = taskSlot(previous, slotId);
                return !!slot && slot === taskSlot(target, slotId);
            }), true);
        };
        const unsubscribe = session.on("task-targets.changed", (event) => { if (event.revision > initial.revision) check(event); });
        const dispose = () => {
            unsubscribe();
            signal.removeEventListener("abort", dispose);
        };
        signal.addEventListener("abort", dispose, { once: true });
        check(initial);
        return dispose;
    }

    function forget(item: LiveTask) {
        if (live.current.get(item.binding.taskId) === item) live.current.delete(item.binding.taskId);
    }

    function removeBinding(binding: Binding, owner?: AbortSignal, history?: CanvasGenerationHistory) {
        if (!hasBinding(session.getSnapshot().nodes, projectId, binding)) return;
        setNodes((nodes) => nodes.map((node) => node.id === binding.nodeId ? { ...node, metadata: { ...node.metadata, tasks: node.metadata?.tasks?.filter((entry) => !sameCanvasTaskBinding(entry, binding)) } } : node), owner, history);
    }

    function assertOwned(item: LiveTask, signal: AbortSignal) {
        signal.throwIfAborted();
        session.signal.throwIfAborted();
        if (!ownsBinding(session.getSnapshot().nodes, projectId, item)) throw new ModelExecutionError("MODEL_TASK_CONFLICT");
    }

    function publish(item: LiveTask, signal: AbortSignal, patch: CanvasNodeMetadata, keep: boolean, kind?: ModelTask["action"]) {
        const { binding } = item;
        assertOwned(item, signal);
        if (live.current.get(binding.taskId) !== item) throw new ModelExecutionError("MODEL_TASK_CONFLICT");
        forget(item);
        if (!keep) (item.history ?? session.generationEntry(item.owner))?.local.delete(binding.taskId);
        setNodes((nodes) => settleMissingSourceTasks(nodes.map((node) => node.id === binding.nodeId ? updateRecoveredCanvasTask(node, binding, patch, keep) : node), binding.nodeId), item.owner, item.history);
        if (kind) emitPluginEvent("result.applied", { projectId, kind, nodeIds: [binding.nodeId], taskId: binding.taskId });
    }

    function publishFailure(item: LiveTask, signal: AbortSignal, error: unknown, keep: boolean) {
        publish(item, signal, { status: "error", errorDetails: error instanceof ModelExecutionError ? error.message : "暂时无法读取生成结果，请重新打开画布。",
            ...(error instanceof ModelExecutionError && error.code === "MODEL_RESULT_UNCERTAIN" && { imageResultUncertain: true }),
        }, keep);
        return false;
    }

    async function applyCompleted(item: LiveTask, snapshot: ModelTask, signal: AbortSignal) {
        assertOwned(item, signal);
        assertModelTaskTarget(snapshot, item.binding.taskId, targetOf(item.binding));
        let result: CanvasNodeMetadata;
        try {
            result = await resultMetadata(session, snapshot, signal);
            if (snapshot.action === "image") assertImageEditTaskSource(session.getSnapshot().nodes, { ...item.binding, nodeType: item.nodeType });
        } catch (error) { return publishFailure(item, signal, error, true); }
        publish(item, signal, { ...result, status: "success", errorDetails: undefined, ...(snapshot.action === "image" && { imageResultUncertain: undefined }) }, false, snapshot.action);
        return true;
    }

    function options(nodeId: string, sourceId: string, owner: AbortSignal, slotId?: string, slot?: AbortController): ModelRequestOptions {
        const signal = slot ? AbortSignal.any([owner, slot.signal]) : owner;
        if (!models.tasks) return { signal };
        const taskId = crypto.randomUUID();
        const binding = { taskId, projectId, nodeId, sourceId, slotId };
        const { nodes, revision } = session.getSnapshot();
        const item: LiveTask = { binding, signal, owner, slot, terminal: false, restoring: false, revision,
            nodeType: nodes.find((node) => node.id === nodeId)?.type ?? "", sourceType: nodes.find((node) => node.id === sourceId)?.type ?? "" };
        return {
            taskId, signal, target: targetOf(binding),
            beforeSubmit: async () => {
                signal.throwIfAborted();
                session.signal.throwIfAborted();
                const nodes = session.getSnapshot().nodes;
                const node = nodes.find((entry) => entry.id === nodeId);
                if (!node || node.type !== item.nodeType || nodes.find((entry) => entry.id === sourceId)?.type !== item.sourceType ||
                    !isCanvasTaskBinding(projectId, node, binding)) throw new ModelExecutionError("MODEL_TASK_CANCELLED");
                if (live.current.has(taskId)) throw new ModelExecutionError("MODEL_TASK_CONFLICT");
                live.current.set(taskId, item);
                let saved = false;
                const unsubscribe = useCanvasStore.getState().subscribeSaves((receipt) => {
                    if (receipt.projectId === projectId && receipt.status === "saved" && receipt.snapshot && hasBinding(receipt.snapshot.nodes, projectId, binding)) saved = true;
                });
                try {
                    setNodes((nodes) => nodes.map((node) => node.id === nodeId ? { ...node, metadata: { ...node.metadata,
                        tasks: [...node.metadata?.tasks?.filter((entry) => slotId !== undefined && entry.slotId !== undefined && entry.slotId !== slotId) ?? [], binding],
                    } } : node), owner);
                    await session.flush();
                } finally { unsubscribe(); }
                signal.throwIfAborted();
                session.signal.throwIfAborted();
                if (!saved || !ownsBinding(session.getSnapshot().nodes, projectId, item)) throw new ModelExecutionError("MODEL_TASK_CANCELLED");
            },
            onTaskSubmission: (receipt) => {
                item.submission = receipt;
                session.generationEntry(owner)?.local.set(taskId, { binding, sourceType: item.sourceType, receipt });
            },
            onTerminal: () => {
                item.terminal = true;
                session.generationEntry(owner)?.local.delete(taskId);
            },
        };
    }

    function finish(nodeId: string, signal: AbortSignal) {
        for (const item of live.current.values()) {
            if (item.binding.nodeId !== nodeId || (item.signal !== signal && item.owner !== signal)) continue;
            if (item.owner.reason?.message === "task-stop") continue;
            forget(item);
            if (!item.signal.aborted && !session.signal.aborted && item.terminal) removeBinding(item.binding, item.owner);
        }
    }

    function canApply(taskId: string, nodeId: string, signal: AbortSignal) {
        const item = live.current.get(taskId);
        return !!item && item.signal === signal && !signal.aborted && !session.signal.aborted && item.binding.nodeId === nodeId && ownsBinding(session.getSnapshot().nodes, projectId, item);
    }

    function applied(taskId: string, signal: AbortSignal) {
        const item = live.current.get(taskId);
        if (item?.signal === signal) {
            item.terminal = true;
            session.generationEntry(item.owner)?.local.delete(taskId);
        }
    }

    async function stop(nodeId: string, signal: AbortSignal) {
        const items = [...live.current.values()].filter((item) => item.binding.nodeId === nodeId && item.owner === signal && !item.signal.aborted);
        let changed = false;
        const results = await Promise.allSettled(items.map(async (item) => {
            const { binding } = item;
            const owner = new AbortController();
            const stopping = AbortSignal.any([session.signal, owner.signal]);
            const check = () => {
                if (!ownsBinding(session.getSnapshot().nodes, projectId, item)) owner.abort(new ModelExecutionError("MODEL_TASK_CONFLICT"));
            };
            const unsubscribe = session.subscribe(check);
            try {
                check();
                stopping.throwIfAborted();
                // stop 调用方在提交链返回前同步中止原 controller；已启动的提交仍需取得真实回执。
                await item.submission;
                stopping.throwIfAborted();
                if (item.restoring || item.submission) {
                    const snapshot = await models.tasks!.cancel(binding.taskId, targetOf(binding), stopping);
                    stopping.throwIfAborted();
                    if (!snapshot) throw new ModelExecutionError("MODEL_UNAVAILABLE");
                    assertModelTaskTarget(snapshot, binding.taskId, targetOf(binding));
                    if (snapshot.status === "running") throw new ModelExecutionError("MODEL_UNAVAILABLE");
                    if (snapshot.status !== "cancelled") {
                        if (snapshot.status === "completed") await applyCompleted(item, snapshot, stopping);
                        else publishFailure(item, stopping, new ModelExecutionError(snapshot.code!, snapshot.message), snapshot.status === "paused");
                        changed = true;
                        return false;
                    }
                }
                if (item.nodeType === CanvasNodeType.Image && binding.slotId !== undefined) {
                    publish(item, stopping, { status: "error", errorDetails: "请求已取消", imageResultUncertain: undefined }, false);
                    changed = true;
                    return false;
                }
                forget(item);
                (item.history ?? session.generationEntry(item.owner))?.local.delete(binding.taskId);
                removeBinding(binding, item.owner, item.history);
                changed = true;
                return true;
            } finally { unsubscribe(); forget(item); }
        }));
        if (changed) await session.flush();
        for (const result of results) if (result.status === "rejected") throw result.reason;
        return results.every((result) => result.status === "fulfilled" && result.value);
    }

    async function restore(node: CanvasNodeData, controller: AbortController, resume = false) {
        const { signal } = controller;
        const bindings = node.metadata?.tasks ?? [];
        signal.throwIfAborted();
        session.signal.throwIfAborted();
        const { nodes, revision } = session.getSnapshot();
        const claimed = new Set<string>();
        for (const binding of bindings) {
            const previous = live.current.get(binding.taskId);
            // 旧观察已取消但其读取可能还没返回；新视图可继续观察同一绑定。
            const replacing = previous?.signal.aborted && sameCanvasTaskBinding(previous.binding, binding);
            if (node.id !== binding.nodeId || !hasBinding(nodes, projectId, binding) || !nodes.some((item) => item.id === binding.sourceId) ||
                claimed.has(binding.taskId) || (previous && !replacing)) throw new ModelExecutionError("MODEL_TASK_CONFLICT");
            claimed.add(binding.taskId);
        }
        const results = await Promise.allSettled(bindings.map(async (binding) => {
            const slot = binding.slotId !== undefined ? new AbortController() : undefined;
            const signal = slot ? AbortSignal.any([controller.signal, slot.signal]) : controller.signal;
            const history = session.generationForTask(node, binding.taskId);
            const item: LiveTask = { binding, signal, owner: controller.signal, history, slot, terminal: false, restoring: true, revision,
                nodeType: node.type, sourceType: nodes.find((entry) => entry.id === binding.sourceId)!.type };
            const target = targetOf(binding);
            live.current.set(binding.taskId, item);
            try {
                let snapshot: ModelTask;
                try {
                    snapshot = await models.tasks!.wait(binding.taskId, {
                        signal, resume, target,
                        onText: (content, task) => {
                            assertOwned(item, signal);
                            assertModelTaskTarget(task, binding.taskId, target);
                            setNodes((items) => items.map((entry) => {
                                if (entry.id !== node.id) return entry;
                                const meta = entry.metadata!;
                                return { ...entry, metadata: { ...meta, ...(!binding.slotId || meta.primaryTextId === binding.slotId ? { content } : {}), texts: meta.texts?.map((text) => text.id === binding.slotId ? { ...text, content } : text) } };
                            }), controller.signal, history);
                        },
                        onTerminalFailure: (task) => {
                            assertOwned(item, signal);
                            assertModelTaskTarget(task, binding.taskId, target);
                            item.terminal = true;
                        },
                    });
                } catch (error) {
                    if (signal.aborted || session.signal.aborted) return false;
                    if (error instanceof ModelExecutionError && error.code === "MODEL_TASK_CONFLICT") throw error;
                    return publishFailure(item, signal, error, !item.terminal);
                }
                return await applyCompleted(item, snapshot, signal);
            } finally { if (controller.signal.reason?.message !== "task-stop") forget(item); }
        }));
        for (const result of results) if (result.status === "rejected") throw result.reason;
        return results.some((result) => result.status === "fulfilled" && result.value);
    }
    return { options, finish, restore, stop, canApply, applied, watchSubmittedBindings };
}
