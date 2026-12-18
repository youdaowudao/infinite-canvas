import { ModelExecutionError } from "@infinite-canvas/shared/model-http";
import type { ImageSizeIntent } from "@infinite-canvas/shared/model-http";
import { imageSizePresets, readImageSizeIntent, reducedRatio, normalizeMediaScale, inferMediaRatio } from "../../lib/media-size";

const DEFAULT_IMAGE_SHORT_SIDE = 1024;

/** Map a bare ratio such as "1:1" to an explicit pixel dimension like "1024x1024". */
function resolveSize(ratio: string): string {
    const parsedRatio = parseRatioValue(ratio);
    const preset = imageSizePresets["1k"][ratio];
    if (preset) return preset;
    const isLandscape = parsedRatio.width >= parsedRatio.height;
    const longRatio = isLandscape ? parsedRatio.width / parsedRatio.height : parsedRatio.height / parsedRatio.width;
    const shortSide = DEFAULT_IMAGE_SHORT_SIDE;
    const longSide = Math.round(shortSide * longRatio);
    const width = isLandscape ? longSide : shortSide;
    const height = isLandscape ? shortSide : longSide;
    return `${width}x${height}`;
}

function parseRatioValue(value: string) {
    const parts = value.split(":");
    if (parts.length !== 2) throw new ModelExecutionError("MODEL_PARAMETER_INVALID", "图像尺寸格式不支持，请使用 auto、9:16 或 1024x1024");
    const w = Number(parts[0]);
    const h = Number(parts[1]);
    if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) throw new ModelExecutionError("MODEL_PARAMETER_INVALID", "图像比例必须是正数，例如 9:16");
    return { width: w, height: h };
}

function parseImageDimensions(value: string) {
    const match = value.match(/^(\d+)x(\d+)$/i);
    if (!match) return null;
    return { width: Number(match[1]), height: Number(match[2]) };
}

function resolveRequestSize(size: string) {
    const value = size.trim();
    if (!value || value.toLowerCase() === "auto") return undefined;
    const dimensions = parseImageDimensions(value);
    if (dimensions) {
        if (!Number.isSafeInteger(dimensions.width) || !Number.isSafeInteger(dimensions.height) || dimensions.width <= 0 || dimensions.height <= 0) {
            throw new ModelExecutionError("MODEL_PARAMETER_INVALID", "图片宽高须为正整数。");
        }
        return `${dimensions.width}x${dimensions.height}`;
    }
    if (value.includes(":")) return resolveSize(value);
    throw new ModelExecutionError("MODEL_PARAMETER_INVALID", "图像尺寸格式不支持，请使用 auto、9:16 或 1024x1024");
}

/** 解析原有图片尺寸设置；本站 Web 编辑沿用明确的档位和比例，不补固定像素。 */
export function imageRequestGeometry(sizeValue: string, sizeIntent: ImageSizeIntent | null | undefined, useGoodAIEdit = false, fixedImagePixelRatio?: string) {
    if (fixedImagePixelRatio) return { size: resolveRequestSize(sizeValue), ratio: fixedImagePixelRatio, resolution: undefined };
    const dimensions = parseImageDimensions(sizeValue);
    const intent = readImageSizeIntent(sizeValue, sizeIntent);
    const ratio = intent && intent.ratio !== "auto" ? intent.ratio : dimensions
        ? sizeIntent === undefined ? inferMediaRatio(sizeValue) : reducedRatio(dimensions.width, dimensions.height)
        : sizeValue === "auto" ? undefined : sizeValue;
    const scale = intent ? normalizeMediaScale(intent.scale)
        : dimensions && sizeIntent === undefined ? (Object.keys(imageSizePresets).find((key) => Object.values(imageSizePresets[key]).includes(sizeValue)) ?? (Math.max(dimensions.width, dimensions.height) === 512 ? "512" : undefined)) : undefined;
    const resolution = scale && scale !== "auto" ? scale.toUpperCase() : undefined;
    const size = resolveRequestSize(sizeValue);
    return { size: useGoodAIEdit && (!dimensions || resolution) ? undefined : size, ratio, resolution };
}
