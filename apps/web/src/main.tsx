import { startBrowser } from "@infinite-canvas/workbench/startup/browser";

function showStartupStatus(message: string, retryLabel?: string) {
    const status = document.getElementById("canvas-startup-status")!;
    status.setAttribute("role", retryLabel ? "alert" : "status");
    status.textContent = message;
    if (retryLabel) {
        const button = document.createElement("button");
        button.textContent = retryLabel;
        button.onclick = () => location.reload();
        status.append(button);
    }
}

let connectionListening = false;
let migrating = false;
let incomplete = false;

void startBrowser(async () => {
    const [{ startUseGoodAIConnection }, operations] = await Promise.all([
        import("./lib/usegoodai-connection"),
        import("@workbench/services/channels/usegoodai"),
    ]);
    startUseGoodAIConnection(operations);
    connectionListening = true;
    migrating = true;
    const { migrateLegacyCanvas } = await import("@infinite-canvas/workbench/services/storage/legacy-canvas-migration");
    const result = await migrateLegacyCanvas(() => showStartupStatus("正在升级本地作品库…"));
    incomplete = result.incomplete > 0;
    migrating = false;
}).then(async () => {
    const { mountWeb } = await import("./bootstrap");
    mountWeb(incomplete);
}).catch(async (error) => {
    if (migrating) {
        showStartupStatus("作品库升级暂未完成。旧版数据仍保留。请确认浏览器允许保存站点数据并有剩余空间，再重试。", "重试升级");
        return;
    }
    if (!connectionListening) {
        const { startUseGoodAIConnection } = await import("./lib/usegoodai-connection");
        startUseGoodAIConnection();
    }
    console.error("[web] startup failed", error);
    showStartupStatus("暂时无法打开画布。请确认浏览器允许保存网站数据，然后重试。", "重试");
});
