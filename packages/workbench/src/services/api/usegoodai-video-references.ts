import type { ChannelModel, VideoRelaySpec } from "@infinite-canvas/shared/channels";
import { ModelExecutionError } from "@infinite-canvas/shared/model-http";
import type { ModelCall } from "@infinite-canvas/shared/model-execution";
import { channels } from "../channels/runtime";
import { assertUseGoodAIConnection, getUseGoodAIAccountSignal } from "../channels/usegoodai";
import { isUseGoodAIManagedId } from "../../constant/usegoodai";
import { defaultCallScriptId } from "../../lib/model-utils";
import { encodeGroupModel, findGroupModel, findModelGroup, useConfigStore, type AiConfig } from "../../stores/use-config-store";
import { network } from "../network/runtime";
import { callScriptSource } from "../../stores/use-call-script-store";

const recoveredSpecs = new WeakMap<ChannelModel, VideoRelaySpec | null>();
const appliedSpecReads = new WeakMap<ChannelModel, number>();
let specReadVersion = 0;
export function beginUseGoodAIVideoSpecRead() { return ++specReadVersion; }
export function isUseGoodAIVideoSpecReadCurrent(models: ChannelModel[], version: number) {
    return models.every((model) => version >= (appliedSpecReads.get(model) ?? 0));
}

export function cacheUseGoodAIVideoSpecs(models: ChannelModel[], specs: ReadonlyMap<string, VideoRelaySpec>, version = beginUseGoodAIVideoSpecRead()) {
    for (const model of models) {
        if (version < (appliedSpecReads.get(model) ?? 0)) continue;
        appliedSpecReads.set(model, version);
        recoveredSpecs.set(model, specs.get(model.name) ?? null);
    }
}

export function copyUseGoodAIVideoSpecs(previous: ChannelModel[], current: ChannelModel[]) {
    for (const model of current) {
        const old = previous.find((item) => item.name === model.name);
        if (!old || !recoveredSpecs.has(old)) continue;
        if (!appliedSpecReads.has(model) && JSON.stringify(old.videoSpec) !== JSON.stringify(model.videoSpec)) continue;
        const version = appliedSpecReads.get(old) ?? 0;
        if (version < (appliedSpecReads.get(model) ?? 0)) continue;
        recoveredSpecs.set(model, recoveredSpecs.get(old)!);
        appliedSpecReads.set(model, version);
    }
}

export function cachedUseGoodAIVideoSpec(model: ChannelModel | undefined) {
    return model && recoveredSpecs.has(model) ? recoveredSpecs.get(model) ?? undefined : model?.videoSpec;
}

/** 与实际调用路由一致：仅主站脚本或浏览器可恢复到主站的默认脚本使用目录。 */
export function getUseGoodAIVideoCatalog(model: ChannelModel | undefined) {
    const defaultScript = model && defaultCallScriptId(model.name, "video");
    const script = model?.scriptId ?? defaultScript;
    if (script && callScriptSource(script) !== "builtin") return { spec: undefined, resolved: false, mainRelay: false, candidate: false };
    const spec = script === "usegoodai-video" || (network?.kind === "browser" && script === defaultScript && callScriptSource("usegoodai-video") === "builtin") ? cachedUseGoodAIVideoSpec(model) : undefined;
    return { spec, resolved: Boolean(model?.videoSpec) || Boolean(model && recoveredSpecs.has(model)), mainRelay: script === "usegoodai-video" || Boolean(spec), candidate: model?.capability === "video" && network?.kind === "browser" && (script === "usegoodai-video" || script === defaultScript) };
}

/** 仅普通网页生成使用；任务重试和直接模型插件调用保持原用途。 */
export function videoReferencePreference(config: AiConfig, value: string, images: number, explicit?: string) {
    const target = findGroupModel(config, value);
    const { candidate } = getUseGoodAIVideoCatalog(target?.model);
    const key = target?.model ? encodeGroupModel(target.group.id, target.model.name) : value;
    const saved = candidate ? useConfigStore.getState().config.videoReferenceModes?.[key] : undefined;
    return {
        mode: explicit ?? (saved ? images ? saved : "reference" : config.videoMode),
        protect: candidate && Boolean(explicit || saved),
        candidate,
    };
}

/** 连接时优先复用同一次模型目录，旧连接没有规格时才单独拉取一次。 */
export async function readUseGoodAIVideoSpec(call: ModelCall, signal?: AbortSignal) {
    const target = findModelGroup(useConfigStore.getState().config.channels, call.groupId);
    const model = target?.group.models.find((item) => item.name === call.model);
    if (!target || !model || target.group.apiKey !== call.apiKey) throw new ModelExecutionError("MODEL_CONFIG_MISSING");
    if (recoveredSpecs.has(model)) return recoveredSpecs.get(model) ?? undefined;
    if (model.videoSpec) return model.videoSpec;
    if (isUseGoodAIManagedId(call.groupId)) {
        const account = getUseGoodAIAccountSignal();
        signal = signal ? AbortSignal.any([signal, account]) : account;
        await assertUseGoodAIConnection(call);
        signal.throwIfAborted();
    }
    let specs: ReadonlyMap<string, VideoRelaySpec> | undefined;
    const read = beginUseGoodAIVideoSpecRead();
    try { await channels.listModels(target.channel, target.group, "openai", signal, (value) => { specs = value; }); }
    catch { signal?.throwIfAborted(); throw new ModelExecutionError("SCRIPT_REFERENCE_IMAGE_LIMIT", "暂时无法核实模型的参考图规格，请重试。"); }
    signal?.throwIfAborted();
    const current = findModelGroup(useConfigStore.getState().config.channels, call.groupId);
    if (!current || current.group.apiKey !== call.apiKey) throw new ModelExecutionError("MODEL_CONFIG_MISSING");
    if (!specs) throw new ModelExecutionError("SCRIPT_REFERENCE_IMAGE_LIMIT", "主站视频规格暂不可用，请稍后重试。");
    const spec = specs.get(call.model);
    const currentModels = current.group.models.filter((item) => item.name === call.model &&
        (item === model || !item.videoSpec || appliedSpecReads.has(item)));
    cacheUseGoodAIVideoSpecs([model, ...currentModels], specs, read);
    return spec;
}

