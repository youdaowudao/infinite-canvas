import axios from "axios";
import { videoRelaySpecSchema, type VideoRelaySpec } from "@infinite-canvas/shared/channels";
import type { ModelListFormat } from "@infinite-canvas/shared/channels";
import { ModelExecutionError } from "@infinite-canvas/shared/model-http";
import { buildModelApiUrl } from "./script.js";

export async function fetchChannelModels(baseUrl: string, apiKey: string, format: ModelListFormat, mapUrl: (url: string) => string, signal?: AbortSignal, onVideoModels?: (models: ReadonlyMap<string, VideoRelaySpec>) => void, requireValidList = false): Promise<string[]> {
    const base = baseUrl.replace(/\/+$/, "");
    const root = /\/v1(?:beta)?$/i.test(base) ? base : `${base}/v1beta`;
    const endpoint = format === "gemini" ? `${root}/models` : buildModelApiUrl(baseUrl, "/models");
    const url = mapUrl(endpoint);
    try {
        const response = await axios.get(url, {
            headers: format === "gemini" ? { "x-goog-api-key": apiKey, "Content-Type": "application/json" } : { Authorization: `Bearer ${apiKey}` },
            signal,
        });
        if (response.data.error) throw new axios.AxiosError("Model list failed", undefined, response.config, response.request, response);
        // 自动移除模型时才要求完整可信的目录；普通拉取继续沿用原解析行为。
        if (requireValidList && format === "openai" && (!Array.isArray(response.data.data) ||
            response.data.data.some((item: { id?: string } | null) => typeof item?.id !== "string" || !item.id.trim()))) {
            throw new ModelExecutionError("MODEL_LIST_FAILED");
        }
        if (onVideoModels && format === "openai" && response.data.video_catalog !== "temporarily_unavailable") {
            const models = Array.isArray(response.data.data) ? response.data.data : [];
            const specs = new Map<string, VideoRelaySpec>();
            for (const item of models) {
                const spec = videoRelaySpecSchema.safeParse(item?.video);
                if (typeof item?.id === "string" && spec.success) specs.set(item.id, spec.data);
            }
            onVideoModels(specs);
        }
        const names = format === "gemini" ? (response.data.models || []).map((item: { name?: string }) => item.name?.replace(/^models\//, "")) : (response.data.data || []).map((item: { id?: string }) => item.id);
        return names.filter((name: string | undefined): name is string => Boolean(name)).sort((a: string, b: string) => a.localeCompare(b));
    } catch (error) {
        signal?.throwIfAborted();
        if (axios.isCancel(error)) throw error;
        if (axios.isAxiosError(error)) {
            const status = error.response?.status;
            console.warn("[channels] model list request failed", { status, code: error.code });
            if (status === 401 || status === 403 || error.response?.data?.error?.code === "invalid_api_key") throw new ModelExecutionError("MODEL_LIST_AUTH");
            if (status === 429) throw new ModelExecutionError("MODEL_LIST_LIMITED");
            if (!error.response) throw new ModelExecutionError(url !== endpoint ? "MODEL_PROXY" : "MODEL_LIST_CONNECTION");
        }
        throw new ModelExecutionError("MODEL_LIST_FAILED");
    }
}
