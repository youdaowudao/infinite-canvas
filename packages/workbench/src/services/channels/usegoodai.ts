import type { VideoRelaySpec } from "@infinite-canvas/shared/channels";
import { ModelExecutionError } from "@infinite-canvas/shared/model-http";
import type { ChannelModel, ModelChannel } from "@infinite-canvas/shared/channels";
import type { ModelExecutionConfig, TextAgentProtocol } from "@infinite-canvas/shared/model-execution";
import {
    isUseGoodAIManagedId, USEGOODAI_API_URL, USEGOODAI_DEFAULT_IMAGE_MODEL,
    useGoodAIAccountId, useGoodAIChannelId, type UseGoodAIPurpose,
} from "@workbench/constant/usegoodai";
import { cachedUseGoodAIVideoSpec, preserveRecoveredVideoSpec, recoveredVideoSpecs, defaultCallScriptId, detectUseGoodAIModel, isNanoBananaModel, normalizeUseGoodAIModel, refreshUseGoodAINanoPurpose, useGoodAIScriptIssue } from "@workbench/lib/model-utils";
import { callScriptsReady, callScriptsLoaded, callScriptSource, listCallScripts, useCallScriptStore } from "@workbench/stores/use-call-script-store";
import { createModelChannel, decodeGroupModel, encodeGroupModel, getModelConfigIssue, isUsableModel, showUseGoodAIChannels, useConfigStore } from "@workbench/stores/use-config-store";
import { channels } from "./runtime";
import { openUseGoodAIAccount, readUseGoodAIAccount, readUseGoodAILegacyTarget, updateLegacyUseGoodAIAccount, updateUseGoodAIAccount, type AccountGuard, type LegacyImportSnapshot, type UseGoodAIAccount } from "./usegoodai-storage";

const connectionLock = "infinite-canvas:usegoodai-connection";
let changes: BroadcastChannel | undefined;
let activeAccount: string | undefined;
let legacyHost = false;
let modelAuthority = new AbortController();
let visibilityRevision = 0;
// 本次页面已发起连接的分组由原连接流程获取目录，后台同步不与其竞争。
const connectionCatalogIds = new Set<string>();
const catalogMaintenance = new AbortController();

export type UseGoodAIScope = { accountId: string; groupId: string };
export type UseGoodAIKey = UseGoodAIScope & { apiKey: string };
export type UseGoodAIRoute =
    | { purpose: "image"; protocol: "model-list"; modelId?: string }
    | { purpose: "text"; protocol: TextAgentProtocol; modelId: string };
export type UseGoodAIConnect = UseGoodAIKey & { groupName: string } & (UseGoodAIRoute | { purpose?: never; protocol?: never; modelId?: never });
export type UseGoodAIInspection = "configured" | "empty" | "manual_required" | "storage_failed";
export type UseGoodAIPurposeStatus = "restored" | "never_connected" | "disabled" | "unavailable";
export type UseGoodAIConnectionError = "MODEL_LIST_AUTH" | "MODEL_LIST_LIMITED" | "MODEL_LIST_CONNECTION" | "MODEL_LIST_FAILED" |
    "NO_USABLE_MODELS" | "STORAGE_FAILED" | "MANUAL_REQUIRED" | "CANCELLED" | "CONNECTION_CHANGED";

function setVisible(account?: UseGoodAIAccount, replaceImage = false) {
    visibilityRevision++;
    showUseGoodAIChannels(account, { allowAutomaticText: !legacyHost, replaceImage });
}

export async function activateUseGoodAIAccount(accountId: string, guard: AccountGuard, legacy = false) {
    if (!guard.isCurrent()) return;
    legacyHost = legacy;
    const previousAccount = activeAccount;
    if (changeActiveAccount(accountId) && previousAccount) setVisible();
    const revision = visibilityRevision;
    const current = await openUseGoodAIAccount(accountId, guard);
    if (!guard.isCurrent() || activeAccount !== accountId) return;
    // 另一笔本页写入已发布了更新的快照时，旧读取结果不能回滚它。
    if (current && revision === visibilityRevision) setVisible(current.record);
    return current;
}

function changeActiveAccount(accountId: string) {
    if (activeAccount === accountId) return false;
    cancelUseGoodAIAccountWork();
    activeAccount = accountId;
    return true;
}

export function cancelUseGoodAIAccountWork() {
    modelAuthority.abort();
    modelAuthority = new AbortController();
}

async function reloadManagedChannels(isCurrent = () => true) {
    const id = activeAccount;
    if (!id) return;
    const revision = visibilityRevision;
    const account = await readUseGoodAIAccount(id);
    if (activeAccount === id && revision === visibilityRevision && isCurrent()) setVisible(account);
}

export async function watchUseGoodAIConnection(attached: boolean) {
    if (!attached) {
        const saved = await openUseGoodAIAccount();
        if (saved) {
            activeAccount = saved.id;
            setVisible(saved.record);
        }
    }
    const refresh = () => void reloadManagedChannels().catch(() => undefined);
    if (typeof BroadcastChannel !== "undefined") {
        changes = new BroadcastChannel(connectionLock);
        changes.onmessage = refresh;
    }
    window.addEventListener("pageshow", refresh);
    document.addEventListener("visibilitychange", () => {
        if (document.visibilityState === "visible") refresh();
    });
}

function catalogIdle() {
    return new Promise<void>((resolve) => {
        if (typeof window.requestIdleCallback === "function") window.requestIdleCallback(() => resolve());
        else window.requestAnimationFrame(() => window.setTimeout(resolve, 0));
    });
}

/** 手工连接快照可能依赖其他分组，读取快照前停止本次维护，不中断其他任务。 */
export function cancelUseGoodAIModelRefresh() {
    catalogMaintenance.abort();
}

/** 仅在 Web 启动完成后静默刷新已恢复的受管分组，不走重新接入流程。 */
export async function refreshUseGoodAIModels() {
    if (!callScriptsLoaded) return;
    const accountId = activeAccount;
    if (!accountId || catalogMaintenance.signal.aborted) return;
    const page = new AbortController();
    window.addEventListener("pagehide", () => page.abort(), { once: true, signal: page.signal });
    const accountSignal = modelAuthority.signal;
    const signal = AbortSignal.any([page.signal, accountSignal, catalogMaintenance.signal]);
    const accountCurrent = () => !page.signal.aborted && !accountSignal.aborted && activeAccount === accountId;
    const active = () => !signal.aborted && accountCurrent();
    try {
        await catalogIdle();
        if (!active()) return;
        const restored = useConfigStore.getState().config.channels.filter((channel) => useGoodAIAccountId(channel.id) === accountId);
        for (const channel of restored) {
            const group = channel.groups[0];
            const isCurrent = () => active() && !connectionCatalogIds.has(channel.id) &&
                useConfigStore.getState().config.channels.some((item) => item.id === channel.id && item.groups[0]?.apiKey === group.apiKey);
            if (!group.apiKey || !isCurrent()) continue;
            try {
                let videoModels: ReadonlyMap<string, VideoRelaySpec> | undefined;
                let unverifiedVideo: ReadonlySet<string> | undefined;
                let videoComplete = true;
                const names = new Set(await channels.listModels(channel, group, "openai", signal, (value, unverified, complete = true) => {
                    videoModels = value;
                    unverifiedVideo = unverified;
                    videoComplete = complete;
                }, true));
                if (!isCurrent()) continue;
                await catalogIdle();
                if (!isCurrent()) continue;
                const { scripts, pluginScripts } = useCallScriptStore.getState();
                const customScripts = [...scripts, ...pluginScripts];
                const liveGroup = useConfigStore.getState().config.channels.find((item) => item.id === channel.id)?.groups[0];
                if (!liveGroup || JSON.stringify(liveGroup.models) !== JSON.stringify(group.models)) continue;
                const models = liveGroup.models.filter((model) => names.delete(model.name) || !videoComplete || !videoModels && (isNanoBananaModel(model.name) || cachedUseGoodAIVideoSpec(model))).map((model) => {
                    if (!videoComplete || !videoModels || unverifiedVideo?.has(model.name)) return preserveRecoveredVideoSpec(model);
                    recoveredVideoSpecs.set(model, videoModels.get(model.name) ?? null);
                    const next = refreshUseGoodAINanoPurpose(model, videoModels, customScripts);
                    if (next !== model) return next;
                    const { videoSpec: _previous, ...existing } = model;
                    const spec = videoModels.get(model.name);
                    return spec ? { ...existing, videoSpec: spec } : existing;
                });
                for (const name of names) {
                    if (!videoComplete && !isNanoBananaModel(name)) continue;
                    models.push(detectUseGoodAIModel(name, !videoComplete || isNanoBananaModel(name) && unverifiedVideo?.has(name) ? undefined : videoModels, customScripts));
                }
                const original = JSON.stringify(group.models);
                if (JSON.stringify(models) === original) continue;
                const revision = visibilityRevision;
                const saved = await updateUseGoodAIAccount(accountId, { signal, isCurrent }, (record) => {
                    const current = record.channels.find((item) => item.id === channel.id)?.groups[0];
                    if (!current || current.apiKey !== group.apiKey || record.invalidChannelIds?.includes(channel.id) ||
                        JSON.stringify(current.models.map((model) => normalizeUseGoodAIModel(model, [...useCallScriptStore.getState().scripts, ...useCallScriptStore.getState().pluginScripts]))) !== original) return;
                    const replacement = { ...channel, groups: [{ ...current, models }] };
                    return { ...record, selected: refreshNanoSelections(record, replacement), channels: record.channels.map((item) => item.id === channel.id ? replacement : item) };
                });
                if (saved) {
                    changes?.postMessage(null);
                    // 已提交的事务即使遇到用户开始连接，也要发布当前账号的最新状态。
                    if (accountCurrent()) {
                        if (revision === visibilityRevision) setVisible(saved);
                        else await reloadManagedChannels(accountCurrent);
                    }
                }
            } catch {
                // 名单维护失败不影响原连接，也不触发重连或重试。
            }
        }
    } finally {
        page.abort();
    }
}

export function hasUseGoodAIAccount() {
    return Boolean(activeAccount);
}

export function getUseGoodAIAccountSignal() {
    return modelAuthority.signal;
}

export async function assertUseGoodAIConnection(config: ModelExecutionConfig) {
    const { groupId, apiKey } = config;
    if (!groupId || !isUseGoodAIManagedId(groupId)) return;
    const accountId = useGoodAIAccountId(groupId);
    const saved = accountId && await readUseGoodAIAccount(accountId).catch(() => null);
    const visible = useConfigStore.getState().config.channels.find((channel) => channel.id === groupId);
    const group = saved && saved.channels.find((channel) => channel.id === groupId)?.groups[0];
    if (!accountId || activeAccount !== accountId || visible?.groups[0]?.apiKey !== apiKey ||
        (saved && saved.invalidChannelIds?.includes(groupId)) || !group || group.apiKey !== apiKey || !group.models.some((model) => model.name === config.model)) {
        throw new ModelExecutionError("MODEL_CONFIG_MISSING");
    }
}

function preferredModel(channel: ModelChannel, purpose: UseGoodAIPurpose, requested?: string) {
    const config = { ...useConfigStore.getState().config, channels: [channel] };
    const group = channel.groups[0];
    if (channel.baseUrl !== USEGOODAI_API_URL || !group?.apiKey || group.id !== channel.id) return;
    const usable = group.models.filter((item) => {
        if (item.capability !== purpose) return false;
        const value = encodeGroupModel(group.id, item.name);
        return purpose === "image" ? isUsableModel(config, value, "image") : !getModelConfigIssue(config, value);
    });
    const preferred = requested ?? (purpose === "image" ? USEGOODAI_DEFAULT_IMAGE_MODEL : undefined);
    return usable.find((item) => item.name === preferred) ?? (requested ? undefined : usable[0]);
}

function refreshNanoSelections(record: UseGoodAIAccount, channel: ModelChannel) {
    const selected = { ...record.selected };
    const { config, startupImageFallback } = useConfigStore.getState();
    const currentImage = config.imageModel !== startupImageFallback ? decodeGroupModel(config.imageModel) : undefined;
    for (const purpose of ["image", "text"] as const) {
        const previous = purpose === "image" && record.selected.image === undefined
            ? currentImage && { channelId: currentImage.groupId, modelId: currentImage.model } : selectionFor(record, purpose);
        if (previous?.channelId !== channel.id || !isNanoBananaModel(previous.modelId)) continue;
        const next = channel.groups[0].models.find((model) => model.name === previous.modelId);
        if (next?.capability === purpose || !next && !record.channels.find(({ id }) => id === channel.id)?.groups[0]?.models.some(({ name }) => name === previous.modelId)) continue;
        const fallback = purpose === "image" ? preferredModel(channel, purpose) : undefined;
        selected[purpose] = fallback ? { ...previous, modelId: fallback.name } : null;
    }
    return selected;
}

function selectionFor(record: UseGoodAIAccount, purpose: UseGoodAIPurpose) {
    const selected = record.selected[purpose];
    if (selected !== undefined) return selected;
    // 旧版只有一个画图分组，迁入后可沿用，不需要为恢复改写记录。
    if (purpose === "image") {
        const legacy = record.channels.find((channel) => !record.invalidChannelIds?.includes(channel.id) && !record.catalogOnlyChannelIds?.includes(channel.id) && channel.groups[0]?.models.some((item) => item.capability === "image"));
        const model = legacy && preferredModel(legacy, purpose);
        if (legacy && model) return { channelId: legacy.id, modelId: model.name };
    }
}

function inspectPurpose(record: UseGoodAIAccount, purpose: UseGoodAIPurpose): UseGoodAIPurposeStatus {
    const selection = selectionFor(record, purpose);
    if (selection && !record.invalidChannelIds?.includes(selection.channelId)) {
        const channel = record.channels.find((item) => item.id === selection.channelId);
        if (channel && preferredModel(channel, purpose, selection.modelId)) return "restored";
    }
    // 断开、旧偏好、手工渠道和旧账号标记不再阻止下一次打开自动接入。
    return "never_connected";
}

export async function inspectUseGoodAIPurposes(accountId: string, imageGroupId: string | undefined, guard: AccountGuard) {
    await callScriptsReady;
    const current = await activateUseGoodAIAccount(accountId, guard);
    if (!current) return undefined;
    const supported = (status: UseGoodAIPurposeStatus) => status === "never_connected" && !navigator.locks ? "unavailable" : status;
    const imageId = imageGroupId ? useGoodAIChannelId(accountId, imageGroupId) : undefined;
    return {
        image: imageId ? supported(inspectPurpose(current.record, "image")) : "unavailable" as const,
        text: supported(inspectPurpose(current.record, "text")),
    };
}

export async function inspectUseGoodAI({ accountId, groupId }: UseGoodAIScope, guard: AccountGuard): Promise<UseGoodAIInspection> {
    try {
        await callScriptsReady;
        const current = await activateUseGoodAIAccount(accountId, guard, true);
        if (!current) return "manual_required";
        const id = useGoodAIChannelId(accountId, groupId);
        const status = inspectPurpose(current.record, "image");
        if (status === "restored" && selectionFor(current.record, "image")?.channelId === id) return "configured";
        if (status === "never_connected") return navigator.locks ? "empty" : "storage_failed";
        return "manual_required";
    } catch {
        return "storage_failed";
    }
}

function connectionSnapshot(record: UseGoodAIAccount, id: string, purpose?: UseGoodAIPurpose) {
    // 对象中的缺省值会被省略，显式 null（用户断开）保留，不能在 JSON 数组中混为同一个值。
    return JSON.stringify({ channel: record.channels.find((channel) => channel.id === id),
        selection: purpose ? { value: selectionFor(record, purpose) } : { image: selectionFor(record, "image"), text: selectionFor(record, "text") },
        disconnected: record.disconnected.includes(id), invalid: record.invalidChannelIds?.includes(id) === true });
}

export async function readUseGoodAISnapshot(accountId: string, groupId: string, purpose?: UseGoodAIPurpose) {
    if (activeAccount === accountId) cancelUseGoodAIModelRefresh();
    return connectionSnapshot(await readUseGoodAIAccount(accountId), useGoodAIChannelId(accountId, groupId), purpose);
}

export async function connectUseGoodAI(data: UseGoodAIConnect, guard: AccountGuard, snapshot?: string | LegacyImportSnapshot): Promise<UseGoodAIConnectionError | undefined> {
    const { accountId, groupId, groupName, purpose, apiKey, modelId } = data;
    if (data.purpose === "text" && (data.protocol !== "responses" || !data.modelId.trim())) return "NO_USABLE_MODELS";
    if (!purpose && typeof snapshot !== "string") return "MANUAL_REQUIRED";
    const id = useGoodAIChannelId(accountId, groupId);
    const legacy = snapshot && typeof snapshot === "object" ? snapshot : undefined;
    const accountSignal = modelAuthority.signal;
    const active = () => !accountSignal.aborted && (legacy || activeAccount === accountId)
        && !guard.signal?.aborted && guard.isCurrent();
    const authority = { ...guard, isCurrent: active };
    if (active()) connectionCatalogIds.add(id);
    const channel = createModelChannel({ id, name: groupName, baseUrl: USEGOODAI_API_URL, groups: [{ id, name: groupName, apiKey, models: [] }] });
    const group = channel.groups[0];
    let names: string[] = [];
    let videoModels: ReadonlyMap<string, VideoRelaySpec> | undefined;
    let unverifiedVideo: ReadonlySet<string> | undefined;
    let videoComplete = true;
    const incompleteNano = (name: string) => isNanoBananaModel(name) && (!videoModels || !videoComplete || unverifiedVideo?.has(name));
    const checkingExistingImage = () => purpose === "image" && (modelId ? incompleteNano(modelId) : !videoModels || !videoComplete || [...(unverifiedVideo ?? [])].some(isNanoBananaModel));
    const validate = async (): Promise<UseGoodAIConnectionError | undefined> => {
        try {
            names = await channels.listModels(channel, group, "openai", guard.signal, (models, unverified, complete = true) => {
                videoModels = models;
                unverifiedVideo = unverified;
                videoComplete = complete;
            });
            const unique = [...new Set(names.filter((name) => typeof name === "string" && name.trim()))];
            if (data.purpose === "text" && !unique.includes(data.modelId)) return "NO_USABLE_MODELS";
            group.models = unique.map((name) => data.purpose === "text" && name === data.modelId && !isNanoBananaModel(name)
                ? { name, capability: "text", scriptId: "openai-text" }
                : detectUseGoodAIModel(name, incompleteNano(name) ? undefined : videoModels, [...useCallScriptStore.getState().scripts, ...useCallScriptStore.getState().pluginScripts]));
        } catch (error) {
            if (!active()) return "CANCELLED";
            if (error instanceof ModelExecutionError &&
                (error.code === "MODEL_LIST_AUTH" || error.code === "MODEL_LIST_LIMITED" || error.code === "MODEL_LIST_CONNECTION")) return error.code;
            return "MODEL_LIST_FAILED";
        }
        if (!active()) return "CANCELLED";
        if ((!group.models.length || modelId && !names.includes(modelId)) && !checkingExistingImage()) return "NO_USABLE_MODELS";
        // 最终脚本检查在合并后执行，否则隐藏默认脚本会挡住有效的手选脚本。
        if (purpose && !checkingExistingImage() && !group.models.some((item) => item.capability === purpose && (!modelId || item.name === modelId))) return "NO_USABLE_MODELS";
    };
    try {
        await callScriptsReady;
        if (!callScriptsLoaded) return "NO_USABLE_MODELS";
        if (!active()) return "CANCELLED";
        const legacyTarget = legacy && legacy.accountId !== accountId ? await readUseGoodAILegacyTarget(accountId) : undefined;
        if (snapshot !== undefined) {
            const error = await validate();
            if (error) return error;
        }
        return await navigator.locks.request(connectionLock, { signal: guard.signal }, async () => {
            if (!active()) return "CANCELLED";
            let expected = typeof snapshot === "string" ? snapshot : undefined;
            if (snapshot === undefined) {
                if (!purpose) return "MANUAL_REQUIRED";
                const current = await openUseGoodAIAccount(accountId, authority);
                if (!current || !active()) return "CANCELLED";
                const state = inspectPurpose(current.record, purpose);
                const selected = selectionFor(current.record, purpose);
                if (state === "restored" && selected?.channelId === id) return;
                if (state !== "never_connected") return "MANUAL_REQUIRED";
                const error = await validate();
                if (error) return error;
                expected = connectionSnapshot(current.record, id, purpose);
            }
            let conflict: UseGoodAIConnectionError = "CONNECTION_CHANGED";
            const update = (record: UseGoodAIAccount) => {
                if (!legacy && connectionSnapshot(record, id, purpose) !== expected) return;
                if (purpose === "text" && callScriptSource("openai-text") !== "builtin") {
                    conflict = "NO_USABLE_MODELS";
                    return;
                }
                const previousChannel = record.channels.find((item) => item.id === id);
                const previous = previousChannel?.groups[0];
                if (legacy && previousChannel && previous) {
                    channel.name = previousChannel.name;
                    group.name = previous.name;
                }
                // 通用导入保留两种已有用途；指定用途替换只保护另一用途。
                for (const other of ["image", "text"] as const) {
                    if (other === purpose) continue;
                    const selection = selectionFor(record, other);
                    if (selection?.channelId === id && (selection.modelId === modelId || !names.includes(selection.modelId) && !incompleteNano(selection.modelId))) {
                        conflict = "NO_USABLE_MODELS";
                        return;
                    }
                }
                const merged = new Map(group.models.map((item) => [item.name, item]));
                const visible = previous?.apiKey === group.apiKey ? useConfigStore.getState().config.channels.find((entry) => entry.id === id)?.groups[0] : undefined;
                for (const item of previous?.models ?? []) {
                    const fresh = merged.get(item.name);
                    const current = visible?.apiKey === group.apiKey ? visible.models.find((model) => model.name === item.name) : undefined;
                    const known = current ?? item;
                    if (incompleteNano(item.name) || previous?.apiKey === group.apiKey && cachedUseGoodAIVideoSpec(known) && (!videoModels || !videoComplete || unverifiedVideo?.has(item.name))) {
                        merged.set(item.name, preserveRecoveredVideoSpec(item, known));
                        continue;
                    }
                    if (!fresh || purpose === "text" && item.name === modelId) continue;
                    const customScripts = [...useCallScriptStore.getState().scripts, ...useCallScriptStore.getState().pluginScripts];
                    const custom = customScripts.some((script) => script.id === item.scriptId);
                    const automatic = !custom && (!item.scriptId || item.scriptId === defaultCallScriptId(item.name, item.capability) ||
                        (item.capability === "video" && item.scriptId === "usegoodai-video"));
                    const protectedChoice = fresh.capability === item.capability && !automatic;
                    const previousProtection = !isNanoBananaModel(item.name) && item.name !== modelId && item.capability !== "video" && fresh.capability !== "video" &&
                        (!purpose || purpose === "text" || item.capability === "text");
                    if (protectedChoice || previousProtection) {
                        const { videoSpec: _previousSpec, ...previousModel } = item;
                        merged.set(item.name, normalizeUseGoodAIModel({ ...previousModel, ...(fresh.videoSpec ? { videoSpec: fresh.videoSpec } : {}) }, customScripts));
                    }
                }
                group.models = [...merged.values()];
                const selected = refreshNanoSelections(record, channel);
                if (!purpose) {
                    for (const currentPurpose of ["image", "text"] as const) {
                        const previous = selectionFor({ ...record, selected }, currentPurpose);
                        if (previous?.channelId === id && !preferredModel(channel, currentPurpose, previous.modelId)) {
                            conflict = "NO_USABLE_MODELS";
                            return;
                        }
                    }
                    // 换同组 Key 不得丢弃用户实际使用的模型（包括普通选择器保存的视频、音频或文本偏好）。
                    const config = useConfigStore.getState().config;
                    for (const capability of ["image", "text", "video", "audio"] as const) {
                        const value = config[`${capability}Model`];
                        const selected = decodeGroupModel(value);
                        if (selected?.groupId !== id || getModelConfigIssue(config, value)) continue;
                        const model = group.models.find((item) => item.name === selected.model);
                        const changedNano = model && isNanoBananaModel(model.name) && !incompleteNano(model.name) && model.capability !== capability;
                        if (changedNano) continue;
                        if (!model || model.capability !== capability || getModelConfigIssue({ ...config, channels: [channel] }, value)) {
                            conflict = "NO_USABLE_MODELS";
                            return;
                        }
                    }
                    return { ...record, selected, channels: [...record.channels.filter((item) => item.id !== id), channel],
                        catalogOnlyChannelIds: previousChannel ? record.catalogOnlyChannelIds : [...new Set([...(record.catalogOnlyChannelIds ?? []), id])],
                        disconnected: record.disconnected.filter((item) => item !== id),
                        invalidChannelIds: record.invalidChannelIds?.filter((item) => item !== id) };
                }
                const existingSelection = checkingExistingImage() ? selectionFor(record, "image") : undefined;
                const previousImage = existingSelection?.channelId === id && incompleteNano(existingSelection.modelId) ? existingSelection.modelId : undefined;
                const model = preferredModel(channel, purpose, modelId ?? previousImage);
                if (!model) {
                    conflict = "NO_USABLE_MODELS";
                    return;
                }
                return {
                    ...record,
                    channels: [...record.channels.filter((item) => item.id !== id), channel],
                    selected: { ...selected, [purpose]: { channelId: id, modelId: model.name, explicit: snapshot !== undefined } },
                    catalogOnlyChannelIds: record.catalogOnlyChannelIds?.filter((channelId) => channelId !== id),
                    textPreferenceRevision: purpose === "text" ? crypto.randomUUID() : record.textPreferenceRevision,
                    disconnected: record.disconnected.filter((item) => item !== id),
                    invalidChannelIds: record.invalidChannelIds?.filter((item) => item !== id),
                    automaticBlocked: purpose === "image" || snapshot !== undefined ? false : record.automaticBlocked,
                };
            };
            const saved = legacy ? await updateLegacyUseGoodAIAccount(accountId, legacy, legacyTarget, authority, update) :
                await updateUseGoodAIAccount(accountId, authority, update);
            if (!saved) return conflict;
            if (active()) {
                if (legacy) legacyHost = true;
                changeActiveAccount(accountId);
                setVisible(saved, purpose === "image");
            }
            changes?.postMessage(null);
        });
    } catch {
        return active() ? "STORAGE_FAILED" : "CANCELLED";
    }
}

export async function selectUseGoodAIGroup(id: string, purpose: UseGoodAIPurpose, modelId?: string) {
    const accountId = useGoodAIAccountId(id);
    if (!accountId || activeAccount !== accountId || (purpose === "text" && !modelId)) return;
    const signal = modelAuthority.signal;
    const guard = { signal, isCurrent: () => !signal.aborted };
    const saved = await updateUseGoodAIAccount(accountId, guard, (record) => {
        const channel = record.channels.find((item) => item.id === id);
        const model = channel && preferredModel(channel, purpose, modelId);
        if (model) return { ...record, selected: { ...record.selected, [purpose]: { channelId: id, modelId: model.name, explicit: true } },
            textPreferenceRevision: purpose === "text" ? crypto.randomUUID() : record.textPreferenceRevision };
    });
    if (saved && guard.isCurrent()) setVisible(saved, purpose === "image");
    if (saved) changes?.postMessage(null);
}

export async function selectUseGoodAIModelScript(id: string, model: ChannelModel) {
    const accountId = useGoodAIAccountId(id);
    if (!accountId || activeAccount !== accountId) return;
    const issue = useGoodAIScriptIssue(model.name, listCallScripts().find((script) => script.id === model.scriptId), callScriptSource(model.scriptId ?? "") === "builtin");
    if (issue) throw new ModelExecutionError("MODEL_PARAMETER_INVALID", issue);
    const signal = modelAuthority.signal;
    const guard = { signal, isCurrent: () => !signal.aborted };
    const saved = await updateUseGoodAIAccount(accountId, guard, (record) => {
        const channel = record.channels.find((item) => item.id === id);
        const current = channel?.groups[0].models.find((item) => item.name === model.name && item.capability === model.capability);
        if (!channel || !current || getModelConfigIssue({ ...useConfigStore.getState().config, channels: [channel] }, encodeGroupModel(id, model.name), undefined, model.scriptId)) return;
        const channels = record.channels.map((item) => item.id === id ? { ...item, groups: item.groups.map((group) => ({
            ...group, models: group.models.map((current) => current.name === model.name ? { ...current, scriptId: model.scriptId } : current),
        })) } : item);
        return { ...record, channels };
    });
    if (saved && guard.isCurrent()) setVisible(saved);
    if (saved) changes?.postMessage(null);
}

/** 仅记录本网关拒绝的、仍属于当前账号和渠道的同一把 Key；不触发重连或重试。 */
export async function markUseGoodAIKeyInvalid(id: string, apiKey: string) {
    const accountId = useGoodAIAccountId(id);
    if (!accountId || activeAccount !== accountId) return;
    const signal = modelAuthority.signal;
    const guard = { signal, isCurrent: () => !signal.aborted && activeAccount === accountId };
    const saved = await updateUseGoodAIAccount(accountId, guard, (record) => {
        if (record.invalidChannelIds?.includes(id) || record.channels.find((item) => item.id === id)?.groups[0]?.apiKey !== apiKey) return;
        const selected = { ...record.selected };
        for (const purpose of ["image", "text"] as const) {
            if (selectionFor(record, purpose)?.channelId === id) selected[purpose] = null;
        }
        const preference = decodeGroupModel(useConfigStore.getState().textModelPreference);
        return { ...record, selected, invalidChannelIds: [...(record.invalidChannelIds ?? []), id],
            textPreferenceRevision: preference?.groupId === id ? crypto.randomUUID() : record.textPreferenceRevision };
    });
    if (saved && guard.isCurrent()) setVisible(saved);
    if (saved) changes?.postMessage(null);
}

export async function disconnectUseGoodAI(id: string) {
    const accountId = useGoodAIAccountId(id);
    if (!accountId || activeAccount !== accountId) return;
    const signal = modelAuthority.signal;
    const guard = { signal, isCurrent: () => !signal.aborted };
    const saved = await updateUseGoodAIAccount(accountId, guard, (record) => {
        if (!record.channels.some((item) => item.id === id)) return;
        const selected = { ...record.selected };
        for (const purpose of ["image", "text"] as const) {
            if (selectionFor(record, purpose)?.channelId === id) selected[purpose] = null;
        }
        const preference = decodeGroupModel(useConfigStore.getState().textModelPreference);
        return { ...record, selected, channels: record.channels.filter((item) => item.id !== id),
            catalogOnlyChannelIds: record.catalogOnlyChannelIds?.filter((channelId) => channelId !== id),
            invalidChannelIds: record.invalidChannelIds?.filter((channelId) => channelId !== id),
            textPreferenceRevision: preference?.groupId === id ? crypto.randomUUID() : record.textPreferenceRevision,
            disconnected: [...new Set([...record.disconnected, id])] };
    });
    if (saved && guard.isCurrent()) setVisible(saved);
    if (saved) changes?.postMessage(null);
}
