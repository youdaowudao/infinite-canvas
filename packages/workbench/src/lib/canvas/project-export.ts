import { PluginError } from "@infinite-canvas/shared/plugins";
import { useCanvasStore } from "@workbench/stores/canvas/use-canvas-store";
import { exportCanvasNodes } from "./canvas-export";
import type { CanvasSession } from "./canvas-session";
import { bindHostActions } from "./host-actions";
import { readNodeResource } from "./node-registry";

export function registerCanvasProjectExport(session: CanvasSession) {
    return bindHostActions(session, {
        canvasExportNodes: async ({ nodeIds }, context) => {
            context.signal.throwIfAborted();
            const canvas = context.canvas!;
            const ids = new Set(nodeIds);
            const nodes = canvas.getSnapshot().nodes.filter((node) => ids.has(node.id));
            if (!ids.size || nodes.length !== ids.size) throw new PluginError("PLUGIN_NOT_FOUND");
            const targets = nodes.map((node) => {
                const resource = readNodeResource(node, "export", context.scope);
                if (resource && (resource.kind === "text" ? resource.text === undefined : !(resource.storageKey || resource.url))) throw new PluginError("PLUGIN_NOT_FOUND");
                return { node, resource };
            });
            const caller = AbortSignal.any([context.signal, canvas.signal, session.signal]);
            const sources = targets.flatMap(({ resource }) => resource ? [resource.signal] : []);
            try { await exportCanvasNodes(targets, AbortSignal.any([caller, ...sources])); }
            catch (error) {
                caller.throwIfAborted();
                if (sources.some((source) => source.aborted)) throw new PluginError("PLUGIN_INACTIVE", { cause: error });
                throw error;
            }
        },
    });
}

export function canvasExportSnapshot(session: CanvasSession) {
    const snapshot = session.getSnapshot();
    const project = useCanvasStore.getState().openProject(session.projectId);
    if (!project) throw new PluginError("PLUGIN_NOT_FOUND");
    return { ...project, nodes: snapshot.nodes, connections: snapshot.connections, viewport: snapshot.viewport };
}
