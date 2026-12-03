import { toast } from "sonner";
import { USEGOODAI_API_URL, USEGOODAI_HOME_URL } from "@infinite-canvas/workbench/constant/usegoodai";
import { canvasMessagePrefix, connectionErrors, connectionVersion, isCanvasMessage, isRequestId, isUseGoodAIKey, isUseGoodAIScope } from "@workbench/services/channels/usegoodai-messages";
import type { ConnectionProgress } from "@workbench/services/channels/usegoodai-bridge";
import type * as Connection from "@workbench/services/channels/usegoodai";

const allowedOrigins = [new URL(USEGOODAI_HOME_URL).origin, USEGOODAI_API_URL];
type AutomaticConnection = Pick<typeof Connection, "watchUseGoodAIConnection" | "inspectUseGoodAI" | "connectUseGoodAI">;
type Inspection = Connection.UseGoodAIScope & { origin: string };

export async function startUseGoodAIConnection(operations?: AutomaticConnection, progress?: ConnectionProgress) {
    const host: Window | null = window.parent !== window ? window.parent : window.opener;
    await operations?.watchUseGoodAIConnection(Boolean(host));
    let controller = new AbortController();
    const bridge = operations && (await import("@workbench/services/channels/usegoodai-bridge")).startUseGoodAIBridge(host, () => controller.abort(), progress);
    if (!host || host === window) { if (operations) progress?.("加载完成", "done"); return; }

    let readyId = crypto.randomUUID();
    let busy = false;
    let waitingHelloOrigin: string | undefined;
    let empty: Inspection | undefined;
    let inspectionId: string | undefined;
    const send = (origin: string, type: string, fields: object) => host.postMessage({
        type: canvasMessagePrefix + type, version: connectionVersion, readyId, ...fields,
    }, origin);
    window.addEventListener("pagehide", () => controller.abort());

    const ready = (origin: string) => {
        send(origin, "ready", { readyId: bridge?.offer(origin, readyId) ?? readyId });
    };
    const finishOperation = (signal: AbortSignal) => {
        if (signal !== controller.signal || signal.aborted) return;
        busy = false;
        const origin = waitingHelloOrigin;
        waitingHelloOrigin = undefined;
        if (origin) ready(origin);
    };

    window.addEventListener("message", async ({ origin, source, data }) => {
        if (source !== host || !allowedOrigins.includes(origin) || !isCanvasMessage(data)) return;
        const { signal } = controller;
        if (signal.aborted && !bridge?.negotiated()) return;
        if (data.type === canvasMessagePrefix + "hello" && Object.keys(data).length === 2) {
            if (busy && !signal.aborted) waitingHelloOrigin = origin;
            else ready(origin);
            return;
        }
        const guard = { signal, isCurrent: () => !signal.aborted && !bridge?.negotiated() };
        if (busy || !guard.isCurrent()) return;
        if (data.readyId !== readyId || !isRequestId(data.requestId) || data.requestId === data.apiKey ||
            data.requestId === inspectionId) return;
        const { requestId } = data;
        if (data.type === canvasMessagePrefix + "inspect") {
            if (Object.keys(data).length !== 6 || !isUseGoodAIScope(data)) return;
            const { accountId, groupId } = data;
            empty = undefined;
            inspectionId = requestId;
            busy = true;
            try {
                const status = operations ? await operations.inspectUseGoodAI({ accountId, groupId }, guard) : "storage_failed";
                if (!guard.isCurrent()) return;
                if (status === "empty") empty = { accountId, groupId, origin };
                send(origin, "inspected", { requestId, status });
                if (status === "storage_failed") progress?.("连接失败：暂时无法读取本地连接配置。", "error");
                else if (status !== "empty") progress?.("加载完成", "done");
            } finally {
                finishOperation(signal);
            }
            return;
        }
        if (data.type !== canvasMessagePrefix + "connect" || !operations || empty?.origin !== origin) return;

        const previousReadyId = readyId;
        const scope = empty;
        empty = undefined;
        readyId = crypto.randomUUID();
        inspectionId = undefined;
        busy = true;
        try {
            const code = Object.keys(data).length !== 7 || !isUseGoodAIKey(data) ||
                data.accountId !== scope.accountId || data.groupId !== scope.groupId ?
                "INVALID_PAYLOAD" : await operations.connectUseGoodAI({
                    accountId: scope.accountId, groupId: scope.groupId, apiKey: data.apiKey,
                    groupName: `画图分组 ${scope.groupId}`, purpose: "image", protocol: "model-list",
                }, guard);
            if (!guard.isCurrent()) return;
            send(origin, "result", { readyId: previousReadyId, requestId, ...(code ? { ok: false, code } : { ok: true }) });
            if (progress) progress(code ? `连接失败：${connectionErrors[code]}` : "加载完成", code ? "error" : "done");
            else if (code) toast.error(connectionErrors[code], { id: "usegoodai-connection", position: "top-right" });
        } finally {
            finishOperation(signal);
        }
    });

    const referrerOrigin = document.referrer && new URL(document.referrer).origin;
    // iframe 重新加载后，referrer 可能变成画布自身，宿主窗口仍然是原父窗。
    const readyOrigins = allowedOrigins.includes(referrerOrigin) ? [referrerOrigin] : allowedOrigins;
    window.addEventListener("pageshow", (event) => {
        if (!event.persisted || !controller.signal.aborted) return;
        controller = new AbortController();
        readyId = crypto.randomUUID();
        busy = false;
        waitingHelloOrigin = undefined;
        empty = undefined;
        inspectionId = undefined;
        for (const origin of readyOrigins) ready(origin);
    });
    for (const origin of readyOrigins) ready(origin);
}
