import assert from "node:assert/strict";
import { test } from "node:test";
import type { ModelChannel } from "@infinite-canvas/shared/channels";
import { defaultWorkspaceConfig } from "@infinite-canvas/shared/workspace-config";
import { builtinCallScripts } from "@infinite-canvas/model-runtime/call-scripts/builtin";
import { initializeStorage } from "../src/services/storage/runtime";
import { initializeNetwork } from "../src/services/network/runtime";
import { initializeChannels } from "../src/services/channels/runtime";
import { initializeWorkspaceConfig } from "../src/services/workspace-config/runtime";
import { createMemoryStorage, createMemoryWorkspaceConfig } from "./helpers/storage";

const storage = createMemoryStorage();
await storage.state.setItem("infinite-canvas:call_scripts", JSON.stringify({ version: 99, state: {} }));
initializeStorage(storage);
initializeWorkspaceConfig(createMemoryWorkspaceConfig());
initializeNetwork({ kind: "server", url: (url) => url });
Object.defineProperty(globalThis, "location", { value: new URL("http://localhost/"), configurable: true });
const preferences = new Map<string, string>();
Object.defineProperty(globalThis, "localStorage", { value: { getItem: (key: string) => preferences.get(key) ?? null, setItem: (key: string, value: string) => preferences.set(key, value), removeItem: (key: string) => preferences.delete(key) }, configurable: true });
const models = [
    { name: "nano-banana-future", capability: "image" as const, scriptId: "openai-responses-image" },
    { name: "nano-banana-other", capability: "image" as const, scriptId: "openai-image" },
    { name: "nano-banana-text-mode", capability: "text" as const, scriptId: "openai-text" },
    { name: "gemini-image-preview", capability: "image" as const, scriptId: "gemini-image" },
    { name: "nano-banana-implicit", capability: "image" as const },
];
const effective = models.map((model) => ({ ...model, scriptId: model.scriptId ?? "gemini-image" }));
const normalized = [{ ...effective[0], scriptId: "usegoodai-responses-image" }, ...effective.slice(1)];
let saved: ModelChannel[] = ["https://api.usegoodai.com/v1", "https://independent.example"].map((baseUrl, i) => ({
    id: `channel-${i}`, name: `channel-${i}`, baseUrl,
    groups: [{ id: `group-${i}`, name: "g", apiKey: "", hasApiKey: true, models }],
}));
const writes: ModelChannel[][] = [];
initializeChannels({ load: async () => saved, save: async (value) => { writes.push(value); return saved = value; }, listModels: async () => [] });
const { defaultConfig, loadChannelConfig, useConfigStore } = await import("../src/stores/use-config-store");
const { callScriptsReady, useCallScriptStore } = await import("../src/stores/use-call-script-store");

test("本地只在脚本目录有效时归一化本站图片用途，保留自定义覆盖并持久化一次", async () => {
    await callScriptsReady;
    await loadChannelConfig();
    assert.equal(writes.length, 0);
    assert.deepEqual(useConfigStore.getState().config.channels[0].groups[0].models, effective);
    for (const id of ["openai-image", "gemini-image"]) {
        const custom = { ...builtinCallScripts.find((script) => script.id === id)!, source: "async function main() { return []; }" };
        await useCallScriptStore.getState().save(custom);
    }
    await loadChannelConfig();
    assert.equal(writes.length, 1);
    assert.deepEqual(writes[0][0].groups[0].models, normalized);
    assert.deepEqual(writes[0][1].groups[0].models, effective);
    assert.deepEqual(useConfigStore.getState().config.channels, writes[0]);
    await loadChannelConfig();
    assert.equal(writes.length, 1);
});

test("本地导入备份立即归一化本站 Nano 而不改自定义绑定", async () => {
    const { importAppConfig } = await import("../src/services/config-file");
    const previous = saved[0];
    const backup = { app: "infinite-canvas", version: 7,
        config: { ...defaultConfig, channels: [{ ...previous, groups: [{ ...previous.groups[0], models }] }] },
        callScripts: { scripts: useCallScriptStore.getState().scripts, removedBuiltinIds: [] }, ...defaultWorkspaceConfig,
        promptSources: { sources: [], schedule: { intervalMinutes: 0, lastFetchedAt: "" } } };
    await importAppConfig(new File([JSON.stringify(backup)], "config.json"));
    assert.deepEqual(saved[0].groups[0].models, normalized);
    assert.deepEqual(useConfigStore.getState().config.channels, saved);
});
