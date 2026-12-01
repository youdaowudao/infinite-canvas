import { modelErrorMessages } from "@infinite-canvas/shared/model-http";
import type { UseGoodAIKey, UseGoodAIScope } from "./usegoodai";

export const connectionVersion = 2;
export const canvasMessagePrefix = "usegoodai:canvas:";
export const connectionErrors = {
    ...modelErrorMessages,
    INVALID_PAYLOAD: "主站发来的画布连接信息不完整，请从主站重新打开。",
    NO_USABLE_MODELS: "此分组没有可用的画图模型，请在主站检查分组配置。",
    STORAGE_FAILED: "暂时无法读取或保存连接，请确认浏览器允许保存站点数据后重试。",
    MANUAL_REQUIRED: "此浏览器已有配置。如需更换，请在渠道设置中选择「从主站导入」。",
    CONNECTION_CHANGED: "导入期间画布连接已更改，请重新发起导入。",
    CANCELLED: "已取消导入。",
};

export function isCanvasMessage(data: unknown): data is Record<string, unknown> {
    return Boolean(data && typeof data === "object" && !Array.isArray(data) && "version" in data && data.version === connectionVersion);
}

export function isRequestId(value: unknown): value is string {
    return typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}

export function isUseGoodAIScope(data: Record<string, unknown>): data is Record<string, unknown> & UseGoodAIScope {
    return [data.accountId, data.groupId].every((value) => typeof value === "string" && /^[1-9][0-9]*$/.test(value));
}

export function isUseGoodAIKey(data: Record<string, unknown>): data is Record<string, unknown> & UseGoodAIKey {
    return isUseGoodAIScope(data) && typeof data.apiKey === "string" && Boolean(data.apiKey) && !/\s/.test(data.apiKey);
}
