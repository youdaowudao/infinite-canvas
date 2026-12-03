import { USEGOODAI_API_URL, USEGOODAI_CANVAS_ORIGIN, USEGOODAI_HOME_URL, type UseGoodAIPurpose } from "@workbench/constant/usegoodai";
import { toast } from "sonner";
import { workbenchMessageOptions } from "@workbench/components/ui/sonner";
import {
    activateUseGoodAIAccount, cancelUseGoodAIAccountWork, connectUseGoodAI, hasUseGoodAIAccount, inspectUseGoodAIPurposes, readUseGoodAISnapshot,
    type UseGoodAIPurposeStatus, type UseGoodAIRoute,
} from "./usegoodai";
import { cancelUseGoodAIImport } from "./usegoodai-import";
import { connectionVersion, groupConnectionVersion, canvasMessagePrefix as prefix, useGoodAIGroupMessage, useGoodAIAutomaticErrorText, useGoodAIErrorText, type UseGoodAIDirectory, type UseGoodAIKeyChoice, type UseGoodAIKeyMetadata } from "./usegoodai-messages";

const siteOrigin = new URL(USEGOODAI_HOME_URL).origin;
const origins = [siteOrigin, USEGOODAI_API_URL];
const bridgeUrl = new URL("/canvas/bridge", USEGOODAI_HOME_URL);
const groupReplyTimeout = 30_000;
const bridgeReadyInterval = 1_000;
const bridgeReadyRetries = 10;
type Target = { window: Window; origin: string; readyId: string };
type Identity = { accountId: string; sessionId: string; controller: AbortController };
type View = { status: "unavailable" | "waiting" | "login" | "ready" | "storage_failed"; accountId?: string };
type KeyOptions = { keys: UseGoodAIKeyChoice[]; canCreate: boolean };
type Reply = UseGoodAIDirectory | KeyOptions | undefined;
type Request = {
    kind: "directory" | "group-keys" | "confirm-group";
    groupId?: string;
    keyId?: string;
    route?: UseGoodAIRoute;
    snapshot?: string;
    finish: (result?: Reply, code?: string) => void;
    stopWaiting: () => void;
    signal: AbortSignal;
    saving?: boolean;
};
export type ConnectionProgress = (message: string, result?: "done" | "error") => void;
type Inspection = { id: string; imageGroupId?: string; states: Record<UseGoodAIPurpose, UseGoodAIPurposeStatus>; requests: Set<string>; completed?: boolean; error?: string };

let view: View = { status: "unavailable" };
const listeners = new Set<() => void>();
const pending = new Map<string, Request>();
let target: Target | undefined;
let negotiated = false;
let identity: Identity | undefined;
let hadAuthenticatedSession = false;
let inspection: Inspection | undefined;
let bridgeFrame: HTMLIFrameElement | undefined;
let bridgeReadyTimer: ReturnType<typeof setInterval> | undefined;
let parentWindow: Window | null = null;
const parentOffers = new Map<string, string>();
const retiredSessions = new Set<string>();
const notificationPosition = { position: "top-right" as const };
let manualNotificationId: string | undefined;
let startupProgress: ConnectionProgress | undefined;
const automaticNotificationId = "usegoodai-startup";

function notifyAutomatic(message: string, result?: "done" | "error") {
    if (startupProgress) {
        startupProgress(message, result);
        if (result) startupProgress = undefined;
        return;
    }
    const options = { ...notificationPosition, id: automaticNotificationId };
    if (result === "error") toast.error(message, { ...options, action: { label: "重试", onClick: () => location.reload() } });
    else if (result === "done") toast.success(message, options);
    else toast.loading(message, options);
}

function clearInspection() {
    if (inspection && !startupProgress) toast.dismiss(automaticNotificationId);
    inspection = undefined;
}

export const getUseGoodAIBridgeView = () => view;
export function subscribeUseGoodAIBridge(listener: () => void) {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
}

function setView(next: View) {
    if (view.status === next.status && view.accountId === next.accountId) return;
    view = next;
    for (const listener of listeners) listener();
}

function send(to: Target, type: string, requestId: string, fields: object = {}) {
    to.window.postMessage({ type: prefix + type, version: groupConnectionVersion, readyId: to.readyId, requestId, ...fields }, to.origin);
}

function stopBridgeReady() {
    clearInterval(bridgeReadyTimer);
    bridgeReadyTimer = undefined;
}

function clearIdentity() {
    toast.dismiss("usegoodai-startup");
    if (manualNotificationId) toast.dismiss(manualNotificationId);
    manualNotificationId = undefined;
    if (identity) {
        retiredSessions.add(identity.sessionId);
        for (const requestId of pending.keys()) toast.dismiss(requestId);
        identity.controller.abort();
    }
    identity = undefined;
    clearInspection();
}

function offer(window: Window, origin: string, readyId: string) {
    if (target?.window === window && target.origin === origin && target.readyId === readyId) return;
    clearIdentity();
    target = { window, origin, readyId };
    negotiated = false;
    setView({ status: "unavailable" });
}

export function openUseGoodAIBridge() {
    // 内嵌只信原父窗，主站新标签只信 opener。没有主站宿主的顶层页才挂桥。
    if (window.parent !== window || window.opener || parentWindow || bridgeFrame || window.location.origin !== USEGOODAI_CANVAS_ORIGIN) return;
    const frame = document.createElement("iframe");
    frame.hidden = true;
    frame.title = "UseGoodAI 主站连接";
    frame.addEventListener("load", () => {
        if (window.parent !== window || window.opener || parentWindow || bridgeFrame !== frame || !frame.contentWindow) return;
        stopBridgeReady();
        const peer = frame.contentWindow;
        const readyId = crypto.randomUUID();
        offer(peer, bridgeUrl.origin, readyId);
        const ready = () => peer.postMessage({ type: prefix + "ready", version: connectionVersion, readyId }, bridgeUrl.origin);
        ready();
        let retries = 0;
        bridgeReadyTimer = setInterval(() => {
            ready();
            if (++retries >= bridgeReadyRetries) stopBridgeReady();
        }, bridgeReadyInterval);
    });
    frame.addEventListener("error", () => { if (bridgeFrame === frame) stopBridgeReady(); });
    frame.src = bridgeUrl.href;
    bridgeFrame = frame;
    document.body.append(frame);
}

export function retryUseGoodAIBridge() {
    if (!parentWindow && bridgeFrame && !negotiated) {
        stopBridgeReady();
        bridgeFrame.remove();
        bridgeFrame = undefined;
        target = undefined;
    }
    openUseGoodAIBridge();
    if (target) {
        if (negotiated) send(target, "identity-request", crypto.randomUUID());
        else target.window.postMessage({ type: prefix + "ready", version: connectionVersion, readyId: target.readyId }, target.origin);
    }
}

export function startUseGoodAIBridge(host: Window | null, onNegotiate: () => void, progress?: ConnectionProgress) {
    startupProgress = host ? progress : undefined;
    parentWindow = host;
    window.addEventListener("message", (event) => { void receive(event, onNegotiate); });
    window.addEventListener("pagehide", () => {
        stopBridgeReady();
        clearIdentity();
        if (bridgeFrame) bridgeFrame.remove();
        target = undefined;
        negotiated = false;
        parentOffers.clear();
        setView({ status: "unavailable" });
    });
    window.addEventListener("pageshow", (event) => {
        if (!event.persisted) return;
        // 新 readyId 会拒绝旧回执，同一个主站登录会话可以重新配对。
        retiredSessions.clear();
        if (bridgeFrame) {
            bridgeFrame = undefined;
            openUseGoodAIBridge();
        }
    });
    if (!host && hasUseGoodAIAccount()) openUseGoodAIBridge();
    return {
        offer(origin: string, readyId: string) {
            if (!host || !origins.includes(origin)) return;
            if (negotiated && target?.origin === origin) return target.readyId;
            parentOffers.set(origin, readyId);
            return readyId;
        },
        negotiated: () => negotiated,
    };
}

function makeRequest(kind: Request["kind"], signal: AbortSignal, fields: object = {}, metadata: Pick<Request, "groupId" | "keyId" | "route" | "snapshot"> = {}) {
    const to = target;
    const session = identity;
    if (!to || !session || view.status !== "ready") return Promise.reject(new Error(view.status === "login" ? "LOGIN_REQUIRED" : "HOST_UNAVAILABLE"));
    if (signal.aborted || session.controller.signal.aborted) return Promise.reject(new Error("CANCELLED"));
    const requestId = crypto.randomUUID();
    const combined = AbortSignal.any([signal, session.controller.signal]);
    return new Promise<Reply>((resolve, reject) => {
        const stopWaiting = () => clearTimeout(timer);
        const finish: Request["finish"] = (result, code) => {
            if (!pending.delete(requestId)) return;
            stopWaiting();
            combined.removeEventListener("abort", cancel);
            if (code) reject(new Error(code));
            else resolve(result);
        };
        const cancelRequest = (code: "CANCELLED" | "HOST_UNAVAILABLE") => {
            toast.dismiss(requestId);
            if (target === to && identity === session) {
                send(to, "cancel", requestId, { accountId: session.accountId, sessionId: session.sessionId });
            }
            finish(undefined, code);
        };
        const cancel = () => cancelRequest("CANCELLED");
        const timer = setTimeout(() => cancelRequest("HOST_UNAVAILABLE"), groupReplyTimeout);
        pending.set(requestId, { kind, ...metadata, finish, stopWaiting, signal: combined });
        combined.addEventListener("abort", cancel, { once: true });
        try {
            send(to, kind, requestId, { accountId: session.accountId, sessionId: session.sessionId, ...fields });
        } catch {
            finish(undefined, "HOST_UNAVAILABLE");
        }
    });
}

export async function requestUseGoodAIDirectory(signal: AbortSignal) {
    return await makeRequest("directory", signal) as UseGoodAIDirectory;
}

export async function requestUseGoodAIKeys(groupId: string, route: UseGoodAIRoute, signal: AbortSignal) {
    return await makeRequest("group-keys", signal, { groupId, purpose: route.purpose }, { groupId, route }) as KeyOptions;
}

export async function confirmUseGoodAIGroup(groupId: string, route: UseGoodAIRoute, choice: { keyId: string }, signal: AbortSignal) {
    const session = identity;
    if (!session || view.status !== "ready") throw new Error("HOST_UNAVAILABLE");
    if (!navigator.locks) throw new Error("STORAGE_FAILED");
    let snapshot: string;
    try { snapshot = await readUseGoodAISnapshot(session.accountId, groupId, route.purpose); }
    catch { throw new Error("STORAGE_FAILED"); }
    if (identity !== session || signal.aborted) throw new Error("CANCELLED");
    await makeRequest("confirm-group", signal, { groupId, route, ...choice }, { groupId, route, snapshot });
}

export async function confirmUseGoodAIKey(key: UseGoodAIKeyMetadata, signal: AbortSignal) {
    const session = identity;
    if (!session || view.status !== "ready") throw new Error("HOST_UNAVAILABLE");
    if (!navigator.locks) throw new Error("STORAGE_FAILED");
    let snapshot: string;
    try { snapshot = await readUseGoodAISnapshot(session.accountId, key.groupId); }
    catch { throw new Error("STORAGE_FAILED"); }
    if (identity !== session || signal.aborted) throw new Error("CANCELLED");
    await makeRequest("confirm-group", signal, { keyId: key.keyId }, { groupId: key.groupId, keyId: key.keyId, snapshot });
}

async function receive({ source, origin, data }: MessageEvent, onNegotiate: () => void) {
    const offered = source === parentWindow && parentWindow && origin && parentOffers.get(origin) === data?.readyId;
    const current = target && source === target.window && origin === target.origin && data?.readyId === target.readyId;
    if ((!offered && !current) || !data) return;
    const parsed = useGoodAIGroupMessage.safeParse(data);
    if (!parsed.success) return;
    const message = parsed.data;
    const { type, requestId } = message;
    if (type === "usegoodai:canvas:capabilities") {
        if (offered) {
            if (negotiated && target?.origin === origin && target.readyId !== message.readyId) return;
            offer(parentWindow!, origin, message.readyId);
            parentOffers.clear();
        }
        const to = target!;
        if (!negotiated) {
            stopBridgeReady();
            onNegotiate();
            cancelUseGoodAIImport();
        }
        negotiated = true;
        if (!identity) setView({ status: "waiting" });
        send(to, "capabilities-result", requestId, { ok: true });
        return;
    }
    const to = target;
    if (!current || !to || !negotiated) return;
    if (type === "usegoodai:canvas:identity") {
        if ((message.accountId === null) !== (message.sessionId === null)) return;
        if (message.sessionId === null || message.accountId === null) {
            if (hadAuthenticatedSession) cancelUseGoodAIAccountWork();
            hadAuthenticatedSession = false;
            clearIdentity();
            setView({ status: "login" });
            if (startupProgress) notifyAutomatic("连接失败：主站尚未登录。", "error");
            send(to, "identity-result", requestId, { ok: true });
            return;
        }
        if (retiredSessions.has(message.sessionId)) return;
        if (identity?.sessionId !== message.sessionId) {
            clearIdentity();
            identity = { sessionId: message.sessionId, accountId: message.accountId, controller: new AbortController() };
            hadAuthenticatedSession = true;
            setView({ status: "waiting" });
        }
        const current = identity;
        if (current.accountId !== message.accountId) return;
        const guard = { signal: current.controller.signal, isCurrent: () => target === to && identity === current };
        try {
            await activateUseGoodAIAccount(current.accountId, guard);
            if (!guard.isCurrent()) return;
            setView({ status: "ready", accountId: current.accountId });
            send(to, "identity-result", requestId, { ok: true });
        } catch {
            if (!guard.isCurrent()) return;
            setView({ status: "storage_failed" });
            notifyAutomatic(`连接失败：${useGoodAIErrorText("STORAGE_FAILED")}`, "error");
            send(to, "identity-result", requestId, { ok: false, code: "STORAGE_FAILED", retryable: true });
        }
        return;
    }

    const session = identity;
    if (!session || message.sessionId !== session.sessionId || message.accountId !== session.accountId || view.status !== "ready") return;
    const scope = { accountId: session.accountId, sessionId: session.sessionId };
    const active = () => target === to && identity === session;
    const request = pending.get(requestId);
    if (type === "usegoodai:canvas:inspect") {
        if (!parentWindow || inspection?.id === requestId) return;
        clearInspection();
        const current: Inspection = {
            id: requestId, imageGroupId: message.imageGroupId, states: { image: "unavailable", text: "unavailable" }, requests: new Set(),
        };
        inspection = current;
        notifyAutomatic("正在连接主站…");
        try {
            const states = await inspectUseGoodAIPurposes(session.accountId, message.imageGroupId, {
                signal: session.controller.signal, isCurrent: () => active() && inspection === current && !current.completed,
            });
            if (!states || !active() || inspection !== current || current.completed) return;
            current.states = states;
            send(to, "inspected", requestId, { ...scope, ...states });
        } catch {
            if (active() && inspection === current && !current.completed) {
                current.error = `连接失败：${useGoodAIErrorText("STORAGE_FAILED")}`;
                send(to, "inspected", requestId, { ...scope, image: "unavailable", text: "unavailable", code: "STORAGE_FAILED" });
            }
        }
    } else if (type === "usegoodai:canvas:automatic-result") {
        if (inspection?.id !== requestId || inspection.completed) return;
        inspection.completed = true;
        const error = inspection.error ?? (message.stage === "error" ? `连接失败：${useGoodAIAutomaticErrorText(message.reason)}` : undefined);
        if (error) notifyAutomatic(error, "error");
        else notifyAutomatic("加载完成", "done");
    } else if (type === "usegoodai:canvas:directory-result" && request?.kind === "directory") {
        if ("keys" in message) {
            if (new Set(message.keys.map((item) => item.keyId)).size !== message.keys.length) request.finish(undefined, "HOST_UNAVAILABLE");
            else request.finish({ keys: message.keys });
        } else if (new Set(message.groups.map((item) => item.groupId)).size !== message.groups.length) request.finish(undefined, "HOST_UNAVAILABLE");
        else request.finish({ groups: message.groups });
    } else if (type === "usegoodai:canvas:key-options" && request?.kind === "group-keys" && request.groupId === message.groupId) {
        if (new Set(message.keys.map((item) => item.keyId)).size !== message.keys.length || (message.canCreate && message.keys.length)) {
            request.finish(undefined, "HOST_UNAVAILABLE");
        } else request.finish({ keys: message.keys, canCreate: message.canCreate });
    } else if (type === "usegoodai:canvas:group-error") {
        if (request && !request.saving) request.finish(undefined, message.code);
    } else if (type === "usegoodai:canvas:connect-group") {
        const { groupId, groupName, apiKey } = message;
        const route = "route" in message ? message.route : undefined;
        const inspectionId = "inspectionId" in message ? message.inspectionId : undefined;
        if (apiKey === requestId || apiKey === to.readyId || apiKey === session.sessionId) return;
        const current = inspection;
        if (inspectionId !== undefined) {
            if (!route || !current || current.completed || current.id !== inspectionId || requestId === inspectionId || pending.has(requestId) || current.requests.has(requestId) ||
                current.states[route.purpose] !== "never_connected") return;
            if (route.purpose === "image" ? groupId !== current.imageGroupId :
                groupId === current.imageGroupId || route.protocol !== "responses") return;
            current.requests.add(requestId);
            current.states[route.purpose] = "unavailable";
        } else {
            if (request?.kind !== "confirm-group" || request.saving || request.groupId !== groupId) return;
            if ("keyId" in message) {
                if (request.route || request.keyId !== message.keyId) return;
            } else if (!route || request.keyId || request.route?.purpose !== route.purpose || request.route.protocol !== route.protocol || request.route.modelId !== route.modelId) return;
            request.stopWaiting();
            request.saving = true;
        }
        const label = route?.purpose === "text" ? "GPT" : route?.purpose === "image" ? "画图" : "主站密钥";
        if (inspectionId !== undefined) {
            if (!current?.error) notifyAutomatic(`正在接入 ${label}…`);
        } else {
            if (manualNotificationId) toast.dismiss(manualNotificationId);
            manualNotificationId = requestId;
            toast.info(`正在接入 ${label}…`, { ...notificationPosition, ...workbenchMessageOptions.info, id: requestId });
        }
        const signal = request?.signal ?? session.controller.signal;
        const isCurrent = () => active() && (inspectionId === undefined ? pending.get(requestId) === request : inspection === current && !current?.completed);
        const code = await connectUseGoodAI({ accountId: session.accountId, groupId, groupName, apiKey, ...route }, {
            signal,
            isCurrent,
        }, request?.snapshot);
        if (!isCurrent()) { toast.dismiss(requestId); return; }
        if (inspectionId !== undefined && current) {
            if (code) current.error = `连接失败：${useGoodAIErrorText(code)}`;
            else if (!current.error) notifyAutomatic(`已接入 ${label}：${groupName}，正在完成连接…`);
        } else if (code) toast.error(`连接失败：${useGoodAIErrorText(code)}`, { ...notificationPosition, ...workbenchMessageOptions.error, id: requestId });
        else toast.success(`已接入 ${label}：${groupName}`, { ...notificationPosition, ...workbenchMessageOptions.success, id: requestId });
        send(to, "group-result", requestId, { ...scope, ...(code ? { ok: false, code, retryable: code === "STORAGE_FAILED" || code === "CONNECTION_CHANGED" } : { ok: true }) });
        request?.finish(undefined, code);
    }
}
