import type { VideoRelaySpec } from "@infinite-canvas/shared/channels";
import { ModelExecutionError } from "@infinite-canvas/shared/model-http";
import type { VideoModelRequest } from "@infinite-canvas/shared/model-execution";
import { getDataUrlByteSize } from "../../lib/image-utils";

export function validateUseGoodAIReferences(spec: VideoRelaySpec, images: string[], videoCount: number, audioCount: number, options: VideoModelRequest["options"]) {
    const inline = images.filter((image) => image.startsWith("data:"));
    for (const image of inline) {
        const prefix = /^data:image\/(?:png|jpeg|webp);base64,/.exec(image)?.[0];
        const data = prefix ? image.slice(prefix.length) : "";
        const padding = data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0;
        const last = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/".indexOf(data.charAt(data.length - padding - 1));
        // 主站要求规范 Base64：无空白、长度整齐，末字符中未使用的填充位必须为零。
        if (!data || data.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(data) || last < 0 ||
            (padding === 1 && (last & 3) !== 0) || (padding === 2 && (last & 15) !== 0)) {
            throw new ModelExecutionError("SCRIPT_REFERENCE_IMAGE_LIMIT", "主站视频参考图仅支持 PNG、JPEG 或 WebP 的有效 Base64，请转换图片格式后重试。");
        }
    }
    const sizes = inline.map(getDataUrlByteSize);
    const total = sizes.reduce((sum, value) => sum + value, 0);
    const frames = options.mode === "frames" && images.length > 0 && !videoCount && !audioCount;
    const seconds = Number(options.seconds);
    const possible = spec.combinations.filter((combo) => {
        const refs = combo.references;
        const duration = combo.seconds;
        return combo.resolution.toLowerCase() === options.resolution.toLowerCase() &&
            (duration.values?.length ? duration.values.includes(seconds) :
                duration.min !== undefined && duration.max !== undefined && seconds >= duration.min && seconds <= duration.max) &&
            videoCount >= refs.min_videos && videoCount <= (refs.max_videos ?? 0) &&
            audioCount <= (refs.max_audios ?? 0) &&
            (!audioCount || images.length > 0 || videoCount > 0 || refs.allow_audio_only === true) &&
            (!refs.require_image_or_video || images.length > 0 || videoCount > 0) &&
            images.length + videoCount + audioCount <= (refs.max_total ?? 0) &&
            (frames ? refs.allow_first_frame === true && images.length <= 2 && (images.length < 2 || refs.allow_last_frame === true) :
                images.length <= (refs.max_images ?? 0));
    });
    if (!possible.length) throw new ModelExecutionError("SCRIPT_REFERENCE_IMAGE_LIMIT", "该模型不支持当前时长、分辨率或参考素材组合，请检查参考模式和数量。");
    if (!inline.length) return;
    if (possible.some(({ references }) => references.allow_image_base64 === true &&
        sizes.every((size) => size > 0 && size <= (references.image_base64_max_bytes ?? 0)) &&
        total <= (references.base64_total_max_bytes ?? 0))) return;
    const limits = possible.find(({ references }) => references.allow_image_base64)?.references;
    const message = limits?.image_base64_max_bytes && limits.base64_total_max_bytes
        ? `当前视频规格参考图大小超限（单张 ${limits.image_base64_max_bytes} 字节、合计 ${limits.base64_total_max_bytes} 字节），请减少或压缩参考图片。`
        : "当前视频规格未开放 Base64 参考图，或未提供明确大小限制，请使用公开图片链接。";
    throw new ModelExecutionError("SCRIPT_REFERENCE_IMAGE_LIMIT", message);
}
