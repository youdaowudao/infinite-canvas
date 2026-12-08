import { z } from "zod";
import { applyAssetEdits, assetLibraryKey } from "@infinite-canvas/shared/sync-records";
import { StorageError } from "@infinite-canvas/shared/storage-data";
import { browserStorageTransaction, openDatabase, readIDBRequest } from "@workbench/utils/indexed-db";
import { browserStores as stores } from "./browser-stores";
import { legacyReferenceKind, restoreLegacyAsset, restoreLegacyLog, restoreLegacyProject, type MediaKind, type RestoreMedia } from "./legacy-canvas-records";

const legacyDatabase = "infinite-canvas";
const projectKey = "infinite-canvas:canvas_store";
const migrationKey = "usegoodai:legacy-canvas-v04";
type Result = { incomplete: number };
type Batch = { incomplete?: boolean; write: (tx: IDBTransaction) => Promise<void> };

async function legacyValue(db: IDBDatabase | null, store: string, key: IDBValidKey) {
    if (!db?.objectStoreNames.contains(store)) return undefined;
    return readIDBRequest(db.transaction(store, "readonly").objectStore(store).get(key));
}

async function legacyKeys(db: IDBDatabase | null, store: string) {
    if (!db?.objectStoreNames.contains(store)) return [];
    return readIDBRequest(db.transaction(store, "readonly").objectStore(store).getAllKeys());
}

async function legacyList(db: IDBDatabase | null, key: string, field: "projects" | "assets") {
    const raw: unknown = await legacyValue(db, stores.state, key) ?? localStorage.getItem(key);
    if (raw == null) return { items: [] as unknown[], incomplete: 0 };
    try {
        const state = z.object({ state: z.object({ [field]: z.array(z.unknown()) }) });
        return { items: state.parse(typeof raw === "string" ? JSON.parse(raw) : raw).state[field], incomplete: 0 };
    } catch (error) {
        if (!(error instanceof SyntaxError || error instanceof z.ZodError)) throw error;
        return { items: [] as unknown[], incomplete: 1 };
    }
}

function readResult(key: IDBValidKey): Promise<Result | undefined> {
    return browserStorageTransaction([stores.state], "readonly", async (tx) => readIDBRequest(tx.objectStore(stores.state).get(key)));
}

async function writeItem(
    key: IDBValidKey,
    targets: string[],
    convert: (restore: RestoreMedia, lookupKind: (key: string) => Promise<MediaKind | undefined>) => Promise<Batch>,
    db: IDBDatabase | null,
) {
    const previous = await readResult(key);
    if (previous) return previous;
    let incomplete = false;
    const images = new Map<string, Blob>();
    const media = new Map<string, Blob>();
    const references = new Map<string, Promise<{ kind?: MediaKind; blob: Blob } | undefined>>();
    function legacyReference(key: string, missingStore?: string) {
        let read = references.get(key);
        if (!read) {
            read = (async () => {
                let untyped: { blob: Blob } | undefined;
                for (const store of [stores.media, stores.images]) {
                    if (store === missingStore) continue;
                    const blob: unknown = await legacyValue(db, store, key);
                    if (!(blob instanceof Blob) || !blob.size) continue;
                    const kind = store === stores.images ? "image" : legacyReferenceKind(key, blob.type);
                    if (kind) return { kind, blob };
                    untyped ??= { blob };
                }
                return untyped;
            })();
            references.set(key, read);
        }
        return read;
    }
    const restore: RestoreMedia = async (kind, { storageKey, url, dataUrl, content }) => {
        const image = kind === "image";
        const files = image ? images : media;
        const store = image ? stores.images : stores.media;
        const prefix = image ? "image:legacy-v04:" : "file:legacy-v04:";
        const sourceUrl = [url, dataUrl, content].find((value): value is string =>
            typeof value === "string" && /^(https?:\/\/|data:)/i.test(value));
        if (typeof storageKey === "string" && storageKey) {
            const key = prefix + "key:" + storageKey;
            if (files.has(key)) return { storageKey: key };
            const identified = await references.get(storageKey);
            let blob: unknown = identified && (identified.kind === undefined || identified.kind === kind) ? identified.blob : await legacyValue(db, store, storageKey);
            if (!(blob instanceof Blob) || !blob.size) {
                const fallback = await legacyReference(storageKey, store);
                // 节点或关联引用已提供类型时，旧原件可以没有可信的 MIME。
                if (fallback && (fallback.kind === undefined || fallback.kind === kind)) blob = fallback.blob;
            }
            if (blob instanceof Blob && blob.size) {
                files.set(key, blob);
                return { storageKey: key };
            }
        }
        if (sourceUrl?.startsWith("data:")) {
            try {
                const blob = await (await fetch(sourceUrl)).blob();
                if (blob.size) {
                    const digest = await crypto.subtle.digest("SHA-256", await blob.arrayBuffer());
                    const hash = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
                    const key = prefix + "data:" + blob.type + ":" + hash;
                    files.set(key, blob);
                    return { storageKey: key };
                }
            } catch { /* 旧内嵌文件已损坏，仍可保留引用它的记录。 */ }
        }
        if (sourceUrl && /^https?:\/\//i.test(sourceUrl)) return { url: sourceUrl };
        incomplete = true;
    };

    let batch: Awaited<ReturnType<typeof convert>> | undefined;
    try {
        batch = await convert(restore, async (key) => (await legacyReference(key))?.kind);
    } catch (error) {
        if (!(error instanceof z.ZodError)) throw error;
        incomplete = true;
        images.clear();
        media.clear();
    }
    const files = [[stores.images, images], [stores.media, media]] as const;
    const result: Result = { incomplete: Number(incomplete || Boolean(batch?.incomplete)) };
    return browserStorageTransaction([stores.state, ...targets, ...files.filter(([, rows]) => rows.size).map(([name]) => name)], "readwrite", async (tx) => {
        const state = tx.objectStore(stores.state);
        const saved: Result | undefined = await readIDBRequest(state.get(key));
        if (saved) return saved;
        for (const [name, rows] of files) {
            if (!rows.size) continue;
            const store = tx.objectStore(name);
            for (const [id, blob] of rows) if (await readIDBRequest(store.getKey(id)) === undefined) store.add(blob, id);
        }
        await batch?.write(tx);
        state.add(result, key);
        return result;
    });
}

async function availableId(id: string, store: IDBObjectStore, reserved = new Set<string>()) {
    let candidate = id;
    for (let duplicate = 1; reserved.has(candidate) || await readIDBRequest(store.getKey(candidate)) !== undefined; duplicate++) {
        candidate = `${id}-旧版-${duplicate}`;
    }
    return candidate;
}

async function migrate(onStart: () => void): Promise<Result> {
    const done = await readResult(migrationKey);
    if (done) return { incomplete: 0 };
    let db: IDBDatabase | null;
    try {
        db = await openDatabase(legacyDatabase);
    } catch {
        throw new StorageError("STORAGE_UNAVAILABLE");
    }
    try {
        const [projects, assets, images, videos] = await Promise.all([
            legacyList(db, projectKey, "projects"), legacyList(db, assetLibraryKey, "assets"),
            legacyKeys(db, stores.imageRecords), legacyKeys(db, stores.videoRecords),
        ]);
        const result: Result = { incomplete: projects.incomplete + assets.incomplete };
        if (!result.incomplete && ![projects.items, assets.items, images, videos].some((items) => items.length)) return result;
        onStart();
        const marker = (kind: string, key: unknown) => migrationKey + ":" + JSON.stringify([kind, key]);
        for (const [index, item] of projects.items.entries()) {
            const key = typeof item === "object" && item !== null && "id" in item && typeof item.id === "string" ? item.id : index;
            const saved = await writeItem(marker("project", key), [stores.projects, stores.preferences, stores.chats], async (restore, lookupKind) => {
                const { document, preferences, threads, incomplete } = await restoreLegacyProject(item, restore, lookupKind);
                return {
                    incomplete,
                    async write(tx) {
                        const projects = tx.objectStore(stores.projects);
                        const prefs = tx.objectStore(stores.preferences);
                        const chats = tx.objectStore(stores.chats);
                        const deleted: { id: string }[] = await readIDBRequest(prefs.get("deletedProjects")) ?? [];
                        const id = await availableId(document.id, projects, new Set(deleted.map((entry) => entry.id)));
                        projects.add({ ...document, id }, id);
                        if (preferences && await readIDBRequest(prefs.getKey(id)) === undefined) prefs.add(preferences, id);
                        for (const thread of threads) {
                            const threadId = await availableId(thread.id, chats);
                            chats.add({ ...thread, id: threadId, projectId: id }, threadId);
                        }
                    },
                };
            }, db);
            result.incomplete += saved.incomplete;
        }
        if (assets.items.length) {
            const saved = await writeItem(marker("assets", assetLibraryKey), [], async (restore) => {
                const restored = [];
                let incomplete = false;
                for (const item of assets.items) {
                    try { restored.push(await restoreLegacyAsset(item, restore)); }
                    catch (error) {
                        if (!(error instanceof z.ZodError)) throw error;
                        incomplete = true;
                    }
                }
                return { incomplete, async write(tx) {
                    const state = tx.objectStore(stores.state);
                    const raw: string | undefined = await readIDBRequest(state.get(assetLibraryKey));
                    const library = raw ? JSON.parse(raw) : null;
                    const ids = new Set<string>(library?.state?.assets?.map((entry: { id: string }) => entry.id));
                    const put = restored.map((asset) => {
                        let id = asset.id;
                        for (let duplicate = 1; ids.has(id); duplicate++) id = `${asset.id}-旧版-${duplicate}`;
                        ids.add(id);
                        return { ...asset, id };
                    });
                    if (put.length) state.put(JSON.stringify(applyAssetEdits(library, { put, remove: [] })), assetLibraryKey);
                } };
            }, db);
            result.incomplete += saved.incomplete;
        }
        for (const [kind, keys, store] of [["image", images, stores.imageRecords], ["video", videos, stores.videoRecords]] as const) {
            for (const key of keys) {
                const id = String(key);
                const saved = await writeItem(marker(kind, key), [store], async (restore) => {
                    const record = await restoreLegacyLog(kind, id, await legacyValue(db, store, key), restore);
                    return { async write(tx) {
                        const rows = tx.objectStore(store);
                        const target = await availableId(id, rows);
                        rows.add({ ...record, id: target, generationId: target }, target);
                    } };
                }, db);
                result.incomplete += saved.incomplete;
            }
        }
        await browserStorageTransaction([stores.state], "readwrite", async (tx) => {
            tx.objectStore(stores.state).put(result, migrationKey);
        });
        return result;
    } finally {
        db?.close();
    }
}

export function migrateLegacyCanvas(onStart: () => void) {
    return navigator.locks ? navigator.locks.request(migrationKey, () => migrate(onStart)) : migrate(onStart);
}
