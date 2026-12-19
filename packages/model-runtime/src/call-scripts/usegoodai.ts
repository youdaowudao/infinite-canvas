import type { CallScript } from "@infinite-canvas/shared/models";
import { createCallScriptSource } from "./template.js";

export const useGoodAIImageScript: CallScript = {
    id: "usegoodai-responses-image",
    name: "UseGoodAI Nano Banana（Gemini 原生异步）",
    capability: "image",
    description: "POST /v1beta/models/{model}:generateContent/async\nGET /v1/images/tasks/{id}；参考图支持 PNG、JPEG、WebP，按张提交。",
    logo: "/usegoodai-logo.png",
    source: createCallScriptSource("image", String.raw`const { model, prompt, images, baseUrl, apiKey, taskId, options, signal, utils } = params;
const headers = { Authorization: "Bearer " + apiKey };
const root = baseUrl.replace(/\/+$/, "").replace(/\/v1(?:beta)?$/, "");
if (taskId) {
    let state;
    try {
        state = await utils.request({
            method: "get",
            url: root + "/v1/images/tasks/" + encodeURIComponent(taskId),
            headers,
        });
    } catch (error) {
        if (error.response?.status !== 200 || !error.response.data?.error) {
            throw error;
        }
        state = error.response.data;
    }
    const hasError = [state?.error?.type, state?.error?.message].some((value) => typeof value === "string" && value.trim());
    if (state?.status === "unknown" || state?.status === "failed" && hasError) {
        return {
            status: state.status,
            type: state.error?.type,
            message: state.error?.message,
        };
    }
    if (state?.status === "completed") {
        return {
            status: "completed",
            urls: [
                ...(Array.isArray(state.result?.data) ? state.result.data.map((item) => item?.url) : []),
                state.image_url,
            ],
        };
    }
    return { status: "pending" };
}
const parts = [{ text: prompt }];
for (const image of images) {
    try {
        const blob = await utils.toBlob(image);
        if (!["image/png", "image/jpeg", "image/webp"].includes(blob.type)) {
            throw new Error("unsupported format");
        }
        const [, data] = (await utils.toDataUrl(blob)).split(",");
        parts.push({
            inlineData: {
                mimeType: blob.type,
                data,
            },
        });
    } catch {
        signal?.throwIfAborted();
        throw new Error("MODEL_PARAMETER_INVALID", {
            cause: { data: { message: "无法读取 Nano Banana 参考图，请使用有效的 PNG、JPEG 或 WebP 图片。" } },
        });
    }
}
const imageConfig = {};
if (options.ratio && options.ratio !== "auto") {
    imageConfig.aspectRatio = options.ratio;
}
if (options.resolution && options.resolution !== "auto") {
    imageConfig.imageSize = options.resolution;
}
const path = root + "/v1beta/models/" + encodeURIComponent(model) + ":generateContent/async";
const body = {
    contents: [{
        role: "user",
        parts,
    }],
    generationConfig: {
        responseModalities: ["IMAGE"],
        imageConfig,
    },
};
await utils.beforeSubmit?.();
signal?.throwIfAborted();
const response = await utils.request({
    method: "post",
    url: path,
    headers: { ...headers, "Content-Type": "application/json" },
    data: body,
});
if (response?.error) {
    throw new Error("Model request failed");
}
if (typeof response?.id !== "string" || !response.id.trim()) {
    throw new Error("MODEL_RESULT_UNCERTAIN");
}
return { id: response.id };`),
};

export const useGoodAIVideoScript: CallScript = {
    id: "usegoodai-video",
    name: "UseGoodAI 通用视频",
    capability: "video",
    description: "POST /v1/videos（JSON）\nGET /v1/videos/{id}、/{id}/content；按目录支持普通参考、独立首尾帧、续写与人物静音，参考音视频使用公网链接。",
    logo: "/usegoodai-logo.png",
    source: createCallScriptSource("video", String.raw`const { model, prompt, images, videos, audios, firstFrame, lastFrame, previousVideo, taskId, options, utils } = params;
if (taskId) {
    const path = "/videos/" + encodeURIComponent(taskId);
    const state = await utils.http.get(path);
    if (state.status === "queued" || state.status === "in_progress") {
        return { status: "pending" };
    }
    if (state.status === "completed") {
        return {
            status: "completed",
            result: await utils.http.get(path + "/content", { responseType: "blob" }),
        };
    }
    if (state.status === "failed" || state.status === "cancelled") {
        return { status: "failed", message: state.error?.message };
    }
    throw new Error("MODEL_TASK_PAUSED");
}
if (options.mode === "frames" && (images.length > 2 || videos.length || audios.length || firstFrame || lastFrame || previousVideo)) {
    throw new Error("SCRIPT_VIDEO_REFERENCES_UNSUPPORTED");
}
const imageSource = async (image) => /^https?:\/\//i.test(image) ? image : await utils.toDataUrl(image);
const references = [];
for (const image of images) {
    references.push(await imageSource(image));
}
const data = {
    model,
    prompt,
    seconds: Number(options.seconds),
    resolution: options.resolution,
    ...(options.ratio && options.ratio !== "auto" ? { aspect_ratio: options.ratio } : {}),
};
if (options.mode === "frames" && references.length) {
    data.first_frame = references[0];
    if (references[1]) {
        data.last_frame = references[1];
    }
} else {
    if (firstFrame) {
        data.first_frame = await imageSource(firstFrame);
    }
    if (lastFrame) {
        data.last_frame = await imageSource(lastFrame);
    }
    if (references.length) {
        data.images = references;
    }
    if (videos.length) {
        data.videos = [];
        for (const video of videos) {
            data.videos.push(await utils.toPublicUrl(video));
        }
    }
    if (audios.length) {
        data.audios = [];
        for (const audio of audios) {
            data.audios.push(await utils.toPublicUrl(audio));
        }
    }
}
if (previousVideo) {
    data.previous_video = { video_url: await utils.toPublicUrl(previousVideo) };
}
if (typeof options.muteVoice === "boolean") {
    data.mute_voice = options.muteVoice;
}
try {
    const created = await utils.http.post("/videos", data);
    return { id: created.id };
} catch (error) {
    // 主站明确返回受理不确定及本站任务号时，只恢复该号，不提交第二次。
    const payload = error.response?.data?.error;
    const id = typeof payload?.message === "string" ? payload.message.match(/^The acceptance result is uncertain\. Check the video status using this task ID before submitting again: (video_[a-f0-9]{32})\./)?.[1] : undefined;
    if (error.response?.status === 503 && id) {
        return { id };
    }
    throw error;
}`),
};
