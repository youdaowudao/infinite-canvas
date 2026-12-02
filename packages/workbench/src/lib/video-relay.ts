import type { VideoRelaySpec } from "@infinite-canvas/shared/channels";

export type VideoReferenceCounts = { images: number; videos: number; audios: number };
type Combination = VideoRelaySpec["combinations"][number];

export function videoCombinationsAtResolution(spec: VideoRelaySpec, resolution: string) {
    return spec.combinations.filter((combo) => combo.resolution.toLowerCase() === resolution.toLowerCase());
}

export function videoCombinationHasSeconds(combo: Combination, seconds: number) {
    const { values, min, max } = combo.seconds;
    if (values?.length) return values.includes(seconds);
    if (!Number.isInteger(seconds) || (min !== undefined && seconds < min) || (max !== undefined && seconds > max)) return false;
    return min !== undefined && max !== undefined ? true : undefined;
}

/** undefined 表示目录未声明，不能当成确定匹配或确定排除。 */
export function videoCombinationMatchesReferences(combo: Combination, { images, videos, audios }: VideoReferenceCounts, mode: string): boolean | undefined {
    const refs = combo.references;
    if (mode === "frames" && (videos || audios || images > 2)) return false;
    const frames = mode === "frames" && images > 0;
    const total = images + videos + audios;
    const atMost = (value: number, max: number | undefined) => !value ? true : max === undefined ? undefined : value <= max;
    const checks = [
        refs.min_videos === undefined ? undefined : videos >= refs.min_videos,
        !videos || combo.reference_video_status !== "unsupported",
        atMost(videos, refs.max_videos),
        atMost(audios, refs.max_audios),
        !audios || images > 0 || videos > 0 ? true : refs.allow_audio_only,
        images > 0 || videos > 0 ? true : refs.require_image_or_video === undefined ? undefined : !refs.require_image_or_video,
        atMost(total, refs.max_total),
        !images || frames ? true : atMost(images, refs.max_images),
        !frames ? true : refs.allow_first_frame,
        !frames || images < 2 ? true : refs.allow_last_frame,
    ];
    return checks.includes(false) ? false : checks.includes(undefined) ? undefined : true;
}

/** 候选包含未明确排除的行；调用报价时必须验证所有候选都已明确匹配。 */
export function matchingVideoCombinations(spec: VideoRelaySpec, resolution: string, seconds: number, references?: VideoReferenceCounts, mode = "reference") {
    return videoCombinationsAtResolution(spec, resolution).filter((combo) =>
        videoCombinationHasSeconds(combo, seconds) !== false && (!references || videoCombinationMatchesReferences(combo, references, mode) !== false));
}

export function videoCatalogPrice(combinations: Combination[], seconds: number, references?: VideoReferenceCounts, mode = "reference") {
    if (!references || combinations.some((combo) => videoCombinationHasSeconds(combo, seconds) !== true || videoCombinationMatchesReferences(combo, references, mode) !== true)) return;
    const price = combinations[0]?.price;
    if (!price || !combinations.every((combo) => combo.price?.unit === price.unit && combo.price?.amount === price.amount)) return;
    if (price.unit !== "per_output_second" && price.unit !== "per_item") return;
    const total = price.unit === "per_output_second" ? price.amount * seconds : price.amount;
    return { ...price, total };
}
