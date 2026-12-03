import React, { useEffect, useRef, useState } from "react";
import type { Root } from "react-dom/client";
import { toast } from "sonner";
import "@infinite-canvas/workbench/styles/app.css";
import { RouterProvider } from "react-router-dom";

import { AppProviders } from "@infinite-canvas/workbench/components/layout/app-providers";
import { initAnalytics } from "@/lib/analytics";
import { LocalStorageNotice } from "@/components/layout/local-storage-notice";
import { createWebRouter } from "./router";
import { NavigationContext } from "@infinite-canvas/workbench/constant/navigation-tools";
import { registerBundledPlugin } from "@workbench/lib/plugins/manager";
import { useCanvasStore } from "@workbench/stores/canvas/use-canvas-store";
import { useCreateSessionStore } from "@workbench/stores/use-create-session-store";
import themesMeta from "canvas-plugin-themes/plugin.json";
import { name, version } from "canvas-plugin-themes/package.json";
import { navigationTools } from "./navigation";

registerBundledPlugin({
    name, version, description: themesMeta.description,
    infiniteCanvas: { id: "themes", name: themesMeta.name, client: "dist/client.js" },
}, async () => (await import("canvas-plugin-themes/src/plugin")).default);

function WebApp({ router, pageMounted, startConnection, onWorkspaceReady }: {
    router: ReturnType<typeof createWebRouter>; pageMounted: Promise<void>; startConnection: () => void; onWorkspaceReady: (error?: string) => void;
}) {
    const [pageReady, setPageReady] = useState(false);
    const reported = useRef(false);
    const projectsReady = useCanvasStore((state) => state.hydrated);
    const sessionsReady = useCreateSessionStore((state) => state.hydrated);
    // 仅需要当前页面的侧栏数据，不为没有侧栏的画布详情或窄屏额外读取历史。
    const needsSessions = window.matchMedia("(min-width: 64rem)").matches && !/^\/canvas\/[^/]+/.test(location.pathname);
    const projectsError = useCanvasStore((state) => state.loadError);
    const sessionsError = useCreateSessionStore((state) => state.loadError);
    useEffect(() => { void pageMounted.then(() => setPageReady(true)); }, [pageMounted]);
    useEffect(() => { if (needsSessions && !useCreateSessionStore.getState().hydrated) void useCreateSessionStore.getState().load(); }, [needsSessions]);
    useEffect(startConnection, [startConnection]);
    useEffect(() => {
        if (reported.current) return;
        if (projectsError || (needsSessions && sessionsError)) {
            reported.current = true;
            onWorkspaceReady(projectsError || sessionsError);
        } else if (pageReady && projectsReady && (!needsSessions || sessionsReady)) {
            reported.current = true;
            onWorkspaceReady();
        }
    }, [pageReady, projectsReady, needsSessions, sessionsReady, projectsError, sessionsError, onWorkspaceReady]);
    return <NavigationContext.Provider value={navigationTools}>
        <AppProviders><RouterProvider router={router} /><LocalStorageNotice /></AppProviders>
    </NavigationContext.Provider>;
}

export function mountWeb(root: Root, incompleteMigration: boolean, startConnection: () => void, onWorkspaceReady: (error?: string) => void) {
    initAnalytics();
    document.body.style.fontFamily = '"SF Pro Display","SF Pro Text","PingFang SC","Microsoft YaHei","Helvetica Neue",sans-serif';
    let started = false;
    const connect = () => { if (!started) { started = true; startConnection(); } };
    let markPageMounted!: () => void;
    const pageMounted = new Promise<void>((resolve) => { markPageMounted = resolve; });
    const router = createWebRouter(markPageMounted, onWorkspaceReady);
    root.render(<React.StrictMode><WebApp router={router} pageMounted={pageMounted} startConnection={connect} onWorkspaceReady={onWorkspaceReady} /></React.StrictMode>);
    if (incompleteMigration) toast.warning("已升级可读取的旧版内容，部分记录或媒体无法完整恢复。旧版数据仍保留。");
}
