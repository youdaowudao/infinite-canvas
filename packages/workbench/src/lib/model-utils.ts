import type { ChannelModel, VideoRelaySpec } from "@infinite-canvas/shared/channels";
import type { CallScript, ModelCapability } from "@infinite-canvas/shared/models";
import { builtinCallScripts } from "@infinite-canvas/model-runtime/call-scripts/builtin";

// 按需取得的目录与该次连接的模型对象关联。明确的目录刷新同样更新此缓存。
export const recoveredVideoSpecs = new WeakMap<ChannelModel, VideoRelaySpec | null>();

export function cachedUseGoodAIVideoSpec(model: ChannelModel | undefined) {
    if (!model) return;
    return recoveredVideoSpecs.has(model) ? recoveredVideoSpecs.get(model) ?? undefined : model.videoSpec;
}

export function preserveRecoveredVideoSpec(model: ChannelModel, source = model): ChannelModel {
    const spec = cachedUseGoodAIVideoSpec(source);
    if (spec) return spec === model.videoSpec ? model : { ...model, videoSpec: spec };
    if (recoveredVideoSpecs.has(source) && model.videoSpec) {
        const { videoSpec: _previous, ...existing } = model;
        return existing;
    }
    return model;
}

const VIDEO_KEYWORDS = ["video", "sora", "veo", "kling", "hailuo", "seedance", "vidu", "runway", "luma", "pixverse", "gemini-omni", "即梦", "可灵", "海螺"];
const AUDIO_KEYWORDS = ["audio", "tts", "speech", "voice", "music", "sound", "suno", "lyria"];
const IMAGE_KEYWORDS = ["seedream", "gpt-image", "image", "dall-e", "dalle", "imagen", "flux", "sdxl", "stable-diffusion", "midjourney", "t2i", "i2i", "nano-banana", "nano_banana", "nano banana", "nanobanana"];

/**
 * 按名称预选新增模型的用途，保存后的用途由用户选择决定。
 */
export function guessCapability(name: string): ModelCapability {
    const value = name.toLowerCase();
    if (VIDEO_KEYWORDS.some((keyword) => value.includes(keyword))) return "video";
    if (AUDIO_KEYWORDS.some((keyword) => value.includes(keyword))) return "audio";
    if (IMAGE_KEYWORDS.some((keyword) => value.includes(keyword))) return "image";
    if (/(?:^|[\/_-])wanx?\d/.test(value)) return "video";
    return "text";
}

/**
 * 新增模型或切换用途时，按名称和用途预选调用脚本。
 */
export function defaultCallScriptId(name: string, capability: ModelCapability) {
    if (capability === "image" && /gemini|nano[-_ ]?banana/i.test(name)) return "gemini-image";
    if (capability === "image" && /grok.*image/i.test(name)) return "grok-image";
    if (capability === "video" && /grok.*video/i.test(name)) return "grok-video-generations";
    if (capability === "audio") return "openai-chat-audio";
    return `openai-${capability}`;
}

/**
 * 为手动添加和拉取的模型生成初始配置。
 */
export function detectChannelModel(name: string) {
    const capability = guessCapability(name);
    return { name, capability, scriptId: defaultCallScriptId(name, capability) };
}

export const isNanoBananaModel = (name: string) => /^nano-banana-.+/i.test(name.trim());
const incompatibleNanoScripts = new Set(["gemini-image", "openai-image", "openai-chat-image", "openai-responses-image", "grok-image", "agnes-image"]);

/** 只修正已确认不匹配的本站内置选择，其他脚本 ID 保留。 */
export function normalizeUseGoodAIModel(model: ChannelModel, customScripts: readonly Pick<CallScript, "id">[] = []): ChannelModel {
    if (customScripts.some((script) => script.id === model.scriptId)) return model;
    const assign = (scriptId: string) => customScripts.some((script) => script.id === scriptId) ? model : { ...model, scriptId };
    if (model.capability === "image") {
        if (isNanoBananaModel(model.name)) return normalizeUseGoodAINanoModel(model, customScripts);
        const name = model.name.trim().toLowerCase();
        if (name.startsWith("gemini-") && (name.endsWith("-image") || name.includes("-image-")) &&
            (!model.scriptId || model.scriptId === "gemini-image")) {
            return assign("openai-image");
        }
    }
    return model.name === "muse-tts" && model.capability === "audio" && (!model.scriptId || model.scriptId === "openai-chat-audio")
        ? assign("openai-audio") : model;
}

export function normalizeUseGoodAINanoModel(model: ChannelModel, customScripts: readonly Pick<CallScript, "id">[]): ChannelModel {
    if (model.capability !== "image" || !isNanoBananaModel(model.name) || model.scriptId && !incompatibleNanoScripts.has(model.scriptId)) return model;
    const current = model.scriptId ?? defaultCallScriptId(model.name, model.capability);
    if (customScripts.some((script) => script.id === current || script.id === "usegoodai-responses-image")) return model;
    return { ...model, scriptId: "usegoodai-responses-image" };
}

const unsupportedUseGoodAIScripts = new Set(["gemini-image", "gemini-text", "gemini-video", "anthropic-text", "wan-video", "kling-video", "hailuo-video", "vidu-video", "agnes-video"]);

/** 同一规则供主站选择器和新建调用使用；自定义源码及未知脚本不按品牌拦截。 */
export function useGoodAIScriptIssue(model: string, script: Pick<CallScript, "id" | "source"> | undefined, builtin = true) {
    if (!builtin || !script || !builtinCallScripts.some((item) => item.id === script.id && item.source === script.source)) return;
    if (unsupportedUseGoodAIScripts.has(script.id) || (isNanoBananaModel(model) && incompatibleNanoScripts.has(script.id))) {
        return "此内置调用方式不适用于本站当前接口，请在渠道设置中选择兼容的调用方式。";
    }
}

/** 新增或切换用途时，只选择未被覆盖的本站内置协议。 */
export function defaultUseGoodAIScriptId(name: string, capability: ModelCapability, customScripts: readonly Pick<CallScript, "id">[] = []) {
    // 新目录尚无用户绑定，不能把猜测的旧默认 ID 当成用户选择。
    const normalized = normalizeUseGoodAIModel({ name, capability });
    const id = normalized.scriptId ?? defaultCallScriptId(name, capability);
    return customScripts.some((script) => script.id === id) ? "" : id;
}

/** 仅将目录明确声明的通用视频模型匹配至主站 JSON 协议。 */
export function detectUseGoodAIModel(name: string, videoModels?: ReadonlyMap<string, VideoRelaySpec>, customScripts: readonly Pick<CallScript, "id">[] = []) {
    const capability = isNanoBananaModel(name) ? "image" : guessCapability(name);
    const available = (id: string) => customScripts.some((script) => script.id === id) ? "" : id;
    const model = { name, capability, scriptId: defaultUseGoodAIScriptId(name, capability, customScripts) };
    const videoSpec = videoModels?.get(name);
    return videoSpec
        ? { name, capability: "video" as const, scriptId: customScripts.some((script) => script.id === "usegoodai-video") ? available(defaultCallScriptId(name, "video")) : "usegoodai-video", videoSpec } : model;
}

/** 完整本站目录决定 Nano 的图片/视频用途；没有完整目录时保留既有绑定。 */
export function refreshUseGoodAINanoPurpose(model: ChannelModel, videoModels: ReadonlyMap<string, VideoRelaySpec> | undefined, customScripts: readonly Pick<CallScript, "id">[], local = false): ChannelModel {
    if (!videoModels || !isNanoBananaModel(model.name)) return model;
    const video = videoModels.has(model.name);
    if (model.capability === (video ? "video" : "image")) return model;
    const { videoSpec: _previous, ...previous } = model;
    return local && video
        ? { ...previous, capability: "video", scriptId: defaultCallScriptId(model.name, "video") }
        : { ...previous, ...detectUseGoodAIModel(model.name, videoModels, customScripts) };
}

/** 手工目录刷新单独更新规格，不能借默认 ID 覆盖用户或插件的源码。 */
export function refreshUseGoodAIVideoModel(model: ChannelModel, videoModels: ReadonlyMap<string, VideoRelaySpec>, customScripts: readonly Pick<CallScript, "id">[] | null) {
    if (!customScripts) return model;
    const { videoSpec: _previous, ...existing } = model;
    const spec = videoModels.get(model.name);
    if (!spec) return existing;
    const automatic = !customScripts.some((script) => script.id === model.scriptId) &&
        (model.scriptId === defaultCallScriptId(model.name, model.capability) || model.scriptId === "usegoodai-video");
    return automatic ? { ...existing, ...detectUseGoodAIModel(model.name, videoModels, customScripts) } : { ...existing, videoSpec: spec };
}

/**
 * 按模型名称识别品牌图标，未识别时由展示组件使用通用图标。
 */
export function resolveModelIcon(model: string) {
    const name = model.toLowerCase();
    if (name.includes("claude") || name.includes("anthropic")) return "/icons/claude.svg";
    if (name.includes("gemini") || name.includes("google") || name.includes("lyria")) return "/icons/gemini.svg";
    if (name.includes("gpt") || name.includes("openai")) return "/icons/openai.svg";
    if (name.includes("grok")) return "/icons/grok.svg";
    if (name.includes("suno")) return "/icons/suno.svg";
    if (name.includes("deepseek")) return "/icons/deepseek.svg";
    if (name.includes("glm")) return "/icons/glm.svg";
    return "";
}

/** 只有 currentColor 的单色图标在暗色下反色；带品牌色的图标保持原色。 */
const MONOCHROME_ICONS = new Set(["/icons/openai.svg", "/icons/grok.svg", "/icons/suno.svg"]);

export function isMonochromeModelIcon(icon: string) {
    return MONOCHROME_ICONS.has(icon);
}
