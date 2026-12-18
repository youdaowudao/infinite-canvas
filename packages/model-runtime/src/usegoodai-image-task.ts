import { DEFAULT_IMAGE_WAIT_MS, modelTimingMs } from "@infinite-canvas/shared/model-execution";
import { ModelExecutionError } from "@infinite-canvas/shared/model-http";
import { useGoodAIImageScript } from "./call-scripts/usegoodai.js";
import { completeImageContainer } from "./image-data.js";
import type { ScriptHost } from "./script.js";

export const IMAGE_TASK_POLL_MS = 3000;
export type ImageQueryResult = { status: "pending"; retryAfterMs?: number } | { status: "completed"; blob: Blob };

export function isUseGoodAIImageScript(call: { scriptId: string; script: string }) {
    return call.scriptId === useGoodAIImageScript.id && call.script === useGoodAIImageScript.source;
}

export function imageRetryAfter(value: string) {
    const delay = /^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value) - Date.now();
    return Number.isFinite(delay) && delay > 0 && delay <= 2_147_483_647 ? delay : undefined;
}

export async function verifiedImageBlob(blob: Blob, signal?: AbortSignal) {
    const { ImageType, decode } = await import("imagescript");
    const bytes = new Uint8Array(await blob.arrayBuffer());
    signal?.throwIfAborted();
    const type = ImageType.getType(bytes);
    if (!type || !["png", "jpeg", "gif", "webp"].includes(type)) return blob.slice(0, blob.size, "application/octet-stream");
    if (!completeImageContainer(bytes, type)) throw new ModelExecutionError("MODEL_RESULT_MISSING");
    await decode(bytes, { maxPixels: Infinity });
    signal?.throwIfAborted();
    return blob.slice(0, blob.size, `image/${type}`);
}

function resultUrl(value: unknown) {
    if (typeof value !== "string" || !URL.canParse(value)) return;
    const url = new URL(value);
    if (url.protocol === "https:" && url.origin === "https://api.usegoodai.com" && !url.username && !url.password) return url.href;
}

export async function downloadImageTask(urls: unknown[], host: ScriptHost, timeoutMs: unknown, signal?: AbortSignal): Promise<ImageQueryResult> {
    const url = urls.map(resultUrl).find(Boolean);
    if (!url) throw new ModelExecutionError("MODEL_RESULT_UNCERTAIN");
    const timeout = AbortSignal.timeout(modelTimingMs(timeoutMs, DEFAULT_IMAGE_WAIT_MS));
    const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const mappedUrl = host.mapUrl(url);
    let bytes: Blob;
    try {
        const response = await fetch(mappedUrl, { signal: requestSignal, credentials: "omit", redirect: "manual" });
        if (response.status >= 500) return { status: "pending", retryAfterMs: imageRetryAfter(response.headers.get("Retry-After") ?? "") };
        if (!response.ok) throw new ModelExecutionError("MODEL_RESULT_UNCERTAIN");
        bytes = await response.blob();
    } catch (error) {
        signal?.throwIfAborted();
        if (error instanceof ModelExecutionError) throw error;
        return { status: "pending" };
    }
    try {
        const blob = await verifiedImageBlob(bytes, signal);
        if (blob.type.startsWith("image/")) return { status: "completed", blob };
    } catch {
        signal?.throwIfAborted();
    }
    throw new ModelExecutionError("MODEL_RESULT_UNCERTAIN");
}
