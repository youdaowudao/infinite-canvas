import type { ChannelModel, VideoRelaySpec } from "@infinite-canvas/shared/channels";
import { ModelExecutionError } from "@infinite-canvas/shared/model-http";
import type { ModelCall } from "@infinite-canvas/shared/model-execution";
import { channels } from "../channels/runtime";
import { findModelGroup, useConfigStore } from "../../stores/use-config-store";

const recoveredSpecs = new WeakMap<ChannelModel, VideoRelaySpec>();

/** 连接时优先复用同一次模型目录，旧连接没有规格时才单独拉取一次。 */
export async function readUseGoodAIVideoSpec(call: ModelCall, signal?: AbortSignal) {
    const target = findModelGroup(useConfigStore.getState().config.channels, call.groupId);
    const model = target?.group.models.find((item) => item.name === call.model);
    if (!target || !model || target.group.apiKey !== call.apiKey) throw new ModelExecutionError("MODEL_CONFIG_MISSING");
    const cached = model.videoSpec ?? recoveredSpecs.get(model);
    if (cached) return cached;
    let specs: ReadonlyMap<string, VideoRelaySpec> | undefined;
    try { await channels.listModels(target.channel, target.group, "openai", signal, (value) => { specs = value; }); }
    catch { signal?.throwIfAborted(); throw new ModelExecutionError("SCRIPT_REFERENCE_IMAGE_LIMIT", "暂时无法核实模型的参考图规格，请重试。"); }
    const spec = specs?.get(call.model);
    if (!spec) throw new ModelExecutionError("SCRIPT_REFERENCE_IMAGE_LIMIT", "主站未提供此模型的参考图规格，请重新连接分组或改用公开图片链接。");
    recoveredSpecs.set(model, spec);
    return spec;
}

