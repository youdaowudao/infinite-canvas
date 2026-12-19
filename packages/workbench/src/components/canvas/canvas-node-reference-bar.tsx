import { Check, ChevronDown, FileText, Image as ImageIcon, Music2, Plus, Puzzle, Video, X } from "lucide-react";
import { DropdownMenu, HoverCard } from "radix-ui";
import { toast } from "sonner";
import { workbenchMessageOptions } from "@workbench/components/ui/sonner";
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";

import { canvasThemes } from "@workbench/lib/canvas-theme";
import { MediaPlayer } from "@workbench/components/media-player";
import { readNodeResource, useNodeRegistryVersion } from "@workbench/lib/canvas/node-registry";
import { getGroupResourceNodes } from "@workbench/lib/canvas/canvas-resource-references";
import { getImagePreviewRevision, loadImagePreview, previewUrlFor, subscribeImagePreviews } from "@workbench/services/image-storage";
import { useThemeStore } from "@workbench/stores/use-theme-store";
import { CanvasNodeType, type CanvasVideoReferenceRoles } from "@infinite-canvas/shared/canvas/schema/canvas";
import type { ReadonlyCanvasNode } from "@infinite-canvas/plugin-sdk";
import { nodePreviewImage } from "@infinite-canvas/plugin-sdk/builtin";
import { PluginError, getPluginErrorMessage } from "@infinite-canvas/shared/plugins";
import { executeCommand } from "@workbench/lib/plugins/commands";
import type { ScopeBinding } from "@infinite-canvas/plugin-sdk/runtime";
import { videoRoleLabels, videoRolesForNode } from "./canvas-node-generation";
import type { videoExtensionChoices } from "@workbench/lib/video-relay";

export type ReferenceRoleControls = { roles?: Readonly<CanvasVideoReferenceRoles>; choices: ReturnType<typeof videoExtensionChoices>; issue?: string; onChange: (nodeId: string, role: keyof CanvasVideoReferenceRoles | "reference") => void; onClear: () => void };

export function CanvasNodeReferenceBar({ nodeId, scope, nodes, connectedNodes, onDisconnect, onStartSelection, roleControls }: { nodeId: string; scope: ScopeBinding; nodes: readonly ReadonlyCanvasNode[]; connectedNodes: readonly ReadonlyCanvasNode[]; onDisconnect?: (fromNodeId: string, toNodeId: string) => void; onStartSelection?: (nodeId: string) => void; roleControls?: ReferenceRoleControls }) {
    const theme = canvasThemes[useThemeStore((state) => state.theme)];
    useNodeRegistryVersion((state) => state.version);
    const references = connectedNodes.flatMap((sourceNode) => (sourceNode.type === CanvasNodeType.Group ? getGroupResourceNodes(sourceNode.id, nodes, "render", scope) : [sourceNode]).map((node) => ({ node, sourceNodeId: sourceNode.id })));
    return (
        <div className="mb-2">
            <div className="mb-1.5 text-[11px] font-medium" style={{ color: theme.node.muted }}>参考内容</div>
            <div className="thin-scrollbar flex min-h-12 gap-2 overflow-x-auto pb-1">
                {references.map(({ node, sourceNodeId }) => <ReferenceItem key={`${sourceNodeId}:${node.id}`} node={node} scope={scope} roleControls={roleControls} onRemove={() => onDisconnect?.(sourceNodeId, nodeId)} />)}
                <button type="button" className="grid size-12 shrink-0 place-items-center rounded-xl border bg-transparent transition hover:opacity-70" style={{ borderColor: theme.toolbar.border, color: theme.node.muted }} title="从画布选择参考节点" onClick={() => onStartSelection?.(nodeId)}>
                    <Plus className="size-4" />
                </button>
            </div>
            {roleControls?.issue ? <div role="status" className="mt-1 flex items-center gap-2 text-xs" style={{ color: theme.node.text }}><span>{roleControls.issue}</span><button type="button" className="shrink-0 rounded px-1 py-1 underline hover:bg-black/5 dark:hover:bg-white/10" onClick={roleControls.onClear}>清除指定用途</button></div> : null}
        </div>
    );
}

function ReferenceItem({ node, scope, onRemove, roleControls }: { node: ReadonlyCanvasNode; scope: ScopeBinding; onRemove: () => void; roleControls?: ReferenceRoleControls }) {
    const theme = canvasThemes[useThemeStore((state) => state.theme)];
    useSyncExternalStore(subscribeImagePreviews, getImagePreviewRevision);
    const resource = readNodeResource(node, "render", scope);
    const thumbnail = resource?.kind === "image" ? previewUrlFor(resource.storageKey) : undefined;
    const [failed, setFailed] = useState<string>();
    const trigger = useRef<HTMLDivElement>(null);
    const roleTrigger = useRef<HTMLButtonElement>(null);
    const [roleMenuOpen, setRoleMenuOpen] = useState(false);
    const [popover, setPopover] = useState<AbortController | null>(null);
    useEffect(() => { if (resource?.kind === "image") void loadImagePreview(resource.storageKey); }, [resource?.kind, resource?.storageKey]);
    useEffect(() => () => popover?.abort(), [popover]);
    const Icon = resource?.kind === "image" ? ImageIcon : resource?.kind === "video" ? Video : resource?.kind === "audio" ? Music2 : resource?.kind === "text" ? FileText : Puzzle;
    const selectedRoles = videoRolesForNode(roleControls?.roles, node.id);
    const choices = roleControls ? (Object.keys(videoRoleLabels) as (keyof CanvasVideoReferenceRoles)[]).filter((role) => roleControls.choices[role] && (role === "previousVideo" ? resource?.kind === "video" : resource?.kind === "image")) : [];
    const roleLabel = selectedRoles.map((role) => videoRoleLabels[role]).join(" / ") || "参考";
    const showRoleMenu = Boolean(roleControls && (choices.length > 0 || selectedRoles.length > 0));
    useEffect(() => {
        if (!roleMenuOpen) return;
        if (!showRoleMenu) { setRoleMenuOpen(false); return; }
        // 菜单打开时先处理 Escape，避免画布或其他浮层抢先响应。
        const close = (event: KeyboardEvent) => {
            if (event.key !== "Escape") return;
            event.preventDefault();
            event.stopImmediatePropagation();
            setRoleMenuOpen(false);
            roleTrigger.current?.focus({ preventScroll: true });
        };
        window.addEventListener("keydown", close, true);
        return () => window.removeEventListener("keydown", close, true);
    }, [roleMenuOpen, showRoleMenu]);
    return (
        <div className="flex w-12 shrink-0 flex-col items-center gap-0.5">
        <HoverCard.Root openDelay={150} closeDelay={100} open={Boolean(popover)} onOpenChange={(open) => {
            if (open) { if (!popover) setPopover(new AbortController()); }
            else { popover?.abort(); setPopover(null); }
        }}>
            <HoverCard.Trigger asChild><div ref={trigger} tabIndex={0} aria-label={node.title} className="group relative grid size-12 shrink-0 place-items-center rounded-xl border" style={{ background: theme.toolbar.activeBg, borderColor: theme.toolbar.border }}>
                <span className="grid size-full place-items-center overflow-hidden rounded-[inherit]">
                    {thumbnail && thumbnail !== failed ? <img src={thumbnail} alt="" onError={() => setFailed(thumbnail)} className="size-full object-cover" /> : <Icon className="size-4 opacity-65" />}
                </span>
                <button type="button" className="absolute right-0 top-0 grid size-5 place-items-center rounded-full border opacity-0 shadow-sm transition-opacity group-hover:opacity-100 focus-visible:opacity-100" style={{ background: theme.toolbar.panel, borderColor: theme.toolbar.border }} aria-label="断开参考连接" title="断开参考连接" onMouseDown={(event) => event.stopPropagation()} onClick={(event) => { event.stopPropagation(); onRemove(); }}><X className="size-3" /></button>
            </div></HoverCard.Trigger>
            <HoverCard.Portal container={trigger.current?.closest<HTMLElement>('[role="dialog"]')}>
                <HoverCard.Content side="top" align="start" sideOffset={6} collisionPadding={8} data-canvas-shortcuts-ignore data-canvas-no-zoom
                    className="workbench-dialog pointer-events-auto z-[1200] max-w-[calc(100vw-16px)] rounded-lg bg-(--workbench-elevated-panel) p-3 text-(--workbench-elevated-text)">
                    {popover && <ReferencePreview node={node} resource={resource} scope={scope} signal={popover.signal} />}
                </HoverCard.Content>
            </HoverCard.Portal>
        </HoverCard.Root>
        {roleControls && showRoleMenu ? <DropdownMenu.Root modal={false} open={roleMenuOpen} onOpenChange={setRoleMenuOpen}>
            <DropdownMenu.Trigger asChild><button ref={roleTrigger} type="button" aria-label={`${node.title} 素材用途`} title={roleLabel} className="flex h-5 w-full items-center justify-center gap-0.5 rounded text-[10px] hover:bg-black/5 dark:hover:bg-white/10" style={{ color: selectedRoles.length ? theme.node.text : theme.node.muted }}><span className="truncate">{roleLabel}</span><ChevronDown className="size-2.5 shrink-0" /></button></DropdownMenu.Trigger>
            <DropdownMenu.Portal container={trigger.current?.closest<HTMLElement>('[role="dialog"]')}>
                <DropdownMenu.Content side="top" sideOffset={5} data-canvas-shortcuts-ignore data-canvas-no-zoom className="workbench-dialog z-[1300] min-w-28 rounded-lg border bg-popover p-1 text-popover-foreground shadow-lg" onEscapeKeyDown={(event) => event.stopPropagation()}>
                    <DropdownMenu.Item className="flex cursor-pointer items-center justify-between gap-2 rounded px-2 py-1.5 text-xs outline-none data-highlighted:bg-accent" onSelect={() => roleControls.onChange(node.id, "reference")}>普通参考{!selectedRoles.length ? <Check className="size-3.5" /> : null}</DropdownMenu.Item>
                    {[...new Set([...choices, ...selectedRoles])].map((role) => <DropdownMenu.Item key={role} className="flex cursor-pointer items-center justify-between gap-2 rounded px-2 py-1.5 text-xs outline-none data-highlighted:bg-accent" onSelect={() => roleControls.onChange(node.id, role)}>{videoRoleLabels[role]}{selectedRoles.includes(role) ? <Check className="size-3.5" /> : null}</DropdownMenu.Item>)}
                </DropdownMenu.Content>
            </DropdownMenu.Portal>
        </DropdownMenu.Root> : null}
        </div>
    );
}

function ReferencePreview({ node, resource, scope, signal }: { node: ReadonlyCanvasNode; resource: ReturnType<typeof readNodeResource>; scope: ScopeBinding; signal: AbortSignal }) {
    const [failed, setFailed] = useState<string>();
    const resourceSignal = resource?.signal;
    const playbackSignal = useMemo(() => resourceSignal ? AbortSignal.any([resourceSignal, scope.signal, signal]) : signal, [resourceSignal, scope.signal, signal]);
    const preview = resource?.kind === "image" ? previewUrlFor(resource.storageKey) : undefined;
    if (resource?.kind === "image") return <div className="w-72 space-y-2">
        {preview && preview !== failed ? <img src={preview} alt={node.title} onError={() => setFailed(preview)} className="max-h-52 w-full rounded-lg object-contain" /> : <div className="grid h-32 place-items-center"><ImageIcon className="size-6 opacity-50" /></div>}
        <button type="button" className="rounded-md px-2 py-1 text-xs hover:bg-black/5 dark:hover:bg-white/10" onClick={() => {
            void executeCommand(nodePreviewImage, { nodeId: node.id }, { scope, signal: resource.signal }).catch((error) => {
                if (!scope.signal.aborted && !resource.signal.aborted && !(error instanceof PluginError && ["PLUGIN_INACTIVE", "PLUGIN_SCOPE_CLOSED", "PLUGIN_PROJECT_CHANGED"].includes(error.code))) void toast.error(getPluginErrorMessage(error), workbenchMessageOptions.error);
            });
        }}>查看原图</button>
    </div>;
    if ((resource?.kind === "video" || resource?.kind === "audio") && (resource.storageKey || resource.url)) return <MediaPlayer source={{ kind: resource.kind, storageKey: resource.storageKey, url: resource.url, signal: playbackSignal }} className={resource.kind === "video" ? "max-h-52 w-72 rounded-lg" : "w-72"} />;
    return <div className="max-h-52 w-72 overflow-auto whitespace-pre-wrap text-sm">{resource?.text || node.title || "暂无内容"}</div>;
}
