import type { VideoRelaySpec } from "@infinite-canvas/shared/channels";

export type VideoReferenceCounts = { images: number; videos: number; audios: number };
type Combination = VideoRelaySpec["combinations"][number];

export function normalizeUseGoodAIVideoMode(value: string | undefined): "frames" | "reference" {
    return value === "frames" ? "frames" : "reference";
}

export function normalizeVideoModeValue(value: string | undefined, mainRelay = false): "frames" | "reference" {
    return mainRelay ? normalizeUseGoodAIVideoMode(value) : value === "reference" ? "reference" : "frames";
}

/** 最终调用协议的固定约束，面板与提交准备共用；未核实的协议不推断能力。 */
export function videoScriptMismatch(scriptId: string | undefined, mode: string, { images, videos, audios }: VideoReferenceCounts, strict = false) {
    if (strict && mode === "frames" && images) {
        if (images > 2) return "指定首尾帧最多使用两张图片";
        if (scriptId === "openai-video") return "当前调用方式只支持单图参考，不能指定首尾帧；请刷新模型列表或在高级设置改用普通参考";
        if (scriptId === "grok2api-video" && images > 1) return "当前调用方式只支持首帧，不能指定尾帧";
    }
    if (scriptId === "openai-video" && (images > 1 || videos || audios)) return "当前调用方式仅支持一张参考图，不能提交多图或参考音视频";
    if (scriptId === "grok-video-generations" && videos) return "当前调用方式不支持参考视频，请移除参考视频或更换模型";
    if (scriptId === "usegoodai-video" && mode === "frames" && (images > 2 || videos || audios)) return "指定帧最多使用两张图片，不能与参考视频、音频混用";
}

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
export function videoCombinationMatchesReferences(combo: Combination, { images, videos, audios }: VideoReferenceCounts, mode: string, strict = false): boolean | undefined {
    const refs = combo.references;
    if (mode === "frames" && (videos || audios || images > 2)) return false;
    const frames = mode === "frames" && images > 0;
    const total = images + videos + audios;
    const atMost = (value: number, max: number | undefined) => !value ? true : max === undefined ? undefined : value <= max;
    const checks = [
        refs.min_videos === undefined ? undefined : videos >= refs.min_videos,
        !videos || (combo.reference_video_status !== "unsupported" && (!strict || combo.reference_video_status !== "not_open_for_group")),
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
export function matchingVideoCombinations(spec: VideoRelaySpec, resolution: string, seconds: number, references?: VideoReferenceCounts, mode = "reference", strict = false) {
    return videoCombinationsAtResolution(spec, resolution).filter((combo) =>
        videoCombinationHasSeconds(combo, seconds) !== false && (!references || videoCombinationMatchesReferences(combo, references, mode, strict) !== false));
}

/** 用一张/两张实际图片核实用途，不能从零素材请求成功推断图片能力。 */
export function videoReferenceChoices(spec: VideoRelaySpec | undefined, resolution: string, seconds: number) {
    const rows = spec ? matchingVideoCombinations(spec, resolution, seconds) : [];
    const supports = (images: number, mode: string): boolean | undefined => {
        const matches = rows.map((combo) => {
            const refs = { images, videos: mode === "reference" ? combo.references.min_videos ?? 0 : 0, audios: 0 };
            const match = videoCombinationMatchesReferences(combo, refs, mode, true);
            return match === false || videoCombinationHasSeconds(combo, seconds) === false ? false
                : match === true && videoCombinationHasSeconds(combo, seconds) === true ? true : undefined;
        });
        return matches.includes(true) ? true : !rows.length || matches.includes(undefined) ? undefined : false;
    };
    return { reference: supports(1, "reference"), first: supports(1, "frames"), last: supports(2, "frames") };
}

function referenceMismatch(combo: Combination, { images, videos, audios }: VideoReferenceCounts, mode: string) {
    const refs = combo.references;
    if (mode === "frames") {
        if (images > 2) return "指定首尾帧最多使用两张图片";
        if (videos || audios) return "指定帧不能与参考视频、音频混用";
        if (images && refs.allow_first_frame === false) return "当前规格不支持指定首帧";
        if (images > 1 && refs.allow_last_frame === false) return "当前规格不支持指定尾帧";
    }
    if (videos && (refs.max_videos === 0 || combo.reference_video_status === "unsupported" || combo.reference_video_status === "not_open_for_group")) return combo.reference_video_status === "not_open_for_group" ? "当前分组未开放参考视频" : "当前组合不支持参考视频";
    if (videos < (refs.min_videos ?? 0)) return `当前组合至少需要 ${refs.min_videos} 个参考视频`;
    for (const [label, count, max] of [["图片", images, mode === "frames" ? undefined : refs.max_images], ["视频", videos, refs.max_videos], ["音频", audios, refs.max_audios]] as const) {
        if (max !== undefined && count > max) return `当前组合最多允许 ${max} 个参考${label}，已选 ${count} 个`;
    }
    if (refs.max_total !== undefined && images + videos + audios > refs.max_total) return `当前组合素材合计最多 ${refs.max_total} 个`;
    if (!images && !videos && refs.require_image_or_video) return "当前规格需要参考图片或视频";
    if (audios && !images && !videos && refs.allow_audio_only === false) return "参考音频需要搭配图片或视频";
    return "所选参考素材不属于同一条可用组合";
}

/** 只拒绝目录明确排除的组合；缺失目录或字段不等于不支持。 */
export function videoCatalogMismatch(spec: VideoRelaySpec | undefined, resolution: string, seconds: number, references?: VideoReferenceCounts, mode = "reference", strict = false) {
    if (!spec?.combinations.length) return;
    const rows = videoCombinationsAtResolution(spec, resolution);
    const advice = "请调整规格或刷新模型列表后重试，本次未提交。";
    if (!Number.isInteger(seconds) || seconds <= 0) return `主站视频秒数须为正整数。${advice}`;
    if (!rows.length) return `当前主站目录未开放 ${resolution}，可选 ${[...new Set(spec.combinations.map((combo) => combo.resolution))].join("、")}。${advice}`;
    if (rows.every((combo) => videoCombinationHasSeconds(combo, seconds) === false)) {
        const choices = [...new Set(rows.map(({ seconds: duration }) => duration.values?.length ? duration.values.join("、")
            : duration.min !== undefined && duration.max !== undefined ? `${duration.min}–${duration.max}`
                : duration.min !== undefined ? `至少 ${duration.min}` : `最多 ${duration.max}`))];
        return `当前主站目录未开放 ${resolution} 的 ${seconds} 秒，可选 ${choices.join("；")} 秒。${advice}`;
    }
    if (references && !matchingVideoCombinations(spec, resolution, seconds, references, mode, strict).length) {
        const reasons = [...new Set(rows.filter((combo) => videoCombinationHasSeconds(combo, seconds) !== false)
            .map((combo) => referenceMismatch(combo, references, mode)))];
        return `${reasons.join("；或：")}。请调整参考素材或用途，规格有变化时刷新模型列表。本次未提交。`;
    }
}

type VideoCatalogPrice = {
    unit: string;
    amount: number;
    baseTotal: number;
    total?: number;
    reference?: { amount: number; seconds?: number; maximum?: number };
};

export function videoCatalogPrice(combinations: Combination[], seconds: number, references?: VideoReferenceCounts, mode = "reference"): VideoCatalogPrice | undefined {
    if (!references || !Number.isSafeInteger(seconds) || seconds <= 0 ||
        Object.values(references).some((count) => !Number.isSafeInteger(count) || count < 0) ||
        combinations.some((combo) => videoCombinationHasSeconds(combo, seconds) !== true || videoCombinationMatchesReferences(combo, references, mode) !== true)) return;
    const prices = combinations.map((combo): VideoCatalogPrice | undefined => {
        const price = combo.price;
        if (!price || !Number.isFinite(price.amount) || price.amount < 0 || (price.unit !== "per_output_second" && price.unit !== "per_item")) return;
        const baseTotal = price.unit === "per_output_second" ? price.amount * seconds : price.amount;
        if (!Number.isFinite(baseTotal)) return;
        const base = { unit: price.unit, amount: price.amount, baseTotal };
        if (price.reference_billing_mode === undefined || price.reference_billing_mode === "") return { ...base, total: baseTotal };
        if (price.reference_billing_mode !== "reference_seconds" || references.videos <= 0) return;
        const amount = price.reference_price_per_second;
        if (typeof amount !== "number" || !Number.isFinite(amount) || amount < 0) return;
        const cap = videoReferenceCap(combo, references.videos, seconds);
        const maximum = cap === undefined ? undefined : amount * cap;
        const total = maximum === undefined ? undefined : baseTotal + maximum;
        if (maximum !== undefined && (!Number.isFinite(maximum) || !Number.isFinite(total) || (amount > 0 && maximum === 0))) return;
        return { ...base, total, reference: { amount, seconds: cap, maximum } };
    });
    const price = prices[0];
    if (!price || !prices.every((other) => other && other.unit === price.unit && other.amount === price.amount &&
        other.reference?.amount === price.reference?.amount && other.reference?.seconds === price.reference?.seconds)) return;
    return price;
}

/** 只用本组合声明的计费上界；缺失或异常时不把基础费当成整单费用。 */
function videoReferenceCap(combo: Combination, videos: number, seconds: number) {
    const limits = combo.references.upstream_duration_limits;
    if (!limits || typeof limits !== "object" || Array.isArray(limits)) return;
    const { video_total_max_seconds: total, video_max_seconds: perVideo, video_total_le_output: withinOutput } = limits as Record<string, unknown>;
    const caps: number[] = [];
    for (const [value, count] of [[total, 1], [perVideo, videos]] as const) {
        if (value === undefined) continue;
        if (typeof value !== "number" || !Number.isFinite(value) || value <= 0 || !Number.isFinite(value * count)) return;
        caps.push(value * count);
    }
    if (withinOutput === true) caps.push(seconds);
    else if (withinOutput !== undefined && withinOutput !== false) return;
    if (caps.length) return Math.min(...caps);
}
