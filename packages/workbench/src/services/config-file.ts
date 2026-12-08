import type { ObjectStorageConfig } from "@infinite-canvas/shared/object-storage";
import { defaultWorkspaceConfig, workspaceConfigSchema, type WorkspaceConfig } from "@infinite-canvas/shared/workspace-config";
import { workspaceConfig } from "./workspace-config/runtime";
import saveAs from "file-saver";

import { callScriptsSaved, updateCallScripts, useCallScriptStore } from "@workbench/stores/use-call-script-store";
import type { CallScript } from "@infinite-canvas/shared/models";
import { updateChannels, channelWrites, decodeGroupModel, useConfigStore, type AiConfig } from "@workbench/stores/use-config-store";
import { workspaceConfigWrites, saveWorkspaceConfig } from "@workbench/stores/use-workspace-config-store";
import { usePromptSourceStore, type PromptSourceSchedule } from "@workbench/stores/use-prompt-source-store";
import type { PromptSource } from "@workbench/services/api/prompt-source-presets";
import { isUseGoodAIManagedId } from "@workbench/constant/usegoodai";
import { network } from "./network/runtime";

type AppConfigFile = {
    app: "infinite-canvas";
    version: 7;
    exportedAt: string;
    config: AiConfig;
    callScripts: { scripts: CallScript[]; removedBuiltinIds: string[] };
    syncConnections: WorkspaceConfig["syncConnections"];
    objectStorage: ObjectStorageConfig;
    promptSources: {
        sources: PromptSource[];
        schedule: PromptSourceSchedule;
    };
};

export async function exportAppConfig() {
    await Promise.all([callScriptsSaved, channelWrites.flush(), workspaceConfigWrites.flush()]);
    const { videoReferenceModes: _videoReferenceModes, ...config } = useConfigStore.getState().config;
    const { syncConnections, objectStorage } = await workspaceConfig.load() ?? defaultWorkspaceConfig;
    const { sources, schedule } = usePromptSourceStore.getState();
    const { scripts, removedBuiltinIds } = useCallScriptStore.getState();
    const backupConfig = network.kind === "browser" ? {
        ...config, channels: config.channels.filter((channel) => !isUseGoodAIManagedId(channel.id)),
    } : config;
    const data: AppConfigFile = { app: "infinite-canvas", version: 7, exportedAt: new Date().toISOString(), config: backupConfig, callScripts: { scripts, removedBuiltinIds }, syncConnections, objectStorage, promptSources: { sources, schedule } };
    saveAs(new Blob([JSON.stringify(data, null, 2)], { type: "application/json;charset=utf-8" }), "infinite-canvas-config.json");
}

export async function importAppConfig(file: File) {
    let data: AppConfigFile;
    try {
        data = JSON.parse(await file.text());
    } catch {
        throw new Error("配置文件格式不正确");
    }
    if (data.app !== "infinite-canvas" || data.version !== 7 || !data.config || !data.syncConnections || !data.objectStorage || !data.promptSources || !Array.isArray(data.callScripts?.scripts) || !Array.isArray(data.callScripts.removedBuiltinIds)) throw new Error("配置文件格式不正确");
    const workspace = workspaceConfigSchema.safeParse({ syncConnections: data.syncConnections, objectStorage: data.objectStorage });
    if (!workspace.success) throw new Error("配置文件格式不正确");
    const config = data.config;
    await Promise.all([channelWrites.saving ? channelWrites.flush() : undefined, workspaceConfigWrites.flush()]);
    const { scripts, removedBuiltinIds } = data.callScripts;
    const restoreScripts = () => updateCallScripts((current) => ({ ...current, scripts, removedBuiltinIds }));
    const isWeb = network.kind === "browser";
    if (isWeb) {
        await updateChannels(config.channels, { waitForSave: true, customScripts: [...scripts, ...useCallScriptStore.getState().pluginScripts] });
        await restoreScripts();
    } else {
        await restoreScripts();
        const currentGroups = useConfigStore.getState().config.channels.flatMap((channel) => channel.groups);
        void updateChannels(config.channels.map((channel) => ({ ...channel, groups: channel.groups.map((group) => {
            const current = currentGroups.find((item) => item.id === group.id);
            return { ...group, hasApiKey: Boolean(group.apiKey || (group.hasApiKey && (current?.apiKey || current?.hasApiKey))) };
        }) })));
        await channelWrites.flush();
    }
    await saveWorkspaceConfig(workspace.data);
    useConfigStore.setState(({ config: current, activeTextPreferenceRevision }) => {
        const next = { ...config, channels: current.channels, videoReferenceModes: current.videoReferenceModes };
        if (isWeb) {
            next.baseUrl = current.baseUrl;
            next.apiKey = "";
            next.models = current.models;
            for (const key of ["model", "imageModel", "videoModel", "textModel", "audioModel"] as const) {
                const currentGroup = decodeGroupModel(current[key])?.groupId ?? "";
                const importedGroup = decodeGroupModel(next[key])?.groupId ?? "";
                if (isUseGoodAIManagedId(currentGroup) || isUseGoodAIManagedId(importedGroup)) next[key] = current[key];
            }
        }
        return { config: next, ...(isWeb && next.textModel !== current.textModel ? {
            textModelPreference: next.textModel, textModelPreferenceRevision: activeTextPreferenceRevision,
        } : {}) };
    });
    usePromptSourceStore.getState().saveConfig(data.promptSources);
}
