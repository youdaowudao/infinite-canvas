import { modelErrorMessages } from "@infinite-canvas/shared/model-http";
import { z } from "zod";
import type { UseGoodAIKey, UseGoodAIScope } from "./usegoodai";

export const connectionVersion = 2;
export const groupConnectionVersion = 3;
export const canvasMessagePrefix = "usegoodai:canvas:";
export const connectionErrors = {
    ...modelErrorMessages,
    INVALID_PAYLOAD: "主站发来的画布连接信息不完整，请从主站重新打开。",
    NO_USABLE_MODELS: "此分组没有可用于当前创作类型的模型，请在主站检查分组配置。",
    STORAGE_FAILED: "暂时无法读取或保存连接，请确认浏览器允许保存站点数据后重试。",
    MANUAL_REQUIRED: "此浏览器已有配置。如需更换，请在渠道设置中选择「连接主站分组」。",
    CONNECTION_CHANGED: "导入期间画布连接已更改，请重新发起导入。",
    CANCELLED: "已取消导入。",
    LOGIN_REQUIRED: "请先登录主站，再回到这里重试。",
    HOST_UNAVAILABLE: "暂时无法连接主站分组，请重试。",
    GROUP_UNAVAILABLE: "这个分组暂时无法连接，请在主站查看。",
    NO_VALID_KEYS: "这个分组已有密钥，但没有可用的密钥。请在主站检查。",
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

const requestId = z.string().refine(isRequestId);
const scopeId = z.string().regex(/^[1-9][0-9]*$/);
const label = z.string().refine((value) => Boolean(value.trim()));
export const useGoodAIRoute = z.discriminatedUnion("purpose", [
    z.object({ purpose: z.literal("image"), protocol: z.literal("model-list"), modelId: label.optional() }).strict(),
    z.object({ purpose: z.literal("text"), protocol: z.enum(["responses", "chat-completions", "gemini", "anthropic"]), modelId: label }).strict(),
]);
export const useGoodAIGroup = z.object({
    groupId: scopeId, groupName: label, state: z.enum(["qualified", "incompatible", "unknown"]), routes: z.array(useGoodAIRoute),
}).strict();
export const useGoodAIKeyChoice = z.object({ keyId: scopeId, name: label, createdAt: z.string() }).strict();
const useGoodAIKeyMetadata = z.object({ keyId: scopeId, name: label, groupId: scopeId, groupName: label,
    maskedKey: z.string().regex(/^(?:\S{0,4}\*\*\*|\S{6}\.\.\.\S{4})$/) }).strict();
export type UseGoodAIGroup = z.infer<typeof useGoodAIGroup>;
export type UseGoodAIKeyChoice = z.infer<typeof useGoodAIKeyChoice>;
export type UseGoodAIKeyMetadata = z.infer<typeof useGoodAIKeyMetadata>;
export type UseGoodAIDirectory = { groups: UseGoodAIGroup[] } | { keys: UseGoodAIKeyMetadata[] };

const envelope = { version: z.literal(groupConnectionVersion), readyId: requestId, requestId };
const session = { ...envelope, sessionId: requestId, accountId: scopeId };
const connect = { ...session, groupId: scopeId, groupName: label, apiKey: z.string().regex(/^\S+$/) };
export const useGoodAIGroupMessage = z.union([
    z.object({ ...envelope, type: z.literal("usegoodai:canvas:capabilities") }).strict(),
    z.object({ ...envelope, type: z.literal("usegoodai:canvas:identity"), accountId: scopeId.nullable(), sessionId: requestId.nullable() }).strict(),
    z.object({ ...session, type: z.literal("usegoodai:canvas:inspect"), imageGroupId: scopeId.optional() }).strict(),
    z.object({ ...session, type: z.literal("usegoodai:canvas:directory-result"), groups: z.array(useGoodAIGroup) }).strict(),
    z.object({ ...session, type: z.literal("usegoodai:canvas:directory-result"), keys: z.array(useGoodAIKeyMetadata) }).strict(),
    z.object({ ...session, type: z.literal("usegoodai:canvas:key-options"), groupId: scopeId, keys: z.array(useGoodAIKeyChoice), canCreate: z.boolean() }).strict(),
    z.object({ ...connect, type: z.literal("usegoodai:canvas:connect-group"), inspectionId: requestId.optional(), route: useGoodAIRoute }).strict(),
    z.object({ ...connect, type: z.literal("usegoodai:canvas:connect-group"), keyId: scopeId }).strict(),
    z.object({ ...session, type: z.literal("usegoodai:canvas:group-error"), code: label }).strict(),
    z.object({ ...session, type: z.literal("usegoodai:canvas:automatic-result"), stage: z.enum(["existing", "done", "error"]),
        reason: label.refine((value) => Object.hasOwn(automaticErrors, value) || Object.hasOwn(connectionErrors, value)).optional(),
        retryAfterSeconds: z.number().int().nonnegative().optional() }).strict().refine((value) => value.stage !== "error" || Boolean(value.reason)),
]);

export function useGoodAIErrorText(code: string) {
    return Object.hasOwn(connectionErrors, code) ? connectionErrors[code as keyof typeof connectionErrors] : connectionErrors.HOST_UNAVAILABLE;
}

const automaticErrors: Record<string, string> = {
    sessionChanged: "主站登录状态已变化，请重新连接。", inspectionTimeout: "读取画布连接状态超时，请重试。",
    resultTimeout: "等待连接结果超时，请重试。", negotiationTimeout: "主站握手超时，请重试。",
    savedConnectionMissing: "当前没有可恢复的主站连接。", connectionFailed: "主站连接失败，请重试。",
    keyListFailed: "无法读取主站密钥列表，请重试。", groupUnavailable: "画图分组暂时不可用。",
    textConnectionUnavailable: "GPT 分组暂时不可用。", noUsableKeys: "主站没有可用的密钥。",
    keyChanged: "主站密钥已变化，请重新连接。", groupForbidden: "当前账号无法使用该分组。",
    textGroupForbidden: "当前账号无法使用 GPT 分组。", creationLimited: "主站创建密钥受到限制。",
    textCreationLimited: "主站创建 GPT 密钥受到限制。", createInKeys: "请在主站密钥管理中处理后重试。",
    textCreateInKeys: "请在主站密钥管理中处理 GPT 密钥后重试。", creationUncertain: "密钥创建结果待确认，请在主站查看。",
    rateLimited: "主站请求过于频繁，请稍后重试。",
};

export function useGoodAIAutomaticErrorText(code?: string) {
    return code && Object.hasOwn(automaticErrors, code) ? automaticErrors[code] : useGoodAIErrorText(code ?? "HOST_UNAVAILABLE");
}
