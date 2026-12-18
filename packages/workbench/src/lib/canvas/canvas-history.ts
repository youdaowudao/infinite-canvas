import { PluginError } from "@infinite-canvas/shared/plugins";
import type { CanvasConnection, CanvasGraph, CanvasNodeData, CanvasNodeMetadata } from "@infinite-canvas/shared/canvas/schema/canvas";

type Row = { id: string };
type Change<T> = { before?: T; after?: T };
type Changes<T> = { rows: Map<string, Change<T>>; order?: { before: string[]; after: string[] } };
type Fields = Record<string, unknown>;
type Slot = Row & Fields;

export type CanvasHistoryEdit = { nodes: Changes<CanvasNodeData>; connections: Changes<CanvasConnection> };

function equal(a: unknown, b: unknown): boolean {
    if (Object.is(a, b)) return true;
    if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
    if (Array.isArray(a) || Array.isArray(b)) {
        return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((item, index) => equal(item, b[index]));
    }
    const left = a as Fields, right = b as Fields;
    return Object.keys(left).every((key) => equal(left[key], Object.hasOwn(right, key) ? right[key] : undefined)) &&
        Object.keys(right).every((key) => Object.hasOwn(left, key) || right[key] === undefined);
}

function changes<T extends Row>(before: T[], after: T[]): Changes<T> {
    const previous = new Map(before.map((row) => [row.id, row]));
    const rows = new Map<string, Change<T>>();
    for (const row of after) {
        const old = previous.get(row.id);
        if (old !== row && !equal(old, row)) rows.set(row.id, { before: old, after: row });
        previous.delete(row.id);
    }
    for (const [id, row] of previous) rows.set(id, { before: row });
    const from = before.map((row) => row.id), to = after.map((row) => row.id);
    return { rows, order: equal(from, to) ? undefined : { before: from, after: to } };
}

function checkValue(current: unknown, before: unknown, after: unknown, strict: boolean) {
    if (strict && !equal(current, before) && !equal(current, after)) throw new PluginError("PLUGIN_CONFLICT");
}

function applyRows<T extends Row>(items: T[], change: Changes<T>, undo: boolean, strict: boolean, update: (before: T, after: T, current: T, strict: boolean) => T) {
    if (!change.rows.size && !change.order) return items;
    const rows = new Map(items.map((item) => [item.id, item]));
    for (const [id, row] of change.rows) {
        const [before, after] = undo ? [row.after, row.before] : [row.before, row.after];
        const current = rows.get(id);
        if (before && after && current) {
            rows.set(id, update(before, after, current, strict));
        } else {
            if ((before && after && !current) || (after && !before && current && !equal(current, after))) throw new PluginError("PLUGIN_CONFLICT");
            if (after) rows.set(id, after);
            else rows.delete(id);
        }
    }
    if (!change.order) return [...rows.values()];
    const order = undo ? change.order.before : change.order.after;
    const ordered: T[] = [];
    for (const id of order) {
        const row = rows.get(id);
        if (row) ordered.push(row);
        rows.delete(id);
    }
    return ordered.concat([...rows.values()]);
}

function fieldChanges(before: Fields, after: Fields) {
    return [...new Set([...Object.keys(before), ...Object.keys(after)])].filter((key) => !equal(own(before, key), own(after, key)));
}

function own(fields: Fields, key: string) {
    return Object.hasOwn(fields, key) ? fields[key] : undefined;
}

function patchFields<T extends Fields>(before: T, after: T, current: T, strict: boolean) {
    const fields = fieldChanges(before, after);
    for (const key of fields) checkValue(own(current, key), own(before, key), own(after, key), strict);
    return fields.length ? { ...current, ...Object.fromEntries(fields.map((key) => [key, own(after, key)])) } : current;
}

function patchMetadata(before: CanvasNodeMetadata = {}, after: CanvasNodeMetadata = {}, current: CanvasNodeMetadata = {}, strict: boolean) {
    let next = current;
    for (const key of fieldChanges(before, after)) {
        const from = own(before, key), to = own(after, key), value = own(current, key);
        if (key === "tasks") {
            const taskRows = (items: unknown) => ((items ?? []) as Array<Fields & { taskId: string }>).map((item) => ({ ...item, id: item.taskId }));
            const updated = applyRows(taskRows(value), changes(taskRows(from), taskRows(to)), false, strict, patchFields);
            next = { ...next, tasks: (updated.length ? updated.map(({ id: _, ...task }) => task) : undefined) as CanvasNodeMetadata["tasks"] };
        } else if (key === "webImageTasks") {
            const taskRows = (items: unknown) => ((items ?? []) as NonNullable<CanvasNodeMetadata["webImageTasks"]>).map((task) => ({ id: task.runId, task }));
            const updated = applyRows(taskRows(value), changes(taskRows(from), taskRows(to)), false, strict, patchFields);
            next = { ...next, webImageTasks: updated.length ? updated.map(({ task }) => task) : undefined };
        } else if ((key === "images" || key === "texts") && Array.isArray(from) && Array.isArray(to) && Array.isArray(value)) {
            const slots = changes(from as Slot[], to as Slot[]);
            next = { ...next, [key]: applyRows(value as Slot[], slots, false, strict, patchFields) };
        } else {
            checkValue(value, from, to, strict);
            next = { ...next, [key]: to };
        }
    }
    return next;
}

function patchNode(before: CanvasNodeData, after: CanvasNodeData, current: CanvasNodeData, strict: boolean): CanvasNodeData {
    const { position: from, metadata: oldData, ...oldFields } = before;
    const { position: to, metadata: newData, ...newFields } = after;
    const dx = to.x - from.x, dy = to.y - from.y;
    return {
        ...current, ...patchFields(oldFields, newFields, current, strict),
        position: dx || dy ? { x: current.position.x + dx, y: current.position.y + dy } : current.position,
        metadata: equal(oldData, newData) ? current.metadata : patchMetadata(oldData, newData, current.metadata, strict),
    };
}

export function canvasHistoryEdit(before: CanvasGraph, after: CanvasGraph): CanvasHistoryEdit {
    return { nodes: changes(before.nodes, after.nodes), connections: changes(before.connections, after.connections) };
}

export function applyCanvasHistory(current: CanvasGraph, edit: CanvasHistoryEdit, undo: boolean, generation = false): CanvasGraph {
    return {
        nodes: applyRows(current.nodes, edit.nodes, undo, !generation, patchNode),
        connections: applyRows(current.connections, edit.connections, undo, true, patchFields),
    };
}

/** 只收录生成实际写入的值，尤其是自动居中产生的位移。 */
export function appendGenerationEdit(edit: CanvasHistoryEdit, before: CanvasGraph, after: CanvasGraph) {
    for (const [id, change] of changes(before.nodes, after.nodes).rows) {
        if (!change.before || !change.after) continue;
        const original = edit.nodes.rows.get(id);
        if (!original) edit.nodes.rows.set(id, change);
        else if (original.after) original.after = patchNode(change.before, change.after, original.after, false);
    }
}
