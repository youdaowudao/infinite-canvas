import type { CallScript } from "@infinite-canvas/shared/models";
import { createCallScriptSource } from "./template.js";

export const useGoodAIImageScript: CallScript = {
    id: "usegoodai-responses-image",
    name: "UseGoodAI Nano Banana 图片",
    capability: "image",
    description: "POST /v1/responses（response_format 图片）\nNano Banana 2、2.1、Pro；参考图支持 PNG、JPEG、WebP，按张提交。",
    logo: "/usegoodai-logo.png",
    source: createCallScriptSource("image", String.raw`const { model, prompt, images, options, signal, utils } = params;
const content = [{
    type: "input_text",
    text: prompt,
}];
// 先准备全部参考图，再开始本次调用的逐张生成。
for (const image of images) {
    try {
        const blob = await utils.toBlob(image);
        if (!["image/png", "image/jpeg", "image/webp"].includes(blob.type)) {
            throw new Error("unsupported format");
        }
        content.push({
            type: "input_image",
            image_url: await utils.toDataUrl(blob),
        });
    } catch {
        signal?.throwIfAborted();
        throw new Error("MODEL_PARAMETER_INVALID", {
            cause: { data: { message: "无法读取 Nano Banana 参考图，请使用有效的 PNG、JPEG 或 WebP 图片。" } },
        });
    }
}
const format = {
    type: "image",
    mime_type: "image/png",
};
if (options.ratio && options.ratio !== "auto") {
    format.aspect_ratio = options.ratio;
}
if (options.resolution && options.resolution !== "auto") {
    format.image_size = options.resolution;
}
async function readOutput(output) {
    const sources = [];
    async function visit(value) {
        if (Array.isArray(value)) {
            for (const item of value) {
                await visit(item);
            }
        } else if (value && typeof value === "object") {
            const imageNode = ["image", "output_image", "image_url"].includes(value.type);
            const imageKeys = imageNode || !value.type ? ["b64_json", "image_base64"] : [];
            if (imageNode) {
                imageKeys.push("data", "url", "image_url");
            }
            for (const key of imageKeys) {
                const image = value[key];
                if (typeof image === "string") {
                    sources.push({ value: image, encoded: ["b64_json", "image_base64", "data"].includes(key) });
                } else if (key === "image_url" && typeof image?.url === "string") {
                    sources.push({ value: image.url });
                }
            }
            if (["text", "output_text"].includes(value.type) && typeof value.text === "string") {
                sources.push(...(await utils.markdownImages(value.text)).map((value) => ({ value })));
            }
            if ((!value.type || value.type === "message") && value.content) {
                await visit(value.content);
            }
        }
    }
    await visit(output);
    const results = new Set();
    for (const candidate of sources) {
        const source = candidate.value;
        if (!source) continue;
        if (!candidate.encoded && /^https:\/\//i.test(source) && URL.canParse(source)) {
            results.add(source);
            continue;
        }
        try {
            const data = /^data:/i.test(source) ? source
                : "data:application/octet-stream;base64," + source;
            const blob = await utils.toBlob(data);
            if (["image/png", "image/jpeg", "image/webp", "image/gif"].includes(blob.type)) {
                results.add(await utils.toDataUrl(blob));
            }
        } catch {
            signal?.throwIfAborted();
        }
    }
    if (!results.size) {
        throw new Error("MODEL_RESULT_MISSING");
    }
    return [...results];
}
const results = await Promise.all(
    Array.from({ length: options.count }, async () => {
        const response = await utils.http.post("/responses", {
            model,
            input: [{
                role: "user",
                content,
            }],
            stream: false,
            response_format: format,
        });
        if (response.error) {
            throw new Error("image request failed: " + (response.error.message || "unknown error"));
        }
        return readOutput(response.output);
    }),
);
return results.flat();`),
};

export const useGoodAIVideoScript: CallScript = {
    id: "usegoodai-video",
    name: "UseGoodAI 通用视频",
    capability: "video",
    description: "POST /v1/videos（JSON）\nGET /v1/videos/{id}、/{id}/content；参考音视频使用公网链接，参考图按模型规格支持 Base64 或链接。",
    logo: "/usegoodai-logo.png",
    source: createCallScriptSource("video", String.raw`const { model, prompt, images, videos, audios, taskId, options, utils } = params;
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
if (options.mode === "frames" && (images.length > 2 || videos.length || audios.length)) {
    throw new Error("SCRIPT_VIDEO_REFERENCES_UNSUPPORTED");
}
const references = [];
for (const image of images) {
    references.push(/^https?:\/\//i.test(image) ? image : await utils.toDataUrl(image));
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
