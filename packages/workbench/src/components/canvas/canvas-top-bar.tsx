import type { ScopeBinding } from "@infinite-canvas/plugin-sdk/runtime";
import { House } from "lucide-react";
import { Link } from "react-router-dom";
import { UserStatusActions } from "@workbench/components/layout/user-status-actions";
import { canvasThemes } from "@workbench/lib/canvas-theme";
import { network } from "@workbench/services/network/runtime";
import { useThemeStore } from "@workbench/stores/use-theme-store";

export function CanvasTopBar({ canvasScope }: { canvasScope: ScopeBinding }) {
    const theme = canvasThemes[useThemeStore((state) => state.theme)];
    return <div className="pointer-events-none absolute left-0 right-0 top-0 z-50 flex h-16 items-center justify-between pl-1 pr-4">
        <div className="pointer-events-auto flex min-w-0 items-center gap-2">
            {network.kind === "browser" && <Link to="/" className="hidden h-7 shrink-0 items-center gap-1.5 rounded-md px-2 text-xs whitespace-nowrap hover:bg-black/5 sm:inline-flex dark:hover:bg-white/10" style={{ color: theme.node.text }}>
                <House aria-hidden className="size-4" />首页
            </Link>}
            <UserStatusActions variant="canvas" region="canvas-leading" canvasScope={canvasScope} />
        </div>
        <div className="pointer-events-auto flex items-center gap-1.5">
            <UserStatusActions variant="canvas" canvasScope={canvasScope} />
        </div>
    </div>;
}
