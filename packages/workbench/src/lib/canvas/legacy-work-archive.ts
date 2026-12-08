import { strFromU8, unzipSync } from "fflate";
import { z } from "zod";
import { archiveResourceId, archiveResources, assertArchiveInstall, type ArchiveEntry, type ArchiveFile, type ArchiveResource, type WorkArchive } from "@infinite-canvas/shared/work-archive";
import { StorageError } from "@infinite-canvas/shared/storage-data";
import { legacyReferenceKind, restoreLegacyProject } from "@workbench/services/storage/legacy-canvas-records";
import { initialPreferences } from "@workbench/stores/canvas/use-canvas-store";

const legacyManifest = z.object({
    app: z.literal("infinite-canvas"), version: z.literal(3), exportedAt: z.string(),
    projects: z.array(z.object({
        project: z.object({ id: z.string().regex(/^[\w-]+$/) }).passthrough(),
        files: z.array(z.object({
            storageKey: z.string().min(1), path: z.string().min(1), mimeType: z.string(), bytes: z.number().int().nonnegative(),
        }).strict()),
    }).strict()).nonempty(),
}).strict();

export async function decodeLegacyWorkArchive(bytes: Uint8Array, signal: AbortSignal): Promise<{ archive: WorkArchive; incomplete: string[] } | undefined> {
    signal.throwIfAborted();
    const names = new Set<string>();
    const headers = unzipSync(bytes, { filter: ({ name }) => {
        if (names.has(name)) throw new StorageError("STORAGE_INVALID");
        names.add(name);
        return name === "projects.json";
    } });
    if (!names.has("projects.json")) return;
    if (names.has("works.json")) throw new StorageError("STORAGE_INVALID");
    const manifest = legacyManifest.parse(JSON.parse(strFromU8(headers["projects.json"])));
    const claimed = new Set(["projects.json"]);
    const projectIds = new Set<string>();
    for (const { project, files } of manifest.projects) {
        if (projectIds.has(project.id)) throw new StorageError("STORAGE_INVALID");
        projectIds.add(project.id);
        const keys = new Set<string>();
        for (const { storageKey, path } of files) {
            const folder = `projects/${project.id}/files/`;
            const name = path.slice(folder.length);
            if (!path.startsWith(folder) || !name || name === "." || name === ".." || /[\\/]/.test(name) ||
                keys.has(storageKey) || claimed.has(path) || !names.has(path)) throw new StorageError("STORAGE_INVALID");
            claimed.add(path);
            keys.add(storageKey);
        }
    }
    if (claimed.size !== names.size) throw new StorageError("STORAGE_INVALID");
    const zip = unzipSync(bytes, { filter: ({ name }) => name !== "projects.json" });
    const entries: ArchiveEntry[] = [];
    const archiveFiles: ArchiveFile[] = [];
    const incomplete: string[] = [];
    for (const { project, files } of manifest.projects) {
        signal.throwIfAborted();
        const original = new Map<string, Blob>();
        for (const { storageKey, path, mimeType, bytes } of files) {
            if (!Object.hasOwn(zip, path) || zip[path].length !== bytes) throw new StorageError("STORAGE_INVALID");
            original.set(storageKey, new Blob([zip[path]], { type: mimeType }));
        }
        const originals = new Map<string, ArchiveFile>();
        const restored = await restoreLegacyProject(project, async (kind, source) => {
            const file = typeof source.storageKey === "string" ? original.get(source.storageKey) : undefined;
            const url = [source.url, source.dataUrl, source.content].find((value): value is string => typeof value === "string" && /^(https?:\/\/|data:)/i.test(value));
            const blob = file ?? (url && /^data:/i.test(url) ? await fetch(url, { signal }).then((response) => response.blob()).catch(() => undefined) : undefined);
            signal.throwIfAborted();
            if (!blob?.size) return url && /^https?:\/\//i.test(url) ? { url } : undefined;
            const collection = kind === "image" ? "images" : "media";
            const key = JSON.stringify([collection, file ? source.storageKey : url]);
            let resource = originals.get(key)?.resource;
            if (!resource) {
                resource = { collection, key: `${kind === "image" ? "image" : "file"}:legacy:${project.id}:${originals.size}` } satisfies ArchiveResource;
                originals.set(key, { resource, blob });
            }
            return { storageKey: resource.key };
        }, async (key) => legacyReferenceKind(key, original.get(key)?.type));
        const entry = { kind: "canvas" as const, document: restored.document, threads: restored.threads, activeThreadId: restored.activeThreadId, preferences: restored.preferences ?? initialPreferences };
        const wanted = archiveResources(entry);
        const used = [...originals.values()].filter(({ resource }) => wanted.has(archiveResourceId(resource)));
        assertArchiveInstall({ target: { kind: "canvas", document: entry.document, threads: entry.threads }, files: used }, entry.preferences);
        entries.push(entry);
        archiveFiles.push(...used);
        if (restored.incomplete) incomplete.push(entry.document.title || "未命名画布");
    }
    return { archive: { entries, files: archiveFiles }, incomplete };
}
