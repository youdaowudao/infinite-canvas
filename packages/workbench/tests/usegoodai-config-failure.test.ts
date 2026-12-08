import assert from "node:assert/strict";
import { test } from "node:test";
import { initializeStorage } from "../src/services/storage/runtime";
import { initializeNetwork } from "../src/services/network/runtime";
import { initializeChannels } from "../src/services/channels/runtime";
import { createMemoryStorage } from "./helpers/storage";
import { indexedDB } from "fake-indexeddb";

const storage = createMemoryStorage();
const read = storage.state.getItem;
storage.state.getItem = (key) => key === "infinite-canvas:call_scripts" ? Promise.reject(new Error("script storage failed")) : read(key);
initializeStorage(storage);
initializeNetwork({ kind: "browser", url: (url) => url });
const channel = { id: "manual", name: "test", baseUrl: "https://api.usegoodai.com", groups: [{ id: "group", name: "group", apiKey: "fake", models: [{ name: "nano-banana-2", capability: "image" as const, scriptId: "gemini-image" }] }] };
initializeChannels({ load: async () => [channel], save: async (value) => value, listModels: async () => [] });
Object.defineProperty(globalThis, "location", { value: new URL("https://canvas.example/"), configurable: true });
Object.defineProperty(globalThis, "indexedDB", { value: indexedDB, configurable: true });

test("脚本目录读取失败仍装载工作台，不猜测并覆盖原模型绑定", async () => {
    const { loadChannelConfig, useConfigStore } = await import("../src/stores/use-config-store");
    await loadChannelConfig();
    assert.equal(useConfigStore.getState().config.channels[0].groups[0].models[0].scriptId, "gemini-image");
});

test("受管恢复和后台刷新也不根据失败的脚本目录改写原绑定", async () => {
    const id = "usegoodai-managed:1:1";
    const managed = { ...channel, id, groups: [{ ...channel.groups[0], id }] };
    await new Promise<void>((resolve) => {
        const request = indexedDB.open("infinite-canvas-v1", 1);
        request.onupgradeneeded = () => request.result.createObjectStore("channels");
        request.onsuccess = () => {
            const tx = request.result.transaction("channels", "readwrite");
            const store = tx.objectStore("channels");
            store.put([], "channels");
            store.put({ channels: [managed], selected: {}, disconnected: [], automaticBlocked: false }, "usegoodai:account:1");
            tx.oncomplete = () => { request.result.close(); resolve(); };
        };
    });
    const { activateUseGoodAIAccount, refreshUseGoodAIModels } = await import("../src/services/channels/usegoodai");
    const { useConfigStore } = await import("../src/stores/use-config-store");
    const { readUseGoodAIAccount } = await import("../src/services/channels/usegoodai-storage");
    await activateUseGoodAIAccount("1", { isCurrent: () => true });
    assert.equal(useConfigStore.getState().config.channels.find((entry) => entry.id === id)?.groups[0].models[0].scriptId, "gemini-image");
    await refreshUseGoodAIModels();
    assert.equal((await readUseGoodAIAccount("1")).channels[0].groups[0].models[0].scriptId, "gemini-image");
});
