import { uploadMediaFile, type UploadedFile } from "@workbench/services/file-storage";
import { ModelExecutionError, modelErrorMessages, type ModelTask } from "@infinite-canvas/shared/model-http";
import { nanoid } from "nanoid";
import { z } from "zod";
import { applyOps, canvasDocumentOpSchema, type CanvasDocumentOp } from "@infinite-canvas/shared/canvas/ops/apply";
import type { CanvasGraph, CanvasTaskBinding, CanvasWebImageTask, CanvasWebVideoTask } from "@infinite-canvas/shared/canvas/schema/canvas";
import { PluginError } from "@infinite-canvas/shared/plugins";
import { readonlySnapshot } from "@infinite-canvas/plugin-sdk/readonly-snapshot";
import type { CanvasChangeSource, CanvasSelection, CanvasSnapshot, CanvasViewport, CanvasSessionEvents, CanvasTransactionOptions, CanvasSession as PublicCanvasSession } from "@infinite-canvas/plugin-sdk";
import type { CanvasProject, CanvasSaveReceipt, CanvasStore } from "@workbench/stores/canvas/use-canvas-store";
import { appendGenerationEdit, applyCanvasHistory, canvasHistoryEdit, type CanvasHistoryEdit } from "./canvas-history";
import { collectRemovedCanvasTaskSlots, invalidateChangedCanvasTasks, type RemovedCanvasTaskSlot } from "./node-generation-state";
import { cloneNodeForCopy } from "./node-copy";

export type CanvasSessionSnapshot = CanvasGraph & { projectId: string; revision: number; selection: { nodeIds: string[]; connectionId: string | null }; viewport: CanvasViewport; canUndo: boolean; canRedo: boolean };
export type CanvasGenerationHistory = {
    owner: AbortSignal;
    nodeId: string;
    slotId?: string;
    applied: boolean;
    local: Map<string, { binding: CanvasTaskBinding; sourceType: string; receipt: Promise<ModelTask> }>;
    video?: CanvasWebVideoTask;
    images?: Map<string | undefined, CanvasWebImageTask>;
};
type HistoryEntry = { edit: CanvasHistoryEdit; generation?: CanvasGenerationHistory };
type History = { past: HistoryEntry[]; future: HistoryEntry[] };
type TransactionOptions = CanvasTransactionOptions & { source: CanvasChangeSource; generation?: { owner: AbortSignal; nodeId: string; slotId?: string } };
type SessionOptions = { project: Pick<CanvasProject, "id" | "nodes" | "connections" | "viewport">; store: Pick<CanvasStore, "openProject" | "updateProject" | "flush" | "subscribeSaves">; signal?: AbortSignal; isCurrent?: () => boolean };
type TaskTargetChanges = { removedNodeIds?: readonly string[]; removedSlots?: readonly RemovedCanvasTaskSlot[] };
type SessionEvents = CanvasSessionEvents & { "task-targets.changed": TaskTargetChanges & { revision: number; nodes: CanvasGraph["nodes"] } };
const selectionSchema = z.object({ nodeIds: z.array(z.string()), connectionId: z.string().nullable() }).strict();
const viewportSchema = z.object({ x: z.number().finite(), y: z.number().finite(), k: z.number().finite().positive() }).strict();

/** 网页的实时图权威；存储只接收已提交快照，预览与图历史分开。 */
export class CanvasSession implements PublicCanvasSession {
    readonly projectId: string;
    readonly signal: AbortSignal;
    private id = nanoid();
    private controller = new AbortController();
    private document: CanvasGraph;
    private snapshot: CanvasSessionSnapshot;
    private history: History = { past: [], future: [] };
    private generationHistory = new WeakMap<AbortSignal, HistoryEntry>();
    private historyListeners = new Set<(operation: "undo" | "redo", restoredIds: readonly string[], generation?: CanvasGenerationHistory) => void>();
    private listeners = new Set<() => void>();
    private events = new Map<keyof SessionEvents, Set<(payload: never) => void | Promise<void>>>();
    private notifications: (() => void)[] = [];
    private notifying = false;
    private preview?: { graph: CanvasGraph };
    private viewportTimer?: ReturnType<typeof setTimeout>;
    private savedRevision = 0;
    private unsubscribeSaves: () => void;
    private closing?: Promise<void>;
    private removeAbort?: () => void;

    constructor(private options: SessionOptions) {
        this.projectId = options.project.id;
        this.signal = this.controller.signal;
        this.document = readonlySnapshot(applyOps({ nodes: [], connections: [] }, [{ type: "replace_graph", graph: { nodes: options.project.nodes, connections: options.project.connections } }])) as CanvasGraph;
        this.snapshot = readonlySnapshot({ ...this.document, projectId: this.projectId, revision: 0, selection: { nodeIds: [], connectionId: null }, viewport: viewportSchema.parse(options.project.viewport), canUndo: false, canRedo: false }) as CanvasSessionSnapshot;
        this.unsubscribeSaves = options.store.subscribeSaves((receipt) => this.saved(receipt));
        if (options.signal) {
            const close = () => { void this.close().catch((error) => console.error("画布退出保存失败", error)); };
            options.signal.addEventListener("abort", close, { once: true });
            this.removeAbort = () => options.signal!.removeEventListener("abort", close);
            if (options.signal.aborted) close();
        }
    }

    assertActive() {
        if (this.signal.aborted || this.options.isCurrent?.() === false || !this.options.store.openProject(this.projectId)) throw new PluginError("PLUGIN_PROJECT_CHANGED");
    }

    getSnapshot = () => { this.assertActive(); return this.snapshot; };

    async commitMediaResult(source: { input: Blob | string } | { external: UploadedFile }, signal: AbortSignal, apply: (file: UploadedFile) => boolean, options?: { onAccepted?: () => void }) {
        const file = "external" in source ? source.external : await uploadMediaFile(source.input, "file", signal);
        signal.throwIfAborted();
        const revision = this.snapshot.revision;
        // 结果已入图后，发布通知抛错也算受理。
        try { if (!apply(file)) throw new ModelExecutionError("MODEL_TASK_CONFLICT"); }
        finally { if (this.snapshot.revision !== revision) options?.onAccepted?.(); }
    }

    subscribe = (listener: () => void) => {
        this.assertActive();
        this.listeners.add(listener);
        return () => { this.listeners.delete(listener); };
    };

    on<K extends keyof SessionEvents>(event: K, handler: (payload: SessionEvents[K]) => void | Promise<void>) {
        this.assertActive();
        const listeners = this.events.get(event) ?? new Set();
        listeners.add(handler as (payload: never) => void | Promise<void>);
        this.events.set(event, listeners);
        return () => { listeners.delete(handler as (payload: never) => void | Promise<void>); };
    }

    private emit<K extends keyof SessionEvents>(event: K, payload: SessionEvents[K]) {
        const snapshot = readonlySnapshot(payload);
        for (const listener of this.events.get(event) ?? []) {
            if (this.signal.aborted) break;
            try { void Promise.resolve(listener(snapshot as never)).catch((error) => console.error("画布事件处理失败", error)); }
            catch (error) { console.error("画布事件处理失败", error); }
        }
    }

    private publish() {
        for (const listener of this.listeners) {
            if (this.signal.aborted) break;
            try { listener(); }
            catch (error) { console.error("画布订阅处理失败", error); }
        }
    }

    private announce(notification: () => void) {
        this.notifications.push(notification);
        if (this.notifying) return;
        this.notifying = true;
        try { while (this.notifications.length && !this.signal.aborted) this.notifications.shift()!(); }
        finally { this.notifying = false; }
    }

    private selected(graph: CanvasGraph, selection?: CanvasSelection) {
        const requested = selection ? selectionSchema.parse(selection) : this.snapshot.selection;
        const nodes = new Set(graph.nodes.map((node) => node.id));
        const connection = requested.connectionId === null || graph.connections.some((edge) => edge.id === requested.connectionId);
        if (selection && (requested.nodeIds.some((id) => !nodes.has(id)) || !connection)) throw new Error("NODE_NOT_FOUND");
        const nodeIds = [...new Set(requested.nodeIds)].filter((id) => nodes.has(id));
        const connectionId = connection ? requested.connectionId : null;
        return nodeIds.length === this.snapshot.selection.nodeIds.length && nodeIds.every((id, index) => id === this.snapshot.selection.nodeIds[index]) && connectionId === this.snapshot.selection.connectionId ? this.snapshot.selection : { nodeIds, connectionId };
    }

    private commit(graph: CanvasGraph, options: TransactionOptions, history = true, taskChanges?: TaskTargetChanges, generationOwner?: AbortSignal, generationHistory?: CanvasGenerationHistory, persist = true) {
        this.assertActive();
        const before = this.snapshot;
        const changed = graph.nodes !== this.document.nodes || graph.connections !== this.document.connections;
        const visualGraph = !changed && this.preview ? this.preview.graph : graph;
        const selection = this.selected(visualGraph, options.selection);
        const candidateViewport = options.viewport ? viewportSchema.parse(options.viewport) : before.viewport;
        const viewport = candidateViewport.x === before.viewport.x && candidateViewport.y === before.viewport.y && candidateViewport.k === before.viewport.k ? before.viewport : candidateViewport;
        if (!changed && selection === before.selection && viewport === before.viewport) return before;
        const source = readonlySnapshot({ ...options.source });
        let nextHistory = this.history;
        if (changed && history) {
            const entry: HistoryEntry = { edit: canvasHistoryEdit(this.document, graph) };
            if (options.generation) {
                entry.generation = { ...options.generation, applied: true, local: new Map() };
                this.generationHistory.set(entry.generation.owner, entry);
            }
            if (entry.generation || entry.edit.nodes.rows.size || entry.edit.nodes.order || entry.edit.connections.rows.size || entry.edit.connections.order) {
                nextHistory = { past: [...this.history.past.slice(-49), entry], future: [] };
            }
        } else if (changed && (generationOwner || generationHistory)) {
            const owner = generationHistory?.owner ?? generationOwner!;
            const entry = this.generationHistory.get(owner);
            if (entry?.generation?.owner === owner && (!generationHistory || entry.generation === generationHistory) &&
                this.history.past.includes(entry)) appendGenerationEdit(entry.edit, this.document, graph);
        }
        const document = readonlySnapshot(graph) as CanvasGraph;
        const snapshot = readonlySnapshot({ ...visualGraph, projectId: this.projectId, revision: before.revision + Number(changed), selection, viewport, canUndo: nextHistory.past.length > 0, canRedo: nextHistory.future.length > 0 }) as CanvasSessionSnapshot;
        if (changed) this.preview = undefined;
        this.document = document;
        this.history = nextHistory;
        this.snapshot = snapshot;
        if (changed && persist) this.options.store.updateProject(this.projectId, document, { sessionId: this.id, revision: snapshot.revision, source });
        if (viewport !== before.viewport) this.scheduleViewport();
        this.announce(() => {
            if (changed) this.emit("task-targets.changed", { nodes: document.nodes, revision: snapshot.revision, ...taskChanges });
            this.publish();
            const removedNodeIds = taskChanges?.removedNodeIds;
            if (changed) this.emit("document.committed", { projectId: this.projectId, revision: snapshot.revision, source, operation: "transact", ...(removedNodeIds && { removedNodeIds }) });
            if (selection !== before.selection) this.emit("selection.changed", { projectId: this.projectId, selection: snapshot.selection, source });
            if (viewport !== before.viewport) this.emit("viewport.changed", { projectId: this.projectId, viewport: snapshot.viewport, source });
        });
        return snapshot;
    }

    private prepare(ops: CanvasDocumentOp[]) {
        this.assertActive();
        const operations = z.array(canvasDocumentOpSchema).parse(ops);
        const graph = applyOps(this.document, operations);
        const removed = new Set<string>();
        for (const op of operations) {
            if (op.type === "delete_node") {
                for (const id of op.ids) removed.add(id);
            } else if (op.type === "replace_graph") {
                const nextIds = new Set(op.graph.nodes.map((node) => node.id));
                for (const node of this.document.nodes) if (!nextIds.has(node.id)) removed.add(node.id);
            }
        }
        const affectsBindings = removed.size || operations.some((op) => op.type === "add_node" || op.type === "replace_graph" || op.type === "update_node" &&
            (op.patch?.type !== undefined || [op.metadata, op.patch?.metadata].some((meta) => meta && ("images" in meta || "texts" in meta))));
        const removedSlots = affectsBindings ? collectRemovedCanvasTaskSlots(this.document.nodes, operations) : [];
        const nodes = affectsBindings ? invalidateChangedCanvasTasks(this.projectId, this.document.nodes, graph.nodes, removed, removedSlots) : graph.nodes;
        const taskChanges = { removedNodeIds: removed.size ? [...removed] : undefined, removedSlots: removedSlots.length ? removedSlots : undefined };
        return { graph: nodes === graph.nodes ? graph : { ...graph, nodes }, taskChanges };
    }

    /** 宿主手势和已自行接收素材的内置命令同步提交。 */
    transact(ops: CanvasDocumentOp[], options: TransactionOptions) {
        const { graph, taskChanges } = this.prepare(ops);
        return this.commit(graph, options, true, taskChanges);
    }

    async transactWithMedia(ops: CanvasDocumentOp[], options: TransactionOptions, assertCurrent: () => void) {
        assertCurrent();
        const { graph, taskChanges } = this.prepare(ops);
        return this.commit(graph, options, true, taskChanges);
    }

    /** 宿主媒体结果、排序等完整更新仍经过同一纯文档操作。 */
    updateDocument(updater: (graph: CanvasGraph) => CanvasGraph, options: TransactionOptions & { history?: boolean; generationOwner?: AbortSignal; generationHistory?: CanvasGenerationHistory; persist?: boolean }) {
        this.assertActive();
        const graph = applyOps(this.document, [{ type: "replace_graph", graph: updater(this.document) }]);
        return this.commit(graph, options, options.history !== false, undefined, options.generationOwner, options.generationHistory, options.persist);
    }

    /** 仅宿主手势可持有；被其他事务替换后不能提交旧草稿。 */
    beginPreview() {
        this.assertActive();
        if (this.preview) throw new PluginError("PLUGIN_OPERATION_FAILED");
        const preview = { graph: this.document };
        this.preview = preview;
        const active = () => { this.assertActive(); if (this.preview !== preview) throw new PluginError("PLUGIN_INACTIVE"); };
        return {
            update: (updater: (graph: CanvasGraph) => CanvasGraph) => {
                active();
                const graph = applyOps(preview.graph, [{ type: "replace_graph", graph: updater(preview.graph) }]);
                preview.graph = readonlySnapshot(graph) as CanvasGraph;
                this.snapshot = readonlySnapshot({ ...this.snapshot, ...preview.graph }) as CanvasSessionSnapshot;
                this.announce(() => this.publish());
            },
            commit: (source: CanvasChangeSource) => { active(); const result = this.commit(preview.graph, { source }); this.preview = undefined; return result; },
            cancel: () => {
                active();
                this.preview = undefined;
                this.snapshot = readonlySnapshot({ ...this.snapshot, ...this.document }) as CanvasSessionSnapshot;
                this.announce(() => this.publish());
            },
        };
    }

    getHistory() { return this.history; }

    onHistoryRestore(listener: (operation: "undo" | "redo", restoredIds: readonly string[], generation?: CanvasGenerationHistory) => void) {
        this.historyListeners.add(listener);
        return () => { this.historyListeners.delete(listener); };
    }

    generationEntry(owner: AbortSignal) {
        const entry = this.generationHistory.get(owner);
        return entry?.generation?.owner === owner && entry.generation.applied ? entry.generation : undefined;
    }

    generationForTask(node: CanvasGraph["nodes"][number], taskId?: string) {
        for (let index = this.history.past.length - 1; index >= 0; index--) {
            const generation = this.history.past[index].generation;
            if (generation?.nodeId !== node.id) continue;
            if (taskId && generation.local.has(taskId)) return generation;
            const video = node.metadata?.webVideoTask;
            if (video && generation.video?.id === video.id && generation.video.runId === video.runId) return generation;
        }
    }

    generationForImageTask(binding: Pick<CanvasWebImageTask, "nodeId" | "slotId" | "runId">) {
        for (let index = this.history.past.length - 1; index >= 0; index--) {
            const generation = this.history.past[index].generation;
            if (generation?.nodeId === binding.nodeId && generation.images?.get(binding.slotId)?.runId === binding.runId) return generation;
        }
    }

    adoptGeneration(generation: CanvasGenerationHistory, owner: AbortSignal) {
        const entry = this.generationHistory.get(generation.owner);
        if (!entry || !generation.applied) return false;
        generation.owner = owner;
        this.generationHistory.set(owner, entry);
        return true;
    }

    private restore(direction: "past" | "future", source: CanvasChangeSource) {
        this.assertActive();
        const entry = this.history[direction].at(-1);
        if (!entry) return this.snapshot;
        const undo = direction === "past";
        const operation = undo ? "undo" : "redo";
        const graph = applyCanvasHistory(this.document, entry.edit, undo, !!entry.generation);
        if (!undo && entry.generation) {
            const { nodeId, video, local, slotId, images: imageTasks } = entry.generation;
            const recoverable = new Set([...local.values()].map(({ binding }) => binding.slotId));
            for (const slot of imageTasks?.keys() ?? []) recoverable.add(slot);
            graph.nodes = graph.nodes.map((node) => {
                if (node.id !== nodeId) return node;
                const clean = cloneNodeForCopy(node);
                const restored = slotId === undefined ? clean : {
                    ...node, metadata: { ...node.metadata,
                        status: node.metadata?.tasks?.some((task) => task.slotId !== slotId) ? node.metadata.status : clean.metadata?.status,
                        tasks: node.metadata?.tasks?.filter((task) => task.slotId !== slotId),
                        webImageTasks: node.metadata?.webImageTasks?.filter((task) => task.slotId !== slotId),
                        images: node.metadata?.images?.map((slot) => slot.id === slotId ? clean.metadata?.images?.find((item) => item.id === slotId) ?? slot : slot),
                        texts: node.metadata?.texts?.map((slot) => slot.id === slotId ? clean.metadata?.texts?.find((item) => item.id === slotId) ?? slot : slot),
                    },
                };
                if (!video && (node.metadata?.webVideoSubmissionId || node.metadata?.webVideoSubmissionUncertain)) {
                    return { ...restored, metadata: { ...restored.metadata, status: "error", webVideoSubmissionUncertain: true, errorDetails: "视频提交结果未确认，请先核对原任务。" } };
                }
                const meta = restored.metadata;
                if (!meta || restored === node) return restored;
                const errorDetails = "该结果未完成，可重试。";
                const wasLoading = (slot: { id: string; status: string }) => slot.status === "loading" && (slotId === undefined || slot.id === slotId);
                const imageLoading = new Set(node.metadata?.images?.filter(wasLoading).map((slot) => slot.id));
                const textLoading = new Set(node.metadata?.texts?.filter(wasLoading).map((slot) => slot.id));
                const images = meta.images?.map((slot) => {
                    if (recoverable.has(slot.id) || slotId !== undefined && slot.id !== slotId) return slot;
                    const before = node.metadata?.images?.find(({ id }) => id === slot.id);
                    if (before?.imageSubmissionId || before?.imageResultUncertain) return { ...slot, status: "error" as const, imageResultUncertain: true, errorDetails: modelErrorMessages.MODEL_RESULT_UNCERTAIN };
                    return imageLoading.has(slot.id) && slot.status === "idle" ? { ...slot, status: "error" as const, errorDetails } : slot;
                });
                const texts = meta.texts?.map((slot) => textLoading.has(slot.id) && !recoverable.has(slot.id) && slot.status === "idle"
                    ? { ...slot, content: "", status: "error" as const, errorDetails } : slot);
                const primaryText = texts?.find((slot) => slot.id === meta.primaryTextId) ?? texts?.[0];
                const uncertain = slotId === undefined && !imageTasks?.has(undefined) && (node.metadata?.imageSubmissionId || node.metadata?.imageResultUncertain);
                const failedSlot = meta.status !== "loading" && !images?.some((slot) => slot.status === "success") && images?.find((slot) => slot.status === "error");
                return { ...restored, metadata: { ...meta, images, texts, ...(primaryText && { content: primaryText.content }),
                    ...(failedSlot && { status: "error", errorDetails: failedSlot.errorDetails }),
                    ...(uncertain && { imageResultUncertain: true, status: "error", errorDetails: modelErrorMessages.MODEL_RESULT_UNCERTAIN }),
                } };
            });
        }
        const target = readonlySnapshot(applyOps(this.document, [{ type: "replace_graph", graph }])) as CanvasGraph;
        const next = undo ? { past: this.history.past.slice(0, -1), future: [...this.history.future, entry] } : { past: [...this.history.past.slice(-49), entry], future: this.history.future.slice(0, -1) };
        const ids = new Set(target.nodes.map((node) => node.id));
        const beforeIds = new Set(this.document.nodes.map((node) => node.id));
        const removed = this.document.nodes.filter((node) => !ids.has(node.id)).map((node) => node.id);
        const restored = target.nodes.filter((node) => !beforeIds.has(node.id)).map((node) => node.id);
        const before = this.snapshot;
        if (entry.generation) entry.generation.applied = !undo;
        this.preview = undefined;
        this.document = target;
        this.history = next;
        this.snapshot = readonlySnapshot({ ...before, ...target, revision: before.revision + 1, selection: { nodeIds: [], connectionId: null }, canUndo: next.past.length > 0, canRedo: next.future.length > 0 }) as CanvasSessionSnapshot;
        const snapshot = this.snapshot;
        const origin = readonlySnapshot({ ...source });
        this.options.store.updateProject(this.projectId, target, { sessionId: this.id, revision: this.snapshot.revision, source: origin });
        this.announce(() => {
            this.emit("task-targets.changed", { nodes: target.nodes, revision: snapshot.revision, removedNodeIds: removed });
            this.publish();
            this.emit("document.committed", { projectId: this.projectId, revision: snapshot.revision, source: origin, operation, ...(removed.length && { removedNodeIds: removed }) });
            for (const listener of this.historyListeners) {
                try { listener(operation, restored, entry.generation); }
                catch (error) { console.error("画布历史事件处理失败", error); }
            }
            if (before.selection.nodeIds.length || before.selection.connectionId !== null) this.emit("selection.changed", { projectId: this.projectId, selection: snapshot.selection, source: origin });
        });
        return snapshot;
    }

    undo(source: CanvasChangeSource) { return this.restore("past", source); }
    redo(source: CanvasChangeSource) { return this.restore("future", source); }
    setSelection(selection: CanvasSelection, source: CanvasChangeSource) { this.commit(this.document, { source, selection }); }
    setViewport(viewport: CanvasViewport, source: CanvasChangeSource) { this.commit(this.document, { source, viewport }); }

    private scheduleViewport() {
        clearTimeout(this.viewportTimer);
        this.viewportTimer = setTimeout(() => { this.persistViewport(); }, 500);
    }

    private persistViewport() {
        if (this.viewportTimer === undefined) return;
        clearTimeout(this.viewportTimer);
        this.viewportTimer = undefined;
        if (this.signal.aborted || this.options.isCurrent?.() === false) return;
        this.options.store.updateProject(this.projectId, { viewport: this.snapshot.viewport });
    }

    private saved(receipt: CanvasSaveReceipt) {
        if (receipt.projectId !== this.projectId) return;
        if (this.signal.aborted) return;
        if (receipt.commit?.sessionId !== this.id) return;
        const { revision, source } = receipt.commit;
        if (receipt.status === "failed") this.announce(() => this.emit("document.saveFailed", { projectId: this.projectId, revision, source, code: receipt.code }));
        else if (revision > this.savedRevision) {
            this.savedRevision = revision;
            this.announce(() => this.emit("document.saved", { projectId: this.projectId, revision, source }));
        }
    }

    async flush() {
        this.assertActive();
        this.persistViewport();
        await this.options.store.flush(this.projectId);
        this.assertActive();
    }

    close() {
        if (this.closing) return this.closing;
        this.persistViewport();
        this.controller.abort(new PluginError("PLUGIN_PROJECT_CHANGED"));
        this.preview = undefined;
        this.removeAbort?.();
        this.listeners.clear();
        this.events.clear();
        this.historyListeners.clear();
        this.notifications = [];
        return this.closing = this.options.store.flush(this.projectId).then(() => { this.unsubscribeSaves(); }).catch((error) => { this.closing = undefined; throw error; });
    }
}
