import React, { useEffect } from "react";
import { createRoot } from "react-dom/client";
import { toast } from "sonner";
import "@infinite-canvas/workbench/styles/app.css";
import { RouterProvider } from "react-router-dom";

import { AppProviders } from "@infinite-canvas/workbench/components/layout/app-providers";

import { initAnalytics } from "@/lib/analytics";
import { LocalStorageNotice } from "@/components/layout/local-storage-notice";
import { router } from "./router";

import { NavigationContext } from "@infinite-canvas/workbench/constant/navigation-tools";
import { registerBundledPlugin } from "@workbench/lib/plugins/manager";
import themesMeta from "canvas-plugin-themes/plugin.json";
import { name, version } from "canvas-plugin-themes/package.json";
import { navigationTools } from "./navigation";

registerBundledPlugin({
    name, version, description: themesMeta.description,
    infiniteCanvas: { id: "themes", name: themesMeta.name, client: "dist/client.js" },
}, async () => (await import("canvas-plugin-themes/src/plugin")).default);

function WebApp({ startConnection }: { startConnection: () => void }) {
    useEffect(() => {
        if (window.parent !== window || window.opener) {
            toast.info("正在连接主站…", { position: "top-right", id: "usegoodai-startup" });
        }
        startConnection();
    }, [startConnection]);
    return <NavigationContext.Provider value={navigationTools}>
        <AppProviders>
            <RouterProvider router={router} />
            <LocalStorageNotice />
        </AppProviders>
    </NavigationContext.Provider>;
}

export function mountWeb(incompleteMigration: boolean, startConnection: () => void) {
    initAnalytics();
    document.body.style.fontFamily = '"SF Pro Display","SF Pro Text","PingFang SC","Microsoft YaHei","Helvetica Neue",sans-serif';

    createRoot(document.getElementById("root")!).render(
        <React.StrictMode>
            <WebApp startConnection={startConnection} />
        </React.StrictMode>,
    );
    if (incompleteMigration) toast.warning("已升级可读取的旧版内容，部分记录或媒体无法完整恢复。旧版数据仍保留。");
}
