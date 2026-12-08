import type { ImageSizeIntent } from "@infinite-canvas/shared/model-http";
import { StorageError } from "@infinite-canvas/shared/storage-data";
import { useMemo } from "react";
import { create, type StoreApi } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";
import { nanoid } from "nanoid";
import { toast } from "sonner";

import { createSettingsWriter } from "@workbench/utils/settings-writer";
import { channels } from "@workbench/services/channels/runtime";
import { network } from "@workbench/services/network/runtime";
import { copyUseGoodAIVideoSpecs } from "@workbench/services/api/usegoodai-video-references";
import { isUseGoodAIManagedId, isUseGoodAIModelUrl, USEGOODAI_API_URL, USEGOODAI_DEFAULT_IMAGE_MODEL } from "@workbench/constant/usegoodai";
import type { UseGoodAIAccount } from "@workbench/services/channels/usegoodai-storage";
import { defaultCallScriptId, normalizeUseGoodAIModel } from "@workbench/lib/model-utils";
import { defaultGenerationOptions, normalizeGenerationOptions, type GenerationOptions } from "@workbench/lib/generation-options";
import { workbenchMessageOptions } from "@workbench/components/ui/sonner";
import { callScriptsReady, callScriptsLoaded, listCallScripts, useCallScriptStore } from "./use-call-script-store";
import type { ModelChannel, ModelGroup, ChannelModel } from "@infinite-canvas/shared/channels";
import type { CallScript, ModelCapability } from "@infinite-canvas/shared/models";
import type { AgentModelSettings, ModelCall, ReasoningEffort } from "@infinite-canvas/shared/model-execution";

export type AiConfig = {
    agentSettings?: AgentModelSettings;
    channelMode: "remote" | "local";
    baseUrl: string;
    apiKey: string;
    channels: ModelChannel[];
    model: string;
    imageModel: string;
    videoModel: string;
    textModel: string;
    audioModel: string;
    audioVoice: string;
    audioFormat: string;
    audioSpeed: string;
    audioInstructions: string;
    videoSize: string;
    videoSeconds: string;
    vquality: string;
    videoGenerateAudio: string;
    videoWatermark: string;
    videoMode: string;
    videoReferenceModes?: Record<string, "frames" | "reference">;
    systemPrompt: string;
    reasoningEffort: ReasoningEffort;
    models: string[];
    quality: string;
    size: string;
    /** 明确选择的比例与清晰度；null 表示手动像素尺寸，不从长边猜档。 */
    imageSizeIntent?: ImageSizeIntent | null;
    background: string;
    count: string;
    canvasImageCount: string;
    imageWaitMinutes: string;
    videoPollSeconds: string;
    proxyEnabled: boolean;
    proxyUrl: string;
    autoFocusOnSelect: boolean;
    generationOptions: GenerationOptions;
};

export const CONFIG_STORE_KEY = "infinite-canvas-v1:ai_config_store";
const GROUP_MODEL_SEPARATOR = "::";
const OPENAI_BASE_URL = "https://api.openai.com";
export const LOCAL_PROXY_PACKAGE = "@basketikun/canvas-proxy";
export const DEFAULT_LOCAL_PROXY_URL = "http://127.0.0.1:23210";

export const defaultConfig: AiConfig = {
    channelMode: "local",
    baseUrl: OPENAI_BASE_URL,
    apiKey: "",
    channels: [{ id: "default", name: "默认渠道", baseUrl: "", groups: [] }],
    model: "",
    imageModel: "",
    videoModel: "",
    textModel: "",
    audioModel: "",
    audioVoice: "alloy",
    audioFormat: "mp3",
    audioSpeed: "1",
    audioInstructions: "",
    videoSize: "1280x720",
    videoSeconds: "6",
    vquality: "720",
    videoGenerateAudio: "true",
    videoWatermark: "false",
    videoMode: "frames",
    systemPrompt: "",
    reasoningEffort: "auto",
    models: [],
    quality: "auto",
    size: "1:1",
    background: "",
    count: "1",
    canvasImageCount: "3",
    imageWaitMinutes: "20",
    videoPollSeconds: "30",
    proxyEnabled: false,
    proxyUrl: DEFAULT_LOCAL_PROXY_URL,
    autoFocusOnSelect: false,
    generationOptions: defaultGenerationOptions,
};

type ConfigStore = {
    config: AiConfig;
    textModelPreference: string;
    legacyTextPreferenceMigrated: boolean;
    textModelPreferenceRevision?: string;
    activeTextPreferenceRevision?: string;
    catalogOnlyChannelIds?: string[];
    isConfigOpen: boolean;
    configSelection: { tab: string; channelId?: string; groupId?: string };
    configModel: string | null;
    autoFetchGroupId: string | null;
    shouldPromptContinue: boolean;
    updateConfig: <K extends Exclude<keyof AiConfig, "channels">>(key: K, value: AiConfig[K]) => void;
    isAiConfigReady: (config: AiConfig, model: string) => boolean;
    openConfigDialog: (shouldPromptContinue?: boolean, tab?: string, model?: string) => void;
    setConfigDialogOpen: (isOpen: boolean) => void;
    clearPromptContinue: () => void;
};

export function boolConfig(value: string, fallback: boolean) {
    return value ? value === "true" : fallback;
}

export function findModelGroup(channels: ModelChannel[], groupId: string) {
    for (const channel of channels) {
        const group = channel.groups.find((item) => item.id === groupId);
        if (group) return { channel, group };
    }
}

export function findGroupModel(config: AiConfig, value: string) {
    const decoded = decodeGroupModel(value);
    if (decoded) {
        const target = findModelGroup(config.channels, decoded.groupId);
        return target && { ...target, model: target.group.models.find((item) => item.name === decoded.model) };
    }
    const matches = config.channels.filter((channel) => network?.kind !== "browser" || !isUseGoodAIManagedId(channel.id))
        .flatMap((channel) => channel.groups.flatMap((group) => group.models.filter((model) => model.name === value).map((model) => ({ channel, group, model }))));
    return matches.length === 1 ? matches[0] : undefined;
}

export function modelCapabilityOf(config: AiConfig, value: string): ModelCapability | undefined {
    return findGroupModel(config, value)?.model?.capability;
}

export function resolveModelForCapability(config: AiConfig, currentModel: string | undefined, capability: ModelCapability) {
    const defaultModel = capability === "image" ? config.imageModel : capability === "video" ? config.videoModel : capability === "audio" ? config.audioModel : config.textModel;
    for (const model of [currentModel, defaultModel]) {
        if (!model) continue;
        const configuredCapability = modelCapabilityOf(config, model);
        // Keep unavailable selections visible so the readiness check blocks the
        // request. Only a known capability switch may choose another model.
        if (!configuredCapability || configuredCapability === capability) return model;
    }
    return "";
}

export function selectableModelsByCapability(config: AiConfig, capability?: ModelCapability) {
    if (!capability) return config.models;
    return config.channels.flatMap((channel) => channel.groups.flatMap((group) => group.models
        .filter((model) => model.capability === capability)
        .map((model) => encodeGroupModel(group.id, model.name))));
}

export function getModelConfigIssue(config: AiConfig, value: string, scripts: CallScript[] = listCallScripts(), requestedScriptId?: string) {
    const decoded = decodeGroupModel(value);
    const name = modelOptionName(value);
    const { channel, group, model } = findGroupModel(config, value) || {};
    const scriptId = requestedScriptId ?? (model && (model.scriptId ?? defaultCallScriptId(model.name, model.capability)));
    const script = scripts.find((item) => item.id === scriptId);
    let reason: string;
    if (!value) reason = "modelRequired";
    else if (decoded && !group) reason = "groupUnavailable";
    else if (!channel || !group || !model) reason = "modelUnavailable";
    else if (!channel.baseUrl) reason = "baseUrlRequired";
    else if (!group.apiKey && !group.hasApiKey) reason = "apiKeyRequired";
    else if (!scriptId) reason = "scriptRequired";
    else if (!script) reason = "scriptUnavailable";
    else if (script.capability !== model.capability) reason = "scriptCapabilityMismatch";
    else if (!script.source) reason = "scriptEmpty";
    else return null;
    return { message: ({ "modelRequired": "尚未选择模型，请关闭设置，在生成面板选择模型后重新发送。", "groupUnavailable": `模型「${name}」原来使用的渠道或分组已不存在，请在生成面板重新选择。`, "modelUnavailable": `当前分组无法确定模型「${name}」，请添加该模型，或在生成面板重新选择对应分组的模型。`, "baseUrlRequired": `渠道「${channel?.name}」未填写服务地址，请编辑该渠道并填写服务地址。`, "apiKeyRequired": `分组「${group?.name}」未填写密钥，请编辑该分组并填写 API Key。`, "scriptRequired": `模型「${name}」尚未选择调用方式，请在渠道设置中选择。`, "scriptUnavailable": `模型「${name}」所选调用方式已被删除或不可用，请在渠道设置中重新选择。`, "scriptCapabilityMismatch": `模型「${name}」所选调用方式与模型用途不匹配，请在渠道设置中重新选择。`, "scriptEmpty": `模型「${name}」所选调用方式没有内容，请重新选择或补全调用脚本。` } as Record<string, string>)[reason], channelId: channel?.id, groupId: group?.id };
}

let setSessionConfig: StoreApi<ConfigStore>["setState"];
type PersistedConfig = Pick<ConfigStore, "config" | "textModelPreferenceRevision" | "legacyTextPreferenceMigrated">;
const configStorage = createJSONStorage<PersistedConfig>(() => localStorage);
const persistConfig = persist<ConfigStore, [], [], PersistedConfig>(
    (set) => ({
        config: defaultConfig,
        textModelPreference: "",
        legacyTextPreferenceMigrated: false,
        isConfigOpen: false,
        configSelection: { tab: "builtin:channels" },
        configModel: null,
        autoFetchGroupId: null,
        shouldPromptContinue: false,
        updateConfig: (key, value) => set((state) => ({
            config: { ...state.config, [key]: value },
            ...(key === "textModel" && typeof value === "string" ? {
                textModelPreference: value, textModelPreferenceRevision: state.activeTextPreferenceRevision,
            } : {}),
        })),
        isAiConfigReady: (config, model) => !getModelConfigIssue(config, model),
        openConfigDialog: (shouldPromptContinue = false, tab = "builtin:channels", configModel: string | null = null) => set({ isConfigOpen: true, shouldPromptContinue, configSelection: { tab }, configModel }),
        setConfigDialogOpen: (isConfigOpen) => set({ isConfigOpen, configModel: null }),
        clearPromptContinue: () => set({ shouldPromptContinue: false }),
    }),
    {
        name: CONFIG_STORE_KEY,
        storage: configStorage,
        version: 3,
        partialize: (state) => ({ legacyTextPreferenceMigrated: state.legacyTextPreferenceMigrated, textModelPreferenceRevision: state.textModelPreferenceRevision, config: {
            ...state.config, channels: [], models: [], apiKey: "", baseUrl: "",
            textModel: network?.kind === "browser" ? state.textModelPreference : state.config.textModel,
        } }),
        merge: (persisted, current) => {
            const saved = persisted as PersistedConfig | undefined;
            const preferences = saved?.config;
            return { ...current, textModelPreference: preferences?.textModel ?? "",
                legacyTextPreferenceMigrated: saved?.legacyTextPreferenceMigrated ?? false,
                textModelPreferenceRevision: saved?.textModelPreferenceRevision,
                config: { ...defaultConfig, ...preferences, videoReferenceModes: validVideoReferenceModes(preferences?.videoReferenceModes), channels: [], models: [] } };
        },
    },
);
export const useConfigStore = create<ConfigStore>()((set, get, api) => {
    setSessionConfig = set;
    return persistConfig(set, get, api);
});

export function useEffectiveConfig() {
    const config = useConfigStore((state) => state.config);
    return useMemo(() => ({ ...config, channelMode: "local" as const }), [config]);
}

/**
 * 按模型名称去重，未选择调用方式的模型按名称和用途预选脚本。
 */
export function normalizeChannelModels(models: ChannelModel[]): ChannelModel[] {
    const seen = new Set<string>();
    return models.filter((model) => {
        if (seen.has(model.name)) return false;
        seen.add(model.name);
        return true;
    }).map((model) => ({ ...model, scriptId: model.scriptId ?? defaultCallScriptId(model.name, model.capability) }));
}

export function createModelGroup({ id = nanoid(), name = "新分组", apiKey = "", hasApiKey = false, models = [] }: Partial<ModelGroup> = {}): ModelGroup {
    return { id, name, apiKey, hasApiKey, models: normalizeChannelModels(models) };
}

export function createModelChannel({ id = nanoid(), name = "新渠道", baseUrl = "", groups = [] }: Partial<ModelChannel> = {}, customScripts: CallScript[] | null = callScriptsLoaded ? [...useCallScriptStore.getState().scripts, ...useCallScriptStore.getState().pluginScripts] : null): ModelChannel {
    if (network?.kind !== "browser") return { id, name, baseUrl, groups: groups.map(createModelGroup) };
    const keepKeys = isUseGoodAIModelUrl(baseUrl);
    return {
        id,
        name,
        baseUrl: USEGOODAI_API_URL,
        groups: groups.map((group) => {
            const next = customScripts ? { ...group, models: group.models?.map((model) => normalizeUseGoodAIModel(model, customScripts)) } : group;
            return createModelGroup(keepKeys ? next : { ...next, apiKey: "", hasApiKey: false });
        }),
    };
}

export function encodeGroupModel(groupId: string, model: string) {
    return `${groupId}${GROUP_MODEL_SEPARATOR}${model}`;
}

/** 主站通用视频的新增普通参考默认用数组；显式节点/创作设置仍优先。 */
export function defaultVideoReferenceMode(config: AiConfig, value: string) {
    const model = findGroupModel(config, value)?.model;
    return network?.kind === "browser" && (model?.scriptId === "usegoodai-video" || model?.scriptId === "openai-video")
        ? "reference" : config.videoMode || defaultConfig.videoMode;
}

export function validVideoReferenceModes(value: unknown): AiConfig["videoReferenceModes"] {
    if (!value || typeof value !== "object" || Array.isArray(value)) return {};
    return Object.fromEntries(Object.entries(value).filter(([key, mode]) => {
        const decoded = decodeGroupModel(key);
        return decoded?.groupId && decoded.model && (mode === "frames" || mode === "reference");
    })) as AiConfig["videoReferenceModes"];
}

export function saveVideoReferenceMode(model: string, mode?: "frames" | "reference") {
    const decoded = decodeGroupModel(model);
    if (!decoded?.groupId || !decoded.model) return;
    try { useConfigStore.setState(({ config }) => {
        const videoReferenceModes = { ...config.videoReferenceModes };
        if (mode) videoReferenceModes[model] = mode;
        else delete videoReferenceModes[model];
        return { config: { ...config, videoReferenceModes } };
    });
        if (!configStorage) toast.error("浏览器设置不可用，本次选择仅在当前页面有效。", workbenchMessageOptions.error);
    } catch { toast.error("浏览器设置保存失败，本次选择仅在当前页面有效。", workbenchMessageOptions.error); }
}

export function decodeGroupModel(value: string) {
    const index = value.indexOf(GROUP_MODEL_SEPARATOR);
    if (index < 0) return null;
    return { groupId: value.slice(0, index), model: value.slice(index + GROUP_MODEL_SEPARATOR.length) };
}

export function modelOptionName(value: string) {
    return decodeGroupModel(value)?.model || value;
}

export function modelOptionLabel(config: AiConfig, value: string) {
    const decoded = decodeGroupModel(value);
    if (!decoded) return value;
    const target = findModelGroup(config.channels, decoded.groupId);
    return target ? `${decoded.model}（${target.channel.name} / ${target.group.name}）` : decoded.model;
}

export function modelOptionsFromChannels(channels: ModelChannel[]) {
    return channels.flatMap((channel) => channel.groups.flatMap((group) => group.models.map((model) => encodeGroupModel(group.id, model.name))));
}

export function normalizeModelOptionValue(value: string | undefined, channels: ModelChannel[]) {
    if (!value) return "";
    if (decodeGroupModel(value)) return value;
    const matches = channels.filter((channel) => network?.kind !== "browser" || !isUseGoodAIManagedId(channel.id))
        .flatMap((channel) => channel.groups.filter((group) => group.models.some((model) => model.name === value)));
    return matches.length === 1 ? encodeGroupModel(matches[0].id, value) : value;
}

export function resolveModelRequestConfig(config: AiConfig, value: string, requestedScriptId?: string): ModelCall {
    const issue = getModelConfigIssue(config, value, undefined, requestedScriptId);
    if (issue) throw new Error(issue.message);
    const { channel, group, model } = findGroupModel(config, value)!;
    const scriptId = requestedScriptId ?? model!.scriptId ?? defaultCallScriptId(model!.name, model!.capability);
    const callScript = listCallScripts().find((item) => item.id === scriptId)!;
    return {
        groupId: group.id,
        model: model!.name,
        baseUrl: channel.baseUrl,
        apiKey: group.apiKey,
        systemPrompt: config.systemPrompt,
        reasoningEffort: config.reasoningEffort,
        scriptId,
        script: callScript.source,
        agentSettings: model!.agentSettings,
    };
}

export function normalizeLocalProxyUrl(value: string) {
    const trimmed = value.trim().replace(/\/+$/, "");
    if (!trimmed) return "";
    return /^https?:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
}

export const channelWrites = createSettingsWriter(async (value: ModelChannel[]) => {
    try {
        const saved = await channels.save(value);
        if (useConfigStore.getState().config.channels === value) {
            useConfigStore.setState((state) => ({ config: withChannels(state.config, saved) }));
        }
    } catch (error) {
        throw error instanceof StorageError ? error : new StorageError("STORAGE_UNAVAILABLE");
    }
});

export async function loadChannelConfig() {
    const [saved, scriptsReady] = await Promise.all([channels.load(), network.kind === "browser" ? callScriptsReady.then(() => true, () => false) : true]);
    const initial = network.kind === "browser"
        ? (saved ?? []).filter((channel) => !isUseGoodAIManagedId(channel.id)).map((channel) => createModelChannel(channel, scriptsReady ? undefined : null))
        : (saved ?? defaultConfig.channels).map((channel) => createModelChannel(channel));
    if (saved === null) await channels.save(initial);
    const state = useConfigStore.getState();
    if (network.kind === "browser" && !state.legacyTextPreferenceMigrated) {
        // v1.0.1 的受管连接只有画图用途，断开后也可能残留旧偏好；新文本连接使用独立记录及选择修订号。
        const groupId = decodeGroupModel(state.textModelPreference)?.groupId;
        const clearText = state.textModelPreferenceRevision === undefined && groupId && isUseGoodAIManagedId(groupId);
        const config = withChannels(clearText ? { ...state.config, textModel: "" } : state.config, initial);
        try {
            useConfigStore.setState({ config, legacyTextPreferenceMigrated: true, ...(clearText ? { textModelPreference: "" } : {}) });
        } catch { /* 浏览器偏好未能写入时不阻塞启动，下次加载再迁移。 */ }
    } else {
        const setConfig = network.kind === "browser" ? setSessionConfig : useConfigStore.setState;
        setConfig((state) => ({ config: withChannels(state.config, initial) }));
    }
    void importChannelFromUrl();
}

/** 地址栏带 baseUrl 与 apiKey 时补齐渠道与分组，读取后立即从地址栏移除；模型由渠道设置面板自动拉取。 */
async function importChannelFromUrl() {
    const params = new URLSearchParams(location.search);
    const baseUrl = (params.get("baseUrl") ?? params.get("baseurl"))?.replace(/\/+$/, "");
    const apiKey = params.get("apiKey") ?? params.get("apikey");
    const keys = ["baseUrl", "baseurl", "apiKey", "apikey"];
    if (network.kind === "browser" ? !keys.some((key) => params.has(key)) : !baseUrl) return;
    keys.forEach((key) => params.delete(key));
    history.replaceState(null, "", `${location.pathname}${params.size ? `?${params}` : ""}${location.hash}`);
    if (network.kind === "browser" || !baseUrl) return;
    if (apiKey) toast.warning("温馨提示：您的密钥出现在了网页地址中，建议使用完后轮换密钥，避免泄漏。", { ...workbenchMessageOptions.warning, duration: 15000 });
    const current = useConfigStore.getState().config.channels;
    const existing = current.find((item) => item.baseUrl.replace(/\/+$/, "") === baseUrl);
    const sameKey = existing?.groups.find((item) => item.apiKey === apiKey);
    if (existing && (!apiKey || sameKey)) {
        useConfigStore.setState({ isConfigOpen: true, configSelection: { tab: "builtin:channels", channelId: existing.id, groupId: sameKey?.id ?? existing.groups[0]?.id } });
        return;
    }
    let host: string[];
    try {
        host = new URL(baseUrl).hostname.split(".");
    } catch {
        toast.error("链接中的服务地址无效，需要以 http:// 或 https:// 开头。", workbenchMessageOptions.error);
        return;
    }
    const channel = existing ?? createModelChannel({ name: host.at(-2) ?? host[0], baseUrl });
    const group = createModelGroup({ name: `分组 ${channel.groups.length + 1}`, apiKey: apiKey ?? "", hasApiKey: Boolean(apiKey) });
    const next = { ...channel, groups: [...channel.groups, group] };
    void updateChannels(existing ? current.map((item) => item === existing ? next : item) : [...current, next]);
    useConfigStore.setState({ isConfigOpen: true, configSelection: { tab: "builtin:channels", channelId: channel.id, groupId: group.id }, autoFetchGroupId: apiKey ? group.id : null });
}

export function updateChannels(value: ModelChannel[], { waitForSave = false, customScripts }: { waitForSave?: boolean; customScripts?: CallScript[] } = {}) {
    const includeManaged = (items: ModelChannel[], current: ModelChannel[]) => network.kind === "browser"
        ? [...items, ...current.filter((item) => isUseGoodAIManagedId(item.id))]
        : items;
    const normalized = (network.kind === "browser"
        ? value.filter((item) => !isUseGoodAIManagedId(item.id)).map((channel) => ({
                ...channel, groups: channel.groups.filter((group) => !isUseGoodAIManagedId(group.id)),
            }))
        : value).map((channel) => createModelChannel(channel, customScripts));
    if (waitForSave) {
        return channelWrites.save(normalized).then(() => {
            useConfigStore.setState((state) => ({ config: withChannels(state.config, includeManaged(normalized, state.config.channels)) }));
        });
    }
    value = includeManaged(normalized, useConfigStore.getState().config.channels);
    useConfigStore.setState((state) => ({ config: withChannels(state.config, value) }));
    return channelWrites.save(value);
}

export function showUseGoodAIChannels(account?: UseGoodAIAccount, { allowAutomaticText = true } = {}) {
    setSessionConfig((state) => {
        // 较新的受管选择或断开以 IndexedDB 回执为准，无需改写旧的浏览器偏好。
        const activeTextPreferenceRevision = account?.textPreferenceRevision;
        const textModel = state.textModelPreferenceRevision === activeTextPreferenceRevision ? state.textModelPreference : "";
        const config = { ...state.config, textModel };
        const managed = (account?.channels ?? []).filter((channel) => !account?.invalidChannelIds?.includes(channel.id)).map((channel) => ({
            ...channel, groups: channel.groups.map((group) => ({ ...group, models: callScriptsLoaded ? group.models.map((model) => normalizeUseGoodAIModel(model, [...useCallScriptStore.getState().scripts, ...useCallScriptStore.getState().pluginScripts])) : group.models })),
        }));
        for (const key of ["imageModel", "videoModel", "textModel", "audioModel"] as const) {
            const value = decodeGroupModel(config[key]);
            if (value && isUseGoodAIManagedId(value.groupId) &&
                !managed.find((channel) => channel.id === value.groupId)?.groups[0]?.models.some((model) => model.name === value.model)) {
                config[key] = "";
            }
        }
        const image = account?.selected.image;
        if (image && decodeGroupModel(config.imageModel)?.groupId !== image.channelId) {
            config.imageModel = encodeGroupModel(image.channelId, image.modelId);
        }
        const text = account?.selected.text;
        if (text && (allowAutomaticText || text.explicit) && !config.textModel &&
            managed.find((channel) => channel.id === text.channelId)?.groups[0]?.models.some((model) =>
                model.capability === "text" && model.name === text.modelId)) {
            config.textModel = encodeGroupModel(text.channelId, text.modelId);
        }
        const catalogOnlyChannelIds = account?.catalogOnlyChannelIds;
        const next = withChannels(config, [...config.channels.filter((channel) => !isUseGoodAIManagedId(channel.id)), ...managed], catalogOnlyChannelIds ?? []);
        const imageGroup = decodeGroupModel(next.imageModel)?.groupId;
        if (account?.selected.image === null && imageGroup && isUseGoodAIManagedId(imageGroup)) next.imageModel = "";
        return { config: next, activeTextPreferenceRevision, catalogOnlyChannelIds };
    });
}

function withChannels(config: AiConfig, channels: ModelChannel[], catalogOnlyIds = useConfigStore.getState().catalogOnlyChannelIds ?? []): AiConfig {
    if (network?.kind === "browser") for (const channel of channels) {
        const previous = config.channels.find((item) => item.id === channel.id && item.baseUrl === channel.baseUrl);
        if (!previous) continue;
        for (const group of channel.groups) {
            const old = previous.groups.find((item) => item.id === group.id && item.apiKey === group.apiKey);
            if (old) copyUseGoodAIVideoSpecs(old.models, group.models);
        }
    }
    const next: AiConfig = {
        ...config,
        baseUrl: network?.kind === "browser" ? USEGOODAI_API_URL : config.baseUrl,
        channels,
        models: modelOptionsFromChannels(channels),
    };
    return {
        ...next,
        generationOptions: normalizeGenerationOptions(config.generationOptions),
        imageModel: pickDefaultModel(next, "image", config.imageModel, catalogOnlyIds),
        videoModel: pickDefaultModel(next, "video", config.videoModel, catalogOnlyIds),
        textModel: pickDefaultModel(next, "text", config.textModel, catalogOnlyIds),
        audioModel: pickDefaultModel(next, "audio", config.audioModel, catalogOnlyIds),
    };
}

function pickDefaultModel(config: AiConfig, capability: ModelCapability, current: string, catalogOnlyIds: string[]) {
    if (current) return normalizeModelOptionValue(current, config.channels);
    if (network?.kind === "browser" && capability === "text") return "";
    const options = selectableModelsByCapability({ ...config, channels: config.channels.filter((channel) => !catalogOnlyIds.includes(channel.id)) }, capability);
    if (network?.kind === "browser") {
        const preferredName = capability === "image" ? USEGOODAI_DEFAULT_IMAGE_MODEL : undefined;
        const preferred = options.find((option) => modelOptionName(option) === preferredName && !getModelConfigIssue(config, option));
        if (preferred) return preferred;
    }
    return options[0] || "";
}

