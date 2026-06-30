import { ENABLE_VIDEO_FEATURES } from "@/constant/feature-flags";

export const CANVAS_UPLOAD_ACCEPT = ENABLE_VIDEO_FEATURES ? "image/*,video/*,audio/mpeg,audio/wav,audio/x-wav,.mp3,.wav" : "image/*,audio/mpeg,audio/wav,audio/x-wav,.mp3,.wav";

/**
 * 判断文件是否允许通过画布上传入口导入。
 *
 * 视频能力关闭时，画布不再接受本地视频拖拽或上传，避免绕过已隐藏的视频节点入口；
 * 音频仍保留，因为当前版本没有关闭音频节点和音频参考能力。
 */
export function isCanvasUploadFile(file: Pick<File, "type" | "name">) {
    return file.type.startsWith("image/") || (ENABLE_VIDEO_FEATURES && file.type.startsWith("video/")) || isCanvasAudioFile(file);
}

export function isCanvasAudioFile(file: Pick<File, "type" | "name">) {
    const lowerName = file.name.toLowerCase();
    return file.type.startsWith("audio/") || lowerName.endsWith(".mp3") || lowerName.endsWith(".wav");
}
