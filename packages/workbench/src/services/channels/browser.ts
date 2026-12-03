import { appDatabase, browserStorageTransaction, readIDBRequest } from "@workbench/utils/indexed-db";
import { isUseGoodAIManagedId, USEGOODAI_API_URL, useGoodAIModelRequestUrl } from "@workbench/constant/usegoodai";
import localforage from "localforage";
import { fetchChannelModels } from "@infinite-canvas/model-runtime/channels";

import type { ChannelAdapter } from "./runtime";
import type { ModelChannel } from "@infinite-canvas/shared/channels";

export const channelStore = "channels";

export function createBrowserChannels(): ChannelAdapter {
    const store = localforage.createInstance({ name: appDatabase, storeName: channelStore, driver: localforage.INDEXEDDB });
    return {
        load: () => store.getItem<ModelChannel[]>(channelStore),
        async save(channels) {
            const manual = channels.filter((item) => !isUseGoodAIManagedId(item.id)).map((channel) => ({
                ...channel, groups: channel.groups.filter((group) => !isUseGoodAIManagedId(group.id)),
            }));
            await browserStorageTransaction([channelStore], "readwrite", async (tx) => {
                const store = tx.objectStore(channelStore);
                const current: ModelChannel[] | undefined = await readIDBRequest(store.get(channelStore));
                // 保留旧记录供尚未迁移的账号读取，旧标签也只知道这个记录键。
                await readIDBRequest(store.put([...manual, ...(current ?? []).filter((item) => isUseGoodAIManagedId(item.id))], channelStore));
            });
            return [...manual, ...channels.filter((item) => isUseGoodAIManagedId(item.id))];
        },
        listModels: (_channel, group, format, signal, onVideoModels, requireValidList) => fetchChannelModels(USEGOODAI_API_URL, group.apiKey, format, useGoodAIModelRequestUrl, signal, onVideoModels, requireValidList),
    };
}
