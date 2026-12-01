import { startBrowser } from "@infinite-canvas/workbench/startup/browser";

const root = document.getElementById("root")!;

function migrationStatus(message: string, retry = false) {
    const status = document.createElement("main");
    status.style.cssText = "margin:18vh auto;max-width:28rem;padding:0 1.5rem;font:1rem/1.6 system-ui";
    status.setAttribute("role", retry ? "alert" : "status");
    const text = document.createElement("p");
    text.textContent = message;
    status.append(text);
    if (retry) {
        const button = document.createElement("button");
        button.textContent = "重试升级";
        button.onclick = () => location.reload();
        status.append(button);
    }
    root.replaceChildren(status);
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
    const result = await migrateLegacyCanvas(() => migrationStatus("正在升级本地作品库…"));
    incomplete = result.incomplete > 0;
    migrating = false;
}).then(async () => {
    const { mountWeb } = await import("./bootstrap");
    await mountWeb(incomplete);
}).catch(async (error) => {
    if (migrating) {
        migrationStatus("作品库升级暂未完成。旧版数据仍保留。请确认浏览器允许保存站点数据并有剩余空间，再重试。", true);
        return;
    }
    if (!connectionListening) {
        const { startUseGoodAIConnection } = await import("./lib/usegoodai-connection");
        startUseGoodAIConnection();
    }
    console.error("[web] startup failed", error);
    root.textContent = "暂时无法打开画布。请确认浏览器允许保存网站数据，然后重试。";
    const button = document.createElement("button");
    button.textContent = "重试";
    button.onclick = () => location.reload();
    root.append(button);
});
