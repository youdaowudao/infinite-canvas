import type { CallScript } from "@infinite-canvas/shared/models";
import { createCallScriptSource } from "./template.js";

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
const references = [];
for (const image of images) {
    references.push(/^https?:\/\//i.test(image) ? image : await utils.toDataUrl(image));
}
const data = {
    model,
    prompt,
    seconds: Number(options.seconds),
    resolution: options.resolution,
    aspect_ratio: options.ratio,
};
if (options.mode === "frames" && !videos.length && !audios.length && references.length) {
    if (references.length > 2) {
        throw new Error("SCRIPT_VIDEO_REFERENCES_UNSUPPORTED");
    }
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
const created = await utils.http.post("/videos", data);
return { id: created.id };`),
};
