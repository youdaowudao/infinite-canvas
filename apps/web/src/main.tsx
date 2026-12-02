import { startBrowser } from "@infinite-canvas/workbench/startup/browser";

function showStartupStatus(message: string, retryLabel?: string) {
    const status = document.getElementById("canvas-startup-status");
    if (!status) return;
    status.setAttribute("role", retryLabel ? "alert" : "status");
    document.getElementById("canvas-startup-message")!.textContent = message;
    const retry = document.querySelector<HTMLButtonElement>("#canvas-startup-retry")!;
    retry.hidden = !retryLabel;
    if (retryLabel) retry.textContent = retryLabel;
}

let connectionListening = false;
let connectionStarting = false;
let migrating = false;
let incomplete = false;

void startBrowser(async () => {
    migrating = true;
    const { migrateLegacyCanvas } = await import("@infinite-canvas/workbench/services/storage/legacy-canvas-migration");
    const result = await migrateLegacyCanvas(() => showStartupStatus("正在升级本地作品库…"));
    incomplete = result.incomplete > 0;
    migrating = false;
}, () => showStartupStatus("本地存储升级被其他页面占用，关闭其他画布标签页后将自动继续。", "重试")).then(async () => {
    const { mountWeb } = await import("./bootstrap");
    mountWeb(incomplete, () => {
        if (connectionStarting) return;
        connectionStarting = true;
        void startConnection().catch(() => {
            void import("sonner").then(({ toast }) => toast.error("连接失败：暂时无法连接主站，请重新加载后重试。", { position: "top-right", id: "usegoodai-startup" })).catch(() => undefined);
        });
    });
}).catch((error) => {
    console.error("[web] startup failed", error);
    if (migrating) {
        showStartupStatus("作品库升级暂未完成。旧版数据仍保留。请确认浏览器允许保存站点数据并有剩余空间，再重试。", "重试升级");
    } else {
        showStartupStatus("暂时无法打开画布。请确认页面资源和浏览器本地存储可用，然后重试。", "重试");
    }
    if (!connectionListening) {
        void import("./lib/usegoodai-connection").then(({ startUseGoodAIConnection }) =>
            startUseGoodAIConnection()).catch(() => undefined);
    }
});

async function startConnection() {
    const [receiver, operations] = await Promise.allSettled([
        import("./lib/usegoodai-connection"),
        import("@workbench/services/channels/usegoodai"),
    ]);
    let unavailable = receiver.status === "rejected" || operations.status === "rejected";
    if (receiver.status === "fulfilled") {
        try {
            await receiver.value.startUseGoodAIConnection(operations.status === "fulfilled" ? operations.value : undefined);
            connectionListening = true;
        } catch {
            unavailable = true;
            await receiver.value.startUseGoodAIConnection().catch(() => undefined);
        }
    }
    if (unavailable) {
        if (window.parent !== window || window.opener) {
            const { showUseGoodAIChannels } = await import("@workbench/stores/use-config-store");
            showUseGoodAIChannels();
        }
        const { toast } = await import("sonner");
        toast.error("连接失败：暂时无法连接主站，请重新加载后重试。", { position: "top-right", id: "usegoodai-startup" });
    }
}
