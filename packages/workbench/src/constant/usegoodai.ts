export const USEGOODAI_HOME_URL = "https://www.usegoodai.com/";
export const USEGOODAI_API_URL = "https://api.usegoodai.com";
export const USEGOODAI_CANVAS_NAME = "UseGoodAI 无限画布";
export const USEGOODAI_LOGO = "/usegoodai-logo.png";
export const USEGOODAI_DEFAULT_IMAGE_MODEL = "gpt-image-2.6-sunburst";
const MANAGED_PREFIX = "usegoodai-managed:";

export function useGoodAIChannelId(accountId: string, groupId: string) {
    return `${MANAGED_PREFIX}${accountId}:${groupId}`;
}

export function isUseGoodAIManagedId(id: string) {
    return id.startsWith(MANAGED_PREFIX);
}

export function isUseGoodAIVisualModel({ capability }: { capability: string }) {
    return capability === "image" || capability === "video";
}

export function isUseGoodAIModelUrl(value: string) {
    try {
        const url = new URL(value);
        return url.origin === USEGOODAI_API_URL && !url.username && !url.password;
    } catch {
        return false;
    }
}

export function useGoodAIModelRequestUrl(url: string) {
    if (!isUseGoodAIModelUrl(url)) throw new Error("模型请求仅支持 api.usegoodai.com");
    return url;
}
