import { type CSSProperties, type KeyboardEvent, type PointerEvent, type ReactNode, useRef, useState } from "react";
import { Slider } from "radix-ui";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@infinite-canvas/plugin-sdk/ui/tooltip";

import { type CanvasTheme } from "@workbench/lib/canvas-theme";
import { normalizeGenerationOptions, visibleOptions } from "@workbench/lib/generation-options";
import { normalizeVideoSeconds, inferVideoRatio, parseAspectRatio, isVideoResolution, parseVideoResolution, readVideoDimensions, VIDEO_SECONDS_MAX, VIDEO_SECONDS_MIN, videoRatioOptions } from "@workbench/lib/media-size";
import { getUseGoodAIVideoCatalog } from "@workbench/services/api/usegoodai-video-references";
import { OptionValueInput } from "./option-value-input";
import { hasVideoExtensions, normalizeVideoModeValue, videoCatalogMismatch, videoCatalogPrice, matchingVideoCombinations, videoCombinationHasSeconds, videoCombinationsAtResolution, videoExtensionChoices, videoReferenceChoices, videoScriptMismatch, type VideoReferenceCounts } from "@workbench/lib/video-relay";
import { ArrowLeftRight } from "lucide-react";
import { encodeGroupModel, findGroupModel, saveVideoReferenceMode, useConfigStore, type AiConfig } from "@workbench/stores/use-config-store";

const videoModeOptions = [
    { value: "frames", label: "首尾帧模式" },
    { value: "reference", label: "全能参考模式" },
];
const resolutionOptions = [
    { value: "480", label: "480p" },
    { value: "720", label: "720p" },
    { value: "1080", label: "1080p" },
];

export const videoResolutionOptions = resolutionOptions.map((item) => ({ value: item.value, label: item.label }));
export const videoSizeOptions = videoRatioOptions.map((item) => ({ value: item.value, label: item.value === "auto" ? "自动" : item.value }));
export const videoSecondsRange = { min: VIDEO_SECONDS_MIN, max: VIDEO_SECONDS_MAX };

export type VideoRoleSettings = { explicit: boolean; restoreMode: () => void; muteVoice?: boolean | null; setMuteVoice: (value: boolean | null) => void };

type VideoSettingsPanelProps = {
    config: AiConfig;
    onConfigChange: (key: "vquality" | "videoSize" | "videoSeconds" | "videoGenerateAudio" | "videoWatermark" | "videoMode", value: string) => void;
    theme: CanvasTheme;
    showTitle?: boolean;
    references?: VideoReferenceCounts;
    referenceImages?: { id: string; name: string }[];
    videoModeOverride?: string;
    onVideoModeChange?: (value?: "reference" | "frames") => void;
    roleSettings?: VideoRoleSettings;
    className?: string;
};

export function videoSettingsRelay(config: AiConfig) {
    const target = findGroupModel(config, config.model || config.videoModel);
    const model = target?.model?.capability === "video" ? target.model : undefined;
    return { ...getUseGoodAIVideoCatalog(model), scriptId: model?.scriptId, modelId: model ? encodeGroupModel(target!.group.id, model.name) : "" };
}

export function VideoSettingsPanel({ config, onConfigChange, theme, references, referenceImages, videoModeOverride, onVideoModeChange, roleSettings, showTitle = true, className = "w-[320px] space-y-4 rounded-2xl px-1 py-0.5" }: VideoSettingsPanelProps) {
    const advanced = useRef<HTMLDetailsElement>(null);
    const seconds = Number(normalizeVideoSeconds(config.videoSeconds || "6"));
    const { spec, mainRelay, candidate, modelId, resolved, scriptId } = videoSettingsRelay(config);
    const savedMode = useConfigStore((state) => state.config.videoReferenceModes?.[modelId]);
    const requestedMode = roleSettings?.explicit ? "reference" : normalizeVideoModeValue(videoModeOverride ?? (candidate && savedMode ? references?.images === 0 ? "reference" : savedMode : config.videoMode), mainRelay || candidate);
    const videoMode = candidate && !mainRelay && !videoModeOverride && !savedMode && (scriptId === "openai-video" && resolved || (references?.images ?? 0) > 2) ? "reference" : requestedMode;
    const selectedMode = videoModeOverride ?? savedMode ?? videoMode;
    const changeMode = (value?: "reference" | "frames") => {
        saveVideoReferenceMode(modelId, value);
        onVideoModeChange?.(value);
    };
    const resolution = parseVideoResolution(config.vquality);
    const selectedRatio = inferVideoRatio(config.videoSize || "auto");
    const dimensions = readVideoDimensions(config.videoSize || "auto", resolution, selectedRatio);
    const options = normalizeGenerationOptions(config.generationOptions);
    const catalogResolutions = new Set(spec?.combinations.filter((combo) => isVideoResolution(combo.resolution)).map((combo) => parseVideoResolution(combo.resolution)) ?? []);
    const hasCatalog = Boolean(spec?.combinations.length);
    const resolutionList = (hasCatalog
        ? [...catalogResolutions].map((value) => ({ value, label: `${value}p` }))
        : [...new Map(options.videoResolution.map((option) => [parseVideoResolution(option.value), { ...option, value: parseVideoResolution(option.value) }])).values()])
        .sort((a, b) => Number(a.value) - Number(b.value));
    const rows = spec ? videoCombinationsAtResolution(spec, `${resolution}p`) : [];
    const durationValues = [...new Set(rows.flatMap((combo) => combo.seconds.values ?? []))].sort((a, b) => a - b);
    const ranges = rows.flatMap(({ seconds: duration }) => !duration.values?.length && duration.min !== undefined && duration.max !== undefined && duration.max >= duration.min
        ? [{ min: duration.min, max: duration.max }] : []);
    const suggestedRanges = hasCatalog ? ranges.filter((range, index) => ranges.findIndex((other) => other.min === range.min && other.max === range.max) === index) : [videoSecondsRange];
    const showSecondsInput = !hasCatalog || rows.some(({ seconds: duration }) => !duration.values?.length);
    const combinations = spec ? matchingVideoCombinations(spec, `${resolution}p`, seconds, references, videoMode, candidate, selectedRatio) : [];
    const price = videoCatalogPrice(combinations, seconds, references, videoMode);
    const standardVideo = candidate && !mainRelay && resolved && scriptId === "openai-video";
    const choices = standardVideo ? { reference: undefined, first: false, last: false } : videoReferenceChoices(spec, `${resolution}p`, seconds, selectedRatio);
    const extensionChoices = videoExtensionChoices(spec, `${resolution}p`, seconds, selectedRatio);
    const mismatch = videoCatalogMismatch(spec, `${resolution}p`, seconds, references, videoMode, candidate, selectedRatio)?.replace("本次未提交。", "")
        ?? ((candidate || hasVideoExtensions(references)) && references ? videoScriptMismatch(mainRelay ? "usegoodai-video" : resolved ? scriptId : undefined, requestedMode, references, Boolean(savedMode || videoModeOverride)) : undefined);
    const frameLabel = choices.last === true ? "指定首帧 / 尾帧" : choices.first === true && choices.last === false ? "指定首帧" : "指定帧";
    const ratioRows = rows.filter((combo) => videoCombinationHasSeconds(combo, seconds) !== false);
    const declaredRatios = [...new Set(ratioRows.flatMap((combo) => combo.required_aspect_ratios ?? []))];
    const restrictedRatios = ratioRows.length > 0 && ratioRows.every((combo) => combo.required_aspect_ratios?.length);
    const ratioOptions = restrictedRatios ? declaredRatios.map((value) => ({ value, label: value }))
        : [...options.videoRatio, ...declaredRatios.filter((value) => !options.videoRatio.some((item) => item.value === value)).map((value) => ({ value, label: value }))];
    const ratioEntries = ratioOptions.map((option) => ({ ...option, ...(parseAspectRatio(option.value) ?? { width: 0, height: 0 }) }));
    const ratioList = visibleOptions(ratioEntries, selectedRatio)
        .map((option) => ({ ...option, ...(parseAspectRatio(option.value) ?? { width: 0, height: 0 }) }));
    const applySize = (nextResolution: string, ratio: string) => {
        if (nextResolution !== resolution) onConfigChange("vquality", nextResolution);
        onConfigChange("videoSize", ratio);
    };
    const selectResolution = (nextResolution: string) => {
        if (selectedRatio === "auto" || !config.videoSize || !/^\d+x\d+$/i.test(config.videoSize)) onConfigChange("vquality", nextResolution);
        else applySize(nextResolution, selectedRatio);
    };

    return (
        <div className={className} style={{ color: theme.node.text }} onMouseDown={(event) => event.stopPropagation()}>
            {showTitle ? <div className="text-lg font-semibold">视频设置</div> : null}
            <SettingGroup title="清晰度" color={theme.node.muted}>
                <div className="grid grid-cols-4 gap-2.5">
                    {resolutionList.map((item) => (
                        <OptionPill key={item.value} selected={resolution === item.value} theme={theme} onClick={() => selectResolution(item.value)}>
                            {item.label}
                        </OptionPill>
                    ))}
                    {!hasCatalog ? <ResolutionInput value={resolution} theme={theme} onChange={selectResolution} /> : null}
                </div>
                {hasCatalog ? <p className="text-xs" style={{ color: theme.node.muted }}>主站目录档位 · 当前 {videoResolutionLabel(resolution)}，新规格可刷新模型列表获取。</p> : null}
            </SettingGroup>
            <SettingGroup title="尺寸" color={theme.node.muted}>
                {mainRelay ? <p className="text-xs" style={{ color: theme.node.muted }}>主站协议按清晰度与比例生成，像素宽高用于计算比例。</p> : null}
                <div className="grid grid-cols-[1fr_auto_1fr] items-center gap-2.5">
                    <DimensionInput prefix="W" value={dimensions.width} disabled={false} theme={theme} onChange={(value) => updateDimension("width", value, dimensions, onConfigChange)} />
                    <ArrowLeftRight className="size-4 opacity-45" aria-hidden="true" />
                    <DimensionInput prefix="H" value={dimensions.height} disabled={false} theme={theme} onChange={(value) => updateDimension("height", value, dimensions, onConfigChange)} />
                </div>
            </SettingGroup>
            <SettingGroup title="比例" color={theme.node.muted}>
                <div className="grid grid-cols-4 gap-2.5">
                    {ratioList.map((item) => (
                        <button
                            key={item.value}
                            type="button"
                            className="flex h-[72px] cursor-pointer flex-col items-center justify-center gap-1.5 rounded-xl border bg-transparent text-sm transition hover:opacity-80"
                            style={{ borderColor: selectedRatio === item.value ? theme.node.text : theme.node.stroke, color: theme.node.text }}
                            onMouseDown={(event) => event.stopPropagation()}
                            onClick={() => applySize(resolution, item.value)}
                        >
                            <SizePreview width={item.width} height={item.height} color={theme.node.text} />
                            <span>{item.value === "auto" ? "自动" : item.value}</span>
                        </button>
                    ))}
                </div>
                {!restrictedRatios ? <OptionValueInput label="自定义视频比例" value={selectedRatio} theme={theme} valid={(value) => value === "auto" || Boolean(parseAspectRatio(value)) && (!mainRelay || /^\d+:\d+$/.test(value))} onCommit={(value) => applySize(resolution, value)} /> : null}
            </SettingGroup>
            <SettingGroup title="秒数" color={theme.node.muted}>
                {durationValues.length ? <div className="grid grid-cols-3 gap-2.5">
                    {durationValues.map((value) => <OptionPill key={value} selected={seconds === value} theme={theme} onClick={() => onConfigChange("videoSeconds", String(value))}>{value}s</OptionPill>)}
                </div> : null}
                {suggestedRanges.map(({ min, max }) => min === max
                    ? <OptionPill key={min} selected={seconds === min} theme={theme} onClick={() => onConfigChange("videoSeconds", String(min))}>{min}s</OptionPill>
                    : <div key={`${min}-${max}`} className="flex items-center gap-3" onMouseDown={(event) => event.stopPropagation()}>
                        <span className="text-xs tabular-nums" style={{ color: theme.node.muted }}>{min}–{max}s</span>
                        <DurationSlider seconds={Number.isFinite(seconds) ? Math.max(min, Math.min(max, Math.round(seconds))) : min} min={min} max={max} theme={theme} onChange={(value) => onConfigChange("videoSeconds", String(value))} />
                    </div>)}
                {showSecondsInput ? <div className="flex items-center gap-2">
                    <span className="flex-1 text-xs" style={{ color: theme.node.muted }}>{hasCatalog && ranges.length ? "精确秒数" : "自定义秒数"}</span>
                    <SecondsInput value={seconds} integer={mainRelay} theme={theme} onCommit={(value) => onConfigChange("videoSeconds", String(value))} />
                    <span className="text-sm" style={{ color: theme.node.muted }}>s</span>
                </div> : <p className="text-xs" style={{ color: theme.node.muted }}>当前 {videoSecondsLabel(config.videoSeconds)}</p>}
                {mismatch ? <div role="status" className="text-xs font-medium" style={{ color: theme.node.text }}>{mismatch}{candidate && !roleSettings?.explicit ? <button type="button" className="ml-1 underline underline-offset-2" onClick={() => { if (advanced.current) { advanced.current.open = true; (advanced.current.querySelector<HTMLElement>("button:not([disabled])") ?? advanced.current.querySelector<HTMLElement>("summary"))?.focus(); } }}>查看图片用途</button> : null}</div> : null}
            </SettingGroup>
            {roleSettings && (extensionChoices.muteVoice || typeof roleSettings.muteVoice === "boolean") ? <SettingGroup title="人物静音" color={theme.node.muted}>
                <div className="grid grid-cols-3 gap-2.5">
                    <OptionPill selected={typeof roleSettings.muteVoice !== "boolean"} theme={theme} onClick={() => roleSettings.setMuteVoice(null)}>默认</OptionPill>
                    <OptionPill selected={roleSettings.muteVoice === true} disabled={!extensionChoices.muteVoice} theme={theme} onClick={() => roleSettings.setMuteVoice(true)}>开启</OptionPill>
                    <OptionPill selected={roleSettings.muteVoice === false} disabled={!extensionChoices.muteVoice} theme={theme} onClick={() => roleSettings.setMuteVoice(false)}>关闭</OptionPill>
                </div>
                {!extensionChoices.muteVoice ? <p className="text-xs" style={{ color: theme.node.muted }}>当前规格未开放人物静音，请恢复默认。</p> : null}
            </SettingGroup> : null}
            {roleSettings?.explicit ? <div className="flex items-center justify-between gap-2 text-xs" style={{ color: theme.node.muted }}>
                <span>素材用途已在参考栏指定</span><button type="button" className="rounded px-1 py-1 hover:bg-black/5 dark:hover:bg-white/10" onClick={roleSettings.restoreMode}>恢复原用途设置</button>
            </div> : candidate ? null : <SettingGroup title="模式" color={theme.node.muted}>
                <div className="grid grid-cols-2 gap-2.5">
                    {videoModeOptions.map((item) => (
                        <OptionPill key={item.value} selected={videoMode === item.value} theme={theme} onClick={() => onConfigChange("videoMode", item.value)}>
                            {item.label}
                        </OptionPill>
                    ))}
                </div>
            </SettingGroup>}
            {!mismatch && candidate && choices.first !== false && videoMode === "frames" && references?.images ? <p className="text-xs" style={{ color: theme.node.muted }}>
                {mainRelay || resolved ? "首帧" : "拟用首帧"}：{referenceImages?.[0]?.name || "图片 1"}{references.images > 1 ? ` · ${mainRelay || resolved ? "尾帧" : "拟用尾帧"}：${referenceImages?.[1]?.name || "图片 2"}` : ""}（按引用顺序{!mainRelay && !resolved ? "，能力待核实" : ""}）
            </p> : null}
            {!mismatch && mainRelay ? <div className="space-y-1 border-t pt-3 text-xs" style={{ borderColor: theme.node.stroke, color: theme.node.muted }}>
                {price ? <>
                    <div className="flex items-center justify-between gap-2">
                        <span>{price.reference ? "最高预计冻结" : "预估费用"}</span><span className="text-sm font-medium tabular-nums" style={{ color: theme.node.text }}>{price.total === undefined ? "暂无法确定" : `${price.reference ? "≈" : ""}${formatVideoPrice(price.total)}`}</span>
                    </div>
                    {price.reference ? <>
                        <div className="flex items-center justify-between gap-2"><span>基础费用</span><span className="text-right tabular-nums">{formatVideoPrice(price.baseTotal)}（{formatVideoPrice(price.amount)}/{price.unit === "per_output_second" ? "输出秒" : "条"}）</span></div>
                        <div className="flex items-center justify-between gap-2"><span>参考附加价</span><span className="tabular-nums">{formatVideoPrice(price.reference.amount)}/参考秒</span></div>
                        {price.reference.maximum !== undefined ? <div className="flex items-center justify-between gap-2"><span>参考附加费上限</span><span className="text-right tabular-nums">≈{formatVideoPrice(price.reference.maximum)}（最多 {formatVideoPrice(price.reference.seconds!)} 秒）</span></div> : <div>目录未提供可确定的参考计费上界。</div>}
                        <div className="text-right">按目录估算，实际冻结与实扣以主站为准。</div>
                    </> : <div className="text-right">目录金额 {price.amount}/{price.unit === "per_output_second" ? "输出秒" : "条"} · 以主站实际计费为准</div>}
                </> : <span>{hasCatalog ? "目录暂未提供可确定的当前费用，可刷新模型列表；费用以主站为准。" : "暂未取得规格目录，可自定义尝试；实际支持与费用以主站为准。"}</span>}
            </div> : null}
            {candidate && !roleSettings?.explicit ? <details ref={advanced} className="text-xs" style={{ color: theme.node.muted }}>
                <summary className="cursor-pointer py-2">高级设置</summary>
                <div className="space-y-2 pt-2">
                    <div>图片用途 · 记住当前分组、模型，仅保存在本浏览器</div>
                    <div className="flex gap-2">
                        {choices.reference !== false || selectedMode === "reference" ? <OptionPill selected={selectedMode === "reference"} disabled={choices.reference === false} theme={theme} onClick={() => changeMode("reference")}>普通参考</OptionPill> : null}
                        {choices.first !== false || selectedMode === "frames" ? <OptionPill selected={selectedMode === "frames"} disabled={choices.first === false} theme={theme} onClick={() => changeMode("frames")}>{frameLabel}</OptionPill> : null}
                    </div>
                    {(selectedMode === "frames" && choices.first === false) || (selectedMode === "reference" && choices.reference === false) ? <p>保存的图片用途在当前规格不可用，请调整用途或模型。</p> : null}
                    {choices.reference === undefined || choices.first === undefined || choices.last === undefined ? <p>部分能力尚未核实，请按服务实际支持情况选择。</p> : null}
                    <p>这里只修改以后生成的默认用途；画布“重试”沿用原记录，使用新设置请点“生成”。</p>
                    <button type="button" className="rounded px-1 py-1 hover:bg-black/5 dark:hover:bg-white/10" onClick={() => changeMode()}>恢复默认</button>
                </div>
            </details> : null}
        </div>
    );
}

function formatVideoPrice(value: number) {
    const rounded = Number(value.toPrecision(15));
    return Number.isFinite(rounded) ? rounded : value;
}

export function videoResolutionLabel(value: string) {
    const resolution = parseVideoResolution(value);
    return isVideoResolution(resolution) ? `${resolution}p` : resolution;
}

export function videoSizeLabel(value: string) {
    const ratio = inferVideoRatio(value);
    return ratio === "auto" ? "自适应" : ratio;
}

export function videoSecondsLabel(value: string) {
    return `${value || "6"}s`;
}

export function videoModeLabel(config: AiConfig) {
    if (videoSettingsRelay(config).candidate) return "";
    return ({ "frames": "首尾帧模式", "reference": "全能参考模式" } as Record<string, string>)[normalizeVideoModeValue(config.videoMode, videoSettingsRelay(config).mainRelay)];
}

function updateDimension(key: "width" | "height", value: number | null, dimensions: { width: number; height: number }, onConfigChange: VideoSettingsPanelProps["onConfigChange"]) {
    if (!Number.isSafeInteger(value) || value! <= 0 || value === dimensions[key]) return;
    const next = value!;
    onConfigChange("videoSize", `${key === "width" ? next : dimensions.width}x${key === "height" ? next : dimensions.height}`);
}

function OptionPill({ selected, disabled = false, theme, onClick, children }: { selected: boolean; disabled?: boolean; theme: CanvasTheme; onClick: () => void; children: ReactNode }) {
    return (
        <button type="button" disabled={disabled} className="h-9 cursor-pointer rounded-full border px-2 text-sm transition hover:opacity-80 disabled:cursor-not-allowed disabled:opacity-35" style={{ background: "transparent", borderColor: selected ? theme.node.text : theme.node.stroke, color: theme.node.text }} onMouseDown={(event) => event.stopPropagation()} onClick={onClick}>
            {children}
        </button>
    );
}

function SettingGroup({ title, color, children }: { title: string; color: string; children: ReactNode }) {
    return (
        <div className="space-y-2.5">
            <div className="text-xs font-medium" style={{ color }}>
                {title}
            </div>
            {children}
        </div>
    );
}

function ResolutionInput({ value, theme, onChange }: { value: string; theme: CanvasTheme; onChange: (value: string) => void }) {
    return (
        <label className="flex h-9 overflow-hidden rounded-full border text-sm" style={{ borderColor: theme.node.stroke, color: theme.node.text }}>
            <input type="number" aria-label="自定义视频清晰度" min={1} key={value} defaultValue={value} className="min-w-0 flex-1 bg-transparent px-1 text-center outline-none [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none" onBlur={(event) => { const next = event.currentTarget.valueAsNumber; if (Number.isSafeInteger(next) && next > 0) { if (String(next) !== value) onChange(String(next)); } else event.currentTarget.value = value; }} onKeyDown={(event) => { if (event.key === "Enter") event.currentTarget.blur(); }} onMouseDown={(event) => event.stopPropagation()} />
            <span className="grid w-4 shrink-0 place-items-center pr-1" style={{ color: theme.node.muted }}>
                p
            </span>
        </label>
    );
}

function DurationSlider({ seconds, min, max, theme, onChange }: { seconds: number; min: number; max: number; theme: CanvasTheme; onChange: (value: number) => void }) {
    const [tipOpen, setTipOpen] = useState(false);
    const [tipInteraction, setTipInteraction] = useState<"keyboard" | "drag" | null>(null);
    const drag = useRef<{ pointerId: number; seconds: number; x: number } | null>(null);
    const span = max - min;
    // MouseEvent 使用整数页面坐标，触摸使用实际触点坐标。
    const pointerX = (event: PointerEvent) => event.pointerType === "mouse" ? Math.floor(event.pageX) : event.pageX;

    function moveThumb(event: PointerEvent<HTMLSpanElement>) {
        const start = drag.current;
        if (!start || event.pointerId !== start.pointerId) return;
        event.preventDefault();
        const delta = (pointerX(event) - start.x) / event.currentTarget.getBoundingClientRect().width * span;
        const value = Math.max(min, Math.min(max, start.seconds + delta));
        // 等距时沿用原滑块的取整顺序：端点、按下时的值、最近的整秒。
        const next = [min, max, start.seconds, Math.round(value)].reduce((best, candidate) =>
            Math.abs(candidate - value) < Math.abs(best - value) ? candidate : best);
        if (next !== seconds) onChange(next);
    }

    function handleKey(event: KeyboardEvent<HTMLSpanElement>) {
        let delta: number;
        switch (event.key) {
            case "Home": case "End": setTipInteraction("keyboard"); return;
            case "PageUp": delta = 2; break;
            case "PageDown": delta = -2; break;
            case "ArrowUp": case "ArrowRight": delta = 1; break;
            case "ArrowDown": case "ArrowLeft": delta = -1; break;
            default: return;
        }
        setTipInteraction("keyboard");
        if (event.key.startsWith("Arrow") && !event.shiftKey) return;
        // 翻页两秒，Shift+方向键一秒，普通方向键和端点仍由 Radix 处理。
        event.preventDefault();
        const next = Math.max(min, Math.min(max, seconds + delta));
        if (next !== seconds) onChange(next);
    }

    return <TooltipProvider>
        <Slider.Root className="group relative mx-[5px] my-[11px] flex h-3 min-w-0 flex-1 touch-none items-center py-1 select-none"
            style={{ "--duration-active": theme.node.activeStroke, "--duration-handle": theme.toolbar.panel, color: theme.node.text } as CSSProperties}
            min={min} max={max} step={1} value={[seconds]} onValueChange={([value]) => onChange(value)}
            onKeyDown={handleKey} onPointerMove={moveThumb}
            onPointerDown={(event) => { if (event.button === 0) setTipInteraction("drag"); else event.preventDefault(); }}
            onLostPointerCapture={() => { drag.current = null; setTipInteraction(null); }}>
            <Slider.Track className="relative h-1 w-full rounded-full" style={{ background: theme.node.stroke }}>
                <Slider.Range className="absolute h-full rounded-full bg-(--duration-active) group-hover:bg-[light-dark(#1a1a1a,var(--duration-active))]" />
            </Slider.Track>
            <Tooltip open={tipOpen || tipInteraction !== null} onOpenChange={setTipOpen}>
                <TooltipTrigger asChild>
                    <Slider.Thumb aria-label="视频秒数" aria-valuetext={`${seconds} 秒`}
                        style={{ translate: `${(seconds - min) / span * 100 - 50}%` }}
                        onPointerDown={(event) => { if (event.button === 0) drag.current = { pointerId: event.pointerId, seconds, x: pointerX(event) }; }}
                        onFocus={(event) => { if (event.currentTarget.matches(":focus-visible")) setTipInteraction("keyboard"); }} onBlur={() => setTipInteraction(null)}
                        className="relative block size-2.5 cursor-pointer rounded-full outline-none before:absolute before:-inset-0.5 after:absolute after:inset-0 after:rounded-full after:bg-(--duration-handle) after:shadow-[0_0_0_2px_currentColor] hover:after:scale-120 focus:after:scale-120 hover:after:outline-5 focus:after:outline-5 after:outline-current/20" />
                </TooltipTrigger>
                <TooltipContent side="top" sideOffset={6} onEscapeKeyDown={() => setTipInteraction(null)} style={{ color: `light-dark(${theme.node.panel}, white)` }}
                    className="pointer-events-none z-[1300] rounded-md bg-[light-dark(rgb(0_0_0_/_85%),#424242)] px-2 py-1.5 text-sm leading-5 shadow-lg [&_svg]:bg-[light-dark(rgb(0_0_0_/_85%),#424242)] [&_svg]:fill-[light-dark(rgb(0_0_0_/_85%),#424242)]">{seconds}</TooltipContent>
            </Tooltip>
        </Slider.Root>
    </TooltipProvider>;
}

function SecondsInput({ value, integer, theme, onCommit }: { value: number; integer: boolean; theme: CanvasTheme; onCommit: (value: number) => void }) {
    const [invalid, setInvalid] = useState(false);
    const commit = (input: HTMLInputElement) => {
        const next = Number(input.value);
        if (Number.isFinite(next) && next > 0 && (!integer || Number.isInteger(next))) {
            setInvalid(false);
            if (next !== value) onCommit(next);
        } else {
            input.value = Number.isFinite(value) ? String(value) : "";
            setInvalid(true);
        }
    };

    return (
        <span className="flex flex-col items-end gap-1">
        <label className="flex h-9 w-[68px] shrink-0 overflow-hidden rounded-xl text-sm" style={{ background: theme.node.fill, color: theme.node.text }}>
            <input
                type="number"
                aria-label="自定义视频秒数"
                step={integer ? 1 : "any"}
                className="min-w-0 flex-1 bg-transparent px-2 text-center outline-none [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none"
                defaultValue={Number.isFinite(value) ? value : ""}
                key={value}
                onBlur={(event) => commit(event.currentTarget)}
                onKeyDown={(event) => {
                    if (event.key === "Enter") event.currentTarget.blur();
                }}
                onMouseDown={(event) => event.stopPropagation()}
            />
        </label>
        {invalid ? <span role="status" className="text-xs" style={{ color: theme.node.muted }}>{integer ? "请输入正整数" : "请输入正数"}</span> : null}
        </span>
    );
}

function DimensionInput({ prefix, value, disabled, theme, onChange }: { prefix: string; value: number; disabled: boolean; theme: CanvasTheme; onChange: (value: number | null) => void }) {
    return (
        <label className="flex h-9 overflow-hidden rounded-xl text-sm" style={{ background: theme.node.fill, color: theme.node.text, opacity: disabled ? 0.55 : 1 }}>
            <span className="grid w-9 place-items-center" style={{ color: theme.node.muted }}>
                {prefix}
            </span>
            <input type="number" min={1} disabled={disabled} className="min-w-0 flex-1 bg-transparent px-2 outline-none [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none" key={value} defaultValue={value || ""} onBlur={(event) => { const next = event.currentTarget.valueAsNumber; if (Number.isSafeInteger(next) && next > 0 && next !== value) onChange(next); else event.currentTarget.value = String(value); }} onKeyDown={(event) => { if (event.key === "Enter") event.currentTarget.blur(); }} onMouseDown={(event) => event.stopPropagation()} />
        </label>
    );
}

function SizePreview({ width, height, color }: { width: number; height: number; color: string }) {
    if (!width || !height) return null;
    const longSide = Math.max(width, height);
    const previewWidth = Math.max(10, Math.round((width / longSide) * 26));
    const previewHeight = Math.max(10, Math.round((height / longSide) * 26));
    return <span className="rounded-[3px] border-2" style={{ width: previewWidth, height: previewHeight, borderColor: color }} />;
}
