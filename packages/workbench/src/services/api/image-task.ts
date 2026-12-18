import { IMAGE_TASK_POLL_MS, isUseGoodAIImageScript } from "@infinite-canvas/model-runtime/usegoodai-image-task";
import { sleep } from "@infinite-canvas/model-runtime/script";
import { ModelExecutionError } from "@infinite-canvas/shared/model-http";
import { buildImageReferencePromptText } from "@workbench/lib/image-reference-prompt";
import type { AiConfig } from "@workbench/stores/use-config-store";
import type { ReferenceImage } from "@workbench/types/image";
import { prepareImageRequest } from "./image";
import { models } from "./models/runtime";
import type { ImageTaskQuery } from "./models/types";

export const imageTaskStorageKey = (runId: string) => `image:task-${runId}`;

export async function prepareWebImageTask(config: AiConfig, prompt: string, references: ReferenceImage[]) {
    if (!models.createImageTask) return;
    const request = await prepareImageRequest(config, references.length ? buildImageReferencePromptText(prompt, references) : prompt, references);
    if (isUseGoodAIImageScript(request.call)) return request;
}

export async function withImageTaskLock<T>(runId: string, signal: AbortSignal | undefined, run: () => Promise<T>): Promise<T> {
    signal?.throwIfAborted();
    return navigator.locks ? navigator.locks.request(`image-task:${runId}`, { signal }, run) : run();
}

export async function waitForImageTask(request: () => Promise<ImageTaskQuery>, signal: AbortSignal) {
    if (!models.queryImageTask) throw new ModelExecutionError("MODEL_CONFIG_MISSING");
    for (;;) {
        signal.throwIfAborted();
        const result = await models.queryImageTask(await request(), { signal });
        if (result.status === "completed") return result.blob;
        await sleep(IMAGE_TASK_POLL_MS, signal);
    }
}
