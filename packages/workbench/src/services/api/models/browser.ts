import { isUseGoodAIManagedId, USEGOODAI_API_URL, useGoodAIModelRequestUrl } from "@workbench/constant/usegoodai";
import { executeModel } from "@infinite-canvas/model-runtime/execute";
import type { ModelCall } from "@infinite-canvas/shared/model-execution";
import { useCallScriptStore } from "@workbench/stores/use-call-script-store";
import { createBrowserScriptHost } from "../model-plugin";
import type { ModelAdapter, ModelRequestOptions } from "./types";
import { observeModels } from "./observe";
import { ModelExecutionError, modelErrorMessages, type ModelMediaInput } from "@infinite-canvas/shared/model-http";
import { imageToDataUrl } from "@workbench/services/image-storage";
import { readMediaBlob } from "@workbench/services/file-storage";
import { assertUseGoodAIConnection, getUseGoodAIAccountSignal } from "@workbench/services/channels/usegoodai";

type ModelReference = { kind: "image"; media: ModelMediaInput } | { kind: "media"; media: ModelMediaInput; temporaryUrls: Map<string, Blob> };

async function readReferences(references: ModelReference[], signal?: AbortSignal) {
    signal?.throwIfAborted();
    const results = await Promise.allSettled(references.map(async (reference) => {
        signal?.throwIfAborted();
        const { media } = reference;
        let url = media.url;
        if (media.storageKey) {
            if (reference.kind === "image") url = await imageToDataUrl(media, { signal });
            else {
                const blob = await readMediaBlob(media.storageKey, media.url, { signal });
                signal?.throwIfAborted();
                url = URL.createObjectURL(blob);
                reference.temporaryUrls.set(url, blob);
            }
        }
        signal?.throwIfAborted();
        if (!url) throw new ModelExecutionError("MODEL_REFERENCE_MISSING");
        return url;
    }));
    signal?.throwIfAborted();
    const failed = results.find((result) => result.status === "rejected");
    if (failed?.status === "rejected") {
        console.error("[models] read reference", failed.reason);
        throw new ModelExecutionError("MODEL_REFERENCE_MISSING");
    }
    return results.map((result) => (result as PromiseFulfilledResult<string>).value);
}

function withAccountSignal(groupId: string | undefined, signal?: AbortSignal | null) {
    if (!groupId || !isUseGoodAIManagedId(groupId)) return signal ?? undefined;
    const account = getUseGoodAIAccountSignal();
    return signal ? AbortSignal.any([signal, account]) : account;
}

async function browserRun(call: ModelCall, options?: ModelRequestOptions) {
    const signal = withAccountSignal(call.groupId, options?.signal);
    await assertUseGoodAIConnection(call);
    signal?.throwIfAborted();
    const fixedCall = { ...call, baseUrl: USEGOODAI_API_URL };
    return { call: fixedCall, config: fixedCall, scripts: useCallScriptStore.getState(), signal, onUpstream: options?.onUpstream };
}

export function createBrowserModels(): ModelAdapter {
    return observeModels({
        async fetchText(config, _protocol, url, init) {
            const signal = withAccountSignal(config.groupId, init?.signal);
            await assertUseGoodAIConnection(config);
            signal?.throwIfAborted();
            const target = useGoodAIModelRequestUrl(url);
            try { return await fetch(target, { ...init, signal }); }
            catch (error) {
                if (signal?.aborted) throw error;
                throw new Error("TEXT_NETWORK_FAILED", { cause: error });
            }
        },
        async generateImages({ call, images, ...request }, options) {
            const run = await browserRun(call, options);
            return executeModel({ ...run, ...request, action: "image", inputs: async (signal) => ({
                images: await readReferences(images.map((media) => ({ media, kind: "image" as const })), signal),
            }) }, createBrowserScriptHost(run.signal));
        },
        async generateText({ call, messages }, { signal, onEvent }) {
            const run = await browserRun(call, { signal });
            return executeModel({ ...run, action: "text", onDelta: (text) => onEvent({ type: "text", text }), inputs: async (signal) => {
                const images = await readReferences(messages.flatMap((message) => typeof message.content === "string" ? [] : message.content.flatMap((part) => part.type === "image_url" ? [{ media: part.image_url, kind: "image" as const }] : [])), signal);
                let index = 0;
                return { messages: messages.map((message) => typeof message.content === "string" ? message : { ...message, content: message.content.map((part) => part.type === "image_url" ? { ...part, image_url: { url: images[index++] } } : part) }) };
            } }, createBrowserScriptHost(run.signal));
        },
        async generateAudio({ call, ...request }, options) {
            const run = await browserRun(call, options);
            return executeModel({ ...run, ...request, action: "audio" }, createBrowserScriptHost(run.signal));
        },
        async createVideoTask({ call, images, videos, audios, ...request }, options) {
            const temporaryUrls = new Map<string, Blob>();
            try {
                const run = await browserRun(call, options);
                const submission = await executeModel({ ...run, ...request, action: "video", inputs: async (signal) => {
                    const sources = await readReferences([
                        ...images.map((media) => ({ media, kind: "image" as const })),
                        ...(videos?.map((media) => ({ media, kind: "media" as const, temporaryUrls })) ?? []),
                        ...(audios?.map((media) => ({ media, kind: "media" as const, temporaryUrls })) ?? []),
                    ], signal);
                    const audioIndex = images.length + (videos?.length ?? 0);
                    return { images: sources.slice(0, images.length), videos: videos && sources.slice(images.length, audioIndex), audios: audios && sources.slice(audioIndex) };
                } }, createBrowserScriptHost(run.signal));
                if ("id" in submission) return submission;
                const inputBlob = submission.result.url && temporaryUrls.get(submission.result.url);
                return inputBlob ? { result: { blob: inputBlob } } : submission;
            } finally {
                for (const url of temporaryUrls.keys()) URL.revokeObjectURL(url);
            }
        },
        async queryVideoTask({ call, taskId }, options) {
            const run = await browserRun(call, options);
            const state = await executeModel({ ...run, action: "video-query", taskId }, createBrowserScriptHost(run.signal));
            return state.status === "failed" ? { status: "failed", error: state.message ?? modelErrorMessages.MODEL_TASK_FAILED } : state;
        },
    });
}

