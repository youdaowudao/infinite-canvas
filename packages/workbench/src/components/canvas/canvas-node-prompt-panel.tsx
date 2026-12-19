import { useEffect, useRef, useState } from "react";
import { ArrowUp, LoaderCircle, Maximize2, Square } from "lucide-react";
import { Button } from "@infinite-canvas/plugin-sdk/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@infinite-canvas/plugin-sdk/ui/tooltip";
import { toast } from "sonner";
import { workbenchMessageOptions } from "@workbench/components/ui/sonner";
import { CanvasDialog } from "./canvas-dialog";

import { ModelPicker } from "@workbench/components/model-picker";
import { defaultConfig, defaultVideoReferenceMode, resolveModelForCapability, useConfigStore, useEffectiveConfig, type AiConfig } from "@workbench/stores/use-config-store";
import { canvasThemes } from "@workbench/lib/canvas-theme";
import { fixedImageSize, inferVideoRatio, normalizeVideoSeconds, parseVideoResolution } from "@workbench/lib/media-size";
import { videoExtensionChoices } from "@workbench/lib/video-relay";
import { videoSettingsRelay } from "@workbench/components/video-settings-panel";
import { videoReferencePreference } from "@workbench/services/api/usegoodai-video-references";
import { imageReferenceLabel } from "@workbench/lib/image-reference-prompt";
import { getNodeDefinition } from "@workbench/lib/canvas/node-registry";
import { useThemeStore } from "@workbench/stores/use-theme-store";
import { CanvasImageSettingsPopover } from "./canvas-image-settings-popover";
import { CanvasPromptLibrary } from "./canvas-prompt-library";
import { CanvasAudioSettingsPopover, type CanvasAudioSettingKey } from "./canvas-audio-settings-popover";
import { CanvasPromptChipInput, stablePromptReferences } from "./canvas-prompt-chip-input";
import { buildNodeGenerationContext, videoRoleLabels, videoRolesForNode } from "./canvas-node-generation";
import { CanvasVideoSettingsPopover } from "./canvas-video-settings-popover";
import { CanvasTextSettingsPopover } from "./canvas-text-settings-popover";
import { type CanvasGenerationMode, type CanvasNodeData, type CanvasVideoReferenceRoles } from "@infinite-canvas/shared/canvas/schema/canvas";
import type { CanvasNodeContext, ReadonlyCanvasNode } from "@infinite-canvas/plugin-sdk";
import { canvasApply, nodeStop } from "@infinite-canvas/plugin-sdk/builtin";
import { hostActions } from "@workbench/lib/canvas/host-actions";
import { ModelExecutionError } from "@infinite-canvas/shared/model-http";
import { getPluginErrorMessage } from "@infinite-canvas/shared/plugins";
import { buildNodeMentionReferences } from "@workbench/lib/canvas/canvas-resource-references";
import { applyNodeConfigPatch } from "@workbench/lib/canvas/canvas-node-factory";
import { isNodeGenerationStopped } from "@workbench/lib/canvas/confirm-node-stop";
import { CanvasNodeReferenceBar, type ReferenceRoleControls } from "./canvas-node-reference-bar";

export type CanvasNodeGenerationMode = CanvasGenerationMode;

type CanvasNodePromptPanelProps = {
    ctx: CanvasNodeContext;
    mode: CanvasNodeGenerationMode;
    onGenerate: (prompt: string) => Promise<unknown>;
    onImageSettingsOpenChange?: (open: boolean) => void;
};

export function CanvasNodePromptPanel({ ctx, mode, onGenerate, onImageSettingsOpenChange }: CanvasNodePromptPanelProps) {
    const { node, isGenerating: isRunning } = ctx;
    const nodes = ctx.getNodes();
    const connectedNodes = ctx.getUpstream();
    const baseMentionReferences = buildNodeMentionReferences(node, nodes, ctx.getConnections(), ctx.scope);
    const globalConfig = useEffectiveConfig();
    const openConfigDialog = useConfigStore((state) => state.openConfigDialog);
    const theme = canvasThemes[useThemeStore((state) => state.theme)];
    const fixedRatio = mode === "image" ? getNodeDefinition(node.type)?.useBuiltinPanel?.imageAspectRatio : undefined;
    const nodeConfig = buildNodeConfig(globalConfig, node, mode);
    // 固定宽高比的节点只保留分辨率选择，尺寸统一按该比例换算，一次生成一张。
    const config = fixedRatio ? { ...nodeConfig, ...fixedImageSize(nodeConfig.size, nodeConfig.imageSizeIntent, fixedRatio), count: "1" } : nodeConfig;
    const quantity = mode === "image" ? Number(config.count) : mode === "text" ? node.metadata?.textCount ?? 1 : 1;
    const quantityInvalid = !Number.isSafeInteger(quantity) || quantity < 1 || quantity > 15;
    const hasTextContent = mode === "text" && Boolean(node.metadata?.content);
    const hasImageContent = mode === "image" && Boolean(node.metadata?.storageKey || node.metadata?.content);
    const canUseReferences = baseMentionReferences.some((reference) => reference.nodeId !== node.id && (mode === "audio" ? reference.kind === "text" : mode !== "text" || reference.kind === "text" || reference.kind === "image"));
    const [prompt, setPrompt] = useState(node.metadata?.composerContent ?? node.metadata?.prompt ?? "");
    const [expanded, setExpanded] = useState(false);
    const pendingConfig = useRef<Promise<unknown> | undefined>(undefined);
    const roles = mode === "video" ? node.metadata?.videoReferenceRoles : undefined;
    const muteVoice = mode === "video" ? node.metadata?.videoMuteVoice : undefined;
    const videoContext = mode === "video" ? buildNodeGenerationContext(node.id, nodes, ctx.getConnections(), prompt, ctx.scope, "render", roles) : undefined;
    const videoReferences = videoContext && { images: videoContext.imageCount, videos: videoContext.videoCount, audios: videoContext.audioCount,
        firstFrame: Boolean(videoContext.firstFrame), lastFrame: Boolean(videoContext.lastFrame), previousVideo: Boolean(videoContext.previousVideo),
        muteVoice: typeof muteVoice === "boolean" ? muteVoice : undefined, videoDurations: [...videoContext.referenceVideos, ...(videoContext.previousVideo ? [videoContext.previousVideo] : [])].map((video) => video.durationMs), audioDurations: videoContext.referenceAudios.map((audio) => audio.durationMs) };
    const extensionChoices = videoExtensionChoices(mode === "video" ? videoSettingsRelay(config).spec : undefined, `${parseVideoResolution(config.vquality)}p`, Number(normalizeVideoSeconds(config.videoSeconds)), inferVideoRatio(config.videoSize));
    const legacyMode = videoContext ? videoReferencePreference(config, config.model, videoContext.imageCount).mode : undefined;
    const legacyRoles: CanvasVideoReferenceRoles = legacyMode === "frames" && videoContext && videoContext.imageCount <= 2 && !videoContext.videoCount && !videoContext.audioCount
        ? { ...(videoContext.referenceImages[0] ? { firstFrame: videoContext.referenceImages[0].id } : {}), ...(videoContext.referenceImages[1] ? { lastFrame: videoContext.referenceImages[1].id } : {}) } : {};
    const unavailableRoles = (Object.keys(videoRoleLabels) as (keyof CanvasVideoReferenceRoles)[]).filter((role) => roles?.[role] && !extensionChoices[role]);
    const roleIssue = videoContext?.videoRoleIssue ?? (unavailableRoles.length ? `当前规格未开放${unavailableRoles.map((role) => videoRoleLabels[role]).join("、")}，请调整用途。` : undefined);
    const mentionReferences = roles && videoContext ? (() => {
        const imageIds = videoContext.referenceImages.map((image) => image.id), videoIds = videoContext.referenceVideos.map((video) => video.id), audioIds = videoContext.referenceAudios.map((audio) => audio.id);
        return baseMentionReferences.map((reference) => {
            const role = videoRolesForNode(roles, reference.nodeId).map((key) => videoRoleLabels[key]).join("、");
            if (role) return { ...reference, label: role };
            const ids = reference.kind === "image" ? imageIds : reference.kind === "video" ? videoIds : reference.kind === "audio" ? audioIds : undefined;
            if (!ids) return reference;
            if (!ids.includes(reference.nodeId)) ids.push(reference.nodeId);
            const index = ids.indexOf(reference.nodeId);
            return { ...reference, label: reference.kind === "image" ? imageReferenceLabel(index) : `${reference.kind === "video" ? "参考视频" : "参考音频"} ${index + 1}` };
        });
    })() : baseMentionReferences;
    const report = (error: unknown) => {
        const detail = error instanceof ModelExecutionError ? error : error instanceof Error && error.cause instanceof ModelExecutionError ? error.cause : undefined;
        if (!ctx.scope.signal.aborted) void toast.error(detail?.message ?? getPluginErrorMessage(error), workbenchMessageOptions.error);
    };
    const onConfigChange = (nodeId: string, patch: Partial<CanvasNodeData["metadata"]>) => {
        const current = ctx.getNode(nodeId);
        if (!current) return;
        const next = applyNodeConfigPatch(structuredClone(current) as CanvasNodeData, patch);
        const size = next.width !== current.width || next.height !== current.height ? { width: next.width, height: next.height, position: next.position } : undefined;
        const write = ctx.commands.execute(canvasApply, { ops: [{ type: "update_node", id: nodeId, metadata: patch, patch: size }] }, { scope: ctx.scope });
        pendingConfig.current = write;
        void write.catch(report);
    };
    const roleControls: ReferenceRoleControls | undefined = mode === "video" && (extensionChoices.roles || roles !== undefined) ? {
        roles: roles ?? legacyRoles,
        choices: extensionChoices,
        issue: roleIssue,
        onClear: () => onConfigChange(node.id, { videoReferenceRoles: {} }),
        onChange: (sourceId, role) => { void (async () => {
            try { await pendingConfig.current; } catch { return; }
            const current = ctx.getNode(node.id);
            if (!current || ctx.scope.signal.aborted) return;
            const next = { ...(current.metadata?.videoReferenceRoles ?? legacyRoles) };
            if (role === "reference") {
                for (const key of videoRolesForNode(next, sourceId)) delete next[key];
            } else if (next[role] === sourceId) delete next[role];
            else next[role] = sourceId;
            const currentPrompt = current.metadata?.composerContent ?? prompt;
            const nextPrompt = current.metadata?.videoReferenceRoles === undefined ? stablePromptReferences(currentPrompt, baseMentionReferences) : currentPrompt;
            if (nextPrompt !== currentPrompt) setPrompt(nextPrompt);
            onConfigChange(node.id, { videoReferenceRoles: next, ...(nextPrompt !== currentPrompt ? { composerContent: nextPrompt } : {}) });
        })(); },
    } : undefined;
    const onStartReferenceSelection = (nodeId: string) => { void hostActions.nodeSelectReferences({ nodeId }, ctx.scope.signal).catch(report); };
    const onDisconnectReference = (fromNodeId: string, toNodeId: string) => {
        const ids = ctx.getConnections().filter((edge) => edge.fromNodeId === fromNodeId && edge.toNodeId === toNodeId).map((edge) => edge.id);
        void ctx.commands.execute(canvasApply, { ops: [{ type: "delete_connections", ids }] }, { scope: ctx.scope }).catch(report);
    };

    // Restore prompts only when switching nodes; preserve the current input after generation on the same node.
    useEffect(() => {
        pendingConfig.current = undefined;
        setPrompt(node.metadata?.composerContent ?? node.metadata?.prompt ?? "");
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [node.id]);

    // 外部 Agent 更新当前草稿时刷新面板，同时等待尚未完成的本地输入写入。
    useEffect(() => {
        if (mode !== "video") return;
        let active = true;
        const pending = pendingConfig.current;
        void Promise.resolve(pending).then(() => {
            if (!active || pending !== pendingConfig.current) return;
            const current = ctx.getNode(node.id);
            if (current) setPrompt(current.metadata?.composerContent ?? current.metadata?.prompt ?? "");
        }).catch(() => {});
        return () => { active = false; };
    }, [node.id, node.metadata?.composerContent, mode]);

    const updatePrompt = (value: string) => {
        setPrompt(value);
        onConfigChange(node.id, { composerContent: value });
    };

    const submit = async () => {
        if (isRunning) return;
        if (quantityInvalid) { toast.error("单批生成数量应为 1–15，请调整后再生成。", workbenchMessageOptions.error); return; }
        try { await pendingConfig.current; } catch { return; }
        if (ctx.scope.signal.aborted) return;
        const text = mode === "video" ? ctx.getNode(node.id)?.metadata?.composerContent ?? prompt : prompt;
        if (!text && !canUseReferences) return;
        void onGenerate(text).catch((error) => {
            if (!isNodeGenerationStopped(error)) report(error);
        });
    };

    const openExpandedEditor = () => {
        setExpanded(true);
    };

    const promptPlaceholder = ({ "image": "描述要生成的图片内容", "video": "描述要生成的视频内容", "audio": "描述要生成的音频内容", "text": "请输入你想要生成的文本内容", "editImage": "请输入你想要把这张图修改成什么", "editText": "请输入你想要将本段文本修改成什么" } as Record<string, string>)[mode === "image" && hasImageContent ? "editImage" : mode === "text" && hasTextContent ? "editText" : mode];

    return (
        <div
            data-canvas-no-zoom
            className="rounded-2xl border p-3 shadow-2xl backdrop-blur"
            style={{ background: theme.toolbar.panel, borderColor: theme.toolbar.border, color: theme.node.text }}
            onMouseDown={(event) => event.stopPropagation()}
            onPointerDown={(event) => event.stopPropagation()}
            onWheel={(event) => event.stopPropagation()}
        >
            <CanvasNodeReferenceBar nodeId={node.id} scope={ctx.scope} nodes={nodes} connectedNodes={connectedNodes} onDisconnect={onDisconnectReference} onStartSelection={onStartReferenceSelection} roleControls={roleControls} />
            <CanvasPromptChipInput
                value={prompt}
                references={mentionReferences}
                stableReferences={roles !== undefined}
                onChange={updatePrompt}
                onSubmit={submit}
                className="thin-scrollbar h-40 w-full cursor-text resize-none rounded-xl px-3 py-2 text-sm leading-5 outline-none"
                style={{ background: "transparent", color: theme.node.text }}
                placeholder={promptPlaceholder}
            />

            <div className="mt-2 flex min-w-0 items-center justify-between gap-2">
                <div className="flex min-w-0 items-center gap-2">
                    <Tooltip><TooltipTrigger asChild>
                        <Button type="button" variant="ghost" size="icon-sm" className="shrink-0 rounded-full" style={{ color: theme.node.text }} onClick={openExpandedEditor} aria-label="放大编辑"><Maximize2 className="size-3.5" /></Button>
                    </TooltipTrigger><TooltipContent>放大编辑</TooltipContent></Tooltip>
                    <CanvasPromptLibrary onSelect={updatePrompt} />
                    {mode === "image" ? (
                        <>
                            <ModelPicker config={config} value={config.model} onChange={(model) => onConfigChange(node.id, { model })} capability="image" onMissingConfig={() => openConfigDialog(true)} className="max-w-[190px]" />
                            <CanvasImageSettingsPopover
                                config={config}
                                fixedRatio={fixedRatio}
                                placement="topLeft"
                                buttonClassName="!h-10 !max-w-[170px] !justify-start !rounded-full !px-3"
                                onConfigChange={({ count, ...patch }) => onConfigChange(node.id, { ...patch, ...(count === undefined ? {} : { count: Number(count) }) })}
                                onMissingConfig={() => openConfigDialog(true)}
                                onOpenChange={onImageSettingsOpenChange}
                            />
                        </>
                    ) : mode === "video" ? (
                        <>
                            <ModelPicker config={config} value={config.model} onChange={(model) => onConfigChange(node.id, { model })} capability="video" onMissingConfig={() => openConfigDialog(true)} className="max-w-[190px]" />
                            <CanvasVideoSettingsPopover config={config} references={videoReferences} referenceImages={videoContext?.referenceImages} buttonClassName="!h-10 !max-w-[220px] !justify-start !rounded-full !px-3" onConfigChange={(key, value) => onConfigChange(node.id, videoConfigPatch(key, value))}
                                roleSettings={{ explicit: roles !== undefined, restoreMode: () => onConfigChange(node.id, { videoReferenceRoles: undefined }), muteVoice, setMuteVoice: (value) => onConfigChange(node.id, { videoMuteVoice: value }) }} />
                        </>
                    ) : mode === "audio" ? (
                        <>
                            <ModelPicker config={config} value={config.model} onChange={(model) => onConfigChange(node.id, { model })} capability="audio" onMissingConfig={() => openConfigDialog(true)} className="max-w-[190px]" />
                            <CanvasAudioSettingsPopover config={config} buttonClassName="!h-10 !max-w-[170px] !justify-start !rounded-full !px-3" onConfigChange={(key, value) => onConfigChange(node.id, audioConfigPatch(key, value))} />
                        </>
                    ) : (
                        <>
                            <ModelPicker config={config} value={config.model} onChange={(model) => onConfigChange(node.id, { model })} capability="text" onMissingConfig={() => openConfigDialog(true)} className="max-w-[190px]" />
                            <CanvasTextSettingsPopover config={config} count={node.metadata?.textCount ?? 1} onConfigChange={(_, value) => onConfigChange(node.id, { reasoningEffort: value })} onCountChange={(textCount) => onConfigChange(node.id, { textCount })} />
                        </>
                    )}
                </div>
                <Button
                    type="button" variant={isRunning ? "destructive" : "default"}
                    className="h-10 min-w-16 shrink-0 rounded-full px-3"
                    disabled={!isRunning && (quantityInvalid || !prompt && !canUseReferences)}
                    title={!isRunning && quantityInvalid ? "请调整生成数量（1–15）" : undefined}
                    onClick={() => (isRunning ? void ctx.commands.execute(nodeStop, { nodeId: node.id, confirm: true }, { scope: ctx.scope }).catch(report) : submit())}
                    aria-label={(isRunning ? "停止生成" : "生成")}
                >
                    <span className="flex items-center gap-1.5">
                        {isRunning ? (
                            <>
                                <LoaderCircle className="size-4 animate-spin" />
                                <Square className="size-3.5 fill-current" />
                                <span className="text-xs font-medium">停止</span>
                            </>
                        ) : (
                            <ArrowUp className="size-4" />
                        )}
                    </span>
                </Button>
            </div>
            <CanvasDialog title="编辑提示词" open={expanded} width={760} onClose={() => setExpanded(false)}>
                <div data-canvas-no-zoom className="pt-2" onWheelCapture={(event) => event.stopPropagation()}>
                    <CanvasNodeReferenceBar nodeId={node.id} scope={ctx.scope} nodes={nodes} connectedNodes={connectedNodes} onDisconnect={onDisconnectReference} onStartSelection={(nodeId) => { setExpanded(false); onStartReferenceSelection?.(nodeId); }} roleControls={roleControls} />
                    <CanvasPromptChipInput
                        value={prompt}
                        references={mentionReferences}
                        stableReferences={roles !== undefined}
                        onChange={updatePrompt}
                        className="thin-scrollbar h-[52dvh] min-h-80 w-full cursor-text overflow-y-auto rounded-xl border p-4 text-[15px] leading-6 outline-none"
                        style={{ background: "transparent", borderColor: theme.toolbar.border, color: theme.node.text }}
                        placeholder={promptPlaceholder}
                    />
                </div>
            </CanvasDialog>
        </div>
    );
}

function buildNodeConfig(globalConfig: AiConfig, node: ReadonlyCanvasNode, mode: CanvasNodeGenerationMode): AiConfig {
    return {
        ...globalConfig,
        model: resolveModelForCapability(globalConfig, node.metadata?.model, mode),
        reasoningEffort: node.metadata?.reasoningEffort || globalConfig.reasoningEffort || defaultConfig.reasoningEffort,
        imageSizeIntent: node.metadata?.size ? node.metadata?.imageSizeIntent : globalConfig.imageSizeIntent,
        quality: node.metadata?.quality || globalConfig.quality || defaultConfig.quality,
        size: node.metadata?.size || (mode === "video" ? globalConfig.videoSize : globalConfig.size) || defaultConfig.size,
        videoSize: node.metadata?.size || globalConfig.videoSize || defaultConfig.videoSize,
        background: node.metadata?.background ?? globalConfig.background ?? defaultConfig.background,
        videoSeconds: node.metadata?.seconds || globalConfig.videoSeconds || defaultConfig.videoSeconds,
        vquality: node.metadata?.vquality || globalConfig.vquality || defaultConfig.vquality,
        videoGenerateAudio: node.metadata?.generateAudio || globalConfig.videoGenerateAudio || defaultConfig.videoGenerateAudio,
        videoWatermark: node.metadata?.watermark || globalConfig.videoWatermark || defaultConfig.videoWatermark,
        videoMode: node.metadata?.videoMode || (mode === "video" ? defaultVideoReferenceMode(globalConfig, resolveModelForCapability(globalConfig, node.metadata?.model, mode)) : globalConfig.videoMode || defaultConfig.videoMode),
        audioVoice: node.metadata?.audioVoice || globalConfig.audioVoice || defaultConfig.audioVoice,
        audioFormat: node.metadata?.audioFormat || globalConfig.audioFormat || defaultConfig.audioFormat,
        audioSpeed: node.metadata?.audioSpeed || globalConfig.audioSpeed || defaultConfig.audioSpeed,
        audioInstructions: node.metadata?.audioInstructions || globalConfig.audioInstructions || defaultConfig.audioInstructions,
        count: String(node.metadata?.count ?? ((mode === "image" ? globalConfig.canvasImageCount || globalConfig.count : globalConfig.count) || defaultConfig.count)),
    };
}

function videoConfigPatch(key: keyof AiConfig, value: string) {
    if (key === "videoSize") return { size: value };
    if (key === "videoSeconds") return { seconds: value };
    if (key === "videoGenerateAudio") return { generateAudio: value };
    if (key === "videoWatermark") return { watermark: value };
    if (key === "videoMode") return { videoMode: value };
    return { [key]: value };
}

function audioConfigPatch(key: CanvasAudioSettingKey, value: string) {
    if (key === "audioVoice") return { audioVoice: value };
    if (key === "audioFormat") return { audioFormat: value };
    if (key === "audioSpeed") return { audioSpeed: value };
    return { audioInstructions: value };
}
