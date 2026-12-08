import type { VideoRelaySpec } from "@infinite-canvas/shared/channels";
import { ModelExecutionError } from "@infinite-canvas/shared/model-http";
import type { VideoModelRequest } from "@infinite-canvas/shared/model-execution";
import { getDataUrlByteSize } from "../../lib/image-utils";
import { matchingVideoCombinations, videoCatalogMismatch, videoCombinationHasSeconds, videoCombinationMatchesReferences } from "../../lib/video-relay";

export function validateUseGoodAIReferences(spec: VideoRelaySpec | undefined, images: string[], videoCount: number, audioCount: number, options: VideoModelRequest["options"], strict = false) {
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
    if (!spec) return;
    const counts = { images: images.length, videos: videoCount, audios: audioCount };
    const mismatch = videoCatalogMismatch(spec, options.resolution, Number(options.seconds), counts, options.mode, strict);
    if (mismatch) throw new ModelExecutionError("MODEL_PARAMETER_INVALID", mismatch);
    const possible = matchingVideoCombinations(spec, options.resolution, Number(options.seconds), counts, options.mode, strict);
    // 未声明的字段由主站裁决；其他字段未知不能抵消所有候选都已明确的传输限制。
    if (!possible.length || !inline.length) return;
    if (!strict && possible.some((combo) => videoCombinationHasSeconds(combo, Number(options.seconds)) !== true || videoCombinationMatchesReferences(combo, counts, options.mode) !== true)) return;
    if (possible.some(({ references }) => references.allow_image_base64 !== false &&
        sizes.every((size) => size > 0 && (references.image_base64_max_bytes === undefined || size <= references.image_base64_max_bytes)) &&
        (references.base64_total_max_bytes === undefined || total <= references.base64_total_max_bytes))) return;
    const limits = possible.find(({ references }) => references.allow_image_base64)?.references;
    const message = limits?.image_base64_max_bytes && limits.base64_total_max_bytes
        ? `当前视频规格参考图大小超限（单张 ${limits.image_base64_max_bytes} 字节、合计 ${limits.base64_total_max_bytes} 字节），请减少或压缩参考图片。`
        : "当前视频规格未开放 Base64 参考图，或未提供明确大小限制，请使用公开图片链接。";
    throw new ModelExecutionError("SCRIPT_REFERENCE_IMAGE_LIMIT", message);
}
