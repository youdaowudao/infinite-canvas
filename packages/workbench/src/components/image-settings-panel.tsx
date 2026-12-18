import { generationLevelLabels } from "@workbench/constant/labels";
import { type ReactNode, useState } from "react";
import { Switch } from "@infinite-canvas/plugin-sdk/ui/switch";

import { type CanvasTheme } from "@workbench/lib/canvas-theme";
import { normalizeGenerationOptions, visibleOptions } from "@workbench/lib/generation-options";
import { computeMediaSize, inferMediaRatio, inferMediaScale, mediaRatioOptions, mediaScaleOptions, parseAspectRatio, parsePixelSize, readMediaDimensions, readImageSizeIntent, reducedRatio, isMediaScale } from "@workbench/lib/media-size";
import { OptionValueInput } from "./option-value-input";
import { ArrowLeftRight } from "lucide-react";
import { findGroupModel, type AiConfig } from "@workbench/stores/use-config-store";
import { useCallScriptStore } from "@workbench/stores/use-call-script-store";
import { useGoodAIImageScript } from "@infinite-canvas/model-runtime/call-scripts/usegoodai";

export const imageQualityOptions = [
    { value: "auto", label: "自动" },
    { value: "low", label: "低" },
    { value: "medium", label: "中" },
    { value: "high", label: "高" },
    { value: "xhigh", label: "极高" },
    { value: "max", label: "最高" },
];
const DIMENSION_STEP = 16;

export const imageAspectOptions = mediaRatioOptions.map((item) => ({ value: item.value, label: item.value === "auto" ? "自动" : item.value }));
export const imageScaleOptions = mediaScaleOptions.map((value) => ({ value, label: value === "auto" ? "自动" : value }));

export type ImageSettingsPatch = Partial<Pick<AiConfig, "quality" | "size" | "count" | "background" | "imageSizeIntent">>;

type ImageSettingsPanelProps = {
    config: AiConfig;
    onConfigChange: (patch: ImageSettingsPatch) => void;
    theme: CanvasTheme;
    showTitle?: boolean;
    className?: string;
    /** 固定宽高比时只保留质量、分辨率与透明背景。 */
    fixedRatio?: string;
    maxCount?: number;
};

export function ImageSettingsPanel({ config, onConfigChange, theme, showTitle = true, fixedRatio, maxCount = 15, className = "w-[320px] space-y-4 rounded-2xl px-1 py-0.5" }: ImageSettingsPanelProps) {
    const [snapDimensionToStep, setSnapDimensionToStep] = useState(false);
    const quality = config.quality || "auto";
    const count = Number(config.count || "1");
    const activeSize = config.size || "auto";
    const transparentBackground = config.background === "transparent";
    const intent = readImageSizeIntent(activeSize, config.imageSizeIntent);
    const manualSize = config.imageSizeIntent === null ? parsePixelSize(activeSize) : null;
    const selectedScale = intent?.scale ?? (manualSize ? String(Math.max(manualSize.width, manualSize.height)) : inferMediaScale(activeSize));
    const selectedRatio = intent?.ratio ?? (manualSize ? reducedRatio(manualSize.width, manualSize.height) : inferMediaRatio(activeSize));
    const dimensions = readMediaDimensions(activeSize, selectedScale, selectedRatio);
    const selectedModel = findGroupModel(config, config.model)?.model;
    const scriptId = (selectedModel?.capability === "image" ? selectedModel : findGroupModel(config, config.imageModel)?.model)?.scriptId;
    const nanoBuiltin = useCallScriptStore((state) => scriptId === useGoodAIImageScript.id && !state.removedBuiltinIds.includes(scriptId) &&
        !state.scripts.some((script) => script.id === scriptId) && !state.pluginScripts.some((script) => script.id === scriptId));
    const ratioProtocol = scriptId === "gemini-image" || nanoBuiltin;
    const options = normalizeGenerationOptions(config.generationOptions);
    const qualityList = visibleOptions(options.quality, quality);
    const scales = nanoBuiltin && !options.imageScale.some((option) => option.value === "8k")
        ? [...options.imageScale, { value: "8k", label: "8K" }] : options.imageScale;
    const scaleList = visibleOptions(scales, selectedScale);
    const ratioEntries = options.imageRatio.map((option) => ({ ...option, ...(parseAspectRatio(option.value) ?? { width: 0, height: 0 }) }));
    const ratioList = visibleOptions(ratioEntries, selectedRatio)
        .map((option) => ({ ...option, ...(parseAspectRatio(option.value) ?? { width: 0, height: 0 }) }));
    const countList = visibleOptions(options.imageCount, String(count))
        .map((option) => option.label === option.value ? { ...option, label: `${option.value} 张` } : option)
        .sort((a, b) => Number(a.value) - Number(b.value));
    const applySize = (scale: string, ratio: string) => onConfigChange({ size: computeMediaSize(scale, ratio), imageSizeIntent: { scale, ratio } });
    const selectScale = (scale: string) => applySize(scale, fixedRatio ?? selectedRatio);
    const selectRatio = (ratio: string) => applySize(nanoBuiltin && manualSize ? "auto" : selectedScale, ratio);
    const updateDimension = (key: "width" | "height", value: number | null) => {
        if (!Number.isSafeInteger(value) || value! <= 0 || value === dimensions[key]) return;
        const next = value!;
        const width = key === "width" ? next : dimensions.width;
        const height = key === "height" ? next : dimensions.height;
        onConfigChange({ size: `${alignDimension(width, snapDimensionToStep)}x${alignDimension(height, snapDimensionToStep)}`, imageSizeIntent: null });
    };

    return (
        <div
            className={`@container ${className}`}
            style={{ color: theme.node.text }}
            onMouseDown={(event) => {
                event.stopPropagation();
                if (event.target instanceof HTMLInputElement) return;
                if (document.activeElement instanceof HTMLInputElement && event.currentTarget.contains(document.activeElement)) document.activeElement.blur();
            }}
        >
            {showTitle ? <div className="text-lg font-semibold">图像设置</div> : null}
            <div className="space-y-2.5">
                <SettingTitle color={theme.node.muted}>质量</SettingTitle>
                <div className="grid grid-cols-3 gap-2.5 @min-[22rem]:grid-cols-6">
                    {qualityList.map((item) => (
                        <OptionPill key={item.value} selected={quality === item.value} theme={theme} onClick={() => onConfigChange({ quality: item.value })}>
                            {item.label}
                        </OptionPill>
                    ))}
                </div>
                <OptionValueInput label="自定义图片质量" value={quality} theme={theme} onCommit={(value) => onConfigChange({ quality: value })} />
            </div>
            {fixedRatio ? null : <div className="space-y-2.5">
                    <div className="flex items-center justify-between gap-3">
                        <SettingTitle color={theme.node.muted}>尺寸</SettingTitle>
                        <div className="flex items-center gap-2">
                            <span className="text-xs font-medium" style={{ color: theme.node.muted }}>
                                16 倍数对齐
                            </span>
                            <span title="输入完成后自动向上补成 16 的倍数" onMouseDown={(event) => event.stopPropagation()}>
                                <ParameterSwitch label="16 倍数对齐" checked={snapDimensionToStep} onChange={setSnapDimensionToStep} />
                            </span>
                        </div>
                    </div>
                    {ratioProtocol ? <p className="text-xs" style={{ color: theme.node.muted }}>此协议使用比例与分辨率档名；手动像素仅用于比例，未选择档名时由服务决定分辨率。</p> : null}
                    <div className="grid grid-cols-[1fr_auto_1fr] items-center gap-2.5">
                        <DimensionInput prefix="W" value={dimensions.width} disabled={false} theme={theme} alignToStep={snapDimensionToStep} onChange={(value) => updateDimension("width", value)} />
                        <ArrowLeftRight className="size-4 opacity-45" aria-hidden="true" />
                        <DimensionInput prefix="H" value={dimensions.height} disabled={false} theme={theme} alignToStep={snapDimensionToStep} onChange={(value) => updateDimension("height", value)} />
                    </div>
                </div>}
            <div className="space-y-2.5">
                <SettingTitle color={theme.node.muted}>分辨率</SettingTitle>
                <div className="grid grid-cols-4 gap-2.5">
                    {scaleList.map((item) => (
                        <OptionPill key={item.value} selected={selectedScale === item.value} theme={theme} onClick={() => selectScale(item.value)}>
                            {item.label}
                        </OptionPill>
                    ))}
                </div>
                {selectedRatio === "auto" && selectedScale !== "auto" && !ratioProtocol ? <p className="text-xs" style={{ color: theme.node.muted }}>自动比例不指定像素尺寸；按像素请求的协议由服务决定尺寸。</p> : null}
                <OptionValueInput label="自定义图片分辨率" value={selectedScale} theme={theme} valid={isMediaScale} onCommit={selectScale} />
            </div>
            {fixedRatio ? null : <div className="space-y-2.5">
                    <SettingTitle color={theme.node.muted}>宽高比</SettingTitle>
                    <div className="grid grid-cols-4 gap-2.5 @min-[22rem]:grid-cols-5">
                        {ratioList.map((item) => (
                            <button
                                key={item.value}
                                type="button"
                                className="flex h-[72px] cursor-pointer flex-col items-center justify-center gap-1.5 rounded-xl border bg-transparent text-sm transition hover:opacity-80"
                                style={{ borderColor: selectedRatio === item.value ? theme.node.text : theme.node.stroke, background: "transparent", color: theme.node.text }}
                                onMouseDown={(event) => event.stopPropagation()}
                                onClick={() => selectRatio(item.value)}
                            >
                                <AspectIcon width={item.width} height={item.height} color={theme.node.text} />
                                <span>{item.value === "auto" ? "自动" : item.value}</span>
                            </button>
                        ))}
                    </div>
                    <OptionValueInput label="自定义图片比例" value={selectedRatio} theme={theme} valid={(value) => value === "auto" || Boolean(parseAspectRatio(value))} onCommit={selectRatio} />
                </div>}
            <div className="flex items-center gap-3">
                <div className="shrink-0"><SettingTitle color={theme.node.muted}>透明背景</SettingTitle></div>
                <span className="min-w-0 flex-1 text-xs @min-[22rem]:truncate" style={{ color: theme.node.muted, opacity: 0.75 }}>
                    开启后生成无背景的透明图像（仅部分模型可用）
                </span>
                <span className="shrink-0" onMouseDown={(event) => event.stopPropagation()}>
                    <ParameterSwitch label="透明背景" checked={transparentBackground} onChange={(checked) => onConfigChange({ background: checked ? "transparent" : "" })} />
                </span>
            </div>
            {fixedRatio ? null : <div className="space-y-2.5">
                    <SettingTitle color={theme.node.muted}>生成张数</SettingTitle>
                    <div className="grid grid-cols-4 gap-2.5 @min-[22rem]:grid-cols-6">
                        {countList.map((item) => (
                            <OptionPill key={item.value} selected={count === Number(item.value)} disabled={Number(item.value) > maxCount} theme={theme} onClick={() => onConfigChange({ count: item.value })}>
                                {item.label}
                            </OptionPill>
                        ))}
                    </div>
                    <label className="flex items-center gap-2 text-xs" style={{ color: theme.node.muted }}>自定义生成张数
                        <input type="number" min={1} max={maxCount} step={1} aria-label="自定义生成张数" value={config.count || "1"}
                            className="h-9 min-w-0 flex-1 rounded-xl border bg-transparent px-3 text-sm outline-none" style={{ borderColor: theme.node.stroke, color: theme.node.text }}
                            onMouseDown={(event) => event.stopPropagation()} onChange={(event) => onConfigChange({ count: event.currentTarget.value || "0" })}
                            onKeyDown={(event) => { if (event.key === "Enter") event.currentTarget.blur(); }} />
                    </label>
                    {!Number.isSafeInteger(count) || count < 1 || count > maxCount ? <p role="status" className="text-xs" style={{ color: theme.node.muted }}>请填写 1–{maxCount} 的整数；当前数量不会发起生成。</p> : null}
                    <p className="text-xs" style={{ color: theme.node.muted }}>单批最多 {maxCount} 张，每张均可能产生费用。</p>
                </div>}
        </div>
    );
}

function ParameterSwitch({ label, checked, onChange }: { label: string; checked: boolean; onChange: (checked: boolean) => void }) {
    return <Switch size="sm" className="image-parameter-switch" aria-label={label} checked={checked} onCheckedChange={onChange}
        onKeyDown={(event) => {
            if (event.key === "ArrowLeft" && checked) onChange(false);
            if (event.key === "ArrowRight" && !checked) onChange(true);
        }} />;
}

export function imageQualityLabel(value: string) {
    return imageQualityOptions.some((item) => item.value === value) ? generationLevelLabels[value] : value;
}

export function imageSizeLabel(size: string, intent?: AiConfig["imageSizeIntent"]) {
    if (intent === null && parsePixelSize(size)) return size;
    const choice = readImageSizeIntent(size, intent);
    const scale = choice?.scale ?? inferMediaScale(size);
    const ratio = choice?.ratio ?? inferMediaRatio(size);
    if (ratio === "auto" || size === "auto") return "自动";
    if (scale === "auto") return ratio;
    return `${scale} · ${ratio}`;
}

function OptionPill({ selected, disabled, theme, onClick, children }: { selected: boolean; disabled?: boolean; theme: CanvasTheme; onClick: () => void; children: ReactNode }) {
    return (
        <button
            type="button"
            disabled={disabled}
            className="h-9 cursor-pointer whitespace-nowrap rounded-full border px-2 text-sm transition hover:opacity-80 disabled:cursor-not-allowed disabled:opacity-40"
            style={{ background: "transparent", borderColor: selected ? theme.node.text : theme.node.stroke, color: theme.node.text }}
            onMouseDown={(event) => event.stopPropagation()}
            onClick={onClick}
        >
            {children}
        </button>
    );
}

function DimensionInput({ prefix, value, disabled, theme, alignToStep, onChange }: { prefix: string; value: number; disabled: boolean; theme: CanvasTheme; alignToStep: boolean; onChange: (value: number | null) => void }) {
    const commit = (input: HTMLInputElement) => {
        const raw = input.valueAsNumber;
        if (!Number.isSafeInteger(raw) || raw <= 0 || raw === value) {
            input.value = String(value);
            return;
        }
        const next = alignDimension(raw, alignToStep);
        input.value = String(next);
        if (next !== value) onChange(next);
    };

    return (
        <label className="flex h-9 overflow-hidden rounded-xl text-sm" style={{ background: theme.node.fill, color: theme.node.text, opacity: disabled ? 0.55 : 1 }}>
            <span className="grid w-9 place-items-center" style={{ color: theme.node.muted }}>
                {prefix}
            </span>
            <input
                type="number"
                min={1}
                disabled={disabled}
                className="min-w-0 flex-1 bg-transparent px-2 outline-none [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none"
                defaultValue={value || ""}
                key={`${prefix}-${value}`}
                onBlur={(event) => commit(event.currentTarget)}
                onKeyDown={(event) => {
                    if (event.key === "Enter") event.currentTarget.blur();
                }}
                onMouseDown={(event) => event.stopPropagation()}
            />
        </label>
    );
}

function AspectIcon({ width, height, color }: { width: number; height: number; color: string }) {
    if (!width || !height) return null;
    const ratio = width / height;
    const boxWidth = ratio >= 1 ? 24 : Math.max(10, 24 * ratio);
    const boxHeight = ratio >= 1 ? Math.max(10, 24 / ratio) : 24;
    return (
        <span className="grid h-7 w-9 place-items-center">
            <span className="border-2" style={{ width: boxWidth, height: boxHeight, borderColor: color }} />
        </span>
    );
}

function SettingTitle({ children, color }: { children: string; color: string }) {
    return (
        <div className="text-xs font-medium" style={{ color }}>
            {children}
        </div>
    );
}

function alignDimension(value: number, enabled: boolean) {
    return enabled ? Math.ceil(value / DIMENSION_STEP) * DIMENSION_STEP : value;
}
