import { useState } from "react";
import type { CanvasTheme } from "@workbench/lib/canvas-theme";

/** 快捷预设之外仍可直接输入模型实际参数；空值或格式错误不覆盖原选项。 */
export function OptionValueInput({ label, value, theme, onCommit, valid }: {
    label: string; value: string; theme: CanvasTheme; onCommit: (value: string) => void; valid?: (value: string) => boolean;
}) {
    const [invalid, setInvalid] = useState(false);
    return <div className="space-y-1"><label className="flex items-center gap-2">
        <span className="shrink-0 text-xs" style={{ color: theme.node.muted }}>{label}</span>
        <input key={value} aria-label={label} defaultValue={value} placeholder={label}
        className="h-9 min-w-0 flex-1 rounded-xl border bg-transparent px-3 text-sm outline-none"
        style={{ borderColor: theme.node.stroke, color: theme.node.text }}
        onMouseDown={(event) => event.stopPropagation()}
        onBlur={(event) => {
            const next = event.currentTarget.value.trim();
            if (next && (!valid || valid(next))) {
                setInvalid(false);
                if (next !== value) onCommit(next);
            } else {
                event.currentTarget.value = value;
                setInvalid(true);
            }
        }}
        onKeyDown={(event) => { if (event.key === "Enter") event.currentTarget.blur(); }} />
    </label>{invalid ? <p role="status" className="text-xs" style={{ color: theme.node.muted }}>请检查输入格式，已保留原值。</p> : null}</div>;
}
