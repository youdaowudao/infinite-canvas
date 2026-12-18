import { nanoid } from "nanoid";

import { channelWrites, resolveModelRequestConfig, type AiConfig } from "@workbench/stores/use-config-store";
import { callScriptsReady, callScriptSource } from "@workbench/stores/use-call-script-store";
import { models } from "./models/runtime";
import type { ModelRequestOptions } from "./models/types";
import { DEFAULT_IMAGE_WAIT_MS, modelTimingMs } from "@infinite-canvas/shared/model-execution";
import type { AiTextMessage, ImageModelRequest } from "@infinite-canvas/shared/model-execution";
import { buildImageReferencePromptText } from "@workbench/lib/image-reference-prompt";
import { readGenerationCount } from "@workbench/lib/generation-options";
import { useGoodAIImageEditScript } from "@workbench/constant/usegoodai";
import { network } from "../network/runtime";
import { imageRequestGeometry } from "./image-geometry";
import type { ReferenceImage } from "@workbench/types/image";

export async function requestEdit(config: AiConfig, prompt: string, references: ReferenceImage[], options?: ModelRequestOptions) {
    return requestGeneration(config, buildImageReferencePromptText(prompt, references), options, references);
}

export async function prepareImageRequest(config: AiConfig, prompt: string, references: ReferenceImage[] = []): Promise<ImageModelRequest> {
    await Promise.all([callScriptsReady, channelWrites.flush()]);
    const model = config.model || config.imageModel;
    let requestConfig = resolveModelRequestConfig(config, model);
    const editScript = callScriptSource(requestConfig.scriptId) === "builtin" && callScriptSource("openai-image") === "builtin"
        ? useGoodAIImageEditScript(requestConfig, references.length > 0, network.kind === "browser") : undefined;
    if (editScript && requestConfig.scriptId !== editScript) requestConfig = resolveModelRequestConfig(config, model, editScript);
    return {
        call: requestConfig,
        prompt: config.systemPrompt ? `${config.systemPrompt}\n\n${prompt}` : prompt,
        images: references.map((image) => ({ url: image.url || image.dataUrl, storageKey: image.storageKey })),
        options: {
            timeoutMs: modelTimingMs(Number(config.imageWaitMinutes) * 60_000, DEFAULT_IMAGE_WAIT_MS),
            ...imageRequestGeometry(config.size, config.imageSizeIntent, Boolean(editScript)),
            quality: config.quality,
            count: readGenerationCount(config.count || "1", 15),
            background: config.background,
        },
    };
}

export async function requestGeneration(config: AiConfig, prompt: string, options?: ModelRequestOptions, references: ReferenceImage[] = []) {
    const result = await models.generateImages(await prepareImageRequest(config, prompt, references), options);
    return result.map((dataUrl) => ({ id: nanoid(), dataUrl }));
}

export async function requestImageQuestion(config: AiConfig, messages: AiTextMessage[], onDelta: (text: string) => void, options?: ModelRequestOptions) {
    await Promise.all([callScriptsReady, channelWrites.flush()]);
    const requestConfig = resolveModelRequestConfig(config, config.model || config.textModel);
    return models.generateText({
        call: requestConfig,
        messages: config.systemPrompt ? [{ role: "system", content: config.systemPrompt }, ...messages] : messages,
    }, { ...options, onEvent: (event) => onDelta(event.text) });
}

