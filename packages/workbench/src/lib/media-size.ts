import type { ImageSizeIntent } from "@infinite-canvas/shared/model-http";

export const mediaScaleOptions = ["1k", "2k", "4k", "auto"] as const;
export const mediaRatioOptions = [
    { value: "1:1", width: 1, height: 1 },
    { value: "2:3", width: 2, height: 3 },
    { value: "3:2", width: 3, height: 2 },
    { value: "4:3", width: 4, height: 3 },
    { value: "3:4", width: 3, height: 4 },
    { value: "16:9", width: 16, height: 9 },
    { value: "9:16", width: 9, height: 16 },
    { value: "21:9", width: 21, height: 9 },
    { value: "9:21", width: 9, height: 21 },
    { value: "auto", width: 0, height: 0 },
] as const;

export const imageSizePresets: Record<string, Record<string, string>> = {
    "1k": { "1:1": "1024x1024", "2:1": "1536x768", "2:3": "1024x1536", "3:2": "1536x1024", "4:3": "1024x768", "3:4": "768x1024", "16:9": "1536x864", "9:16": "864x1536", "21:9": "2016x864", "9:21": "864x2016" },
    "2k": { "1:1": "2048x2048", "2:1": "2048x1024", "2:3": "1360x2048", "3:2": "2048x1360", "4:3": "2048x1536", "3:4": "1536x2048", "16:9": "2048x1152", "9:16": "1152x2048", "21:9": "2688x1152", "9:21": "1152x2688" },
    "4k": { "1:1": "2880x2880", "2:1": "3840x1920", "2:3": "2336x3520", "3:2": "3520x2336", "4:3": "3312x2480", "3:4": "2480x3312", "16:9": "3840x2160", "9:16": "2160x3840", "21:9": "3840x1648", "9:21": "1648x3840" },
};

export function parsePixelSize(value: string) {
    const match = String(value || "").match(/^(\d+)x(\d+)$/i);
    if (!match) return null;
    return { width: Number(match[1]), height: Number(match[2]) };
}

export function parseAspectRatio(value: string) {
    const match = String(value || "").match(/^(\d+(?:\.\d+)?):(\d+(?:\.\d+)?)$/);
    if (!match) return null;
    const width = Number(match[1]);
    const height = Number(match[2]);
    if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return null;
    return { width, height };
}

export const videoRatioOptions = [
    { value: "1:1", width: 1, height: 1 },
    { value: "3:4", width: 3, height: 4 },
    { value: "4:3", width: 4, height: 3 },
    { value: "16:9", width: 16, height: 9 },
    { value: "9:16", width: 9, height: 16 },
    { value: "21:9", width: 21, height: 9 },
    { value: "auto", width: 0, height: 0 },
] as const;

export const VIDEO_SECONDS_MIN = 4;
export const VIDEO_SECONDS_MAX = 30;

export function isMediaScale(value: string) {
    return value.toLowerCase() === "auto" || (/^\d+(?:\.\d+)?k$/i.test(value) && Number.isFinite(Number(value.slice(0, -1))) && Number(value.slice(0, -1)) > 0)
        || (/^\d+$/.test(value) && Number.isSafeInteger(Number(value)) && Number(value) > 0);
}

export function normalizeMediaScale(value: string | undefined) {
    const scale = String(value || "").trim().toLowerCase();
    if (scale === "auto") return "auto";
    if (/^\d+(?:\.\d+)?k$/.test(scale) && Number(scale.slice(0, -1)) > 0) return scale;
    if (/^\d+$/.test(scale) && Number(scale) > 0) return scale;
    return "1k";
}

export function inferMediaScale(size: string, storedScale?: string) {
    if (storedScale) return normalizeMediaScale(storedScale);
    if (!size || size === "auto") return "auto";
    if (parseAspectRatio(size)) return "auto";
    const pixels = parsePixelSize(size);
    if (!pixels) return "auto";
    const presetScale = Object.keys(imageSizePresets).find((scale) => Object.values(imageSizePresets[scale]).includes(`${pixels.width}x${pixels.height}`));
    if (presetScale) return presetScale;
    const longSide = Math.max(pixels.width, pixels.height);
    return String(longSide);
}

export function inferMediaRatio(size: string, fallback = "1:1") {
    if (!size || size === "auto") return "auto";
    if (mediaRatioOptions.some((item) => item.value === size)) return size;
    if (parseAspectRatio(size)) return size;
    for (const presets of Object.values(imageSizePresets)) {
        const preset = Object.entries(presets).find(([, value]) => value === size);
        if (preset) return preset[0];
    }
    const pixels = parsePixelSize(size) || parseAspectRatio(size);
    if (!pixels) return fallback;
    return reducedRatio(pixels.width, pixels.height);
}

export function computeMediaSize(scale: string, ratio: string) {
    if (ratio === "auto" || !ratio) return "auto";
    const normalizedScale = normalizeMediaScale(scale);
    if (normalizedScale === "auto") return ratio;
    const preset = imageSizePresets[normalizedScale]?.[ratio];
    if (preset) return preset;
    const parsed = parseAspectRatio(ratio);
    if (!parsed) return "auto";
    const longSide = normalizedScale === "4k" ? 3840 : normalizedScale === "2k" ? 2048 : normalizedScale === "1k" ? 1536
        : normalizedScale.endsWith("k") ? Number(normalizedScale.slice(0, -1)) * 1024 : Number(normalizedScale);
    const landscape = parsed.width >= parsed.height;
    const width = landscape ? longSide : (longSide * parsed.width) / parsed.height;
    const height = landscape ? (longSide * parsed.height) / parsed.width : longSide;
    const align = (value: number) => Math.max(1, Math.round(value));
    return `${align(width)}x${align(height)}`;
}

export function readMediaDimensions(size: string, scale: string, ratio: string) {
    const pixels = parsePixelSize(size);
    if (pixels) return pixels;
    const computed = computeMediaSize(scale === "auto" ? "1k" : scale, ratio === "auto" ? "1:1" : ratio);
    return parsePixelSize(computed) || { width: 0, height: 0 };
}

/** 常用滑块范围只是快捷选择，不限制实际提交的秒数。 */
export function normalizeVideoSeconds(value: string) {
    return String(value || "").trim() || "6";
}

export function isVideoResolution(value: string) {
    return /^\d+p?$/i.test(value) && Number.isSafeInteger(Number(value.replace(/p$/i, ""))) && Number(value.replace(/p$/i, "")) > 0;
}

export function parseVideoResolution(value: string | undefined) {
    const raw = String(value || "").trim().toLowerCase();
    if (raw === "low") return "480";
    if (raw === "auto" || raw === "high" || raw === "medium") return "720";
    if (!raw) return "720";
    return isVideoResolution(raw) ? String(Number(raw.replace(/p$/i, ""))) : raw;
}

export function inferVideoRatio(size: string) {
    if (!size || size === "auto") return "auto";
    if (videoRatioOptions.some((item) => item.value === size)) return size;
    if (parseAspectRatio(size)) return size;
    const pixels = parsePixelSize(size) || parseAspectRatio(size);
    if (!pixels) return "16:9";
    for (const { value } of videoRatioOptions) {
        if (value !== "auto" && computeVideoSize(String(Math.min(pixels.width, pixels.height)), value) === size) return value;
    }
    return reducedRatio(pixels.width, pixels.height);
}

export function computeVideoSize(resolution: string, ratio: string) {
    if (ratio === "auto" || !ratio) return "auto";
    const parsed = parseAspectRatio(ratio);
    if (!parsed) return "auto";
    const p = Math.max(1, Math.floor(Number(parseVideoResolution(resolution)) || 720));
    const landscape = parsed.width >= parsed.height;
    const width = evenRound(landscape ? (p * parsed.width) / parsed.height : p);
    const height = evenRound(landscape ? p : (p * parsed.height) / parsed.width);
    return `${width}x${height}`;
}

export function readVideoDimensions(size: string, resolution: string, ratio: string) {
    const pixels = parsePixelSize(size);
    if (pixels) return pixels;
    const computed = computeVideoSize(resolution, ratio === "auto" ? "16:9" : ratio);
    return parsePixelSize(computed) || { width: 0, height: 0 };
}

function evenRound(value: number) {
    return Math.max(2, Math.round(value / 2) * 2);
}

export function reducedRatio(width: number, height: number) {
    if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width <= 0 || height <= 0) return `${width}:${height}`;
    let a = width, b = height;
    while (b) [a, b] = [b, a % b];
    return `${width / a}:${height / a}`;
}


export function readImageSizeIntent(size: string, intent?: ImageSizeIntent | null) {
    return intent && computeMediaSize(intent.scale, intent.ratio) === size ? intent : undefined;
}


export function fixedImageSize(size: string, intent: ImageSizeIntent | null | undefined, ratio: string) {
    const explicit = readImageSizeIntent(size, intent);
    const selected = explicit?.scale ?? inferMediaScale(size);
    const scale = selected === "auto" ? "2k" : selected;
    return { size: computeMediaSize(scale, ratio), imageSizeIntent: { scale, ratio },
        fixedImagePixelRatio: intent === null && parsePixelSize(size) ? ratio : undefined };
}
