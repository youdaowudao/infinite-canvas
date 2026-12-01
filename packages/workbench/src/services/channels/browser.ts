import { appDatabase, browserStorageTransaction, readIDBRequest } from "@workbench/utils/indexed-db";
import { isUseGoodAIManagedId, USEGOODAI_API_URL, useGoodAIModelRequestUrl } from "@workbench/constant/usegoodai";
import localforage from "localforage";
import { fetchChannelModels } from "@infinite-canvas/model-runtime/channels";

import type { ChannelAdapter } from "./runtime";
import type { ModelChannel } from "@infinite-canvas/shared/channels";

const channelStore = "channels";

type ManagedUpdate = {
    accepts: (current: ModelChannel[]) => boolean;
    signal?: AbortSignal;
    isCurrent: () => boolean;
};

async function writeChannels(change: (current: ModelChannel[]) => ModelChannel[], update?: ManagedUpdate) {
    let abort: (() => void) | undefined;
    const assertCurrent = () => {
        update?.signal?.throwIfAborted();
        if (update && !update.isCurrent()) throw new DOMException("Import cancelled", "AbortError");
    };
    try {
        return await browserStorageTransaction([channelStore], "readwrite", async (tx) => {
            assertCurrent();
            abort = () => { try { tx.abort(); } catch { /* 事务已经完成。 */ } };
            update?.signal?.addEventListener("abort", abort, { once: true });
            const store = tx.objectStore(channelStore);
            const current: ModelChannel[] | undefined = await readIDBRequest(store.get(channelStore));
            assertCurrent();
            if (update && (!current || !update.accepts(current))) return;
            const next = change(current ?? []);
            await readIDBRequest(store.put(next, channelStore));
            assertCurrent();
            return next;
        });
    } finally {
        if (abort) update?.signal?.removeEventListener("abort", abort);
    }
}

export function saveUseGoodAIChannel(channel?: ModelChannel, update?: ManagedUpdate) {
    return writeChannels((current) => [
        ...current.filter((item) => !isUseGoodAIManagedId(item.id)),
        ...(channel ? [channel] : []),
    ], update);
}

export function createBrowserChannels(): ChannelAdapter {
    const store = localforage.createInstance({ name: appDatabase, storeName: channelStore, driver: localforage.INDEXEDDB });
    return {
        load: () => store.getItem<ModelChannel[]>(channelStore),
        async save(channels) {
            const manual = channels.filter((item) => !isUseGoodAIManagedId(item.id)).map((channel) => ({
                ...channel, groups: channel.groups.filter((group) => !isUseGoodAIManagedId(group.id)),
            }));
            const saved = await writeChannels((current) => [
                ...manual, ...current.filter((item) => isUseGoodAIManagedId(item.id)),
            ]);
            // 保存手动渠道的旧标签页不能借回执切到另一个受管账号。
            return saved!.filter((item) => !isUseGoodAIManagedId(item.id) ||
                channels.some((channel) => channel.id === item.id && channel.groups[0]?.apiKey === item.groups[0]?.apiKey));
        },
        listModels: (_channel, group, format, signal) => fetchChannelModels(USEGOODAI_API_URL, group.apiKey, format, useGoodAIModelRequestUrl, signal),
    };
}
