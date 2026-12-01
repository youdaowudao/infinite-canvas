import { toast } from "sonner";
import { USEGOODAI_HOME_URL } from "@workbench/constant/usegoodai";
import { connectUseGoodAI, readUseGoodAIImportSnapshot, type UseGoodAIConnectionError } from "./usegoodai";
import { canvasMessagePrefix, connectionErrors, connectionVersion, isCanvasMessage, isRequestId, isUseGoodAIKey } from "./usegoodai-messages";

const importUrl = new URL("/canvas/import", USEGOODAI_HOME_URL);
type ImportAttempt = {
    popup: Window;
    controller: AbortController;
    snapshot: Promise<string | null>;
    requestId?: string;
    importing?: boolean;
};
let attempt: ImportAttempt | undefined;

function finish(current: ImportAttempt, requestId: string, code?: UseGoodAIConnectionError | "INVALID_PAYLOAD") {
    if (attempt !== current) return;
    attempt = undefined;
    if (current.popup.closed) return;
    current.popup.postMessage({
        type: canvasMessagePrefix + "manual-result", version: connectionVersion, requestId,
        ...(code ? { ok: false, code } : { ok: true }),
    }, importUrl.origin);
    if (!code) toast.success("已从主站导入模型配置。");
    else if (code !== "CANCELLED") toast.error(connectionErrors[code], { id: "usegoodai-import" });
}

async function receiveImport({ source, origin, data }: MessageEvent) {
    const current = attempt;
    if (!current || source !== current.popup || current.popup.closed || origin !== importUrl.origin ||
        !isCanvasMessage(data) || !isRequestId(data.requestId) || data.requestId === data.apiKey) return;
    const { requestId } = data;
    if (data.type === canvasMessagePrefix + "manual-hello" && Object.keys(data).length === 3 &&
        !current.importing && (!current.requestId || current.requestId === requestId)) {
        current.requestId = requestId;
        current.popup.postMessage({ type: canvasMessagePrefix + "manual-ready", version: connectionVersion, requestId }, importUrl.origin);
        return;
    }
    if (current.requestId !== requestId) return;
    if (data.type === canvasMessagePrefix + "manual-cancel" && Object.keys(data).length === 3) {
        current.controller.abort();
        if (!current.importing) finish(current, requestId, "CANCELLED");
        return;
    }
    if (data.type !== canvasMessagePrefix + "manual-connect" || current.importing || current.controller.signal.aborted) return;
    if (Object.keys(data).length !== 6 || !isUseGoodAIKey(data)) {
        finish(current, requestId, "INVALID_PAYLOAD");
        return;
    }

    current.importing = true;
    const snapshot = await current.snapshot;
    if (attempt !== current || current.popup.closed || current.controller.signal.aborted) {
        finish(current, requestId, "CANCELLED");
        return;
    }
    const code = snapshot === null ? "STORAGE_FAILED" : await connectUseGoodAI(data, {
        snapshot, signal: current.controller.signal,
        isCurrent: () => attempt === current && !current.popup.closed,
    });
    finish(current, requestId, code);
}

export function openUseGoodAIImport() {
    if (attempt && !attempt.popup.closed && !attempt.controller.signal.aborted) {
        attempt.popup.focus();
        return;
    }
    attempt?.controller.abort();
    window.addEventListener("message", receiveImport);
    window.addEventListener("pagehide", cancelImport);
    const popup = window.open(importUrl.href, "_blank");
    if (!popup) {
        toast.error("浏览器拦住了主站确认窗口，请允许弹窗后再试。", { id: "usegoodai-import" });
        return;
    }
    attempt = { popup, controller: new AbortController(), snapshot: readUseGoodAIImportSnapshot().catch(() => null) };
}

function cancelImport() {
    attempt?.controller.abort();
    attempt = undefined;
}
