import { useLayoutEffect } from "react";
import { Download } from "lucide-react";
import { menus } from "@infinite-canvas/plugin-sdk/builtin";
import type { CanvasSession } from "@workbench/lib/canvas/canvas-session";
import { canvasExportSnapshot, registerCanvasProjectExport } from "@workbench/lib/canvas/project-export";
import { useProjectExport } from "@workbench/hooks/use-project-export";
import { builtinPlugin } from "@workbench/lib/plugins/registry";

function registerCanvasProjectExportView(session: CanvasSession, exportProjects: ReturnType<typeof useProjectExport>["exportProjects"]) {
    const releaseCommand = registerCanvasProjectExport(session);
    const releaseMenu = builtinPlugin.extensions.contribute(menus, {
        id: "builtin:canvas-project-export",
        value: {
            id: "builtin:canvas-project-export",
            locations: ["canvas.projectMenu"],
            transform: ({ ctx, canvas, target, items }) => {
                if (target.location !== "canvas.projectMenu" || session.signal.aborted || canvas.projectId !== session.projectId) return items;
                const next = [...items];
                const index = next.findIndex((item) => item.id === "builtin:history:separator");
                next.splice(index < 0 ? next.length : index, 0, {
                    id: "builtin:export", type: "action", title: "导出当前画布", icon: <Download />,
                    run: () => {
                        ctx.signal.throwIfAborted();
                        canvas.signal.throwIfAborted();
                        const project = canvasExportSnapshot(session);
                        exportProjects([project], project.title || "无限画布", session.signal);
                    },
                });
                return next;
            },
        },
    });
    return () => { releaseMenu(); releaseCommand(); };
}

export function useCanvasProjectExport(session: CanvasSession) {
    const { exportProjects, dialog } = useProjectExport();
    useLayoutEffect(() => registerCanvasProjectExportView(session, exportProjects), [session, exportProjects]);
    return dialog;
}
