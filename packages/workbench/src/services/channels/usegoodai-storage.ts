import type { ModelChannel } from "@infinite-canvas/shared/channels";
import { StorageError } from "@infinite-canvas/shared/storage-data";
import { isUseGoodAIManagedId, useGoodAIAccountId, type UseGoodAIPurpose } from "@workbench/constant/usegoodai";
import { browserStorageTransaction, readIDBRequest } from "@workbench/utils/indexed-db";
import { channelStore } from "./browser";

export type UseGoodAISelection = { channelId: string; modelId: string; explicit?: boolean };
export type UseGoodAIAccount = {
    channels: ModelChannel[];
    selected: Partial<Record<UseGoodAIPurpose, UseGoodAISelection | null>>;
    catalogOnlyChannelIds?: string[];
    invalidChannelIds?: string[];
    textPreferenceRevision?: string;
    disconnected: string[];
    automaticBlocked: boolean;
};

export type AccountGuard = { signal?: AbortSignal; isCurrent: () => boolean };
export type LegacyImportSnapshot = { accountId: string | undefined; fingerprint: string };
const activeKey = "usegoodai:active-account";
const accountKey = (id: string) => `usegoodai:account:${id}`;

export function hasManualChannelConfig(channels: ModelChannel[]) {
    return channels.some((channel) => !isUseGoodAIManagedId(channel.id) &&
        channel.groups.some((group) => Boolean(group.apiKey || group.hasApiKey || group.models.length)));
}

async function guardedWrite<T>(guard: AccountGuard | undefined, run: (store: IDBObjectStore, check: () => void) => Promise<T>) {
    let abort: (() => void) | undefined;
    const check = () => {
        guard?.signal?.throwIfAborted();
        if (guard && !guard.isCurrent()) throw new DOMException("Connection changed", "AbortError");
    };
    try {
        return await browserStorageTransaction([channelStore], "readwrite", async (tx) => {
            check();
            abort = () => { try { tx.abort(); } catch { /* 已完成的事务以原回执为准。 */ } };
            guard?.signal?.addEventListener("abort", abort, { once: true });
            return run(tx.objectStore(channelStore), check);
        });
    } finally {
        if (abort) guard?.signal?.removeEventListener("abort", abort);
    }
}

function validateAccount(value: UseGoodAIAccount, id: string) {
    if (!value || !Array.isArray(value.channels) || !Array.isArray(value.disconnected) ||
        !value.selected || typeof value.selected !== "object" || typeof value.automaticBlocked !== "boolean" ||
        (value.textPreferenceRevision !== undefined && typeof value.textPreferenceRevision !== "string") ||
        (value.invalidChannelIds !== undefined && (!Array.isArray(value.invalidChannelIds) ||
            value.invalidChannelIds.some((channelId) => useGoodAIAccountId(channelId) !== id))) ||
        (value.catalogOnlyChannelIds !== undefined && (!Array.isArray(value.catalogOnlyChannelIds) ||
            value.catalogOnlyChannelIds.some((channelId) => useGoodAIAccountId(channelId) !== id))) ||
        value.channels.some((channel) => useGoodAIAccountId(channel.id) !== id || channel.groups.length !== 1 || channel.groups[0].id !== channel.id)) {
        throw new StorageError("STORAGE_UNAVAILABLE");
    }
    return value;
}

export function openUseGoodAIAccount(requestedId?: string, guard?: AccountGuard) {
    return guardedWrite(guard, async (store, check) => {
        const active = await readIDBRequest<string | undefined>(store.get(activeKey));
        const legacy = await readIDBRequest<ModelChannel[] | undefined>(store.get(channelStore));
        if (!Array.isArray(legacy)) throw new StorageError("STORAGE_UNAVAILABLE");
        const oldManaged = legacy.filter((channel) => isUseGoodAIManagedId(channel.id));
        const oldId = oldManaged.length === 1 ? useGoodAIAccountId(oldManaged[0].id) : undefined;
        const id = requestedId ?? active ?? oldId;
        if (!id) return undefined;
        const previous = await readIDBRequest<UseGoodAIAccount | undefined>(store.get(accountKey(id)));
        check();
        let record: UseGoodAIAccount;
        if (previous !== undefined) record = validateAccount(previous, id);
        else {
            const prior = active && active !== id
                ? await readIDBRequest<UseGoodAIAccount | undefined>(store.get(accountKey(active)))
                : undefined;
            check();
            const oldChannel = oldId === id ? oldManaged[0] : undefined;
            record = {
                channels: oldChannel ? [oldChannel] : [], selected: {}, disconnected: [],
                automaticBlocked: Boolean(prior?.channels.length || prior?.disconnected.length || (oldManaged.length && oldId !== id)),
            };
            await readIDBRequest(store.put(validateAccount(record, id), accountKey(id)));
        }
        check();
        if (id !== active) await readIDBRequest(store.put(id, activeKey));
        check();
        return { id, record, manual: hasManualChannelConfig(legacy) };
    });
}

export function readUseGoodAIHasImageSelection() {
    return browserStorageTransaction([channelStore], "readonly", async (tx) => {
        const store = tx.objectStore(channelStore);
        const id = await readIDBRequest<string | undefined>(store.get(activeKey));
        if (!id) return false;
        const account = await readIDBRequest<UseGoodAIAccount | undefined>(store.get(accountKey(id)));
        return account?.selected.image !== undefined;
    });
}

export function readUseGoodAIAccount(id: string) {
    return browserStorageTransaction([channelStore], "readonly", async (tx) => {
        const result = await readIDBRequest<UseGoodAIAccount | undefined>(tx.objectStore(channelStore).get(accountKey(id)));
        return validateAccount(result!, id);
    });
}

export function updateUseGoodAIAccount(id: string, guard: AccountGuard, update: (record: UseGoodAIAccount, manual: boolean) => UseGoodAIAccount | undefined, checkManual = false) {
    return guardedWrite(guard, async (store, check) => {
        const record = await readIDBRequest<UseGoodAIAccount | undefined>(store.get(accountKey(id)));
        let manual = false;
        if (checkManual) {
            const legacy = await readIDBRequest<ModelChannel[] | undefined>(store.get(channelStore));
            if (!Array.isArray(legacy)) throw new StorageError("STORAGE_UNAVAILABLE");
            manual = hasManualChannelConfig(legacy);
        }
        check();
        const next = update(validateAccount(record!, id), manual);
        if (!next) return undefined;
        await readIDBRequest(store.put(validateAccount(next, id), accountKey(id)));
        check();
        return next;
    });
}

async function readLegacyImportState(store: IDBObjectStore) {
    const active = await readIDBRequest<string | undefined>(store.get(activeKey));
    const legacy = await readIDBRequest<ModelChannel[] | undefined>(store.get(channelStore));
    if (!Array.isArray(legacy)) throw new StorageError("STORAGE_UNAVAILABLE");
    const managed = legacy.filter((channel) => isUseGoodAIManagedId(channel.id));
    const oldId = managed.length === 1 ? useGoodAIAccountId(managed[0].id) : undefined;
    if (managed.length && !oldId) throw new StorageError("STORAGE_UNAVAILABLE");
    const accountId = active ?? oldId;
    const saved = accountId ? await readIDBRequest<UseGoodAIAccount | undefined>(store.get(accountKey(accountId))) : undefined;
    const record = saved && accountId ? validateAccount(saved, accountId) : {
        channels: oldId && oldId === accountId ? managed : [], selected: {}, disconnected: [], automaticBlocked: false,
    };
    return { record, oldChannel: managed[0], snapshot: { accountId, fingerprint: JSON.stringify([active, managed, saved]) } };
}

export function readUseGoodAIImportSnapshot() {
    return browserStorageTransaction([channelStore], "readonly", async (tx) =>
        (await readLegacyImportState(tx.objectStore(channelStore))).snapshot);
}

export function readUseGoodAILegacyTarget(id: string) {
    return browserStorageTransaction([channelStore], "readonly", async (tx) => {
        const saved = await readIDBRequest<UseGoodAIAccount | undefined>(tx.objectStore(channelStore).get(accountKey(id)));
        return JSON.stringify(saved === undefined ? null : validateAccount(saved, id));
    });
}

export function updateLegacyUseGoodAIAccount(id: string, snapshot: LegacyImportSnapshot, target: string | undefined, guard: AccountGuard, update: (record: UseGoodAIAccount) => UseGoodAIAccount | undefined) {
    return guardedWrite(guard, async (store, check) => {
        const current = await readLegacyImportState(store);
        check();
        if (snapshot.fingerprint !== current.snapshot.fingerprint) return;
        let record = current.record;
        if (current.snapshot.accountId !== id) {
            const saved = await readIDBRequest<UseGoodAIAccount | undefined>(store.get(accountKey(id)));
            check();
            const destination = saved === undefined ? null : validateAccount(saved, id);
            if (JSON.stringify(destination) !== target) return;
            const oldChannel = current.oldChannel;
            record = destination ?? {
                channels: oldChannel && useGoodAIAccountId(oldChannel.id) === id ? [oldChannel] : [],
                selected: {}, disconnected: [], automaticBlocked: false,
            };
        }
        const next = update(record);
        if (!next) return;
        await readIDBRequest(store.put(validateAccount(next, id), accountKey(id)));
        await readIDBRequest(store.put(id, activeKey));
        check();
        return next;
    });
}
