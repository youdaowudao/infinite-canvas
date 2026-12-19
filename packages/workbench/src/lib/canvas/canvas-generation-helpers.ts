import { readGenerationCount } from "../generation-options";
import { defaultConfig, defaultVideoReferenceMode, resolveModelForCapability, type AiConfig } from "@workbench/stores/use-config-store";
import { PluginError } from "@infinite-canvas/shared/plugins";
import { ModelExecutionError, modelErrorMessages } from "@infinite-canvas/shared/model-http";

import { canvasMediaReferences } from "@workbench/lib/canvas/canvas-node-factory";
import { hasNodeMedia } from "@workbench/lib/media-source";
import type { CanvasNodeGenerationMode } from "@workbench/components/canvas/canvas-node-prompt-panel";
import type { ImageAngleParams, ReadonlyCanvasNode } from "@infinite-canvas/plugin-sdk";
import type { ReferenceImage } from "@workbench/types/image";
import type { ReferenceAudio, ReferenceVideo } from "@workbench/types/media";
import { CanvasNodeType, isCanvasTaskBinding, isWebImageTaskOwner, isWebVideoTaskOwner, type CanvasMediaReference, type CanvasNodeData, type CanvasWebImageTask } from "@infinite-canvas/shared/canvas/schema/canvas";
import { readNodeResource } from "@workbench/lib/canvas/node-registry";
import type { ScopeBinding } from "@infinite-canvas/plugin-sdk/runtime";

export function imageExtension(dataUrl: string) {
    return dataUrl.match(/^data:image[/]([^;]+)/)?.[1] || dataUrl.match(/image[/]([^;]+)/)?.[1] || "png";
}

export function audioExtension(mimeType?: string) {
    if (mimeType?.includes("wav")) return "wav";
    if (mimeType?.includes("opus")) return "opus";
    if (mimeType?.includes("aac")) return "aac";
    if (mimeType?.includes("flac")) return "flac";
    if (mimeType?.includes("pcm")) return "pcm";
    if (mimeType?.includes("mp4")) return "m4a";
    if (mimeType?.includes("ogg")) return "ogg";
    if (mimeType?.includes("webm")) return "webm";
    return !mimeType || mimeType.includes("mpeg") || mimeType.includes("mp3") ? "mp3" : "bin";
}

export function generationReferences(context: { referenceImages: ReferenceImage[]; referenceVideos: ReferenceVideo[]; referenceAudios: ReferenceAudio[]; explicitVideoRoles?: boolean; firstFrame?: ReferenceImage; lastFrame?: ReferenceImage; previousVideo?: ReferenceVideo }) {
    const role = context.explicitVideoRoles ? "reference" : undefined;
    return [
        ...canvasMediaReferences("image", context.referenceImages, role),
        ...canvasMediaReferences("image", context.firstFrame ? [context.firstFrame] : [], "firstFrame"),
        ...canvasMediaReferences("image", context.lastFrame ? [context.lastFrame] : [], "lastFrame"),
        ...canvasMediaReferences("video", context.referenceVideos, role),
        ...canvasMediaReferences("audio", context.referenceAudios, role),
        ...canvasMediaReferences("video", context.previousVideo ? [context.previousVideo] : [], "previousVideo"),
    ];
}

export function resolveMetadataReferences(references: readonly CanvasMediaReference[]) {
    const images: ReferenceImage[] = [], videos: ReferenceVideo[] = [], audios: ReferenceAudio[] = [];
    let firstFrame: ReferenceImage | undefined, lastFrame: ReferenceImage | undefined, previousVideo: ReferenceVideo | undefined;
    for (const [index, reference] of references.entries()) {
        const id = String(index);
        const source = "storageKey" in reference ? { storageKey: reference.storageKey } : { url: reference.url };
        if (reference.kind === "image") {
            const image = { id, name: `reference-${id}.png`, type: "image/png", ...source };
            if (reference.role === "firstFrame") {
                if (firstFrame) throw new ModelExecutionError("MODEL_PARAMETER_INVALID", "历史记录包含多个首帧。");
                firstFrame = image;
            } else if (reference.role === "lastFrame") {
                if (lastFrame) throw new ModelExecutionError("MODEL_PARAMETER_INVALID", "历史记录包含多个尾帧。");
                lastFrame = image;
            } else images.push(image);
        } else if (reference.kind === "video") {
            const video = { id, name: `reference-${id}.mp4`, type: "video/mp4", ...source };
            if (reference.role === "previousVideo") {
                if (previousVideo) throw new ModelExecutionError("MODEL_PARAMETER_INVALID", "历史记录包含多个续写源。");
                previousVideo = video;
            } else videos.push(video);
        }
        else audios.push({ id, name: `reference-${id}.mp3`, type: "audio/mpeg", ...source });
    }
    return { images, videos, audios, firstFrame, lastFrame, previousVideo };
}

export function getGenerationCount(count: string) {
    return readGenerationCount(count || "1", 15);
}

export function buildGenerationConfig(config: AiConfig, node: ReadonlyCanvasNode | undefined, mode: CanvasNodeGenerationMode): AiConfig {
    return {
        ...config,
        model: resolveModelForCapability(config, node?.metadata?.model, mode),
        reasoningEffort: node?.metadata?.reasoningEffort || config.reasoningEffort || defaultConfig.reasoningEffort,
        imageSizeIntent: node?.metadata?.size ? node.metadata.imageSizeIntent : config.imageSizeIntent,
        quality: node?.metadata?.quality || config.quality || defaultConfig.quality,
        size: node?.metadata?.size || (mode === "video" ? config.videoSize : config.size) || defaultConfig.size,
        background: node?.metadata?.background ?? config.background ?? defaultConfig.background,
        videoSeconds: node?.metadata?.seconds || config.videoSeconds || defaultConfig.videoSeconds,
        vquality: node?.metadata?.vquality || config.vquality || defaultConfig.vquality,
        videoGenerateAudio: node?.metadata?.generateAudio || config.videoGenerateAudio || defaultConfig.videoGenerateAudio,
        videoWatermark: node?.metadata?.watermark || config.videoWatermark || defaultConfig.videoWatermark,
        videoMode: node?.metadata?.videoMode || (mode === "video" ? defaultVideoReferenceMode(config, resolveModelForCapability(config, node?.metadata?.model, mode)) : config.videoMode || defaultConfig.videoMode),
        audioVoice: node?.metadata?.audioVoice || config.audioVoice || defaultConfig.audioVoice,
        audioFormat: node?.metadata?.audioFormat || config.audioFormat || defaultConfig.audioFormat,
        audioSpeed: node?.metadata?.audioSpeed || config.audioSpeed || defaultConfig.audioSpeed,
        audioInstructions: node?.metadata?.audioInstructions || config.audioInstructions || defaultConfig.audioInstructions,
        count: String(node?.metadata?.count ?? ((mode === "image" ? config.canvasImageCount || config.count : config.count) || defaultConfig.count)),
    };
}

export function hasResumableVideoTask(projectId: string, node: ReadonlyCanvasNode, localMode: boolean) {
    const task = node.metadata?.webVideoTask;
    return !localMode && !!task && !task.paused && isWebVideoTaskOwner(projectId, node, task);
}

export function resetWebVideoSubmission(node: CanvasNodeData): CanvasNodeData {
    if (!node.metadata?.webVideoSubmissionId) return node;
    const metadata = { ...node.metadata };
    delete metadata.webVideoSubmissionId;
    if (node.type === CanvasNodeType.Video && !metadata.webVideoTask) {
        metadata.status = "error";
        const uploading = metadata.webVideoUpload && !metadata.webVideoUpload.submitting;
        if (!uploading) delete metadata.webVideoUpload;
        metadata.webVideoSubmissionUncertain = !uploading;
        metadata.errorDetails = uploading ? "参考素材上传已中断，尚未提交视频，可重试原上传。" : "未取得视频任务编号，请先核对已提交的生成，再决定是否重新生成。";
    }
    return { ...node, metadata };
}

export const missingGenerationSource = "生成来源节点已移除，恢复后可查询原任务。";

export function readImageEditSource(node: ReadonlyCanvasNode, mode: "render" | "execute", scope?: ScopeBinding) {
    const resource = readNodeResource(node, mode, scope);
    return resource?.kind === "image" && (resource.storageKey || resource.url) ? resource : null;
}

export function assertImageEditTaskSource(nodes: readonly CanvasNodeData[], { nodeId, nodeType, sourceId, slotId }: Pick<CanvasWebImageTask, "nodeId" | "nodeType" | "sourceId" | "slotId">) {
    if (nodeType !== CanvasNodeType.Image || slotId !== undefined || nodeId === sourceId) return;
    const source = nodes.find((node) => node.id === sourceId);
    const resource = source && readImageEditSource(source, "render");
    if (!resource || resource.signal.aborted) throw new ModelExecutionError("MODEL_TASK_CONFLICT", missingGenerationSource);
}

export function settleMissingSourceTasks(nodes: CanvasNodeData[], targetId?: string, isObserving?: (binding: CanvasWebImageTask) => boolean) {
    const ids = new Set(nodes.map((node) => node.id));
    return nodes.map<CanvasNodeData>((node) => {
        const meta = node.metadata;
        if (!meta || targetId !== undefined && node.id !== targetId) return node;
        const missing = meta.tasks?.filter(({ sourceId }) => !ids.has(sourceId)) ?? [];
        const videoMissing = !!meta.webVideoTask && !ids.has(meta.webVideoTask.sourceId);
        const imageMissing = meta.webImageTasks?.filter(({ sourceId }) => !ids.has(sourceId)) ?? [];
        if (!missing.length && !videoMissing && !imageMissing.length) return node;
        const errorDetails = missingGenerationSource;
        const stillObserved = meta.tasks?.some(({ sourceId }) => ids.has(sourceId)) ||
            meta.webImageTasks?.some((binding) => !binding.paused && ids.has(binding.sourceId) && (!isObserving || isObserving(binding)));
        const slots = new Set([...missing, ...imageMissing].map(({ slotId }) => slotId));
        const mark = <T extends { id: string; status: string }>(slot: T) => slots.has(slot.id) && slot.status === "loading"
            ? { ...slot, status: "error" as const, errorDetails } : slot;
        const failed = meta.status === "loading" && !stillObserved;
        const images = meta.images?.map(mark);
        const texts = meta.texts?.map(mark);
        if (!failed && images?.every((slot, i) => slot === meta.images?.[i]) !== false &&
            texts?.every((slot, i) => slot === meta.texts?.[i]) !== false) return node;
        const hasResult = !!meta.storageKey || [...(images ?? []), ...(texts ?? [])].some((slot) => slot.status === "success");
        return { ...node, metadata: { ...meta, images, texts, ...(failed && { status: hasResult ? "success" as const : "error" as const, errorDetails }) } };
    });
}

export function resetInterruptedGeneration(nodes: CanvasNodeData[], projectId: string, localMode: boolean) {
    const current = nodes.map<CanvasNodeData>((original) => {
        let node = resetWebVideoSubmission(original);
        const meta = node.metadata;
        if (meta?.imageSubmissionId || meta?.webImageTasks?.length || meta?.images?.some((slot) => slot.imageSubmissionId)) {
            const webImageTasks = meta.webImageTasks?.filter((binding) => !localMode && isWebImageTaskOwner(projectId, node, binding));
            const images = meta.images?.map((slot) => {
                const binding = webImageTasks?.find((item) => item.slotId === slot.id);
                if (binding) return { ...slot, status: binding.paused ? "idle" as const : "loading" as const };
                if (slot.imageSubmissionId) return { ...slot, imageSubmissionId: undefined, imageResultUncertain: true, status: "error" as const, errorDetails: modelErrorMessages.MODEL_RESULT_UNCERTAIN };
                return slot.status === "loading" ? { ...slot, status: "error" as const, errorDetails: "页面刷新后生成已中断，请重新生成。" } : slot;
            });
            const own = webImageTasks?.find((binding) => binding.slotId === undefined);
            const uncertain = !own && !!meta.imageSubmissionId;
            const status = own ? own.paused ? "idle" : "loading" : images?.some((slot) => slot.status === "loading") ? "loading"
                : uncertain ? "error" : images?.some((slot) => slot.status === "success") ? "success" : images?.some((slot) => slot.status === "error") ? "error" : "idle";
            node = { ...node, metadata: { ...meta, images, webImageTasks, status, imageSubmissionId: undefined,
                imageResultUncertain: uncertain || meta.imageResultUncertain, errorDetails: uncertain ? modelErrorMessages.MODEL_RESULT_UNCERTAIN : status === "error" ? images?.find((slot) => slot.errorDetails)?.errorDetails : undefined } };
        }
        const tasks = node.metadata?.tasks;
        if (!tasks?.length) return node;
        const owned = tasks.filter((task) => localMode && isCanvasTaskBinding(projectId, node, task));
        const images = node.metadata?.images;
        const unsubmitted = localMode && node.type === CanvasNodeType.Image && owned.length && images?.some((slot) =>
            slot.status === "loading" && !owned.some((binding) => binding.slotId === slot.id));
        if (unsubmitted) return { ...node, metadata: { ...node.metadata, tasks: owned, images: images?.map((slot) =>
            slot.status === "loading" && !owned.some((binding) => binding.slotId === slot.id)
                ? { ...slot, status: "error", errorDetails: "页面刷新后生成已中断，请重新生成。" } : slot),
        } };
        return owned.length === tasks.length ? node : { ...node, metadata: { ...node.metadata, tasks: owned } };
    });
    const activeNodes = new Set<string>();
    for (const node of current) {
        for (const binding of node.metadata?.tasks ?? []) {
            activeNodes.add(node.id);
            activeNodes.add(binding.sourceId);
        }
        for (const binding of node.metadata?.webImageTasks ?? []) {
            if (binding.paused) continue;
            activeNodes.add(node.id);
            activeNodes.add(binding.sourceId);
        }
        const task = node.metadata?.webVideoTask;
        if (task && hasResumableVideoTask(projectId, node, localMode)) {
            activeNodes.add(node.id);
            activeNodes.add(task.sourceId);
        }
    }
    return settleMissingSourceTasks(current.map<CanvasNodeData>((node) => {
        if (node.metadata?.status !== "loading" || activeNodes.has(node.id)) return node;
        const hasResult = (node.type === CanvasNodeType.Image || node.type === CanvasNodeType.Video || node.type === CanvasNodeType.Audio) && hasNodeMedia(node);
        return {
            ...node, metadata: {
                ...node.metadata,
                status: hasResult ? "success" : "error",
                errorDetails: hasResult ? undefined : "页面刷新后生成已中断，请重新生成。",
                images: node.metadata.images?.map((image) => (image.status === "loading" ? { ...image, status: "error" as const, errorDetails: "页面刷新后生成已中断，请重新生成。" } : image)),
                texts: node.metadata.texts?.map((text) => (text.status === "loading" ? { ...text, status: "error" as const, errorDetails: "页面刷新后生成已中断，请重新生成。" } : text)),
            },
        };
    }));
}

export function isGenerationCanceled(error: unknown) {
    if (error instanceof ModelExecutionError && error.code === "MODEL_TASK_CANCELLED") return true;
    if (error instanceof PluginError && ["PLUGIN_PROJECT_CHANGED", "PLUGIN_SCOPE_CLOSED", "PLUGIN_INACTIVE"].includes(error.code)) return true;
    return error instanceof Error && (error.message === "请求已取消" || error.name === "AbortError" || error.name === "CanceledError");
}

export function sourceNodeReferenceImages(node: CanvasNodeData | null, binding?: ScopeBinding) {
    if (!node) return [];
    const resource = readNodeResource(node, "execute", binding);
    if (resource?.kind !== "image" || !(resource.storageKey || resource.url)) return [];
    return [
        {
            id: node.id,
            name: `${node.title || node.id}.png`,
            type: node.metadata?.mimeType || "image/png",
            dataUrl: resource.url,
            storageKey: resource.storageKey,
        },
    ];
}

export function isAudioFile(file: File) {
    return file.type.startsWith("audio/") || /\.(mp3|wav)$/i.test(file.name);
}

export function buildAngleLabel(params: ImageAngleParams) {
    const horizontal = params.horizontalAngle === 0 ? "正面视角" : params.horizontalAngle > 0 ? `向右旋转 ${params.horizontalAngle} 度` : `向左旋转 ${Math.abs(params.horizontalAngle)} 度`;
    const pitch = params.pitchAngle === 0 ? "水平视角" : params.pitchAngle > 0 ? `俯视 ${params.pitchAngle} 度` : `仰视 ${Math.abs(params.pitchAngle)} 度`;
    return `AI 多角度：${horizontal}，${pitch}，镜头距离 ${params.cameraDistance.toFixed(1)}，${(params.wideAngle ? "广角" : "标准")}镜头`;
}

export function buildAnglePrompt(params: ImageAngleParams) {
    return `基于参考图重新生成同一主体的新视角，保持主体、颜色、材质和画面风格一致，不要只做透视变形。${buildAngleLabel(params)}。`;
}
