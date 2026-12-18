import assert from "node:assert/strict";
import { test } from "node:test";
import { initializeStorage } from "../src/services/storage/runtime";
import { initializeNetwork } from "../src/services/network/runtime";
import { initializeChannels } from "../src/services/channels/runtime";
import { createMemoryStorage, createMemoryWorkspaceConfig } from "./helpers/storage";
import { initializeWorkspaceConfig } from "../src/services/workspace-config/runtime";
import { builtinCallScripts } from "@infinite-canvas/model-runtime/call-scripts/builtin";
import { defaultWorkspaceConfig } from "@infinite-canvas/shared/workspace-config";

const memory = createMemoryStorage();
const readState = memory.state.getItem;
let resolveScripts!: (value: string) => void;
const scriptRead = new Promise<string>((resolve) => { resolveScripts = resolve; });
memory.state.getItem = <T>(key: string) => (key === "infinite-canvas:call_scripts" ? scriptRead : readState(key)) as Promise<T | null>;
initializeStorage(memory);
initializeNetwork({ kind: "browser", url: (url) => url });
initializeWorkspaceConfig(createMemoryWorkspaceConfig());
const local = new Map<string, string>();
Object.defineProperty(globalThis, "location", { value: new URL("https://canvas.example/"), configurable: true });
Object.defineProperty(globalThis, "localStorage", { value: { getItem: (key: string) => local.get(key) ?? null, setItem: (key: string, value: string) => local.set(key, value), removeItem: (key: string) => local.delete(key) }, configurable: true });
const channel = { id: "manual", name: "test", baseUrl: "https://api.usegoodai.com", groups: [{ id: "group", name: "g", apiKey: "fake", models: [
    { name: "nano-banana-2", capability: "image" as const, scriptId: "gemini-image" },
    { name: "nano-banana-future", capability: "image" as const },
    { name: "nano-banana-pro", capability: "image" as const, scriptId: "openai-image" },
] }] };
let saved = [channel];
initializeChannels({ load: async () => saved, save: async (value) => { saved = value as typeof saved; return value; }, listModels: async () => [] });
const { loadChannelConfig, useConfigStore, defaultConfig } = await import("../src/stores/use-config-store");
const { useCallScriptStore } = await import("../src/stores/use-call-script-store");
const custom = { ...builtinCallScripts.find((item) => item.id === "gemini-image")!, source: "async function main() { return []; }" };

test("装载先等脚本目录，较早返回的渠道不覆盖同 ID 自定义绑定", async () => {
    let loaded = false;
    const loading = loadChannelConfig().then(() => { loaded = true; });
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(loaded, false);
    resolveScripts(JSON.stringify({ version: 1, state: { scripts: [custom], pluginScripts: [], removedBuiltinIds: [] } }));
    await loading;
    assert.equal(useConfigStore.getState().config.channels[0].groups[0].models[0].scriptId, custom.id);
    assert.equal(useConfigStore.getState().config.channels[0].groups[0].models[1].scriptId, custom.id);
    assert.equal(useConfigStore.getState().config.channels[0].groups[0].models[2].scriptId, "usegoodai-responses-image");
});

test("配置备份导入使用本次脚本来源，不先改写 Nano 的自定义绑定", async () => {
    const { importAppConfig } = await import("../src/services/config-file");
    useCallScriptStore.setState({ scripts: [] });
    const backup = { app: "infinite-canvas", version: 7, config: { ...defaultConfig, channels: [channel] },
        callScripts: { scripts: [custom], removedBuiltinIds: [] }, ...defaultWorkspaceConfig,
        promptSources: { sources: [], schedule: { intervalMinutes: 0, lastFetchedAt: "" } } };
    await importAppConfig(new File([JSON.stringify(backup)], "config.json"));
    assert.equal(saved[0].groups[0].models[0].scriptId, custom.id);
    assert.equal(saved[0].groups[0].models[1].scriptId, custom.id);
    assert.equal(saved[0].groups[0].models[2].scriptId, "usegoodai-responses-image");
    assert.equal(useConfigStore.getState().config.channels[0].groups[0].models[0].scriptId, custom.id);
    assert.equal(useCallScriptStore.getState().scripts[0].source, custom.source);
});

test("Web 手工装载不自动绑定被自定义或插件覆盖的图片目标", async () => {
    for (const field of ["scripts", "pluginScripts"] as const) {
        const replacements = ["usegoodai-responses-image", "openai-image"].map((id) => ({ ...builtinCallScripts.find((script) => script.id === id)!, source: "async function main() { return []; }" }));
        useCallScriptStore.setState({ scripts: [], pluginScripts: [], [field]: replacements });
        saved = [{ ...channel, groups: [{ ...channel.groups[0], models: [
            { name: "nano-banana-2", capability: "image", scriptId: "gemini-image" },
            { name: "gemini-image-preview", capability: "image", scriptId: "gemini-image" },
        ] }] }];
        await loadChannelConfig();
        assert.ok(useConfigStore.getState().config.channels[0].groups[0].models.every((model) => model.scriptId === "gemini-image"));
    }
});
