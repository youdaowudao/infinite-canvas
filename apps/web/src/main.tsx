import { createRoot } from "react-dom/client";
import { StartupShell } from "./startup-shell";
import type { ConnectionProgress } from "@workbench/services/channels/usegoodai-bridge";

const root = createRoot(document.getElementById("root")!);
const attached = window.parent !== window || Boolean(window.opener);
let workspaceReady = false;
let connectionReady = false;
let workspaceBlocked = false;
let workspaceMessage = "正在加载工作区…";
let connectionMessage = attached ? "正在连接主站…" : "正在恢复本地连接…";
let failure: string | undefined;
let complete = false;
let migrating = false;
let incomplete = false;

function updateStatus() {
    const status = document.getElementById("canvas-startup-status")!;
    if (complete && !failure) return;
    const state = failure ? "error" : workspaceReady && connectionReady ? "success" : "loading";
    const message = failure ?? (state === "success" ? "加载完成" : workspaceReady ? connectionMessage : workspaceMessage);
    status.hidden = false;
    status.dataset.state = state;
    status.setAttribute("role", failure ? "alert" : "status");
    document.getElementById("canvas-startup-message")!.textContent = message;
    document.querySelector<HTMLButtonElement>("#canvas-startup-retry")!.hidden = !failure && !workspaceBlocked;
    if (state === "success") {
        complete = true;
        // 模型名单是后台维护，不计入工作区或主站连接的启动进度。
        void import("@workbench/services/channels/usegoodai").then(({ refreshUseGoodAIModels }) => refreshUseGoodAIModels()).catch(() => undefined);
        // 与工作台通知默认展示时间一致，不影响任何连接等待或数据初始化。
        window.setTimeout(() => { if (status.dataset.state === "success") status.hidden = true; }, 3000);
    }
}

const connectionProgress: ConnectionProgress = (message, result) => {
    connectionMessage = message;
    if (result === "error") failure = message;
    if (result === "done") connectionReady = true;
    updateStatus();
};

async function startConnection() {
    const [receiver, operations] = await Promise.allSettled([
        import("./lib/usegoodai-connection"),
        import("@workbench/services/channels/usegoodai"),
    ]);
    let unavailable = receiver.status === "rejected" || operations.status === "rejected";
    if (receiver.status === "fulfilled") {
        try {
            await receiver.value.startUseGoodAIConnection(operations.status === "fulfilled" ? operations.value : undefined, connectionProgress);
        } catch {
            unavailable = true;
            await receiver.value.startUseGoodAIConnection().catch(() => undefined);
        }
    }
    if (unavailable) {
        if (attached) {
            const { showUseGoodAIChannels } = await import("@workbench/stores/use-config-store");
            showUseGoodAIChannels();
        }
        connectionProgress("连接失败：暂时无法连接主站，请重试。", "error");
    }
}

async function start() {
    try {
        const { startBrowser } = await import("@infinite-canvas/workbench/startup/browser");
        await startBrowser(async () => {
            workspaceBlocked = false;
            migrating = true;
            const { migrateLegacyCanvas } = await import("@infinite-canvas/workbench/services/storage/legacy-canvas-migration");
            const result = await migrateLegacyCanvas(() => { workspaceMessage = "正在升级本地作品库…"; updateStatus(); });
            incomplete = result.incomplete > 0;
            migrating = false;
        }, () => { workspaceBlocked = true; workspaceMessage = "本地存储升级被其他页面占用，关闭其他画布标签页后将自动继续。"; updateStatus(); });
        workspaceBlocked = false;
        workspaceMessage = "正在加载工作区…";
        updateStatus();
        const { mountWeb } = await import("./bootstrap");
        mountWeb(root, incomplete, () => { void startConnection().catch(() => connectionProgress("连接失败：暂时无法连接主站，请重试。", "error")); }, (error) => {
            if (error) failure = error;
            else workspaceReady = true;
            updateStatus();
        });
    } catch (error) {
        console.error("[web] startup failed", error);
        failure = migrating ? "作品库升级暂未完成。旧版数据仍保留，请确认浏览器允许保存站点数据并有剩余空间后重试。" : "暂时无法打开画布，请确认页面资源和浏览器本地存储可用后重试。";
        updateStatus();
        void import("./lib/usegoodai-connection").then(({ startUseGoodAIConnection }) => startUseGoodAIConnection()).catch(() => undefined);
    }
}

root.render(<StartupShell onMounted={() => { void start(); }} />);
