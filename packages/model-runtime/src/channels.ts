import axios from "axios";
import { videoRelaySpecSchema, type VideoRelaySpec } from "@infinite-canvas/shared/channels";
import type { ModelListFormat, OnVideoModelList } from "@infinite-canvas/shared/channels";
import { ModelExecutionError } from "@infinite-canvas/shared/model-http";
import { buildModelApiUrl } from "./script.js";

export async function fetchChannelModels(baseUrl: string, apiKey: string, format: ModelListFormat, mapUrl: (url: string) => string, signal?: AbortSignal, onVideoModels?: OnVideoModelList, allowPartial = false): Promise<string[]> {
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
        const completeList = format === "openai" && Array.isArray(response.data.data) &&
            response.data.data.every((item: { id?: string } | null) => typeof item?.id === "string" && Boolean(item.id.trim()));
        if (format === "openai" && Array.isArray(response.data.data) && !allowPartial &&
            response.data.data.some((item: unknown) => item == null)) throw new ModelExecutionError("MODEL_LIST_FAILED");
        if (onVideoModels && format === "openai" && response.data.video_catalog === "temporarily_unavailable") {
            onVideoModels(undefined, undefined, completeList);
        } else if (onVideoModels && format === "openai") {
            const models = Array.isArray(response.data.data) ? response.data.data : [];
            const specs = new Map<string, VideoRelaySpec>();
            const unverified = new Set<string>();
            for (const item of models) {
                if (typeof item?.id !== "string" || item.video == null) continue;
                // 明确改为其他协议表示已撤销通用视频能力，结构异常才属于未核实。
                if (typeof item.video.protocol === "string" && item.video.protocol && item.video.protocol !== "openai_video_relay") continue;
                const spec = videoRelaySpecSchema.safeParse(item.video);
                if (spec.success) specs.set(item.id, spec.data);
                else unverified.add(item.id);
            }
            onVideoModels(specs, unverified, completeList);
        }
        const names = format === "gemini" ? (response.data.models || []).map((item: { name?: string }) => item.name?.replace(/^models\//, "")) : (response.data.data || []).map((item: { id?: string } | null) => item?.id);
        return names.filter((name: unknown): name is string => typeof name === "string" && Boolean(name.trim())).sort((a: string, b: string) => a.localeCompare(b));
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
