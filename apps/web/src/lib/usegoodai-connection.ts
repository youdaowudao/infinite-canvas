import { toast } from "sonner";
import { USEGOODAI_API_URL, USEGOODAI_HOME_URL } from "@infinite-canvas/workbench/constant/usegoodai";
import { canvasMessagePrefix, connectionErrors, connectionVersion, isCanvasMessage, isRequestId, isUseGoodAIKey, isUseGoodAIScope } from "@workbench/services/channels/usegoodai-messages";
import type * as Connection from "@workbench/services/channels/usegoodai";

const allowedOrigins = [new URL(USEGOODAI_HOME_URL).origin, USEGOODAI_API_URL];
type AutomaticConnection = Pick<typeof Connection, "watchUseGoodAIConnection" | "inspectUseGoodAI" | "connectUseGoodAI">;
type Inspection = Connection.UseGoodAIScope & { origin: string };

export function startUseGoodAIConnection(operations?: AutomaticConnection) {
    const host: Window | null = window.parent !== window ? window.parent : window.opener;
    operations?.watchUseGoodAIConnection(Boolean(host));
    if (!host || host === window) return;

    let readyId = crypto.randomUUID();
    let busy = false;
    let waitingHelloOrigin: string | undefined;
    let empty: Inspection | undefined;
    let inspectionId: string | undefined;
    const send = (origin: string, type: string, fields: object) => host.postMessage({
        type: canvasMessagePrefix + type, version: connectionVersion, readyId, ...fields,
    }, origin);
    const finishOperation = () => {
        busy = false;
        const origin = waitingHelloOrigin;
        waitingHelloOrigin = undefined;
        if (origin) send(origin, "ready", {});
    };

    window.addEventListener("message", async ({ origin, source, data }) => {
        if (source !== host || !allowedOrigins.includes(origin) || !isCanvasMessage(data)) return;
        if (data.type === canvasMessagePrefix + "hello" && Object.keys(data).length === 2) {
            if (busy) waitingHelloOrigin = origin;
            else send(origin, "ready", {});
            return;
        }
        if (busy) return;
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
                const status = operations ? await operations.inspectUseGoodAI({ accountId, groupId }) : "storage_failed";
                if (status === "empty") empty = { accountId, groupId, origin };
                send(origin, "inspected", { requestId, status });
            } finally {
                finishOperation();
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
                "INVALID_PAYLOAD" : await operations.connectUseGoodAI(data);
            send(origin, "result", { readyId: previousReadyId, requestId, ...(code ? { ok: false, code } : { ok: true }) });
            if (code) toast.error(connectionErrors[code], { id: "usegoodai-connection" });
        } finally {
            finishOperation();
        }
    });

    const referrerOrigin = document.referrer && new URL(document.referrer).origin;
    // iframe 重新加载后，referrer 可能变成画布自身，宿主窗口仍然是原父窗。
    const readyOrigins = allowedOrigins.includes(referrerOrigin) ? [referrerOrigin] : allowedOrigins;
    for (const origin of readyOrigins) send(origin, "ready", {});
}
