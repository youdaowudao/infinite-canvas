import { videoReferencePreference } from "@workbench/services/api/usegoodai-video-references";
import { fixedImageSize } from "@workbench/lib/media-size";
import { commitHostTransaction } from "@workbench/lib/canvas/host-transaction";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type Dispatch, type SetStateAction } from "react";
import { toast } from "sonner";
import { workbenchMessageOptions } from "@workbench/components/ui/sonner";
import { nanoid } from "nanoid";
import type { CommandContext, PluginCommand } from "@infinite-canvas/plugin-sdk";
import { bindHostActions } from "@workbench/lib/canvas/host-actions";
import { commands, nodeGenerate, nodeRetry, nodeStop, nodeOpenPanel, nodeSetTextContent } from "@infinite-canvas/plugin-sdk/builtin";
import { PluginError, getPluginErrorMessage } from "@infinite-canvas/shared/plugins";
import { sha256 } from "@infinite-canvas/shared/utils/sha256";
import { ModelExecutionError, modelErrorMessages } from "@infinite-canvas/shared/model-http";
import { isUseGoodAIImageScript } from "@infinite-canvas/model-runtime/usegoodai-image-task";
import { CanvasNodeType, isCanvasTaskBinding, isWebImageTaskOwner, isWebVideoTaskOwner, type CanvasNodeData, type CanvasNodeMetadata, type CanvasNodeImage, type CanvasNodeText, type CanvasWebImageTask, type CanvasWebVideoTask } from "@infinite-canvas/shared/canvas/schema/canvas";
import { NODE_DEFAULT_SIZE } from "@infinite-canvas/shared/canvas/schema/node-specs";
import type { CanvasDocumentOp } from "@infinite-canvas/shared/canvas/ops/apply";
import type { CanvasGenerationHistory, CanvasSession } from "@workbench/lib/canvas/canvas-session";
import { prepareImage } from "@workbench/lib/canvas/canvas-session-media";
import { builtinPlugin } from "@workbench/lib/plugins/registry";
import { emitPluginEvent } from "@workbench/lib/plugins/runtime";
import { getNodeDefinition, getNodeSpec, readNodeResource } from "@workbench/lib/canvas/node-registry";
import { registerCanvasNodeAsset } from "@workbench/lib/canvas/register-canvas-asset";
import { useCanvasTasks } from "../use-canvas-tasks";
import { models } from "@workbench/services/api/models/runtime";
import { requestEdit, requestGeneration, requestImageQuestion } from "@workbench/services/api/image";
import { prepareWebImageTask } from "@workbench/services/api/image-task";
import { requestAudioGeneration } from "@workbench/services/api/audio";
import { prepareVideoGeneration, type PreparedVideoGeneration, type VideoMediaOptions, createVideoGenerationTask, isVideoTaskFailed, resolveGeneratedVideo, videoChannelFingerprint, waitForVideoGenerationTask } from "@workbench/services/api/video";
import type { UploadedFile } from "@workbench/services/file-storage";
import { resolveModelRequestConfig, useConfigStore, useEffectiveConfig, type AiConfig } from "@workbench/stores/use-config-store";
import { useAssetStore } from "@workbench/stores/use-asset-store";
import { getDataUrlByteSize } from "@workbench/lib/image-utils";
import { fitNodeSize } from "@workbench/lib/canvas/canvas-node-size";
import { audioMetadata, buildAudioGenerationMetadata, buildImageGenerationMetadata, createCanvasNode, imageMetadata, videoMetadata } from "@workbench/lib/canvas/canvas-node-factory";
import { assertImageEditTaskSource, buildGenerationConfig, generationReferences, getGenerationCount, hasResumableVideoTask, isGenerationCanceled, readImageEditSource, resetInterruptedGeneration, resetWebVideoSubmission, resolveMetadataReferences, settleMissingSourceTasks, sourceNodeReferenceImages } from "@workbench/lib/canvas/canvas-generation-helpers";
import { buildNodeGenerationContext, buildNodeResponseMessages } from "@workbench/components/canvas/canvas-node-generation";
import type { CanvasNodeGenerationMode } from "@workbench/components/canvas/canvas-node-prompt-panel";
import type { ReferenceImage } from "@workbench/types/image";
import { resolveNodeRetryTarget, setTextNodeContent, startNodeGenerationRequest, stopNodeGenerationRequests, wasCanvasTaskSlotRemoved, type CanvasGenerationRequest } from "@workbench/lib/canvas/node-generation-state";
import { confirmNodeStop, type NodeStopConfirmation } from "@workbench/lib/canvas/confirm-node-stop";
import { readWebVideoTaskResult, sameWebVideoTask, saveWebVideoTask } from "./web-video-task";
import { imageResultUncertain, patchWebImageSlot, pendingWebImageTasks, runWebImageTask } from "./web-image-task";
import { createImageEditCommands, type ApplyCanvasImageResult } from "./image-edit-generation";
import type { OpenNodePanel } from "./use-plugin-host";

const VIDEO_NODE_MAX_WIDTH = 420;
const VIDEO_NODE_MAX_HEIGHT = 420;
const NODE_STATUS_IDLE = "idle" as const;
const NODE_STATUS_LOADING = "loading" as const;
const NODE_STATUS_SUCCESS = "success" as const;
const NODE_STATUS_ERROR = "error" as const;

function generationErrorMessage(error: unknown) {
    console.error("[canvas] node generation", error);
    return error instanceof ModelExecutionError ? error.message : getPluginErrorMessage(error);
}

function applyGeneratedVideo(item: CanvasNodeData, video: UploadedFile, extra: CanvasNodeData["metadata"] = {}): CanvasNodeData {
    const videoSize = fitNodeSize(video.width || item.width, video.height || item.height, VIDEO_NODE_MAX_WIDTH, VIDEO_NODE_MAX_HEIGHT);
    return {
        ...item,
        width: videoSize.width,
        height: videoSize.height,
        position: { x: item.position.x + item.width / 2 - videoSize.width / 2, y: item.position.y + item.height / 2 - videoSize.height / 2 },
        metadata: { ...item.metadata, ...videoMetadata(video), webVideoSubmissionId: undefined, webVideoSubmissionUncertain: undefined, webVideoUpload: undefined, webVideoTask: undefined, ...extra },
    };
}

type NodeGenerationOptions = {
    setDialogNodeId: Dispatch<SetStateAction<string | null>>;
    capturePanel: (nodeId: string) => OpenNodePanel | null;
    setReferencePickerNodeId: Dispatch<SetStateAction<string | null>>;
    setExpandedBatchNodeIds: Dispatch<SetStateAction<Set<string>>>;
};

export function useNodeGeneration(session: CanvasSession, { setDialogNodeId, capturePanel, setReferencePickerNodeId, setExpandedBatchNodeIds }: NodeGenerationOptions) {
    const [stopConfirmations, setStopConfirmations] = useState<(NodeStopConfirmation & { id: string; pending: boolean; pauseImage?: boolean })[]>([]);
    const presentStop = useCallback((choice: NodeStopConfirmation & { pauseImage?: boolean }) => {
        const id = nanoid();
        setStopConfirmations(current => [...current, {
            ...choice, id, pending: false,
            accept: () => {
                setStopConfirmations(items => items.map(item => item.id === id ? { ...item, pending: true } : item));
                return choice.accept();
            },
        }]);
        return () => setStopConfirmations(current => current.filter(item => item.id !== id));
    }, []);
    const effectiveConfig = useEffectiveConfig();
    const isAiConfigReady = useConfigStore((state) => state.isAiConfigReady);
    const openConfigDialog = useConfigStore((state) => state.openConfigDialog);
    const addAsset = useAssetStore((state) => state.addAsset);
    const projectId = session.projectId;
    const nodesRef = useMemo(() => ({ get current() { return session.getSnapshot().nodes; } }), [session]);
    const connectionsRef = useMemo(() => ({ get current() { return session.getSnapshot().connections; } }), [session]);
    const [runningNodeId, setRunningNodeId] = useState<string | null>(null);
    const setGenerationNodes = useCallback((value: SetStateAction<CanvasNodeData[]>, generationOwner?: AbortSignal) => {
        session.updateDocument((document) => ({ ...document, nodes: typeof value === "function" ? value(document.nodes) : value }), { source: { kind: "system", id: "generation" }, history: false, generationOwner });
    }, [session]);
    const generationRequestsRef = useRef(new Map<string, CanvasGenerationRequest>());
    const cancelTask = useCallback((signal: AbortSignal) => {
        for (const request of generationRequestsRef.current.values()) if (request.controller.signal === signal) request.controller.abort();
    }, []);
    const task = useCanvasTasks(session, cancelTask);
    const applyResult = useCallback((nodeId: string, kind: "image" | "video" | "text" | "audio", signal: AbortSignal, update: (nodes: CanvasNodeData[]) => CanvasNodeData[], taskId?: string, generationHistory?: CanvasGenerationHistory) => {
        signal.throwIfAborted();
        if (models.tasks && taskId && !task.canApply(taskId, nodeId, signal)) throw new ModelExecutionError("MODEL_TASK_CANCELLED");
        let applied: CanvasNodeData | undefined;
        const owner = generationRequestsRef.current.get(nodeId)?.controller.signal;
        session.updateDocument((document) => {
            const target = document.nodes.find((node) => node.id === nodeId);
            if (!target) return document;
            const nodes = update(document.nodes);
            applied = nodes.find((node) => node.id === nodeId);
            if (applied === target) { applied = undefined; return document; }
            return { ...document, nodes };
        }, { source: { kind: "system", id: "generation" }, history: false, generationOwner: owner, generationHistory });
        if (!applied) return false;
        if (models.tasks && taskId) task.applied(taskId, signal);
        emitPluginEvent("result.applied", { projectId: session.projectId, kind, nodeIds: [nodeId], ...(taskId ? { taskId } : {}) });
        void registerCanvasNodeAsset(applied, "生成");
        return true;
    }, [session, task.canApply, task.applied]);

    const applyImageResult = useCallback<ApplyCanvasImageResult>(async ({ nodeId, signal, taskId, storageKey, generationHistory }, url, update, onAccepted) => {
        if (taskId && !task.canApply(taskId, nodeId, signal)) throw new ModelExecutionError("MODEL_TASK_CONFLICT");
        const image = await prepareImage(url, signal, storageKey);
        signal.throwIfAborted();
        const revision = session.getSnapshot().revision;
        try {
            const applied = applyResult(nodeId, "image", signal, (nodes) => update(nodes, image), taskId, generationHistory);
            if (!applied && taskId) task.applied(taskId, signal);
            return applied;
        } finally {
            // 结果已入图后，发布通知抛错也算受理。
            if (session.getSnapshot().revision !== revision) onAccepted();
        }
    }, [applyResult, session, task.applied, task.canApply]);

    useEffect(() => () => {
        generationRequestsRef.current.forEach(({ controller, release }) => { release(); controller.abort(); });
        generationRequestsRef.current.clear();
    }, [projectId]);
    useEffect(() => session.on("task-targets.changed", ({ nodes, revision, removedNodeIds, removedSlots }) => {
        const byId = new Map(nodes.map((node) => [node.id, node]));
        for (const request of generationRequestsRef.current.values()) {
            const target = request.mediaTarget;
            if (target && target.revision >= revision) continue;
            const node = byId.get(request.targetNodeId);
            const hasSlot = (slotId: string) => node?.metadata?.images?.some((image) => image.id === slotId) || node?.metadata?.texts?.some((text) => text.id === slotId);
            const targetChanged = !node || removedNodeIds?.includes(request.targetNodeId) || target &&
                (node.type !== target.type || wasCanvasTaskSlotRemoved(removedSlots, request.targetNodeId, target.slotId) ||
                    target.slotId !== undefined && !hasSlot(target.slotId));
            const originChanged = !request.observesLocalBindings && !request.webImageSources && (removedNodeIds?.includes(request.originNodeId) ||
                target?.originType !== undefined && byId.get(request.originNodeId)?.type !== target.originType);
            if (targetChanged) request.targetInvalidated = true;
            const submissionMissing = request.webVideoSubmissionId && !request.webVideoTask &&
                (node?.type !== CanvasNodeType.Video || node.metadata?.webVideoSubmissionId !== request.webVideoSubmissionId);
            if (targetChanged || originChanged || submissionMissing) {
                request.controller.abort(new PluginError("PLUGIN_INACTIVE"));
            }
            for (const { sourceId, controller } of request.webImageSources?.values() ?? []) {
                if (!byId.has(sourceId)) controller.abort(new PluginError("PLUGIN_INACTIVE"));
            }
            for (const [slotId, slot] of request.batchSlots ?? []) {
                if (!hasSlot(slotId) || wasCanvasTaskSlotRemoved(removedSlots, request.targetNodeId, slotId)) slot.abort(new PluginError("PLUGIN_INACTIVE"));
            }
        }
        if (removedNodeIds?.length) setGenerationNodes((nodes) => settleMissingSourceTasks(nodes, undefined, ({ nodeId, slotId, runId }) => {
            const request = generationRequestsRef.current.get(nodeId);
            return Boolean(request?.webImageOperations?.has(runId) && !request.controller.signal.aborted &&
                !request.webImageSources?.get(slotId)?.controller.signal.aborted &&
                (slotId === undefined || !request.batchSlots?.get(slotId)?.signal.aborted));
        }));
    }), [session, setGenerationNodes]);

    const startGenerationRequest = useCallback((targetId: string, sourceId: string, runningId?: string, controller?: AbortController, signal?: AbortSignal, targetType?: string) => {
        const snapshot = session.getSnapshot();
        const owner = startNodeGenerationRequest(generationRequestsRef.current, session.signal, targetId, sourceId, runningId, controller, signal);
        const type = targetType ?? snapshot.nodes.find((node) => node.id === targetId)?.type;
        if (type !== undefined) generationRequestsRef.current.get(targetId)!.mediaTarget = {
            revision: snapshot.revision, type, originType: snapshot.nodes.find((node) => node.id === sourceId)?.type,
        };
        return owner;
    }, [session]);

    const startLocalObservation = (nodeId: string, sourceId: string, signal?: AbortSignal) => {
        const controller = startGenerationRequest(nodeId, sourceId, nodeId, new AbortController(), signal);
        generationRequestsRef.current.get(nodeId)!.observesLocalBindings = true;
        return controller;
    };

    const finishGenerationRequest = useCallback((targetNodeId: string, controller: AbortController) => {
        task.finish(targetNodeId, controller.signal);
        const request = generationRequestsRef.current.get(targetNodeId);
        if (request?.controller !== controller || controller.signal.reason?.message === "task-stop") return false;
        request.release();
        generationRequestsRef.current.delete(targetNodeId);
        if (controller.signal.aborted && !request.targetInvalidated && !session.signal.aborted && session.generationEntry(controller.signal)?.nodeId === targetNodeId) {
            const interrupted = "生成已中断，可重试。";
            setGenerationNodes((nodes) => nodes.map((node) => {
                const meta = node.metadata;
                if (node.id !== targetNodeId || !meta || meta.status !== "loading" || meta.tasks?.length || meta.webVideoTask || meta.webVideoSubmissionId) return node;
                const images = meta.images?.map((slot) => {
                    if (slot.status !== "loading") return slot;
                    const uncertain = imageResultUncertain(meta, slot.id);
                    return { ...slot, status: NODE_STATUS_ERROR, ...(uncertain && { imageResultUncertain: true }),
                        errorDetails: uncertain ? modelErrorMessages.MODEL_RESULT_UNCERTAIN : interrupted };
                });
                const texts = meta.texts?.map((slot) => slot.status === "loading" ? { ...slot, status: NODE_STATUS_ERROR, errorDetails: interrupted } : slot);
                const uncertain = Boolean(meta.imageSubmissionId && !meta.webImageTasks?.some((task) => task.slotId === undefined && task.runId === meta.imageSubmissionId));
                const hasResult = !!meta.storageKey || [...(images ?? []), ...(texts ?? [])].some((slot) => slot.status === "success");
                return { ...node, metadata: { ...meta, images, texts, status: hasResult && !uncertain ? "success" : "error",
                    ...(uncertain && { imageResultUncertain: true }),
                    errorDetails: uncertain ? modelErrorMessages.MODEL_RESULT_UNCERTAIN : hasResult ? undefined : images?.find((slot) => slot.imageResultUncertain)?.errorDetails ?? interrupted } };
            }), controller.signal);
        }
        return true;
    }, [session, setGenerationNodes, task.finish]);

    const releaseWebSubmission = useCallback((nodeId: string, submissionId: string, error?: unknown) => {
        if (session.signal.aborted || session.getSnapshot().nodes.find((node) => node.id === nodeId)?.metadata?.webVideoSubmissionId !== submissionId) return;
        const request = generationRequestsRef.current.get(nodeId);
        if (request?.webVideoSubmissionId === submissionId) request.webVideoSubmissionId = undefined;
        setGenerationNodes((nodes) => nodes.map((node) => {
            if (node.id !== nodeId) return node;
            const uploadError = error instanceof ModelExecutionError && ["MODEL_PARAMETER_INVALID", "SCRIPT_REFERENCE_IMAGE_LIMIT", "SCRIPT_REFERENCE_UPLOAD_FAILED", "SCRIPT_REFERENCE_UPLOAD_EXPIRED", "SCRIPT_REFERENCE_UPLOAD_REJECTED",
                "SCRIPT_STORAGE_REQUIRED", "SCRIPT_STORAGE_PUBLIC_URL_REQUIRED", "SCRIPT_STORAGE_UPLOAD_FAILED", "MODEL_REFERENCE_MISSING", "SCRIPT_REFERENCE_READ_FAILED"].includes(error.code);
            const receipt = node.metadata?.webVideoUpload;
            // 已知在实际请求前失败时，仍可用原批次；未知提交不能自动继续。
            const reset = resetWebVideoSubmission(uploadError && receipt
                ? { ...node, metadata: { ...node.metadata, webVideoUpload: { ...receipt, submitting: false } } } : node);
            if (!uploadError) {
                if (reset.metadata?.webVideoSubmissionUncertain && error instanceof Error && !isGenerationCanceled(error)) {
                    return { ...reset, metadata: { ...reset.metadata, errorDetails: error.message + "。提交结果未确认，请先在主站核对原任务。" } };
                }
                return reset;
            }
            return { ...reset, metadata: { ...reset.metadata, webVideoSubmissionUncertain: undefined, status: NODE_STATUS_ERROR, errorDetails: generationErrorMessage(error),
                webVideoUpload: error.code === "SCRIPT_REFERENCE_UPLOAD_EXPIRED" || error.code === "SCRIPT_REFERENCE_UPLOAD_REJECTED" ? undefined : reset.metadata?.webVideoUpload } };
        }), request?.controller.signal);
    }, [session, setGenerationNodes]);

    const mediaReceipt = useCallback((nodeId: string, signal: AbortSignal, taskId: string | undefined, onAccepted: () => void) => {
        if (taskId && !task.canApply(taskId, nodeId, signal)) throw new ModelExecutionError("MODEL_TASK_CONFLICT");
        return { onAccepted: () => {
            // 图已受理，发布通知抛错也能确认当前任务的结果。
            if (taskId) task.applied(taskId, signal);
            onAccepted();
        } };
    }, [task.canApply, task.applied]);

    const observeWebVideo = useCallback(async (request: CanvasGenerationRequest, binding: CanvasWebVideoTask, options?: { previous?: CanvasWebVideoTask; originalFingerprint?: string; onAccepted?: () => void }) => {
        const { signal } = request.controller;
        request.webVideoTask = binding;
        const generation = session.generationEntry(signal);
        if (generation) generation.video = binding;
        let accepted = false;
        try {
            await readWebVideoTaskResult(session, binding, () => useConfigStore.getState().config, signal, (video) => applyResult(binding.nodeId, "video", signal, (nodes) =>
                nodes.map((node) => isWebVideoTaskOwner(projectId, node, binding) && sameWebVideoTask(node.metadata?.webVideoTask, binding) ? applyGeneratedVideo(node, video) : node),
                binding.id,
            ), {
                expected: options?.previous ?? null,
                originalFingerprint: options?.originalFingerprint,
                onAccepted: () => {
                    const history = session.generationEntry(signal);
                    if (history) history.video = undefined;
                    accepted = true;
                    options?.onAccepted?.();
                },
            });
        } catch (error) {
            if (accepted) throw error;
            signal.throwIfAborted();
            session.signal.throwIfAborted();
            const current = session.getSnapshot().nodes.find((node) => node.id === binding.nodeId);
            if (!current || !isWebVideoTaskOwner(projectId, current, binding) || !sameWebVideoTask(current.metadata?.webVideoTask, binding) || generationRequestsRef.current.get(binding.nodeId) !== request) throw new PluginError("PLUGIN_INACTIVE", { cause: error });
            const failed = isVideoTaskFailed(error);
            const history = session.generationEntry(signal);
            if (failed && history) history.video = undefined;
            const errorDetails = failed && error instanceof Error ? error.message : generationErrorMessage(error);
            setGenerationNodes((nodes) => nodes.map((node) => node.id === binding.nodeId
                ? { ...node, metadata: { ...node.metadata, status: NODE_STATUS_ERROR, errorDetails, webVideoTask: failed ? undefined : binding } } : node), signal);
            throw error;
        }
    }, [projectId, session, applyResult, setGenerationNodes]);

    const completeAudioNodeTask = useCallback(async (nodeId: string, sourceId: string, config: AiConfig, prompt: string, signal: AbortSignal, onAccepted: () => void) => {
        const request = generationRequestsRef.current.get(nodeId);
        if (!request || request.controller.signal !== signal || session.getSnapshot().nodes.find((node) => node.id === nodeId)?.type !== CanvasNodeType.Audio) throw new PluginError("PLUGIN_INACTIVE");
        request.mediaTarget = { ...request.mediaTarget, type: CanvasNodeType.Audio, revision: session.getSnapshot().revision };
        const options = task.options(nodeId, sourceId, signal);
        const result = await requestAudioGeneration(config, prompt, options);
        await session.commitMediaResult({ input: result }, signal, (audio) => applyResult(nodeId, "audio", signal, (nodes) =>
            nodes.map((node) => node.id === nodeId && node.type === CanvasNodeType.Audio
                ? { ...node, metadata: { ...node.metadata, ...audioMetadata(audio), prompt, ...buildAudioGenerationMetadata(config) } } : node), options.taskId),
            mediaReceipt(nodeId, signal, options.taskId, onAccepted));
    }, [session, task.options, applyResult, mediaReceipt]);

    const completeVideoNodeTask = useCallback(
        async (nodeId: string, submissionId: string | undefined, config: AiConfig, prompt: string, images: Parameters<typeof createVideoGenerationTask>[2], signal: AbortSignal, onAccepted: () => void, extra: CanvasNodeData["metadata"] = {}, media: Pick<VideoMediaOptions, "videos" | "audios" | "firstFrame" | "lastFrame" | "previousVideo" | "muteVoice"> = {}, prepared?: PreparedVideoGeneration, protectVideoMode = false) => {
            const request = generationRequestsRef.current.get(nodeId);
            if (!request || request.controller.signal !== signal) throw new PluginError("PLUGIN_INACTIVE");
            signal.throwIfAborted();
            request.mediaTarget = { ...request.mediaTarget, type: CanvasNodeType.Video, revision: session.getSnapshot().revision };
            if (submissionId) {
                const node = session.getSnapshot().nodes.find((item) => item.id === nodeId);
                if (node?.type !== CanvasNodeType.Video || node.metadata?.webVideoSubmissionId !== submissionId) throw new PluginError("PLUGIN_INACTIVE");
                request.webVideoSubmissionId = submissionId;
            }
            const options = task.options(nodeId, request.originNodeId, signal);
            const originalFingerprint = submissionId ? await videoChannelFingerprint(config, config.model || config.videoModel, submissionId) : undefined;
            signal.throwIfAborted();
            const guard = () => {
                signal.throwIfAborted();
                session.signal.throwIfAborted();
                const node = session.getSnapshot().nodes.find((item) => item.id === nodeId);
                if (node?.type !== CanvasNodeType.Video || node.metadata?.webVideoSubmissionId !== submissionId ||
                    generationRequestsRef.current.get(nodeId) !== request) throw new ModelExecutionError("MODEL_TASK_CONFLICT");
                return node;
            };
            const videoTask = await createVideoGenerationTask(config, prompt, images, {
                ...options, ...media, protectVideoMode,
                ...(submissionId ? {
                    onReferenceUpload: async (fileDigests) => {
                        const previous = guard().metadata?.webVideoUpload;
                        const fingerprint = async (id: string) => {
                            const connection = await videoChannelFingerprint(config, config.model || config.videoModel, id);
                            return sha256(new TextEncoder().encode(JSON.stringify([projectId, nodeId, config.model || config.videoModel, connection,
                                ...[media.videos ?? [], media.audios ?? [], ...(media.previousVideo ? [[media.previousVideo]] : [])].map((items) => items.map(({ storageKey, url }) => storageKey ? { storageKey } : { url })), fileDigests,
                            ])).buffer);
                        };
                        const resume = !!previous && !previous.submitting && previous.fingerprint === await fingerprint(previous.id);
                        const id = resume ? previous!.id : submissionId;
                        const upload = { id, fingerprint: await fingerprint(id) };
                        guard();
                        setGenerationNodes((nodes) => nodes.map((node) => node.id === nodeId ? { ...node, metadata: { ...node.metadata, webVideoUpload: upload } } : node));
                        await session.flush();
                        const saved = guard().metadata?.webVideoUpload;
                        if (saved?.id !== upload.id || saved.fingerprint !== upload.fingerprint) throw new ModelExecutionError("MODEL_TASK_CONFLICT");
                        return { id, resume };
                    },
                    beforeSubmit: async () => {
                        guard();
                        setGenerationNodes((nodes) => nodes.map((node) => node.id === nodeId && node.metadata?.webVideoUpload
                            ? { ...node, metadata: { ...node.metadata, webVideoUpload: { ...node.metadata.webVideoUpload, submitting: true } } } : node));
                        await session.flush();
                        guard();
                    },
                } : {}),
            }, prepared);
            signal.throwIfAborted();
            if (generationRequestsRef.current.get(nodeId) !== request) throw new PluginError("PLUGIN_INACTIVE");
            if (videoTask.result) {
                await session.commitMediaResult(await resolveGeneratedVideo(videoTask.result, signal), signal, (video) => {
                    request.webVideoSubmissionId = undefined;
                    return applyResult(nodeId, "video", signal, (nodes) => nodes.map((node) =>
                        node.id === nodeId && node.type === CanvasNodeType.Video && node.metadata?.webVideoSubmissionId === submissionId && !node.metadata?.webVideoTask ? applyGeneratedVideo(node, video) : node), options.taskId);
                }, mediaReceipt(nodeId, signal, options.taskId, onAccepted));
                return;
            }
            if (submissionId) {
                const binding: CanvasWebVideoTask = { projectId, nodeId, sourceId: request.originNodeId, runId: submissionId, id: videoTask.id, model: videoTask.model, scriptId: videoTask.scriptId, script: videoTask.script, paused: false };
                await observeWebVideo(request, binding, { originalFingerprint, onAccepted });
                return;
            }
            if (videoTask.id !== options.taskId) throw new ModelExecutionError("MODEL_TASK_CONFLICT");
            const result = await waitForVideoGenerationTask(config, videoTask, options);
            await session.commitMediaResult(await resolveGeneratedVideo(result, signal), signal, (video) => applyResult(nodeId, "video", signal, (nodes) => nodes.map((item) =>
                item.id === nodeId && item.type === CanvasNodeType.Video ? applyGeneratedVideo(item, video, { prompt, model: config.model, ...extra }) : item), videoTask.id), mediaReceipt(nodeId, signal, options.taskId, onAccepted));
        },
        [projectId, session, observeWebVideo, applyResult, mediaReceipt, setGenerationNodes],
    );

    const pollVideoNodeTask = useCallback(
        async (node: CanvasNodeData, automatic = false, parentSignal?: AbortSignal) => {
            const saved = node.metadata?.webVideoTask;
            if (!saved || !isWebVideoTaskOwner(projectId, node, saved)) throw new ModelExecutionError("MODEL_TASK_CONFLICT");
            if (models.tasks) throw new ModelExecutionError("MODEL_CONFIG_MISSING");
            if (automatic && saved.paused) return;
            const active = generationRequestsRef.current.get(node.id);
            if (active && !active.controller.signal.aborted) throw new PluginError("PLUGIN_INACTIVE");
            const controller = startGenerationRequest(node.id, saved.sourceId, node.id, new AbortController(), parentSignal);
            const generation = session.generationForTask(node);
            if (generation) session.adoptGeneration(generation, controller.signal);
            const request = generationRequestsRef.current.get(node.id)!;
            setRunningNodeId(node.id);
            try {
                await observeWebVideo(request, saved.paused ? { ...saved, paused: false } : saved, { previous: saved });
            } catch (error) {
                if (!automatic && !controller.signal.aborted && !session.signal.aborted && error instanceof ModelExecutionError && error.code === "MODEL_CONFIG_MISSING") openConfigDialog(true, "builtin:channels", saved.model);
                throw error;
            } finally {
                if (finishGenerationRequest(node.id, controller)) setRunningNodeId((current) => current === node.id ? null : current);
            }
        },
        [projectId, session, finishGenerationRequest, openConfigDialog, startGenerationRequest, observeWebVideo],
    );

    const observeImage = useCallback((target: Parameters<typeof runWebImageTask>[1], generation: Pick<Parameters<typeof runWebImageTask>[2], "initial" | "binding" | "mode">,
        model: string, signal: AbortSignal, onAccepted = () => {}) => {
        const { nodeId, slotId, nodeType, runId } = target;
        const request = generationRequestsRef.current.get(nodeId);
        if (!request) throw new ModelExecutionError("MODEL_TASK_CONFLICT");
        const operation = runWebImageTask(session, target, {
            ...generation, owner: request.controller.signal, signal,
            current: () => generationRequestsRef.current.get(nodeId) === request && !request.targetInvalidated &&
                !(slotId && request.batchSlots?.get(slotId)?.signal.aborted),
            config: () => ({ ...useConfigStore.getState().config, model }),
            apply: (source, storageKey) => applyImageResult({ nodeId, signal, storageKey, generationHistory: session.generationForImageTask(target) }, source, (nodes, image) => nodes.map((node) => {
                if (node.id !== nodeId || node.type !== nodeType || slotId && !node.metadata?.images?.some((slot) => slot.id === slotId) ||
                    node.metadata?.webImageTasks?.some((task) => task.slotId === slotId && task.runId !== runId)) return node;
                assertImageEditTaskSource(nodes, target);
                const metadata = node.metadata ?? {};
                const media = imageMetadata(image);
                const images = metadata.images?.map((slot) => slot.id === slotId ? {
                    ...slot, ...media, content: image.url ?? "", status: NODE_STATUS_SUCCESS, naturalWidth: image.width, naturalHeight: image.height,
                    imageSubmissionId: undefined, imageResultUncertain: undefined, errorDetails: undefined,
                } : slot);
                const primary = !slotId || !metadata.primaryImageId || metadata.primaryImageId === slotId;
                const bounds = slotId === undefined ? node : NODE_DEFAULT_SIZE[CanvasNodeType.Image];
                const size = primary && nodeType === CanvasNodeType.Image && !metadata.freeResize ? fitNodeSize(image.width, image.height, bounds.width, bounds.height) : node;
                return { ...node, width: size.width, height: size.height,
                    position: { x: node.position.x + (node.width - size.width) / 2, y: node.position.y + (node.height - size.height) / 2 },
                    metadata: { ...metadata, ...(primary ? media : {}), images, model,
                        primaryImageId: primary ? slotId ?? metadata.primaryImageId : metadata.primaryImageId,
                        status: images?.some((slot) => slot.status === "loading") ? NODE_STATUS_LOADING : NODE_STATUS_SUCCESS,
                        webImageTasks: metadata.webImageTasks?.filter((task) => task.runId !== runId), imageSubmissionId: undefined, imageResultUncertain: undefined, errorDetails: undefined },
                };
            }), onAccepted),
        });
        const operations = (request.webImageOperations ??= new Map());
        operations.set(runId, operation);
        return operation.finally(() => operations.delete(runId));
    }, [session, applyImageResult]);

    const generateWebImage = useCallback(async (node: CanvasNodeData, sourceId: string, slotId: string | undefined, config: AiConfig, prompt: string, references: ReferenceImage[], signal: AbortSignal, onAccepted: () => void) => {
        const initial = await prepareWebImageTask(config, prompt, references);
        signal.throwIfAborted();
        if (!initial) return;
        return observeImage({ projectId, nodeId: node.id, nodeType: node.type, sourceId, slotId, runId: crypto.randomUUID() }, { initial }, config.model || config.imageModel, signal, onAccepted);
    }, [projectId, observeImage]);

    const stopGenerationByRunningId = useCallback(async (runningId: string, original?: ReadonlySet<AbortController>) => {
        let historyChanged = false;
        const unsubscribe = session.on("document.committed", ({ removedNodeIds }) => {
            if (removedNodeIds?.includes(runningId)) historyChanged = true;
        });
        const stop = async (nodeId: string, signal: AbortSignal) => {
            const request = generationRequestsRef.current.get(nodeId);
            if (request?.controller.signal === signal && (request.observesWebImages || request.webImageOperations?.size)) {
                const results = await Promise.allSettled(request.webImageOperations?.values() ?? []);
                const failure = results.find((result) => result.status === "rejected");
                if (failure?.status === "rejected") throw failure.reason;
                return !request.observesWebImages;
            }
            if (models.tasks && request?.controller.signal === signal && request.batchSlots && request.mediaTarget?.type === CanvasNodeType.Image) {
                await task.stop(nodeId, signal);
                if (generationRequestsRef.current.get(nodeId) !== request || session.signal.aborted) return false;
                const revision = session.getSnapshot().revision;
                setGenerationNodes((nodes) => nodes.map((node) => {
                    if (node.id !== nodeId || !node.metadata) return node;
                    let metadata = node.metadata;
                    for (const slot of metadata.images ?? []) {
                        if (slot.status === NODE_STATUS_LOADING && !metadata.tasks?.some((binding) => binding.slotId === slot.id)) {
                            metadata = patchWebImageSlot(metadata, slot.id, { status: NODE_STATUS_ERROR, errorDetails: "请求已取消" });
                        }
                    }
                    return metadata === node.metadata ? node : { ...node, metadata };
                }), signal);
                if (session.getSnapshot().revision !== revision) await session.flush();
                return false;
            }
            const binding = request?.webVideoTask;
            if (!binding) {
                if (!request?.webVideoSubmissionId || request.controller.signal !== signal) return task.stop(nodeId, signal);
                const submissionId = request.webVideoSubmissionId;
                releaseWebSubmission(nodeId, submissionId);
                await session.flush();
                return false;
            }
            if (request.controller.signal !== signal) return false;
            await saveWebVideoTask(session, { ...binding, paused: true }, session.signal, binding, signal);
            const history = session.generationEntry(signal);
            if (history) history.video = { ...binding, paused: true };
            return true;
        };
        try {
            await stopNodeGenerationRequests(runningId, generationRequestsRef.current, stop, (ids, finished) => {
                if (session.signal.aborted) return;
                setRunningNodeId((current) => current !== null && finished.has(current) ? null : current);
                if (!ids.size || historyChanged) return;
                setGenerationNodes((prev) => prev.map((node) => {
                    if (!ids.has(node.id) || node.metadata?.tasks?.length || node.metadata?.status !== NODE_STATUS_LOADING) return node;
                    return { ...node, metadata: {
                        ...node.metadata, status: NODE_STATUS_IDLE, errorDetails: undefined,
                        images: node.metadata.images?.map((image) => image.status === NODE_STATUS_LOADING ? { ...image, status: NODE_STATUS_ERROR, errorDetails: "请求已取消" } : image),
                        texts: node.metadata.texts?.map((text) => text.status === NODE_STATUS_LOADING ? { ...text, status: NODE_STATUS_ERROR, errorDetails: "请求已取消" } : text),
                    } };
                }));
            }, original);
        } finally {
            unsubscribe();
        }
    }, [session, setGenerationNodes, releaseWebSubmission, task.stop]);

    const pollWebImages = useCallback(async (node: CanvasNodeData, bindings: CanvasWebImageTask[], mode: "auto" | "manual" | "redo", signal?: AbortSignal, generation?: Parameters<CanvasSession["adoptGeneration"]>[0]) => {
        if (!bindings.length) return;
        const active = generationRequestsRef.current.get(node.id);
        if (active && (!active.controller.signal.aborted || !finishGenerationRequest(node.id, active.controller))) return;
        const controller = startGenerationRequest(node.id, bindings[0].sourceId, node.id, undefined, signal);
        if (generation && !session.adoptGeneration(generation, controller.signal)) {
            finishGenerationRequest(node.id, controller);
            return;
        }
        try {
            const sources = new Map(bindings.map(({ slotId, sourceId }) => [slotId, { sourceId, controller: new AbortController() }] as const));
            const request = generationRequestsRef.current.get(node.id)!;
            request.webImageSources = sources;
            request.batchSlots = new Map([...sources].flatMap(([slotId, source]) => slotId === undefined ? [] : [[slotId, source.controller] as const]));
            request.observesWebImages = true;
            const results = await Promise.allSettled(bindings.map((binding) => {
                const signal = AbortSignal.any([controller.signal, sources.get(binding.slotId)!.controller.signal]);
                return observeImage(binding, { binding, mode }, binding.model, signal);
            }));
            const failure = results.find((result) => result.status === "rejected");
            if (failure?.status === "rejected") throw failure.reason;
        } finally { finishGenerationRequest(node.id, controller); }
    }, [session, observeImage, finishGenerationRequest, startGenerationRequest]);

    const recoverStoredNode = (node: CanvasNodeData, restored = false) => {
        const active = generationRequestsRef.current.get(node.id);
        if (active && !active.controller.signal.aborted) return;
        if (models.tasks) {
            const nodes = session.getSnapshot().nodes;
            const bindings = node.metadata?.tasks?.filter((binding) => isCanvasTaskBinding(projectId, node, binding) && nodes.some((item) => item.id === binding.sourceId));
            if (!bindings?.length) return;
            const controller = startLocalObservation(node.id, bindings[0].sourceId);
            void task.restore({ ...node, metadata: { ...node.metadata, tasks: bindings } }, controller).catch((error) => {
                if (!controller.signal.aborted) toast.error(generationErrorMessage(error), workbenchMessageOptions.error);
            }).finally(() => finishGenerationRequest(node.id, controller));
        } else if (node.metadata?.webImageTasks?.some((binding) => restored || !binding.paused)) {
            void pollWebImages(node, node.metadata.webImageTasks.filter((binding) => restored || !binding.paused), restored ? "redo" : "auto").catch((error) => {
                if (!session.signal.aborted && !isGenerationCanceled(error)) toast.error(generationErrorMessage(error), workbenchMessageOptions.error);
            });
        } else if (hasResumableVideoTask(projectId, node, false) && session.getSnapshot().nodes.some((item) => item.id === node.metadata?.webVideoTask?.sourceId)) {
            void pollVideoNodeTask(node, true).catch((error) => {
                if (!session.signal.aborted && !isGenerationCanceled(error)) toast.error(generationErrorMessage(error), workbenchMessageOptions.error);
            });
        }
    };

    useEffect(() => session.onHistoryRestore((operation, restoredIds, generation) => {
        if (restoredIds.length) {
            const restored = new Set(restoredIds.filter((id) => id !== generation?.nodeId));
            setGenerationNodes((current) => {
                const normalized = resetInterruptedGeneration(current, projectId, Boolean(models.tasks));
                return current.map((node, index) => restored.has(node.id) ? normalized[index] : node);
            });
            for (const node of session.getSnapshot().nodes) {
                if (restored.has(node.id) || node.metadata?.tasks?.some(({ sourceId }) => restored.has(sourceId)) ||
                    node.metadata?.webImageTasks?.some(({ sourceId }) => restored.has(sourceId)) || node.metadata?.webVideoTask && restored.has(node.metadata.webVideoTask.sourceId)) recoverStoredNode(node, restored.has(node.id));
            }
        }
        if (!generation) return;
        const { nodeId, owner, video } = generation;
        const active = generationRequestsRef.current.get(nodeId);
        if (operation === "undo") {
            if (active && (active.controller.signal === owner ||
                [...(generation.images?.values() ?? [])].some(({ runId }) => active.webImageOperations?.has(runId)))) active.controller.abort();
            const node = session.getSnapshot().nodes.find((item) => item.id === nodeId);
            if (node?.metadata?.webImageTasks?.some((binding) => !binding.paused) && (!active || active.controller.signal.aborted)) {
                void pollWebImages(node, node.metadata.webImageTasks.filter((binding) => !binding.paused), "redo").catch((error) => {
                    if (!session.signal.aborted && !isGenerationCanceled(error)) toast.error(generationErrorMessage(error), workbenchMessageOptions.error);
                });
            }
            return;
        }
        if (active && !active.controller.signal.aborted) return;
        const node = session.getSnapshot().nodes.find((item) => item.id === nodeId);
        if (!node) return;
        if (generation.images?.size) {
            if (active?.controller.signal.aborted) finishGenerationRequest(nodeId, active.controller);
            void pollWebImages(node, [...generation.images.values()], "redo", undefined, generation).catch((error) => {
                if (!session.signal.aborted && !isGenerationCanceled(error)) toast.error(generationErrorMessage(error), workbenchMessageOptions.error);
            });
            return;
        }
        if (!video && !generation.local.size) return;
        const sourceId = video?.sourceId ?? generation.local.values().next().value?.binding.sourceId;
        if (!sourceId) return;
        const controller = video ? startGenerationRequest(nodeId, sourceId) : startLocalObservation(nodeId, sourceId);
        if (!session.adoptGeneration(generation, controller.signal)) { controller.abort(); finishGenerationRequest(nodeId, controller); return; }
        if (video) generationRequestsRef.current.get(nodeId)!.webVideoTask = video;
        setRunningNodeId(nodeId);
        const run = async () => {
            const check = () => {
                controller.signal.throwIfAborted();
                session.signal.throwIfAborted();
                if (session.generationEntry(controller.signal) !== generation ||
                    generationRequestsRef.current.get(nodeId)?.controller !== controller) throw new PluginError("PLUGIN_INACTIVE");
            };
            check();
            if (video) {
                if (!isWebVideoTaskOwner(projectId, node, video)) throw new ModelExecutionError("MODEL_TASK_CONFLICT");
                setGenerationNodes((nodes) => nodes.map((item) => item.id === nodeId ? { ...item, metadata: { ...item.metadata, webVideoTask: video, status: video.paused ? NODE_STATUS_IDLE : NODE_STATUS_LOADING } } : item), controller.signal);
                if (!video.paused) await observeWebVideo(generationRequestsRef.current.get(nodeId)!, video, { previous: video });
                return;
            }
            const stopWatching = task.watchSubmittedBindings(generation, controller.signal);
            try {
                const waiting = [...generation.local.values()];
                const confirmed = await Promise.allSettled(waiting.map(({ receipt }) => receipt));
                check();
                const nodes = session.getSnapshot().nodes;
                const current = nodes.find((item) => item.id === nodeId);
                if (!current || current.type !== node.type) throw new PluginError("PLUGIN_INACTIVE");
                const valid = waiting.filter((item) => generation.local.get(item.binding.taskId) === item &&
                    isCanvasTaskBinding(projectId, current, item.binding));
                const bindings = valid.map(({ binding }) => binding);
                const verified = new Set(waiting.filter((_, index) => confirmed[index].status === "fulfilled").map(({ binding }) => binding.taskId));
                const ready = bindings.filter(({ taskId }) => verified.has(taskId));
                const readySlots = new Set(ready.map(({ slotId }) => slotId));
                if (!bindings.length) return;
                setGenerationNodes((nodes) => nodes.map((item) => item.id === nodeId ? {
                    ...item, metadata: { ...item.metadata, tasks: [...(item.metadata?.tasks?.filter((entry) => !bindings.some((binding) => binding.slotId === entry.slotId)) ?? []), ...bindings], status: ready.length ? NODE_STATUS_LOADING : NODE_STATUS_ERROR,
                        images: item.metadata?.images?.map((slot) => readySlots.has(slot.id) ? { ...slot, status: NODE_STATUS_LOADING } :
                            bindings.some(({ slotId }) => slotId === slot.id) ? { ...slot, status: NODE_STATUS_ERROR, errorDetails: "提交结果未确认，请查询原任务。" } : slot),
                        texts: item.metadata?.texts?.map((slot) => readySlots.has(slot.id) ? { ...slot, status: NODE_STATUS_LOADING } :
                            bindings.some(({ slotId }) => slotId === slot.id) ? { ...slot, status: NODE_STATUS_ERROR, errorDetails: "提交结果未确认，请查询原任务。" } : slot),
                        errorDetails: ready.length === bindings.length ? undefined : "提交结果未确认，请查询原任务。" },
                } : item), controller.signal);
                check();
                const retained = ready.filter(({ taskId }) => generation.local.has(taskId));
                if (!retained.length) return;
                const restored = task.restore({ ...current, metadata: { ...current.metadata, tasks: retained } }, controller);
                stopWatching();
                await restored;
                check();
                if (retained.length !== bindings.length) setGenerationNodes((nodes) => nodes.map((item) => {
                    if (item.id !== nodeId || !item.metadata?.tasks?.length || item.metadata.tasks.some((binding) => ready.some((entry) => entry.taskId === binding.taskId))) return item;
                    const hasResult = !!item.metadata.storageKey || [...(item.metadata.images ?? []), ...(item.metadata.texts ?? [])].some((slot) => slot.status === "success");
                    return { ...item, metadata: { ...item.metadata, status: hasResult ? "success" : "error", errorDetails: "部分提交结果未确认，请查询原任务。" } };
                }), controller.signal);
            } finally { stopWatching(); }
        };
        void run().catch((error) => {
            if (!controller.signal.aborted && !session.signal.aborted && !isGenerationCanceled(error)) {
                toast.error(generationErrorMessage(error), workbenchMessageOptions.error);
            }
        }).finally(() => {
            if (finishGenerationRequest(nodeId, controller)) setRunningNodeId((current) => current === nodeId ? null : current);
        });
        // 同一画布持续使用同一批任务引用。
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }), [session]);


    useEffect(() => {
        for (const node of nodesRef.current) recoverStoredNode(node);
        // 配置和普通编辑更新不会自行恢复或新建任务。
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [session]);


    const handleGenerateNode = useCallback(
        async (nodeId: string, mode: CanvasNodeGenerationMode, prompt: string, commandContext: CommandContext) => {
            const commitCanvas = (ops: CanvasDocumentOp[], owner: AbortSignal, targetId: string) => commitHostTransaction(commandContext.canvas!, ops, { generation: { owner, nodeId: targetId } });
            const sourceNode = nodesRef.current.find((node) => node.id === nodeId);
            if (!sourceNode) throw new PluginError("PLUGIN_NOT_FOUND");
            const previousRequest = generationRequestsRef.current.get(nodeId);
            if (mode === "image" && imageResultUncertain(sourceNode.metadata, undefined, Boolean(previousRequest && !previousRequest.controller.signal.aborted)) && !window.confirm("上次图片结果未确认，请先在主站核对原任务。是否重新提交？")) return;
            if (mode === "video" && sourceNode.metadata?.webVideoSubmissionUncertain &&
                !window.confirm("上次视频提交结果未确认。请先在主站核对原任务，是否确认重新提交？")) return;
            const definition = getNodeDefinition(sourceNode.type);
            if ((definition?.useBuiltinPanel && definition.useBuiltinPanel.mode !== mode) || sourceNode.type === CanvasNodeType.Group) throw new PluginError("PLUGIN_OPERATION_FAILED");
            const generationConfig = buildGenerationConfig(effectiveConfig, sourceNode, mode);
            if (mode === "image" && !definition?.useBuiltinPanel?.writeBackToSelf) getGenerationCount(generationConfig.count);
            if (mode === "text") getGenerationCount(String(sourceNode.metadata?.textCount ?? 1));
            if (!isAiConfigReady(generationConfig, generationConfig.model)) {
                openConfigDialog(true, "builtin:channels", generationConfig.model);
                throw new ModelExecutionError("MODEL_CONFIG_MISSING");
            }

            // useBuiltinPanel.writeBackToSelf reuses built-in generation while writing the result back to the plugin node.
            // Image mode currently supports display-only nodes such as panoramas, with a useBuiltinPanel.promptPrefix.
            const builtinPanel = definition?.useBuiltinPanel;
            if (builtinPanel?.writeBackToSelf && builtinPanel.mode === "image") {
                const panel = capturePanel(nodeId);
                const scene = prompt;
                if (!scene) throw new PluginError("PLUGIN_OPERATION_FAILED");
                const fullPrompt = (builtinPanel.promptPrefix || "") + scene;
                const fixedRatio = builtinPanel.imageAspectRatio;
                const imageConfig = fixedRatio ? { ...generationConfig, ...fixedImageSize(generationConfig.size, generationConfig.imageSizeIntent, fixedRatio) } : generationConfig;
                const context = buildNodeGenerationContext(nodeId, nodesRef.current, connectionsRef.current, fullPrompt, commandContext.scope);
                setRunningNodeId(nodeId);
                const controller = startGenerationRequest(nodeId, nodeId, nodeId, new AbortController(), AbortSignal.any([commandContext.signal, context.signal]));
                generationRequestsRef.current.get(nodeId)!.mediaTarget = { type: sourceNode.type, revision: session.getSnapshot().revision };
                let accepted = false;
                try {
                    commitCanvas([{ type: "update_node", id: nodeId, metadata: { mediaKind: "image", prompt: scene, status: NODE_STATUS_LOADING, errorDetails: undefined,
                        webImageTasks: undefined, imageSubmissionId: undefined, imageResultUncertain: undefined } }], controller.signal, nodeId);
                    const refs = context.referenceImages;
                    const asynchronous = await generateWebImage(sourceNode, nodeId, undefined, { ...imageConfig, count: "1" }, context.prompt, refs, controller.signal, () => { accepted = true; });
                    if (asynchronous !== undefined) {
                        if (asynchronous && panel && getNodeDefinition(sourceNode.type) === definition) panel.close();
                        return;
                    }
                    const options = task.options(nodeId, nodeId, controller.signal);
                    const image = refs.length
                        ? await requestEdit({ ...imageConfig, count: "1" }, context.prompt, refs, options).then((items) => items[0])
                        : await requestGeneration({ ...imageConfig, count: "1" }, context.prompt, options).then((items) => items[0]);
                    const applied = await applyImageResult({ nodeId, signal: controller.signal, taskId: options.taskId }, image.dataUrl, (prev, uploaded) => {
                        if (getNodeDefinition(sourceNode.type) !== definition) throw new PluginError("PLUGIN_INACTIVE");
                        return prev.map((node) => node.id === nodeId && node.type === sourceNode.type ? { ...node, metadata: { ...node.metadata, ...imageMetadata(uploaded), prompt: scene, model: generationConfig.model, status: NODE_STATUS_SUCCESS, errorDetails: undefined } } : node);
                    }, () => { accepted = true; });
                    if (!applied) throw new PluginError("PLUGIN_INACTIVE");
                    if (panel && getNodeDefinition(sourceNode.type) === definition) panel.close();
                } catch (error) {
                    if (!accepted && !controller.signal.aborted && !isGenerationCanceled(error) && getNodeDefinition(sourceNode.type) === definition) {
                        const errorDetails = generationErrorMessage(error);
                        setGenerationNodes((prev) => prev.map((node) => (node.id === nodeId ? { ...node, metadata: { ...node.metadata, status: NODE_STATUS_ERROR, errorDetails, ...(error instanceof ModelExecutionError && error.code === "MODEL_RESULT_UNCERTAIN" && { imageResultUncertain: true }) } } : node)), controller.signal);
                    }
                    throw error;
                } finally {
                    if (finishGenerationRequest(nodeId, controller)) setRunningNodeId((current) => current === nodeId ? null : current);
                }
                return;
            }

            const sourceTextContent = sourceNode.type === CanvasNodeType.Text ? sourceNode.metadata?.content || "" : "";
            const editingTextNode = mode === "text" && Boolean(sourceTextContent);
            const sourceResource = readNodeResource(sourceNode, "execute", commandContext.scope);
            const generationContext = buildNodeGenerationContext(nodeId, nodesRef.current, connectionsRef.current, editingTextNode ? `请根据要求修改以下文本。\n\n原文：\n${sourceTextContent}\n\n修改要求：\n${prompt}` : prompt, commandContext.scope, "execute", mode === "video" ? sourceNode.metadata?.videoReferenceRoles : undefined);
            const webVideoSubmissionId = mode === "video" && !models.tasks ? crypto.randomUUID() : undefined;
            const target = sourceNode.type === mode ? sourceNode : createCanvasNode(mode, {
                x: sourceNode.position.x + sourceNode.width + 96 + getNodeSpec(mode).width / 2,
                y: sourceNode.position.y + sourceNode.height / 2,
            });
            const rootId = target.id;
            const effectivePrompt = generationContext.prompt;
            setRunningNodeId(nodeId);
            const controller = startGenerationRequest(nodeId, nodeId, nodeId, new AbortController(), AbortSignal.any([commandContext.signal, generationContext.signal, ...(sourceResource ? [sourceResource.signal] : [])]));
            let began = false;
            const begin = (metadata: CanvasNodeMetadata, slotIds: string[] = []) => {
                began = true;
                startGenerationRequest(rootId, nodeId, nodeId, controller, undefined, mode);
                const slots = new Map(slotIds.map((id) => [id, new AbortController()]));
                generationRequestsRef.current.get(rootId)!.batchSlots = slots;
                const changes = { status: NODE_STATUS_LOADING, errorDetails: undefined, tasks: undefined, prompt: effectivePrompt, composerContent: prompt, ...metadata };
                if (rootId === nodeId) {
                    commitCanvas([{ type: "update_node", id: nodeId, metadata: changes }], controller.signal, rootId);
                } else {
                    commitCanvas([
                        { type: "add_node", node: { ...target, metadata: { ...target.metadata, ...changes } } },
                        { type: "connect_nodes", connection: { id: nanoid(), fromNodeId: nodeId, toNodeId: rootId } },
                    ], controller.signal, rootId);
                }
                controller.signal.throwIfAborted();
                return slots;
            };
            let resultAccepted = false;
            try {
                if (!effectivePrompt && (mode === "audio" || mode === "text" && !generationContext.referenceImages.length)) throw new PluginError("PLUGIN_OPERATION_FAILED");
                if (mode === "image") {
                    const count = getGenerationCount(generationConfig.count);
                    const sourceReference = sourceResource?.kind === "image" && (sourceResource.storageKey || sourceResource.url)
                        ? [{ id: sourceNode.id, name: `${sourceNode.title || sourceNode.id}.png`, type: sourceNode.metadata?.mimeType || "image/png", dataUrl: sourceResource.url, storageKey: sourceResource.storageKey }] : [];
                    const referenceImages = [...new Map([...sourceReference, ...generationContext.referenceImages].map((image) => [image.id, image])).values()];
                    const generationType = referenceImages.length ? ("edit" as const) : ("generation" as const);
                    const generationMetadata = buildImageGenerationMetadata(generationType, generationConfig, count, referenceImages);
                    const imageConfig = NODE_DEFAULT_SIZE[CanvasNodeType.Image];
                    const imageIds = Array.from({ length: count }, () => nanoid());
                    const slots = begin({
                        ...generationMetadata,
                        images: imageIds.map((id) => ({ id, status: NODE_STATUS_LOADING, content: "", naturalWidth: 0, naturalHeight: 0, bytes: 0, mimeType: "" })),
                        primaryImageId: undefined, webImageTasks: undefined, imageSubmissionId: undefined, imageResultUncertain: undefined,
                    }, imageIds);
                    setDialogNodeId(nodeId);

                    let hasFailure = false;
                    let firstError = "";
                    const completed = await Promise.allSettled(
                        imageIds.map(async (imageId) => {
                            const slot = slots.get(imageId)!;
                            const options = task.options(rootId, nodeId, controller.signal, imageId, slot);
                            const signal = options.signal!;
                            let accepted = false;
                            try {
                                signal.throwIfAborted();
                                const asynchronous = await generateWebImage(target, nodeId, imageId, { ...generationConfig, count: "1" }, effectivePrompt, referenceImages, signal, () => { accepted = true; resultAccepted = true; });
                                if (asynchronous !== undefined) return asynchronous;
                                const image = referenceImages.length
                                    ? await requestEdit({ ...generationConfig, count: "1" }, effectivePrompt, referenceImages, options).then((items) => items[0])
                                    : await requestGeneration({ ...generationConfig, count: "1" }, effectivePrompt, options).then((items) => items[0]);
                                const applied = await applyImageResult({ nodeId: rootId, signal, taskId: options.taskId }, image.dataUrl, (prev, uploaded) => {
                                    const imageSize = fitNodeSize(uploaded.width, uploaded.height, imageConfig.width, imageConfig.height);
                                    const item: CanvasNodeImage = { id: imageId, status: NODE_STATUS_SUCCESS, content: uploaded.url ?? "", storageKey: uploaded.storageKey, naturalWidth: uploaded.width, naturalHeight: uploaded.height, bytes: uploaded.bytes, mimeType: uploaded.mimeType };
                                    return prev.map((node) => {
                                        if (node.id !== rootId || !node.metadata?.images?.some((image) => image.id === imageId)) return node;
                                        const images = node.metadata?.images?.map((image) => (image.id === imageId ? item : image)) || [];
                                        if (node.metadata?.primaryImageId) return { ...node, metadata: { ...node.metadata, images } };
                                        const center = { x: node.position.x + node.width / 2, y: node.position.y + node.height / 2 };
                                        return {
                                            ...node,
                                            position: { x: center.x - imageSize.width / 2, y: center.y - imageSize.height / 2 },
                                            ...imageSize,
                                            metadata: {
                                                ...node.metadata,
                                                content: item.content,
                                                storageKey: item.storageKey,
                                                naturalWidth: item.naturalWidth,
                                                naturalHeight: item.naturalHeight,
                                                bytes: item.bytes,
                                                mimeType: item.mimeType,
                                                images,
                                                primaryImageId: imageId,
                                            },
                                        };
                                    });
                                }, () => { accepted = true; resultAccepted = true; });
                                if (!applied) throw new PluginError("PLUGIN_INACTIVE");
                                signal.throwIfAborted();
                                return true;
                            } catch (error) {
                                if (accepted) throw error;
                                if (signal.aborted || isGenerationCanceled(error)) return false;
                                const errorDetails = generationErrorMessage(error);
                                if (!firstError) firstError = errorDetails;
                                hasFailure = true;
                                setGenerationNodes((prev) => prev.map((node) => (node.id === rootId ? { ...node, metadata: { ...node.metadata, images: node.metadata?.images?.map((image) => (image.id === imageId ? { ...image, status: NODE_STATUS_ERROR, errorDetails, ...(error instanceof ModelExecutionError && error.code === "MODEL_RESULT_UNCERTAIN" && { imageResultUncertain: true }) } : image)) } } : node)), controller.signal);
                            } finally { task.finish(rootId, signal); }
                            return false;
                        }),
                    );
                    controller.signal.throwIfAborted();
                    if ([...slots.values()].every((slot) => slot.signal.aborted)) return;
                    const failedReceipt = completed.find((result) => result.status === "rejected");
                    if (!resultAccepted && !hasFailure) throw failedReceipt?.reason ?? new PluginError("PLUGIN_INACTIVE");
                    setGenerationNodes((prev) =>
                        prev.map((node) =>
                            node.id === rootId
                                ? { ...node, metadata: { ...node.metadata, status: resultAccepted ? NODE_STATUS_SUCCESS : NODE_STATUS_ERROR, errorDetails: resultAccepted ? undefined : firstError || "全部图片生成失败" } }
                                : node,
                        ), controller.signal,
                    );
                    if (failedReceipt) throw failedReceipt.reason;
                    if (hasFailure) toast.error(resultAccepted ? "部分图片生成失败" : firstError || "生成失败", workbenchMessageOptions.error);
                    if (!resultAccepted) throw new PluginError("PLUGIN_OPERATION_FAILED");
                    return;
                }

                if (mode === "video") {
                    const explicit = generationContext.explicitVideoRoles;
                    const muteSetting = sourceNode.metadata?.videoMuteVoice;
                    const muteVoice = typeof muteSetting === "boolean" ? muteSetting : undefined;
                    const media = { videos: generationContext.referenceVideos, audios: generationContext.referenceAudios,
                        firstFrame: generationContext.firstFrame, lastFrame: generationContext.lastFrame, previousVideo: generationContext.previousVideo, muteVoice };
                    const preference = videoReferencePreference(generationConfig, generationConfig.model, generationContext.imageCount, explicit ? "reference" : undefined);
                    let prepared: PreparedVideoGeneration | undefined;
                    if (preference.candidate || explicit || muteSetting !== undefined) {
                        generationConfig.videoMode = preference.mode;
                        prepared = await prepareVideoGeneration(generationConfig, effectivePrompt, generationContext.referenceImages, {
                            ...media, signal: controller.signal, protectVideoMode: preference.candidate, strictVideoMode: preference.protect,
                        });
                        if (prepared.protect) prepared.assertCurrent();
                        const currentNode = nodesRef.current.find((node) => node.id === nodeId);
                        const currentConfig = buildGenerationConfig({ ...useConfigStore.getState().config, channelMode: "local" }, currentNode, "video");
                        const currentPreference = videoReferencePreference(currentConfig, currentConfig.model, generationContext.imageCount, currentNode?.metadata?.videoReferenceRoles ? "reference" : undefined);
                        const currentContext = buildNodeGenerationContext(nodeId, nodesRef.current, connectionsRef.current, prompt, commandContext.scope, "execute", currentNode?.metadata?.videoReferenceRoles);
                        if (currentNode?.type !== sourceNode.type || currentNode.metadata !== sourceNode.metadata || currentConfig.model !== generationConfig.model ||
                            currentPreference.mode !== preference.mode || currentPreference.protect !== preference.protect ||
                            currentContext.prompt !== generationContext.prompt || JSON.stringify(generationReferences(currentContext)) !== JSON.stringify(generationReferences(generationContext))) {
                            throw new ModelExecutionError("SCRIPT_REFERENCE_UPLOAD_FAILED", "节点设置已改变，本次未提交。请按当前设置重新生成。");
                        }
                        generationConfig.videoMode = prepared.actualMode;
                    }
                    const metadata: CanvasNodeMetadata = {
                        webVideoSubmissionId, webVideoSubmissionUncertain: undefined,
                        webVideoUpload: rootId === sourceNode.id && !sourceNode.metadata?.webVideoUpload?.submitting ? sourceNode.metadata?.webVideoUpload : undefined,
                        webVideoTask: undefined, model: generationConfig.model, size: generationConfig.size,
                        seconds: generationConfig.videoSeconds, vquality: generationConfig.vquality, generateAudio: generationConfig.videoGenerateAudio,
                        watermark: generationConfig.videoWatermark, videoMode: generationConfig.videoMode, references: generationReferences(generationContext),
                        videoRequest: explicit || muteSetting !== undefined ? { prompt: effectivePrompt, mode: prepared?.actualMode ?? "reference", ...(muteVoice === undefined ? {} : { muteVoice }) } : undefined,
                    };
                    begin(metadata);
                    await completeVideoNodeTask(rootId, webVideoSubmissionId, generationConfig, effectivePrompt, generationContext.referenceImages, controller.signal, () => { resultAccepted = true; }, metadata, media, prepared, preference.candidate);
                    return;
                }
                if (mode === "audio") {
                    begin(buildAudioGenerationMetadata(generationConfig));
                    await completeAudioNodeTask(rootId, nodeId, generationConfig, effectivePrompt, controller.signal, () => { resultAccepted = true; });
                    return;
                }

                const textCount = getGenerationCount(String(sourceNode.metadata?.textCount ?? 1));
                const textIds = Array.from({ length: textCount }, () => nanoid());
                const slots = begin({
                    model: generationConfig.model, reasoningEffort: generationConfig.reasoningEffort, textCount,
                    texts: textIds.map((id) => ({ id, status: NODE_STATUS_LOADING, content: "" })), primaryTextId: textIds[0],
                }, textIds);
                setDialogNodeId(nodeId);
                const results = await Promise.all(
                    textIds.map(async (textId): Promise<CanvasNodeText | null> => {
                        let streamed = "";
                        const options = task.options(rootId, nodeId, controller.signal, textId, slots.get(textId));
                        const signal = options.signal!;
                        try {
                            signal.throwIfAborted();
                            const answer = await requestImageQuestion(
                                generationConfig,
                                buildNodeResponseMessages({ ...generationContext, prompt: effectivePrompt }),
                                (text) => {
                                    if (signal.aborted || options.taskId && !task.canApply(options.taskId, rootId, signal)) return;
                                    streamed = text;
                                    setGenerationNodes((prev) =>
                                        prev.map((node) =>
                                            node.id === rootId
                                                ? {
                                                      ...node,
                                                      metadata: {
                                                          ...node.metadata,
                                                          ...(node.metadata?.primaryTextId === textId ? { content: text } : {}),
                                                          texts: node.metadata?.texts?.map((item) => (item.id === textId ? { ...item, content: text } : item)),
                                                      },
                                                  }
                                                : node,
                                        ), controller.signal,
                                    );
                                },
                                options,
                            );
                            const content = answer || streamed;
                            const applied = applyResult(rootId, "text", signal, (prev) =>
                                prev.map((node) =>
                                    node.id === rootId && node.metadata?.texts?.some((item) => item.id === textId)
                                        ? {
                                              ...node,
                                              metadata: {
                                                  ...node.metadata,
                                                  ...(node.metadata?.primaryTextId === textId ? { content } : {}),
                                                  texts: node.metadata?.texts?.map((item) => (item.id === textId ? { ...item, content, status: NODE_STATUS_SUCCESS } : item)),
                                              },
                                          }
                                        : node,
                                ),
                                options.taskId,
                            );
                            if (!applied) return null;
                            return { id: textId, status: NODE_STATUS_SUCCESS, content } satisfies CanvasNodeText;
                        } catch (error) {
                            if (signal.aborted || isGenerationCanceled(error)) return null;
                            const errorDetails = generationErrorMessage(error);
                            setGenerationNodes((prev) => prev.map((node) => (node.id === rootId ? { ...node, metadata: { ...node.metadata, texts: node.metadata?.texts?.map((item) => (item.id === textId ? { ...item, status: NODE_STATUS_ERROR, errorDetails } : item)) } } : node)), controller.signal);
                            return { id: textId, status: NODE_STATUS_ERROR, content: "", errorDetails } satisfies CanvasNodeText;
                        } finally { task.finish(rootId, signal); }
                    }),
                );
                controller.signal.throwIfAborted();
                const settledTexts = results.filter((item): item is CanvasNodeText => !!item && !slots.get(item.id)?.signal.aborted);
                if (!settledTexts.length) return;
                const completedTexts = settledTexts.filter((item) => item.status === NODE_STATUS_SUCCESS);
                const failedTexts = settledTexts.filter((item) => item.status === NODE_STATUS_ERROR);
                const firstText = completedTexts[0];
                if (completedTexts.length <= 1) setExpandedBatchNodeIds((current) => new Set([...current].filter((id) => id !== rootId)));
                if (failedTexts.length) toast.error(firstText ? "部分文本生成失败" : failedTexts[0]?.errorDetails || "生成失败", workbenchMessageOptions.error);
                setGenerationNodes((prev) =>
                    prev.map((node) => {
                        if (node.id === rootId) {
                            const texts = node.metadata?.texts;
                            const primaryText = texts?.find((text) => text.id === node.metadata?.primaryTextId && text.status === NODE_STATUS_SUCCESS) ??
                                texts?.find((text) => text.status === NODE_STATUS_SUCCESS);
                            return {
                                ...node,
                                metadata: {
                                    ...node.metadata,
                                    content: primaryText?.content || "",
                                    texts: node.metadata?.texts,
                                    primaryTextId: primaryText?.id,
                                    status: primaryText ? NODE_STATUS_SUCCESS : NODE_STATUS_ERROR,
                                    errorDetails: primaryText ? undefined : "生成失败",
                                },
                            };
                        }
                        return node;
                    }), controller.signal,
                );
                if (!firstText) throw new PluginError("PLUGIN_OPERATION_FAILED");
            } catch (error) {
                if (mode === "video" && !began) throw error;
                if (webVideoSubmissionId) {
                    releaseWebSubmission(rootId, webVideoSubmissionId, error);
                    throw error;
                }
                if (resultAccepted || controller.signal.aborted || isGenerationCanceled(error)) throw error;
                const errorDetails = generationErrorMessage(error);
                setGenerationNodes((prev) => prev.map((node) => node.id === rootId ? { ...node, metadata: { ...node.metadata, status: NODE_STATUS_ERROR, errorDetails } } : node), controller.signal);
                throw error;
            } finally {
                if (rootId !== nodeId) finishGenerationRequest(rootId, controller);
                if (finishGenerationRequest(nodeId, controller)) setRunningNodeId((current) => current === nodeId ? null : current);
            }
        },
        [applyImageResult, capturePanel, completeAudioNodeTask, completeVideoNodeTask, effectiveConfig, finishGenerationRequest, generateWebImage, isAiConfigReady, openConfigDialog, startGenerationRequest],
    );

    const handleRetryNode = useCallback(
        async (node: CanvasNodeData, commandContext: CommandContext, imageId?: string) => {
            const imageBindings = [...new Map([...pendingWebImageTasks(session, node.id), ...(node.metadata?.webImageTasks ?? [])].map((binding) => [binding.slotId, binding])).values()]
                .filter((binding) => (imageId === undefined || binding.slotId === imageId) && isWebImageTaskOwner(projectId, node, binding));
            if (imageBindings.length) {
                await pollWebImages(node, imageBindings, "manual", commandContext.signal);
                return;
            }
            const retryTarget = resolveNodeRetryTarget(projectId, node, imageId, Boolean(models.tasks));
            if (retryTarget.kind === "generate" && imageResultUncertain(node.metadata, imageId)) {
                if (getNodeDefinition(node.type)?.useBuiltinPanel?.writeBackToSelf) {
                    await handleGenerateNode(node.id, "image", node.metadata?.composerContent ?? node.metadata?.prompt ?? "", commandContext);
                    return;
                }
                if (!window.confirm("上次图片结果未确认，请先在主站核对原任务。是否重新提交？")) return;
            }
            if (retryTarget.kind === "generate" && node.metadata?.webVideoSubmissionUncertain &&
                !window.confirm("上次视频提交结果未确认。请先在主站核对原任务，是否确认重新提交？")) return;
            if (retryTarget.kind === "tasks") {
                if (generationRequestsRef.current.has(node.id)) throw new PluginError("PLUGIN_INACTIVE");
                if (retryTarget.bindings.some(({ sourceId }) => !nodesRef.current.some((item) => item.id === sourceId))) {
                    throw new ModelExecutionError("MODEL_TASK_CONFLICT", "生成来源节点已移除，恢复后可查询原任务。");
                }
                const controller = startLocalObservation(node.id, retryTarget.bindings[0].sourceId, commandContext.signal);
                try {
                    const restored = await task.restore({ ...node, metadata: { ...node.metadata, tasks: retryTarget.bindings } }, controller, true);
                    controller.signal.throwIfAborted();
                    if (!restored) throw new PluginError("PLUGIN_OPERATION_FAILED");
                } finally { finishGenerationRequest(node.id, controller); }
                return;
            }
            if (retryTarget.kind === "video") {
                if (!nodesRef.current.some((item) => item.id === node.metadata?.webVideoTask?.sourceId)) {
                    throw new ModelExecutionError("MODEL_TASK_CONFLICT", "生成来源节点已移除，恢复后可查询原任务。");
                }
                await pollVideoNodeTask(node, false, commandContext.signal);
                return;
            }
            if (node.type === CanvasNodeType.Video && node.metadata?.references === undefined && !node.metadata?.webVideoSubmissionUncertain) {
                await handleGenerateNode(node.id, "video", node.metadata?.composerContent ?? node.metadata?.prompt ?? "", commandContext);
                return;
            }
            if (node.type === CanvasNodeType.Text) getGenerationCount(String(node.metadata?.textCount ?? 1));
            if (node.type === CanvasNodeType.Text && !imageId && (node.metadata?.textCount ?? 1) > 1) {
                await handleGenerateNode(node.id, "text", node.metadata?.composerContent ?? node.metadata?.prompt ?? "", commandContext);
                return;
            }
            const savedImageMetadata = node.type === CanvasNodeType.Image ? node.metadata : undefined;
            const targetSlot = imageId ?? savedImageMetadata?.images?.find(({ id }) => id === savedImageMetadata?.primaryImageId)?.id ?? savedImageMetadata?.images?.[0]?.id;
            const hasSavedImageMetadata = Boolean(savedImageMetadata?.generationType);
            const savedVideoRequest = node.type === CanvasNodeType.Video ? node.metadata?.videoRequest : undefined;
            const generationConfig =
                hasSavedImageMetadata && savedImageMetadata
                    ? {
                          ...effectiveConfig,
                          model: savedImageMetadata.model || effectiveConfig.imageModel || effectiveConfig.model,
                          quality: savedImageMetadata.quality || effectiveConfig.quality,
                          size: savedImageMetadata.size || effectiveConfig.size,
                          imageSizeIntent: savedImageMetadata.imageSizeIntent,
                          background: savedImageMetadata.background ?? effectiveConfig.background,
                          count: "1",
                      }
                    : { ...buildGenerationConfig(effectiveConfig, node, node.type === CanvasNodeType.Text ? "text" : node.type === CanvasNodeType.Video ? "video" : node.type === CanvasNodeType.Audio ? "audio" : "image"), count: "1" };
            if (!isAiConfigReady(generationConfig, generationConfig.model)) {
                openConfigDialog(true, "builtin:channels", generationConfig.model);
                throw new ModelExecutionError("MODEL_CONFIG_MISSING");
            }
            if (savedVideoRequest) generationConfig.videoMode = savedVideoRequest.mode;

            const context = hasSavedImageMetadata || savedVideoRequest ? null : buildNodeGenerationContext(node.id, nodesRef.current, connectionsRef.current, node.metadata?.composerContent ?? node.metadata?.prompt ?? "", commandContext.scope);
            const prompt = savedVideoRequest?.prompt ?? (savedImageMetadata?.prompt || context?.prompt || "");
            if (!prompt && !savedVideoRequest) {
                toast.warning("找不到提示词，无法重试", workbenchMessageOptions.warning);
                throw new PluginError("PLUGIN_OPERATION_FAILED");
            }
            const generationType = savedImageMetadata?.generationType;
            const useReferenceImages = generationType ? generationType === "edit" : Boolean(context?.referenceImages.length);
            let origin = node;
            let sourceResource = useReferenceImages && !hasSavedImageMetadata ? readNodeResource(node, "execute", commandContext.scope) : null;
            if (generationType === "edit" && targetSlot === undefined) {
                const reference = savedImageMetadata?.references?.[0];
                // 编辑引用只保存资源地址；从已有入边找首张原图，不能降级成子节点自身或遮罩。
                for (const edge of connectionsRef.current) {
                    if (edge.toNodeId !== node.id || reference?.kind !== "image") continue;
                    const candidate = nodesRef.current.find((item) => item.id === edge.fromNodeId);
                    const resource = candidate && readImageEditSource(candidate, "render", commandContext.scope);
                    if (!candidate || !resource || resource.signal.aborted ||
                        !("storageKey" in reference ? resource.storageKey === reference.storageKey : resource.url === reference.url)) continue;
                    origin = candidate;
                    sourceResource = resource;
                    break;
                }
                if (origin.id === node.id) throw new ModelExecutionError("MODEL_TASK_CONFLICT", "生成来源节点已移除，恢复后可查询原任务。");
            }
            setRunningNodeId(node.id);
            const webVideoSubmissionId = node.type === CanvasNodeType.Video && !models.tasks ? crypto.randomUUID() : undefined;
            const controller = startGenerationRequest(node.id, origin.id, node.id, new AbortController(), AbortSignal.any([commandContext.signal, ...(context ? [context.signal] : []), ...(sourceResource ? [sourceResource.signal] : [])]));
            generationRequestsRef.current.get(node.id)!.mediaTarget = { revision: session.getSnapshot().revision, type: node.type, originType: origin.type, slotId: targetSlot };

            let resultAccepted = false;
            try {
                commitHostTransaction(commandContext.canvas!, [{ type: "update_node", id: node.id, metadata: {
                    status: NODE_STATUS_LOADING, errorDetails: undefined, webVideoSubmissionUncertain: undefined, webVideoSubmissionId,
                    ...(!targetSlot && { imageSubmissionId: undefined, imageResultUncertain: undefined }),
                    images: node.metadata?.images?.map((image) => image.id === targetSlot ? { ...image, status: NODE_STATUS_LOADING, errorDetails: undefined, imageSubmissionId: undefined, imageResultUncertain: undefined } : image),
                    texts: node.metadata?.texts?.map((text) => text.id === imageId ? { ...text, status: NODE_STATUS_LOADING, errorDetails: undefined } : text),
                } }], { generation: { owner: controller.signal, nodeId: node.id, slotId: targetSlot } });
                const saved = node.metadata?.references && (hasSavedImageMetadata || node.type === CanvasNodeType.Video) ? resolveMetadataReferences(node.metadata.references) : undefined;
                const retryImages = saved?.images ?? (useReferenceImages ? (context?.referenceImages.length ? context.referenceImages : sourceNodeReferenceImages(node, commandContext.scope)) : []);
                if (hasSavedImageMetadata && useReferenceImages && !saved?.images.length) throw new Error("参考图片已丢失，无法继续重试");
                controller.signal.throwIfAborted();
                if (node.type === CanvasNodeType.Text) {
                    if (!context) throw new PluginError("PLUGIN_OPERATION_FAILED");
                    const options = task.options(node.id, node.id, controller.signal, imageId);
                    const update = (nodes: CanvasNodeData[], text: string, status: "loading" | "success") => nodes.map((item) => {
                        if (item.id !== node.id || item.type !== CanvasNodeType.Text) return item;
                        const metadata = item.metadata;
                        if (imageId && !metadata?.texts?.some((slot) => slot.id === imageId)) return item;
                        return { ...item, metadata: { ...metadata, prompt, status,
                            ...(!imageId || !metadata?.primaryTextId || metadata.primaryTextId === imageId ? { content: text, primaryTextId: imageId } : {}),
                            ...(imageId && { texts: metadata?.texts?.map((slot) => slot.id === imageId ? { ...slot, content: text, status, errorDetails: undefined } : slot) }),
                        } };
                    });
                    let streamed = "";
                    const answer = await requestImageQuestion(
                        generationConfig,
                        buildNodeResponseMessages({ ...context, prompt }),
                        (text) => {
                            if (controller.signal.aborted || options.taskId && !task.canApply(options.taskId, node.id, controller.signal)) return;
                            streamed = text;
                            setGenerationNodes((prev) => update(prev, text, NODE_STATUS_LOADING), controller.signal);
                        },
                        options,
                    );
                    resultAccepted = applyResult(node.id, "text", controller.signal, (prev) => update(prev, answer || streamed, NODE_STATUS_SUCCESS), options.taskId);
                    return;
                }
                if (node.type === CanvasNodeType.Video) {
                    const media = { videos: saved?.videos ?? context?.referenceVideos ?? [], audios: saved?.audios ?? context?.referenceAudios ?? [],
                        firstFrame: saved?.firstFrame, lastFrame: saved?.lastFrame, previousVideo: saved?.previousVideo, muteVoice: savedVideoRequest?.muteVoice };
                    const protect = Boolean(savedVideoRequest && videoReferencePreference(generationConfig, generationConfig.model, retryImages.length, savedVideoRequest.mode).candidate);
                    await completeVideoNodeTask(node.id, webVideoSubmissionId, generationConfig, prompt, retryImages, controller.signal, () => { resultAccepted = true; }, {
                        size: generationConfig.size,
                        seconds: generationConfig.videoSeconds,
                        vquality: generationConfig.vquality,
                        generateAudio: generationConfig.videoGenerateAudio,
                        watermark: generationConfig.videoWatermark,
                        videoMode: generationConfig.videoMode,
                    }, media, undefined, protect);
                    return;
                }
                if (node.type === CanvasNodeType.Audio) {
                    await completeAudioNodeTask(node.id, node.id, generationConfig, prompt, controller.signal, () => { resultAccepted = true; });
                    return;
                }

                const asynchronous = await generateWebImage(node, origin.id, targetSlot, generationConfig, prompt, retryImages, controller.signal, () => { resultAccepted = true; });
                if (asynchronous !== undefined) return;
                const options = task.options(node.id, origin.id, controller.signal, targetSlot);
                const image = useReferenceImages
                    ? await requestEdit(generationConfig, prompt, retryImages, options).then((items) => items[0])
                    : await requestGeneration(generationConfig, prompt, options).then((items) => items[0]);
                const applied = await applyImageResult({ nodeId: node.id, signal: controller.signal, taskId: options.taskId }, image.dataUrl, (prev, uploadedImage) => {
                    if (options.taskId) assertImageEditTaskSource(prev, { nodeId: node.id, nodeType: node.type, sourceId: origin.id, slotId: targetSlot });
                    const imageConfig = NODE_DEFAULT_SIZE[CanvasNodeType.Image];
                    const retryImage: CanvasNodeImage = {
                        id: targetSlot ?? nanoid(),
                        status: NODE_STATUS_SUCCESS,
                        content: uploadedImage.url ?? "",
                        storageKey: uploadedImage.storageKey,
                        naturalWidth: uploadedImage.width,
                        naturalHeight: uploadedImage.height,
                        bytes: uploadedImage.bytes,
                        mimeType: uploadedImage.mimeType,
                    };
                    const generationMetadata = savedImageMetadata?.generationType
                        ? {
                              generationType: savedImageMetadata.generationType,
                              model: generationConfig.model,
                              size: generationConfig.size,
                              quality: generationConfig.quality,
                              ...(generationConfig.background ? { background: generationConfig.background } : {}),
                              count: savedImageMetadata.count || 1,
                              references: savedImageMetadata.references,
                          }
                        : buildImageGenerationMetadata(useReferenceImages ? "edit" : "generation", generationConfig, 1, retryImages);
                    return prev.map((item) => {
                        if (item.id !== node.id || targetSlot && !item.metadata?.images?.some((image) => image.id === targetSlot)) return item;
                        const makePrimary = !targetSlot || item.metadata?.primaryImageId === targetSlot || !(item.metadata?.storageKey || item.metadata?.content);
                        const edge = targetSlot ? Math.max(item.width, item.height) : 0;
                        const imageSize = targetSlot && item.metadata?.freeResize ? { width: item.width, height: item.height } : targetSlot ? fitNodeSize(uploadedImage.width, uploadedImage.height, edge, edge) : fitNodeSize(uploadedImage.width, uploadedImage.height, imageConfig.width, imageConfig.height);
                        return {
                            ...item,
                            type: CanvasNodeType.Image,
                            ...(makePrimary ? { width: imageSize.width, height: imageSize.height, ...(targetSlot ? { position: { x: item.position.x + item.width / 2 - imageSize.width / 2, y: item.position.y + item.height / 2 - imageSize.height / 2 } } : {}) } : {}),
                            metadata: {
                                ...item.metadata,
                                ...(makePrimary ? imageMetadata(uploadedImage) : { status: NODE_STATUS_SUCCESS }),
                                images: item.metadata?.images?.map((current) => (current.id === retryImage.id ? retryImage : current)),
                                primaryImageId: makePrimary ? retryImage.id : item.metadata?.primaryImageId,
                                prompt,
                                ...generationMetadata,
                            },
                        };
                    });
                }, () => { resultAccepted = true; });
                if (!applied) throw new PluginError("PLUGIN_INACTIVE");
            } catch (error) {
                if (webVideoSubmissionId) {
                    releaseWebSubmission(node.id, webVideoSubmissionId, error);
                    throw error;
                }
                if (resultAccepted || controller.signal.aborted || isGenerationCanceled(error)) throw error;
                const errorDetails = generationErrorMessage(error);
                setGenerationNodes((prev) =>
                    prev.map((item) =>
                        item.id === node.id
                            ? {
                                  ...item,
                                  metadata: {
                                      ...item.metadata,
                                      status: item.metadata?.storageKey || item.metadata?.content ? NODE_STATUS_SUCCESS : NODE_STATUS_ERROR,
                                      errorDetails: item.metadata?.storageKey || item.metadata?.content ? undefined : errorDetails,
                                      ...(!targetSlot && error instanceof ModelExecutionError && error.code === "MODEL_RESULT_UNCERTAIN" && { imageResultUncertain: true }),
                                      images: item.metadata?.images?.map((image) => (image.id === targetSlot ? { ...image, status: NODE_STATUS_ERROR, errorDetails,
                                          ...(error instanceof ModelExecutionError && error.code === "MODEL_RESULT_UNCERTAIN" && { imageResultUncertain: true }),
                                      } : image)),
                                      texts: item.metadata?.texts?.map((text) => text.id === imageId ? { ...text, content: "", status: NODE_STATUS_ERROR, errorDetails } : text),
                                  },
                              }
                            : item,
                    ), controller.signal,
                );
                throw error;
            } finally {
                if (finishGenerationRequest(node.id, controller)) setRunningNodeId((current) => current === node.id ? null : current);
            }
        },
        [applyImageResult, completeAudioNodeTask, completeVideoNodeTask, effectiveConfig, finishGenerationRequest, generateWebImage, handleGenerateNode, isAiConfigReady, openConfigDialog, pollVideoNodeTask, pollWebImages, startGenerationRequest],
    );


    const generateImageFromTextNode = useCallback(
        (node: CanvasNodeData, context: CommandContext) => {
            const prompt = readNodeResource(node, "execute", context.scope)?.text;
            if (!prompt) {
                toast.warning("文本节点为空，无法生图", workbenchMessageOptions.warning);
                throw new PluginError("PLUGIN_OPERATION_FAILED");
            }
            const imageNode = createCanvasNode(CanvasNodeType.Image, {
                x: node.position.x + node.width + 96 + getNodeSpec(CanvasNodeType.Image).width / 2,
                y: node.position.y + node.height / 2,
            });
            const snapshot = commitHostTransaction(context.canvas!, [
                { type: "add_node", node: imageNode },
                { type: "connect_nodes", connection: { id: nanoid(), fromNodeId: node.id, toNodeId: imageNode.id } },
            ], { selection: { nodeIds: [imageNode.id], connectionId: null } });
            setDialogNodeId(imageNode.id);
            return snapshot;
        },
        [setDialogNodeId],
    );

    const saveNodeAsset = useCallback(
        async (node: CanvasNodeData, context: CommandContext) => {
            const resource = readNodeResource(node, "execute", context.scope);
            if (resource?.kind === "text") {
                const content = resource.text;
                if (!content) throw new PluginError("PLUGIN_OPERATION_FAILED");
                addAsset({ kind: "text", title: node.metadata?.prompt?.slice(0, 24) || "画布文本", coverUrl: "", source: "Canvas", data: { content }, metadata: { source: "canvas", nodeId: node.id } });
                toast.success("已加入我的资产", workbenchMessageOptions.success);
                return;
            }
            if (resource?.kind === "video") {
                if (!(resource.storageKey || resource.url)) throw new PluginError("PLUGIN_OPERATION_FAILED");
                addAsset({
                    kind: "video",
                    title: node.metadata?.prompt?.slice(0, 24) || "画布视频",
                    coverUrl: "",
                    source: "Canvas",
                    data: { url: resource.url, storageKey: resource.storageKey, width: node.width, height: node.height, bytes: node.metadata?.bytes || 0, mimeType: node.metadata?.mimeType || "video/mp4" },
                    metadata: { source: "canvas", nodeId: node.id, prompt: node.metadata?.prompt },
                });
                toast.success("已加入我的资产", workbenchMessageOptions.success);
                return;
            }
            if (resource?.kind !== "image" || !(resource.storageKey || resource.url)) throw new PluginError("PLUGIN_OPERATION_FAILED");
            addAsset({
                kind: "image",
                title: node.metadata?.prompt?.slice(0, 24) || "画布图片",
                coverUrl: "",
                source: "Canvas",
                data: {
                    dataUrl: resource.url,
                    storageKey: resource.storageKey,
                    width: node.metadata?.naturalWidth || node.width,
                    height: node.metadata?.naturalHeight || node.height,
                    bytes: node.metadata?.bytes || (resource.url ? getDataUrlByteSize(resource.url) : 0),
                    mimeType: node.metadata?.mimeType || "image/png",
                },
                metadata: { source: "canvas", nodeId: node.id, prompt: node.metadata?.prompt },
            });
            toast.success("已加入我的资产", workbenchMessageOptions.success);
        },
        [addAsset],
    );

    const handlers = useRef({ handleGenerateNode, handleRetryNode, generateImageFromTextNode, saveNodeAsset, stopGenerationByRunningId, pollVideoNodeTask, effectiveConfig });
    useLayoutEffect(() => { handlers.current = { handleGenerateNode, handleRetryNode, generateImageFromTextNode, saveNodeAsset, stopGenerationByRunningId, pollVideoNodeTask, effectiveConfig }; });
    useLayoutEffect(() => {
        const getNode = (nodeId: string, context: CommandContext) => {
            context.signal.throwIfAborted();
            if (session.signal.aborted || context.canvas?.projectId !== session.projectId) throw new PluginError("PLUGIN_PROJECT_CHANGED");
            const node = session.getSnapshot().nodes.find((node) => node.id === nodeId);
            if (!node) throw new PluginError("PLUGIN_NOT_FOUND");
            return node;
        };
        const contributions: PluginCommand<any, any>[] = [
            { command: nodeGenerate, title: "生成节点内容", enabled: ({ nodeId }, context) => getNode(nodeId, context).type !== CanvasNodeType.Group, run: async ({ nodeId, mode, prompt }, context) => {
                getNode(nodeId, context);
                await handlers.current.handleGenerateNode(nodeId, mode, prompt, context);
                return context.canvas!.getSnapshot();
            } },
            { command: nodeRetry, title: "重试节点生成", enabled: ({ nodeId, slotId }, context) => {
                const node = getNode(nodeId, context);
                return node.type !== CanvasNodeType.Group && !generationRequestsRef.current.has(nodeId) &&
                    (slotId === undefined || node.metadata?.images?.some((image) => image.id === slotId) || node.metadata?.texts?.some((text) => text.id === slotId)) === true;
            }, run: async ({ nodeId, slotId }, context) => {
                await handlers.current.handleRetryNode(getNode(nodeId, context), context, slotId);
                return context.canvas!.getSnapshot();
            } },
            { command: nodeStop, title: "停止节点生成", enabled: ({ nodeId }) => [...generationRequestsRef.current.values()].some((request) => !request.controller.signal.aborted && [request.targetNodeId, request.originNodeId, request.runningNodeId].includes(nodeId)), run: async ({ nodeId, confirm }, context) => {
                getNode(nodeId, context);
                if (!confirm) return handlers.current.stopGenerationByRunningId(nodeId);
                const pauseImage = [...generationRequestsRef.current.values()].some((request) => {
                    if (![request.targetNodeId, request.originNodeId, request.runningNodeId].includes(nodeId)) return false;
                    const target = session.getSnapshot().nodes.find((node) => node.id === request.targetNodeId);
                    if (target?.metadata?.webImageTasks?.length || pendingWebImageTasks(session, request.targetNodeId).length) return true;
                    if (!target?.metadata?.tasks?.length || target.type === CanvasNodeType.Video || target.type === CanvasNodeType.Audio || target.type === CanvasNodeType.Text) return false;
                    const config = handlers.current.effectiveConfig;
                    try { return isUseGoodAIImageScript(resolveModelRequestConfig(config, target.metadata.model || config.imageModel)); }
                    catch { return false; }
                });
                await confirmNodeStop((choice) => presentStop({ ...choice, pauseImage }), context.signal, generationRequestsRef.current, nodeId, (original) => handlers.current.stopGenerationByRunningId(nodeId, original));
            } },
            { command: nodeOpenPanel, title: "打开节点面板", run: ({ nodeId }, context) => { getNode(nodeId, context); setDialogNodeId(nodeId); } },
            { command: nodeSetTextContent, title: "编辑文本内容", enabled: ({ nodeId }, context) => getNode(nodeId, context).type === CanvasNodeType.Text, run: ({ nodeId, content }, context) => {
                return setTextNodeContent(getNode(nodeId, context), content, (ops) => commitHostTransaction(context.canvas!, ops), generationRequestsRef.current);
            } },
        ];
        const disposers = contributions.map((value) => builtinPlugin.extensions.contribute(commands, { id: value.command.id, value: {
            ...value, enabled: (input, context) => context.canvas?.projectId === session.projectId && !session.signal.aborted && session.getSnapshot().nodes.some((node) => node.id === input.nodeId) && (value.enabled?.(input, context) ?? true),
        } }));
        disposers.push(bindHostActions(session, {
            ...createImageEditCommands({ session, getConfig: () => handlers.current.effectiveConfig, startGenerationRequest, finishGenerationRequest, task, applyImageResult, generateWebImage, setRunningNodeId }),
            nodeCreateImageFromText: ({ nodeId }, context) => handlers.current.generateImageFromTextNode(getNode(nodeId, context), context),
            nodeSaveAsset: ({ nodeId }, context) => handlers.current.saveNodeAsset(getNode(nodeId, context), context),
            nodeSelectReferences: ({ nodeId }, context) => {
                getNode(nodeId, context);
                context.canvas!.setSelection({ nodeIds: [nodeId], connectionId: null });
                setReferencePickerNodeId(nodeId);
                setDialogNodeId(null);
            },
            nodeTogglePanel: ({ nodeId }, context) => { getNode(nodeId, context); setDialogNodeId((current) => current === nodeId ? null : nodeId); },
        }));
        return () => { for (const dispose of disposers) dispose(); };
    }, [session, setDialogNodeId, setReferencePickerNodeId, presentStop]);

    const isGenerating = useCallback((nodeId: string) => runningNodeId === nodeId || Boolean(generationRequestsRef.current.get(nodeId) && !generationRequestsRef.current.get(nodeId)!.controller.signal.aborted), [runningNodeId]);
    return { stopConfirmation: stopConfirmations[0], runningNodeId, setRunningNodeId, isGenerating, startGenerationRequest, finishGenerationRequest, generationRequestsRef, setGenerationNodes, applyImageResult, task };
}
