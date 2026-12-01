import { layouts, themes } from "@infinite-canvas/plugin-sdk/builtin";
import { Check, ChevronDown, Moon, Palette, Sun } from "lucide-react";
import { DropdownMenu } from "radix-ui";
import { applicationBinding, pluginRegistry } from "@workbench/lib/plugins/registry";
import { usePluginStore } from "@workbench/stores/use-plugin-store";
import { useThemeStore } from "@workbench/stores/use-theme-store";

const itemClass = "relative flex min-h-8 cursor-pointer items-center gap-2.5 rounded-md py-1.5 pl-2 pr-8 text-sm outline-none data-highlighted:bg-accent data-highlighted:text-accent-foreground";
const labelClass = "px-2 pb-1 pt-1.5 text-xs font-medium text-muted-foreground";
const indicator = <DropdownMenu.ItemIndicator className="absolute right-2.5 text-current"><Check aria-hidden className="size-3.5" /></DropdownMenu.ItemIndicator>;

export function AppearanceMenu({ signal }: { signal: AbortSignal }) {
    usePluginStore((state) => state.revision);
    const layoutSelection = usePluginStore((state) => state.layoutSelection);
    const selection = useThemeStore((state) => state.selection);
    const baseTheme = useThemeStore((state) => state.baseTheme);
    const presets = pluginRegistry.query(themes, applicationBinding);
    const availableLayouts = pluginRegistry.query(layouts, applicationBinding);
    const selected = presets.find(({ id }) => id === selection);
    const theme = selected ? selected.value.useDefaultColors ? selected.value.mode : selected.id : baseTheme;

    return <DropdownMenu.Root>
        <DropdownMenu.Trigger asChild>
            <button type="button" className="inline-flex h-9 shrink-0 cursor-pointer items-center gap-1.5 rounded-md px-2 text-xs font-medium whitespace-nowrap text-muted-foreground outline-none hover:bg-accent hover:text-accent-foreground focus-visible:ring-2 focus-visible:ring-ring data-[state=open]:bg-accent data-[state=open]:text-accent-foreground sm:h-8">
                <Palette aria-hidden className="size-4 shrink-0" />
                外观
                <ChevronDown aria-hidden className="hidden size-3 opacity-70 sm:block" />
            </button>
        </DropdownMenu.Trigger>
        <DropdownMenu.Portal>
            <DropdownMenu.Content align="end" sideOffset={6} collisionPadding={8}
                className="z-[1200] max-h-(--radix-dropdown-menu-content-available-height) w-56 max-w-[calc(100vw_-_16px)] overflow-y-auto overscroll-contain rounded-xl border border-border bg-popover p-1.5 text-popover-foreground shadow-lg">
                <DropdownMenu.Label className={labelClass}>主题</DropdownMenu.Label>
                <DropdownMenu.RadioGroup value={theme} onValueChange={(value) => {
                    if (signal.aborted) return;
                    if (value === "light" || value === "dark") useThemeStore.getState().setTheme(value);
                    else useThemeStore.setState({ selection: value });
                }}>
                    <DropdownMenu.RadioItem value="light" className={itemClass}><Sun aria-hidden className="size-4 text-muted-foreground" />浅色{indicator}</DropdownMenu.RadioItem>
                    <DropdownMenu.RadioItem value="dark" className={itemClass}><Moon aria-hidden className="size-4 text-muted-foreground" />深色{indicator}</DropdownMenu.RadioItem>
                    {presets.filter(({ value }) => !value.useDefaultColors).map(({ id, value }) => <DropdownMenu.RadioItem key={id} value={id} className={itemClass}>
                        <span aria-hidden className="grid size-4 shrink-0 place-items-center rounded-full border" style={{ background: value.background, borderColor: value.border }}>
                            <span className="size-2 rounded-full" style={{ background: value.accent }} />
                        </span>
                        {value.name}{indicator}
                    </DropdownMenu.RadioItem>)}
                </DropdownMenu.RadioGroup>
                {availableLayouts.length > 0 && <>
                    <DropdownMenu.Separator className="my-1 h-px bg-border" />
                    <DropdownMenu.Label className={labelClass}>页面布局</DropdownMenu.Label>
                    <DropdownMenu.RadioGroup value={layoutSelection ?? ""} onValueChange={(value) => {
                        if (!signal.aborted) usePluginStore.setState({ layoutSelection: value || null });
                    }}>
                        <DropdownMenu.RadioItem value="" className={itemClass}>默认布局{indicator}</DropdownMenu.RadioItem>
                        {availableLayouts.map(({ id, value }) => <DropdownMenu.RadioItem key={id} value={id} className={itemClass}>{value.name}{indicator}</DropdownMenu.RadioItem>)}
                    </DropdownMenu.RadioGroup>
                </>}
            </DropdownMenu.Content>
        </DropdownMenu.Portal>
    </DropdownMenu.Root>;
}
