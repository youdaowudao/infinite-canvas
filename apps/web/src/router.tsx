import { lazy, Suspense, useEffect, type ReactNode } from "react";
import { createBrowserRouter, Outlet, useRouteError } from "react-router-dom";
import { AnalyticsTracker } from "@/components/layout/analytics-tracker";
import UserLayout from "@infinite-canvas/workbench/layouts/user-layout";
import { StartupBody } from "./startup-shell";

const PluginPageView = lazy(() => import("@infinite-canvas/workbench/components/plugins/plugin-contributions").then(({ PluginPageView }) => ({ default: PluginPageView })));
const AssetsPage = lazy(() => import("@infinite-canvas/workbench/pages/assets"));
const CanvasPage = lazy(() => import("@infinite-canvas/workbench/pages/canvas"));
const CanvasProjectPage = lazy(() => import("@infinite-canvas/workbench/pages/canvas/project"));
const CreatePage = lazy(() => import("@infinite-canvas/workbench/pages/create"));
const CreateHistoryPage = lazy(() => import("@infinite-canvas/workbench/pages/create/history"));
const HomePage = lazy(() => import("@infinite-canvas/workbench/pages/home"));
const NotFound = lazy(() => import("@infinite-canvas/workbench/pages/not-found"));
const PromptsPage = lazy(() => import("@infinite-canvas/workbench/pages/prompts"));

function PageMounted({ children, onReady }: { children: ReactNode; onReady: () => void }) {
    useEffect(onReady, [onReady]);
    return children;
}

function RouteLoadError({ onError }: { onError: (message: string) => void }) {
    const error = useRouteError();
    useEffect(() => {
        console.error("[web] page failed", error);
        onError("暂时无法加载当前页面，请重试。");
    }, [error, onError]);
    return <StartupBody />;
}

export function createWebRouter(onReady: () => void, onError: (message: string) => void) {
    const page = (content: ReactNode) => <Suspense fallback={<StartupBody />}><PageMounted onReady={onReady}>{content}</PageMounted></Suspense>;
    return createBrowserRouter([{
        element: <UserLayout><AnalyticsTracker /><Outlet /></UserLayout>,
        errorElement: <RouteLoadError onError={onError} />,
        children: [
            { path: "/extensions/:pageId", element: page(<PluginPageView />) },
            { path: "/", element: page(<HomePage />) },
            { path: "/create/history", element: page(<CreateHistoryPage />) },
            { path: "/create", element: page(<CreatePage />) },
            { path: "/assets", element: page(<AssetsPage />) },
            { path: "/prompts", element: page(<PromptsPage />) },
            { path: "/canvas", element: page(<CanvasPage />) },
            { path: "/canvas/:id", element: page(<CanvasProjectPage />) },
            { path: "*", element: page(<NotFound />) },
        ],
    }]);
}
