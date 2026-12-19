import type { VideoRelaySpec } from "@infinite-canvas/shared/channels";

export type VideoReferenceCounts = {
    images: number; videos: number; audios: number;
    firstFrame?: boolean; lastFrame?: boolean; previousVideo?: boolean; muteVoice?: boolean;
    videoDurations?: (number | undefined)[]; audioDurations?: (number | undefined)[];
};
type Combination = VideoRelaySpec["combinations"][number];

export function hasVideoExtensions(references?: VideoReferenceCounts) {
    return Boolean(references?.firstFrame || references?.lastFrame || references?.previousVideo || typeof references?.muteVoice === "boolean");
}

export function normalizeUseGoodAIVideoMode(value: string | undefined): "frames" | "reference" {
    return value === "frames" ? "frames" : "reference";
}

export function normalizeVideoModeValue(value: string | undefined, mainRelay = false): "frames" | "reference" {
    return mainRelay ? normalizeUseGoodAIVideoMode(value) : value === "reference" ? "reference" : "frames";
}

/** 最终调用协议的固定约束，面板与提交准备共用；未核实的协议不推断能力。 */
export function videoScriptMismatch(scriptId: string | undefined, mode: string, references: VideoReferenceCounts, strict = false) {
    const { images, videos, audios } = references;
    if (hasVideoExtensions(references) && scriptId !== "usegoodai-video") return "当前调用方式不支持指定的素材角色或人物静音";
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

export function videoCombinationHasRatio(combo: Combination, ratio?: string) {
    return ratio === undefined || !combo.required_aspect_ratios?.length || combo.required_aspect_ratios.includes(ratio);
}

function referenceChecks(combo: Combination, counts: VideoReferenceCounts, mode: string, strict: boolean, seconds?: number): [boolean | undefined, string][] {
    const refs = combo.references;
    const { images, videos, audios, firstFrame, lastFrame, previousVideo, muteVoice } = counts;
    const legacyFrames = mode === "frames";
    const ordinaryImages = legacyFrames ? 0 : images;
    const first = Boolean(firstFrame || legacyFrames && images > 0);
    const last = Boolean(lastFrame || legacyFrames && images > 1);
    const frames = Number(first) + Number(last);
    const countedImages = ordinaryImages + (refs.count_frames_as_images ? frames : 0);
    const total = ordinaryImages + frames + videos + audios + Number(Boolean(previousVideo));
    const visual = ordinaryImages + frames + videos > 0 || previousVideo;
    const atMost = (value: number, max: number | undefined) => !value ? true : max === undefined ? undefined : value <= max;
    const checks: [boolean | undefined, string][] = [
        [!legacyFrames || images <= 2, "指定首尾帧最多使用两张图片"],
        [!legacyFrames || !(videos || audios || firstFrame || lastFrame || previousVideo), "指定帧不能与参考素材混用"],
        [!first ? true : firstFrame ? refs.allow_first_frame === true : refs.allow_first_frame, "当前规格不支持指定首帧"],
        [!last ? true : lastFrame ? refs.allow_last_frame === true : refs.allow_last_frame, "当前规格不支持指定尾帧"],
        [!last || first || refs.allow_last_frame_without_first === true, "当前规格不支持单独指定尾帧"],
        [!frames || !(ordinaryImages || videos || audios || previousVideo) || refs.allow_frames_with_references === true, "当前规格不支持指定帧与普通参考素材混用"],
        [!previousVideo || refs.allow_previous_video === true, "当前规格不支持视频续写"],
        [typeof muteVoice !== "boolean" || refs.allow_mute_voice === true, "当前规格不支持设置人物静音"],
        [!videos || (combo.reference_video_status !== "unsupported" && (!strict || combo.reference_video_status !== "not_open_for_group") && refs.max_videos !== 0), combo.reference_video_status === "not_open_for_group" ? "当前分组未开放参考视频" : "当前组合不支持参考视频"],
        [refs.min_videos === undefined ? undefined : videos >= refs.min_videos, `当前组合至少需要 ${refs.min_videos} 个参考视频`],
        [atMost(countedImages, refs.max_images), `当前组合最多允许 ${refs.max_images} 个参考图片，已选 ${countedImages} 个`],
        [atMost(videos, refs.max_videos), `当前组合最多允许 ${refs.max_videos} 个参考视频，已选 ${videos} 个`],
        [atMost(audios, refs.max_audios), `当前组合最多允许 ${refs.max_audios} 个参考音频，已选 ${audios} 个`],
        [atMost(total, refs.max_total), `当前组合素材合计最多 ${refs.max_total} 个`],
        [visual ? true : refs.require_image_or_video === undefined ? undefined : !refs.require_image_or_video, "当前规格需要参考图片或视频"],
        [!audios || visual ? true : refs.allow_audio_only, "参考音频需要搭配图片或视频"],
    ];
    const limits = refs.upstream_duration_limits;
    if (limits && typeof limits === "object" && !Array.isArray(limits)) {
        const known = (values?: (number | undefined)[]) => (values ?? []).filter((value): value is number => typeof value === "number" && Number.isFinite(value) && value > 0).map((value) => value / 1000);
        const video = known(counts.videoDurations), audio = known(counts.audioDurations);
        const limit = (value: unknown) => typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
        const { video_min_seconds, video_max_seconds, video_total_max_seconds, video_total_le_output, audio_total_max_seconds } = limits as Record<string, unknown>;
        const min = limit(video_min_seconds), max = limit(video_max_seconds), videoTotal = limit(video_total_max_seconds), audioTotal = limit(audio_total_max_seconds);
        const sum = (values: number[]) => values.reduce((total, value) => total + value, 0);
        checks.push(
            [min === undefined || video.every((value) => value >= min), `参考视频单段至少 ${min} 秒`],
            [max === undefined || video.every((value) => value <= max), `参考视频单段最多 ${max} 秒`],
            [videoTotal === undefined || sum(video) <= videoTotal, `参考视频合计最多 ${videoTotal} 秒`],
            [video_total_le_output !== true || seconds === undefined || sum(video) <= seconds, "参考视频合计不能超过生成秒数"],
            [audioTotal === undefined || sum(audio) <= audioTotal, `参考音频合计最多 ${audioTotal} 秒`],
        );
    }
    return checks;
}

/** undefined 表示目录未声明，不能当成确定匹配或确定排除。 */
export function videoCombinationMatchesReferences(combo: Combination, counts: VideoReferenceCounts, mode: string, strict = false, seconds?: number): boolean | undefined {
    const checks = referenceChecks(combo, counts, mode, strict, seconds).map(([match]) => match);
    return checks.includes(false) ? false : checks.includes(undefined) ? undefined : true;
}

/** 候选包含未明确排除的行；调用报价时必须验证所有候选都已明确匹配。 */
export function matchingVideoCombinations(spec: VideoRelaySpec, resolution: string, seconds: number, references?: VideoReferenceCounts, mode = "reference", strict = false, ratio?: string) {
    return videoCombinationsAtResolution(spec, resolution).filter((combo) =>
        videoCombinationHasSeconds(combo, seconds) !== false && videoCombinationHasRatio(combo, ratio) && (!references || videoCombinationMatchesReferences(combo, references, mode, strict, seconds) !== false));
}

/** 用一张/两张实际图片核实用途，不能从零素材请求成功推断图片能力。 */
export function videoReferenceChoices(spec: VideoRelaySpec | undefined, resolution: string, seconds: number, ratio?: string) {
    const rows = spec ? matchingVideoCombinations(spec, resolution, seconds, undefined, "reference", false, ratio) : [];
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

export function videoExtensionChoices(spec: VideoRelaySpec | undefined, resolution: string, seconds: number, ratio: string) {
    const rows = spec ? matchingVideoCombinations(spec, resolution, seconds, undefined, "reference", false, ratio) : [];
    const roles = rows.some(({ references }) => references.allow_frames_with_references || references.allow_last_frame_without_first || references.allow_previous_video);
    return {
        roles,
        firstFrame: rows.some(({ references }) => references.allow_first_frame === true),
        lastFrame: rows.some(({ references }) => references.allow_last_frame === true),
        previousVideo: rows.some(({ references }) => references.allow_previous_video === true),
        muteVoice: rows.some(({ references }) => references.allow_mute_voice === true),
    };
}

/** 只拒绝目录明确排除的组合；缺失目录或字段不等于不支持。 */
export function videoCatalogMismatch(spec: VideoRelaySpec | undefined, resolution: string, seconds: number, references?: VideoReferenceCounts, mode = "reference", strict = false, ratio?: string) {
    if (!spec?.combinations.length) return hasVideoExtensions(references) ? "当前主站规格尚未核实，请刷新模型列表后重试。本次未提交。" : undefined;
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
    const durationRows = rows.filter((combo) => videoCombinationHasSeconds(combo, seconds) !== false);
    const ratioRows = durationRows.filter((combo) => videoCombinationHasRatio(combo, ratio));
    if (!ratioRows.length) return `当前主站规格需要画面比例 ${[...new Set(durationRows.flatMap((combo) => combo.required_aspect_ratios ?? []))].join("、")}。${advice}`;
    if (references && !matchingVideoCombinations(spec, resolution, seconds, references, mode, strict, ratio).length) {
        const reasons = [...new Set(ratioRows.map((combo) => referenceChecks(combo, references, mode, strict, seconds).find(([match]) => match === false)?.[1] ?? "所选参考素材不属于同一条可用组合"))];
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
        [references.images, references.videos, references.audios].some((count) => !Number.isSafeInteger(count) || count < 0) ||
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
