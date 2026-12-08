import { z } from "zod";
import { canvasDocumentSchema, canvasNodeSchema } from "@infinite-canvas/shared/canvas/schema/canvas";
import { archiveThreadSchema } from "@infinite-canvas/shared/chat";
import { assetSchema, generationRecordSchemas } from "@infinite-canvas/shared/sync-records";
import { serializeCanvasDocument, serializeStorageData } from "@infinite-canvas/shared/storage-data";
import { archivePreferencesSchema } from "@infinite-canvas/shared/work-archive";
import type { ImageLog, VideoLog } from "@workbench/services/create/logs";

const missingMedia = "旧版保存的媒体文件已找不到";
export type MediaKind = "image" | "video" | "audio";
type MediaInput = { storageKey?: unknown; url?: unknown; dataUrl?: unknown; content?: unknown };
export type LegacyMedia = { storageKey: string } | { url: string };
export type RestoreMedia = (kind: MediaKind, input: MediaInput) => Promise<LegacyMedia | undefined>;

const legacyNodeSchema = canvasNodeSchema.extend({
    metadata: z.record(z.unknown()).optional(),
});
const legacyProjectSchema = canvasDocumentSchema.omit({ schemaVersion: true, nodes: true }).strip().extend({
    nodes: z.array(z.unknown()),
    viewport: z.unknown().optional(),
    backgroundMode: z.unknown().optional(),
    showImageInfo: z.unknown().optional(),
    chatSessions: z.array(z.unknown()).optional(),
    activeChatId: z.string().nullable().optional(),
});
const legacyThreadSchema = z.object({
    id: z.string().min(1), title: z.string(), updatedAt: archiveThreadSchema.shape.updatedAt,
    messages: z.array(z.object({
        id: z.string().min(1), role: z.enum(["user", "assistant", "system", "tool", "error"]), text: z.string(),
        references: z.array(z.object({
            title: z.string(), type: z.string(), dataUrl: z.string().optional(), storageKey: z.string().optional(), text: z.string().optional(),
        })).optional(),
    })),
});
const list = (value: unknown): unknown[] => Array.isArray(value) ? value : [];
const string = (value: unknown, fallback = "") => typeof value === "string" ? value : fallback;
const number = (value: unknown, fallback = 0) => typeof value === "number" && Number.isFinite(value) ? value : fallback;
const object = (value: unknown) => z.record(z.unknown()).parse(value);

function mediaKind(value: string): MediaKind | undefined {
    if (value === "image" || value === "video" || value === "audio") return value;
}

function configuredNodeType(generationMode: unknown) {
    return generationMode === "text" ? "text" : mediaKind(string(generationMode)) ?? "image";
}

export function legacyReferenceKind(key: string, mime?: string) {
    const separator = key.indexOf(":");
    const prefix = separator > 0 ? mediaKind(key.slice(0, separator)) : undefined;
    return prefix ?? mediaKind(mime?.split("/", 1)[0].trim().toLowerCase() ?? "");
}

async function restoreNode(value: unknown, restore: RestoreMedia, referenceKind: (ref: string) => Promise<MediaKind | undefined>) {
    const node = legacyNodeSchema.parse(value);
    const metadata = node.metadata;
    if (!metadata) return canvasNodeSchema.parse(node);
    if (node.type === "config") {
        node.type = configuredNodeType(metadata.generationMode);
        if (node.type === "text" && !metadata.content) metadata.content = string(metadata.composerContent, string(metadata.prompt));
    }
    if (metadata.status === "loading") {
        metadata.status = "error";
        metadata.errorDetails = "旧版生成已中断";
    }
    const kind = mediaKind(node.type);
    if (kind && (metadata.storageKey || metadata.content)) {
        const media = await restore(kind, metadata);
        delete metadata.storageKey;
        metadata.content = media && "url" in media ? media.url : "";
        if (media && "storageKey" in media) metadata.storageKey = media.storageKey;
        if (!media) {
            metadata.status = "error";
            metadata.errorDetails = missingMedia;
        }
    }
    if (Array.isArray(metadata.references)) {
        const references = await Promise.all(metadata.references.map(async (url) => {
            if (typeof url !== "string" || !url) return;
            const isUrl = /^(https?:|data:|blob:)/i.test(url);
            const kind = await referenceKind(url) ?? (isUrl ? "image" : undefined);
            if (!kind) return;
            const media = await restore(kind, isUrl ? { url } : { storageKey: url });
            if (media) return { kind, ...media };
        }));
        metadata.references = references.filter(Boolean);
    }
    // 旧的批量出图由单独节点表示。保留节点和连线，让每个结果在新版独立显示。
    delete metadata.batchRootId;
    delete metadata.batchChildIds;
    delete metadata.isBatchRoot;
    return canvasNodeSchema.parse(node);
}

export async function restoreLegacyProject(value: unknown, readMedia: RestoreMedia, lookupKind?: (key: string) => Promise<MediaKind | undefined>) {
    const project = legacyProjectSchema.parse(value);
    // 对单个损坏节点保留位置和已有文字，避免阻塞其它节点和整个作品。
    const nodes = [];
    let incomplete = false;
    const associated = new Map<string, MediaKind>();
    for (const input of project.nodes) {
        const { data } = legacyNodeSchema.safeParse(input);
        if (!data?.metadata) continue;
        const kind = mediaKind(data.type === "config" ? configuredNodeType(data.metadata.generationMode) : data.type);
        if (!kind) continue;
        for (const alias of [data.metadata.storageKey, data.metadata.content]) {
            if (typeof alias === "string" && alias) associated.set(alias, kind);
        }
    }
    const restore: RestoreMedia = async (kind, input) => {
        const result = await readMedia(kind, input);
        if (!result) incomplete = true;
        return result;
    };
    for (const input of project.nodes) {
        try {
            const original = legacyNodeSchema.parse(input);
            const node = await restoreNode(original, restore, async (ref) => {
                const kind = associated.get(ref) ?? legacyReferenceKind(ref, /^data:([^;,]+)/i.exec(ref)?.[1]) ??
                    (/^(https?:|data:|blob:)/i.test(ref) ? undefined : await lookupKind?.(ref));
                if (!kind && !/^(https?:|data:|blob:)/i.test(ref)) incomplete = true;
                return kind;
            });
            if (Array.isArray(original.metadata?.references) && original.metadata.references.length !== node.metadata?.references?.length) incomplete = true;
            nodes.push(node);
        } catch (error) {
            if (!(error instanceof z.ZodError)) throw error;
            const base = legacyNodeSchema.safeParse(input);
            if (base.success) {
                const { metadata, ...positioned } = base.data;
                nodes.push({
                    ...positioned, type: "text",
                    metadata: { content: string(metadata?.content, string(metadata?.prompt, "此旧版节点无法完整恢复")) },
                });
            }
            incomplete = true;
        }
    }
    const nodeIds = new Set(nodes.map((node) => node.id));
    const connections = project.connections.filter((connection) => nodeIds.has(connection.fromNodeId) && nodeIds.has(connection.toNodeId));
    const document = serializeCanvasDocument(canvasDocumentSchema.parse({
        schemaVersion: 1, id: project.id, title: project.title, createdAt: project.createdAt, updatedAt: project.updatedAt, nodes, connections,
    }));
    const preferences = archivePreferencesSchema.safeParse({
        viewport: project.viewport, backgroundMode: project.backgroundMode, showImageInfo: project.showImageInfo,
    });
    const threads = [];
    for (const item of project.chatSessions ?? []) {
        const session = legacyThreadSchema.safeParse(item);
        if (!session.success) {
            incomplete = true;
            continue;
        }
        const { id, title, updatedAt, messages } = session.data;
        const items = [];
        for (const message of messages) {
            let body = message.text;
            const images = [];
            for (const ref of message.references ?? []) {
                if (ref.text && !body.includes(ref.text)) body += `\n\n${ref.title}\n${ref.text}`;
                if (ref.type !== "image") continue;
                const media = await restore("image", ref);
                if (media && "storageKey" in media) {
                    images.push({ ...media, name: ref.title, width: 0, height: 0, bytes: 0, mimeType: "" });
                } else if (media) {
                    body += `\n\n${ref.title}：${media.url}`;
                } else {
                    body += `\n\n${ref.title}：${missingMedia}`;
                }
            }
            items.push({ id: message.id, role: message.role === "system" ? "notice" : message.role, text: body, images });
        }
        threads.push(archiveThreadSchema.parse({
            id, projectId: project.id, title, updatedAt, items,
            messages: messages.flatMap(({ role, text }) => role === "user" || role === "assistant" ? [{ role, content: text }] : []),
        }));
    }
    const activeThreadId = threads.some((thread) => thread.id === project.activeChatId) ? project.activeChatId! : null;
    return { document, preferences: preferences.success ? preferences.data : undefined, threads, activeThreadId, incomplete };
}

export async function restoreLegacyAsset(value: unknown, restore: RestoreMedia) {
    const asset = assetSchema.parse(value);
    if (asset.kind === "text") return asset;
    const kind = asset.kind;
    const media = await restore(kind, asset.data);
    const url = media && "url" in media ? media.url : "";
    const coverUrl = /^https?:\/\//i.test(asset.coverUrl) ? asset.coverUrl : kind === "image" ? url : asset.coverUrl;
    const data = {
        ...asset.data, storageKey: media && "storageKey" in media ? media.storageKey : undefined,
        ...(kind === "image" ? { dataUrl: url } : { url }),
    };
    return assetSchema.parse(serializeStorageData({ ...asset, data, coverUrl }));
}

async function restoreOutput(kind: "image" | "video", value: unknown, restore: RestoreMedia) {
    const input = object(value);
    const media = await restore(kind, input);
    if (!media) return;
    return {
        id: string(input.id), width: number(input.width), height: number(input.height), bytes: number(input.bytes),
        durationMs: number(input.durationMs), mimeType: string(input.mimeType, kind === "image" ? "image/png" : "video/mp4"),
        ...("storageKey" in media ? media : kind === "image" ? { dataUrl: media.url } : { url: media.url }),
    };
}

export async function restoreLegacyLog(kind: "image" | "video", id: string, value: unknown, restore: RestoreMedia): Promise<ImageLog | VideoLog> {
    const log = object(value);
    const config = object(log.config ?? {});
    const model = string(log.model, string(config.model));
    const size = string(log.size, string(config.size));
    const baseConfig = { model: string(config.model, model), size: string(config.size, size) };
    const references = [];
    for (const item of list(log.references)) {
        const ref = object(item);
        const media = await restore("image", { ...ref, url: ref.url });
        if (media) references.push({ id: string(ref.id), name: string(ref.name), type: string(ref.type, "image/png"), ...media });
    }
    const status = log.status === "成功" ? "success" : log.status === "失败" ? "failed" : "interrupted";
    const common = {
        id, createdAt: number(log.createdAt), title: string(log.title, model || "旧版生成记录"), time: string(log.time),
        prompt: string(log.prompt), model, references, durationMs: number(log.durationMs), size, status,
    };
    if (kind === "image") {
        const quality = string(log.quality, string(config.quality));
        const sources = list(log.images);
        const slots: ImageLog["slots"] = [];
        const images: ImageLog["images"] = [];
        for (const [index, source] of sources.entries()) {
            const output = await restoreOutput("image", source, restore);
            const slot = `${id}:result:${index}`;
            slots.push(output ? { id: slot } : { id: slot, error: missingMedia });
            if (output) images.push({ ...output, id: slot });
        }
        for (let index = 0; index < number(log.failCount) && slots.length < number(log.imageCount); index++) {
            slots.push({ id: `${id}:failed:${index}`, error: "旧版生成失败" });
        }
        if (!slots.length) slots.push({
            id: `${id}:result`, ...(status !== "interrupted" && { error: status === "failed" ? "旧版生成失败" : missingMedia }),
        });
        const row = generationRecordSchemas.image.parse({
            ...common, quality, images, imageCount: number(log.imageCount, sources.length),
            successCount: number(log.successCount, sources.length), failCount: number(log.failCount),
            config: { ...baseConfig, quality: string(config.quality, quality), imageModel: string(config.imageModel, model), count: string(config.count, String(slots.length || 1)) },
        });
        return { ...row, kind, generationId: id, slots };
    }
    const video = log.video ? await restoreOutput("video", log.video, restore) : undefined;
    const resolution = string(log.resolution, string(config.vquality));
    const seconds = string(log.seconds, string(config.videoSeconds));
    const row = generationRecordSchemas.video.parse({
        ...common, resolution, seconds, video, status: status === "success" && !video ? "failed" : status,
        config: { ...baseConfig, videoModel: string(config.videoModel, model), vquality: string(config.vquality, resolution),
            videoSeconds: string(config.videoSeconds, seconds), videoGenerateAudio: string(config.videoGenerateAudio, "true"),
            videoWatermark: string(config.videoWatermark, "false"), videoMode: string(config.videoMode, "frames") },
    });
    return { ...row, kind, generationId: id, error: status === "success" && !video ? missingMedia : undefined };
}
