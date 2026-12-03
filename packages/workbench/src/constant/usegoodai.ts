export const USEGOODAI_HOME_URL = "https://www.usegoodai.com/";
export const USEGOODAI_API_URL = "https://api.usegoodai.com";
export const USEGOODAI_CANVAS_ORIGIN = "https://canvas.usegoodai.com";
export const USEGOODAI_CANVAS_NAME = "UseGoodAI 无限画布";
export const USEGOODAI_LOGO = "/usegoodai-logo.png";
export const USEGOODAI_DEFAULT_IMAGE_MODEL = "gpt-image-2.6-sunburst";
const MANAGED_PREFIX = "usegoodai-managed:";

export type UseGoodAIPurpose = "image" | "text";

export function useGoodAIAccountId(id: string) {
    return /^usegoodai-managed:([1-9][0-9]*):[1-9][0-9]*$/.exec(id)?.[1];
}

export function useGoodAIChannelId(accountId: string, groupId: string) {
    return `${MANAGED_PREFIX}${accountId}:${groupId}`;
}

export function isUseGoodAIManagedId(id: string) {
    return id.startsWith(MANAGED_PREFIX);
}

export function isUseGoodAIModelUrl(value: string) {
    try {
        const url = new URL(value);
        return url.origin === USEGOODAI_API_URL && !url.username && !url.password;
    } catch {
        return false;
    }
}

/** 本站图片 2.0 的有参考图请求走 Images 编辑协议，保留其他调用方式。 */
export function useGoodAIImageEditScript(call: { baseUrl: string; model: string; scriptId: string }, hasReferences: boolean, browser: boolean) {
    if (browser && hasReferences && call.model === "grok-imagine-image-2.0" && isUseGoodAIModelUrl(call.baseUrl) &&
        (call.scriptId === "grok-image" || call.scriptId === "openai-image")) return "openai-image";
}

export function useGoodAIModelRequestUrl(url: string) {
    if (!isUseGoodAIModelUrl(url)) throw new Error("模型请求仅支持 api.usegoodai.com");
    return url;
}
