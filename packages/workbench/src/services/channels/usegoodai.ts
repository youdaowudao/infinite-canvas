import { ModelExecutionError } from "@infinite-canvas/shared/model-http";
import type { ModelChannel } from "@infinite-canvas/shared/channels";
import type { ModelExecutionConfig } from "@infinite-canvas/shared/model-execution";
import { isUseGoodAIManagedId, isUseGoodAIVisualModel, USEGOODAI_API_URL, useGoodAIChannelId } from "@workbench/constant/usegoodai";
import { detectChannelModel } from "@workbench/lib/model-utils";
import { callScriptsReady } from "@workbench/stores/use-call-script-store";
import { createModelChannel, encodeGroupModel, getModelConfigIssue, showUseGoodAIChannel, useConfigStore } from "@workbench/stores/use-config-store";
import { saveUseGoodAIChannel } from "./browser";
import { channels } from "./runtime";

const connectionLock = "infinite-canvas:usegoodai-connection";
let changes: BroadcastChannel | undefined;

function managedChannel(items: ModelChannel[]) {
    return items.find((item) => isUseGoodAIManagedId(item.id));
}

async function readChannels() {
    const saved = await channels.load();
    if (saved === null) throw new Error("Channels unavailable");
    return saved;
}

function hasManualConfig(items: ModelChannel[]) {
    return items.some((item) => !isUseGoodAIManagedId(item.id) &&
        item.groups.some((group) => group.apiKey || group.hasApiKey || group.models.length));
}

function usable(channel: ModelChannel) {
    const config = { ...useConfigStore.getState().config, channels: [channel] };
    const [group] = channel.groups;
    return channel.baseUrl === USEGOODAI_API_URL && channel.groups.length === 1 &&
        group.id === channel.id && Boolean(group.apiKey) && group.models.some((model) =>
            model.capability === "image" && !getModelConfigIssue(config, encodeGroupModel(group.id, model.name)));
}

function visibleConnection() {
    return managedChannel(useConfigStore.getState().config.channels);
}

async function reloadManagedChannel() {
    const visible = visibleConnection();
    if (!visible) return;
    const saved = managedChannel(await channels.load() ?? []);
    if (visible !== visibleConnection()) return;
    // 已打开的标签页保持自己的账号，换账号后要重新连接。
    showUseGoodAIChannel(saved?.id === visible.id ? createModelChannel(saved) : undefined);
}

export function watchUseGoodAIConnection(attached: boolean) {
    const saved = visibleConnection();
    if (saved) showUseGoodAIChannel(attached ? undefined : saved, !attached);
    const refresh = () => void reloadManagedChannel().catch(() => undefined);
    if (typeof BroadcastChannel !== "undefined") {
        changes = new BroadcastChannel(connectionLock);
        changes.onmessage = refresh;
    }
    // Cover startup and tabs that were suspended during a connection change.
    window.addEventListener("pageshow", refresh);
    document.addEventListener("visibilitychange", () => {
        if (document.visibilityState === "visible") refresh();
    });
    refresh();
}

export async function assertUseGoodAIConnection(config: ModelExecutionConfig) {
    const { groupId, apiKey } = config;
    if (!groupId || !isUseGoodAIManagedId(groupId)) return;
    const saved = managedChannel(await channels.load().catch(() => null) ?? []);
    if (visibleConnection()?.id !== groupId || saved?.id !== groupId || saved.groups[0]?.apiKey !== apiKey) {
        throw new ModelExecutionError("MODEL_CONFIG_MISSING");
    }
}

export type UseGoodAIScope = { accountId: string; groupId: string };
export type UseGoodAIKey = UseGoodAIScope & { apiKey: string };
export type UseGoodAIInspection = "configured" | "empty" | "manual_required" | "storage_failed";
export type UseGoodAIConnectionError = "MODEL_LIST_AUTH" | "MODEL_LIST_LIMITED" | "MODEL_LIST_CONNECTION" | "MODEL_LIST_FAILED" |
    "NO_USABLE_MODELS" | "STORAGE_FAILED" | "MANUAL_REQUIRED" | "CANCELLED" | "CONNECTION_CHANGED";

function inspectSaved(current: ModelChannel[], id: string) {
    const managed = current.filter((item) => isUseGoodAIManagedId(item.id));
    if (managed.length === 1 && managed[0].id === id && usable(managed[0])) {
        showUseGoodAIChannel(createModelChannel(managed[0]), true);
        return "configured";
    }
    if (managed.length || hasManualConfig(current) || hasManualConfig(useConfigStore.getState().config.channels)) return "manual_required";
    return "empty";
}

export async function inspectUseGoodAI({ accountId, groupId }: UseGoodAIScope): Promise<UseGoodAIInspection> {
    try {
        const [saved] = await Promise.all([readChannels(), callScriptsReady]);
        const status = inspectSaved(saved, useGoodAIChannelId(accountId, groupId));
        return status === "empty" && !navigator.locks ? "storage_failed" : status;
    } catch {
        return "storage_failed";
    }
}

function managedSnapshot(current: ModelChannel[]) {
    return JSON.stringify(current.filter((item) => isUseGoodAIManagedId(item.id)));
}

export async function readUseGoodAIImportSnapshot() {
    return managedSnapshot(await readChannels());
}

type ManualImport = { snapshot: string; signal: AbortSignal; isCurrent: () => boolean };

export async function connectUseGoodAI({ accountId, groupId, apiKey }: UseGoodAIKey, manual?: ManualImport): Promise<UseGoodAIConnectionError | undefined> {
    const id = useGoodAIChannelId(accountId, groupId);
    const active = () => !manual || (!manual.signal.aborted && manual.isCurrent());
    const isEmpty = (current: ModelChannel[]) => !managedChannel(current) && !hasManualConfig(current) &&
        !hasManualConfig(useConfigStore.getState().config.channels);
    const channel = createModelChannel({
        id, name: `UseGoodAI · 账号 ${accountId}`, baseUrl: USEGOODAI_API_URL,
        groups: [{ id, name: `画图分组 ${groupId}`, apiKey, models: [] }],
    });
    const validate = async (): Promise<UseGoodAIConnectionError | undefined> => {
        const group = channel.groups[0];
        try {
            const names = await channels.listModels(channel, group, "openai", manual?.signal);
            group.models = [...new Set(names.filter((name) => typeof name === "string" && name.trim()))]
                .map(detectChannelModel).filter(isUseGoodAIVisualModel);
        } catch (error) {
            if (!active()) return "CANCELLED";
            if (error instanceof ModelExecutionError &&
                (error.code === "MODEL_LIST_AUTH" || error.code === "MODEL_LIST_LIMITED" || error.code === "MODEL_LIST_CONNECTION")) return error.code;
            return "MODEL_LIST_FAILED";
        }
        if (!active()) return "CANCELLED";
        if (!usable(channel)) return "NO_USABLE_MODELS";
    };
    try {
        await callScriptsReady;
        // 手动候选拉取模型期间不占用其他窗口的连接锁。提交时再比较原关联。
        if (manual) {
            if (!active()) return "CANCELLED";
            const error = await validate();
            if (error) return error;
        }
        return await navigator.locks.request(connectionLock, { signal: manual?.signal }, async () => {
            if (!active()) return "CANCELLED";
            if (!manual) {
                const status = inspectSaved(await readChannels(), id);
                if (status === "configured") return;
                if (status !== "empty") return "MANUAL_REQUIRED";
                const error = await validate();
                if (error) return error;
            }
            const saved = await saveUseGoodAIChannel(channel, {
                accepts: manual ? (current) => managedSnapshot(current) === manual.snapshot : isEmpty,
                signal: manual?.signal,
                isCurrent: active,
            });
            if (!saved) {
                if (manual) return "CONNECTION_CHANGED";
                return inspectSaved(await readChannels(), id) === "configured" ? undefined : "MANUAL_REQUIRED";
            }
            showUseGoodAIChannel(channel, true);
            changes?.postMessage(null);
        });
    } catch {
        return active() ? "STORAGE_FAILED" : "CANCELLED";
    }
}

export async function disconnectUseGoodAI(id: string) {
    await navigator.locks.request(connectionLock, async () => {
        const saved = managedChannel(await channels.load() ?? []);
        if (saved?.id === id) {
            await saveUseGoodAIChannel();
            changes?.postMessage(null);
        }
        if (visibleConnection()?.id === id) showUseGoodAIChannel();
    });
}
