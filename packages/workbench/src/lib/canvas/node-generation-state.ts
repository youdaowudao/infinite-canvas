import type { CanvasDocumentOp } from "@infinite-canvas/shared/canvas/ops/apply";
import type { CanvasSnapshot, ReadonlyCanvasNode } from "@infinite-canvas/plugin-sdk";
import { CanvasNodeType, isCanvasTaskBinding, isWebImageTaskOwner, isWebVideoTaskOwner, sameCanvasVideoRun, type CanvasNodeData, type CanvasNodeMetadata, type CanvasTaskBinding, type CanvasWebVideoTask } from "@infinite-canvas/shared/canvas/schema/canvas";
import { ModelExecutionError } from "@infinite-canvas/shared/model-http";
import { fitNodeSize } from "./canvas-node-size";

export type CanvasGenerationRequest = {
    targetNodeId: string;
    originNodeId: string;
    runningNodeId: string;
    controller: AbortController;
    targetInvalidated?: boolean;
    batchSlots?: Map<string, AbortController>;
    mediaTarget?: { revision: number; type: string; originType?: string; slotId?: string };
    observesLocalBindings?: boolean;
    observesWebImages?: boolean;
    webImageSources?: Map<string | undefined, { sourceId: string; controller: AbortController }>;
    webVideoSubmissionId?: string;
    webVideoTask?: CanvasWebVideoTask;
    webImageOperations?: Map<string, Promise<boolean>>;
    release: () => void;
};

/** 有原任务时只能恢复；缺少恢复上下文不能改投一次新生成。 */
export function resolveNodeRetryTarget(projectId: string, node: ReadonlyCanvasNode, slotId: string | undefined, canRestoreTasks: boolean) {
    const webTask = node.metadata?.webVideoTask;
    if (webTask) {
        if (!isWebVideoTaskOwner(projectId, node, webTask)) throw new ModelExecutionError("MODEL_TASK_CONFLICT");
        if (canRestoreTasks) throw new ModelExecutionError("MODEL_CONFIG_MISSING");
        return { kind: "video" as const };
    }
    const bindings = node.metadata?.tasks?.filter((binding) => slotId === undefined || binding.slotId === slotId || (node.type === CanvasNodeType.Image && binding.slotId === undefined));
    if (bindings?.length) {
        if (bindings.some((binding) => !isCanvasTaskBinding(projectId, node, binding))) throw new ModelExecutionError("MODEL_TASK_CONFLICT");
        if (!canRestoreTasks) throw new ModelExecutionError("MODEL_CONFIG_MISSING");
        return { kind: "tasks" as const, bindings };
    }
    return { kind: "generate" as const };
}

/** 同批次目标共用控制器；更换目标请求只撤销对应的上一代。 */
export function startNodeGenerationRequest(requests: Map<string, CanvasGenerationRequest>, sessionSignal: AbortSignal, targetNodeId: string, originNodeId: string, runningId = originNodeId, controller = new AbortController(), parentSignal?: AbortSignal) {
    sessionSignal.throwIfAborted();
    parentSignal?.throwIfAborted();
    controller.signal.throwIfAborted();
    const previous = requests.get(targetNodeId);
    if (previous?.controller === controller) return controller;
    const signal = parentSignal ? AbortSignal.any([sessionSignal, parentSignal]) : sessionSignal;
    const cancel = () => controller.abort(signal.reason);
    signal.addEventListener("abort", cancel, { once: true, signal: controller.signal });
    previous?.release();
    previous?.controller.abort();
    requests.set(targetNodeId, { targetNodeId, originNodeId, runningNodeId: runningId, controller, release: () => signal.removeEventListener("abort", cancel) });
    return controller;
}

/** 先捕获同一控制器上的全部任务，收到停止回执后只更新仍属于本次操作的节点。 */
export async function stopNodeGenerationRequests(runningId: string, requests: Map<string, CanvasGenerationRequest>, stop: (nodeId: string, signal: AbortSignal) => Promise<boolean>, update: (confirmed: Set<string>, finished: Set<string>) => void, original?: ReadonlySet<AbortController>) {
    const active = [...requests.values()];
    const controllers = original ?? new Set(active.filter((item) => [item.runningNodeId, item.targetNodeId, item.originNodeId].includes(runningId)).map((item) => item.controller));
    const targets = active.filter((item) => controllers.has(item.controller));
    const receipts = targets.map((item) => stop(item.targetNodeId, item.controller.signal));
    for (const controller of controllers) controller.abort(new DOMException("task-stop", "AbortError"));
    const results = await Promise.allSettled(receipts);
    const confirmed = new Set<string>();
    const finished = new Set<string>();
    const retained = new Set<string>();
    for (const [index, item] of targets.entries()) {
        const result = results[index];
        const current = requests.get(item.targetNodeId) === item;
        const ids = current && result.status === "fulfilled" && result.value ? confirmed : retained;
        ids.add(item.targetNodeId);
        ids.add(item.originNodeId);
        if (current) {
            finished.add(item.runningNodeId);
            item.release();
            requests.delete(item.targetNodeId);
        }
    }
    for (const item of requests.values()) {
        finished.delete(item.runningNodeId);
        retained.add(item.targetNodeId);
        retained.add(item.originNodeId);
    }
    for (const id of retained) confirmed.delete(id);
    if (confirmed.size || finished.size) update(confirmed, finished);
    const failure = results.find((result) => result.status === "rejected");
    if (failure?.status === "rejected") throw failure.reason;
}

/** 手工改稿只结束本地观察；保留其他批次任务，不发出远端停止意图。 */
export function setTextNodeContent(node: ReadonlyCanvasNode, content: string, transact: (ops: CanvasDocumentOp[]) => CanvasSnapshot, requests: Map<string, CanvasGenerationRequest>) {
    requests.get(node.id)?.controller.abort();
    const primaryTextId = node.metadata?.primaryTextId ?? node.metadata?.texts?.[0]?.id;
    const status = content ? "success" : "idle";
    return transact([{ type: "update_node", id: node.id, metadata: {
        content, primaryTextId, status, errorDetails: undefined,
        tasks: node.metadata?.tasks?.filter((binding) => binding.slotId && binding.slotId !== primaryTextId),
        texts: node.metadata?.texts?.map((text) => text.id === primaryTextId ? { ...text, content, status, errorDetails: undefined } : { ...text }),
    } }]);
}

export function sameCanvasTaskBinding(a: CanvasTaskBinding, b: CanvasTaskBinding) {
    return a.taskId === b.taskId && a.projectId === b.projectId && a.nodeId === b.nodeId && a.slotId === b.slotId && a.sourceId === b.sourceId;
}

export function updateRecoveredCanvasTask(node: CanvasNodeData, binding: CanvasTaskBinding, patch: CanvasNodeMetadata, keep: boolean) {
    const meta = node.metadata!;
    const tasks = keep ? meta.tasks : meta.tasks?.filter((item) => !sameCanvasTaskBinding(item, binding));
    const images = meta.images?.map((item) => item.id === binding.slotId ? { ...item, ...patch, content: patch.content ?? item.content } : item);
    const texts = meta.texts?.map((item) => item.id === binding.slotId ? { ...item, ...patch, content: patch.content ?? item.content } : item);
    const slots = images ?? texts ?? [];
    const primaryId = images ? meta.primaryImageId : meta.primaryTextId;
    const selected = slots.find((item) => item.id === primaryId);
    const primary = selected && selected.status !== "error" ? selected : slots.find((item) => item.status === "success");
    const success = patch.status === "success" || slots.some((item) => item.status === "success");
    const running = images ? images.some((slot) => slot.status === "loading") : tasks?.length && !keep;
    const status = running ? "loading" : success ? "success" : "error";
    const metadata: CanvasNodeMetadata = { ...meta, ...(!binding.slotId ? patch : {}), images, texts, tasks, status, errorDetails: status === "error" ? patch.errorDetails : undefined };
    if (binding.slotId && primary) {
        metadata.content = primary.content;
        const image = images?.find((item) => item.id === primary.id);
        if (image) {
            metadata.primaryImageId = image.id;
            metadata.storageKey = image.storageKey;
            metadata.naturalWidth = image.naturalWidth;
            metadata.naturalHeight = image.naturalHeight;
            metadata.bytes = image.bytes;
            metadata.mimeType = image.mimeType;
        } else if (texts) metadata.primaryTextId = primary.id;
    }
    if (patch.status === "success" && (!binding.slotId || primary?.id === binding.slotId) && patch.naturalWidth && patch.naturalHeight && !meta.freeResize && (node.type === CanvasNodeType.Image || node.type === CanvasNodeType.Video)) {
        const size = fitNodeSize(patch.naturalWidth, patch.naturalHeight, node.width, node.height);
        return { ...node, ...size, position: { x: node.position.x + (node.width - size.width) / 2, y: node.position.y + (node.height - size.height) / 2 }, metadata };
    }
    return { ...node, metadata };
}

const replacedTaskMessage = "生成来源或目标已变更，请重新生成。";

export function invalidatedCanvasTask(node: CanvasNodeData, binding: CanvasTaskBinding) {
    return updateRecoveredCanvasTask(node, binding, { status: "error", errorDetails: replacedTaskMessage }, false);
}

export type RemovedCanvasTaskSlot = { nodeId: string; slotId: string };

export function collectRemovedCanvasTaskSlots(nodes: CanvasNodeData[], ops: CanvasDocumentOp[]) {
    const slots = new Map(nodes.filter(({ metadata }) => metadata?.images?.length || metadata?.texts?.length)
        .map(({ id, metadata }) => [id, { images: metadata?.images, texts: metadata?.texts }]));
    const removed: RemovedCanvasTaskSlot[] = [];
    const record = (nodeId: string, metadata?: CanvasNodeMetadata) => {
        const prior = slots.get(nodeId);
        if (!prior) return;
        const retained = new Set([...(metadata?.images ?? []), ...(metadata?.texts ?? [])].map(({ id }) => id));
        for (const { id } of [...(prior.images ?? []), ...(prior.texts ?? [])]) {
            if (!retained.has(id)) removed.push({ nodeId, slotId: id });
        }
        slots.set(nodeId, { images: metadata?.images, texts: metadata?.texts });
    };
    for (const op of ops) {
        if (op.type === "replace_graph") {
            for (const node of op.graph.nodes) record(node.id, node.metadata);
        } else if (op.type === "update_node" && slots.has(op.id)) {
            record(op.id, { ...slots.get(op.id), ...op.patch?.metadata, ...op.metadata });
        }
    }
    return removed;
}

export function wasCanvasTaskSlotRemoved(slots: readonly RemovedCanvasTaskSlot[] | undefined, nodeId: string, slotId: string | undefined) {
    return slotId !== undefined && !!slots?.some((removed) => removed.nodeId === nodeId && removed.slotId === slotId);
}

/** 在保存节点替换和槽位移除时一并清理闲置绑定，普通删除由撤销恢复原节点。 */
export function invalidateChangedCanvasTasks(projectId: string, previous: CanvasNodeData[], nodes: CanvasNodeData[], removed: ReadonlySet<string>, removedSlots: readonly RemovedCanvasTaskSlot[]) {
    const before = new Map(previous.map((node) => [node.id, node]));
    const replaced = new Set<string>();
    const added = new Set<string>();
    for (const node of nodes) {
        const old = before.get(node.id);
        if (removed.has(node.id) || old && old.type !== node.type) replaced.add(node.id);
        else if (!old) added.add(node.id);
    }
    const updatedNodes = nodes.map((node) => {
        const meta = node.metadata;
        if (!meta?.tasks?.length && !meta?.webVideoTask && !meta?.webImageTasks?.length) return node;
        const oldMeta = before.get(node.id)?.metadata;
        const targetReplaced = replaced.has(node.id);
        const slotRemoved = (binding: CanvasTaskBinding) => wasCanvasTaskSlotRemoved(removedSlots, node.id, binding.slotId);
        const expired = targetReplaced ? [] : meta.tasks?.filter((binding) => !slotRemoved(binding) && (replaced.has(binding.sourceId) ||
            added.has(binding.sourceId) && oldMeta?.tasks?.some((old) => sameCanvasTaskBinding(old, binding)))) ?? [];
        let updated = expired.reduce(invalidatedCanvasTask, node);
        const tasks = updated.metadata?.tasks;
        const remaining = tasks?.filter((binding) => !targetReplaced && !slotRemoved(binding) && isCanvasTaskBinding(projectId, updated, binding));
        if (remaining?.length !== tasks?.length) updated = { ...updated, metadata: { ...updated.metadata, tasks: remaining } };
        const imageTasks = meta.webImageTasks?.filter((binding) => !targetReplaced &&
            !wasCanvasTaskSlotRemoved(removedSlots, node.id, binding.slotId) && isWebImageTaskOwner(projectId, updated, binding));
        if (imageTasks?.length !== meta.webImageTasks?.length) updated = { ...updated, metadata: { ...updated.metadata, webImageTasks: imageTasks } };
        const video = meta.webVideoTask;
        if (!video) return updated;
        const sourceReadded = added.has(video.sourceId) && oldMeta?.webVideoTask && sameCanvasVideoRun(oldMeta.webVideoTask, video);
        if (!targetReplaced && !replaced.has(video.sourceId) && !sourceReadded) return updated;
        const failure = targetReplaced ? {} : { status: meta.storageKey || meta.content ? "success" as const : "error" as const, errorDetails: replacedTaskMessage };
        return { ...updated, metadata: { ...updated.metadata, webVideoTask: undefined, ...failure } };
    });
    return updatedNodes.every((node, index) => node === nodes[index]) ? nodes : updatedNodes;
}
