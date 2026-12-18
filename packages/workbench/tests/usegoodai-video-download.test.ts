import assert from "node:assert/strict";
import { after, test } from "node:test";
import axios from "axios";
import { indexedDB } from "fake-indexeddb";
import type { VideoRelaySpec } from "@infinite-canvas/shared/channels";
import { createMemoryStorage, createMemoryWorkspaceConfig } from "./helpers/storage";
import { initializeStorage } from "../src/services/storage/runtime";
import { initializeNetwork } from "../src/services/network/runtime";
import { initializeWorkspaceConfig } from "../src/services/workspace-config/runtime";
import { initializeChannels } from "../src/services/channels/runtime";
import { builtinCallScripts } from "@infinite-canvas/model-runtime/call-scripts/builtin";

initializeStorage(createMemoryStorage());
initializeNetwork({ kind: "browser", url: (url) => url });
initializeWorkspaceConfig(createMemoryWorkspaceConfig());
let catalogNames: string[] = [];
let catalogSpecs: Map<string, VideoRelaySpec> | undefined = new Map();
let unverifiedVideo: ReadonlySet<string> | undefined;
let videoComplete = true;
let catalogLoads = 0;
let savedChannels: import("@infinite-canvas/shared/channels").ModelChannel[] = [];
initializeChannels({ load: async () => savedChannels, save: async (value) => value, listModels: async (_channel, _group, _format, _signal, onVideoModels) => {
    catalogLoads++;
    onVideoModels?.(catalogSpecs, unverifiedVideo, videoComplete);
    return catalogNames;
} });
Object.defineProperty(globalThis, "indexedDB", { value: indexedDB, configurable: true });
const preferences = new Map<string, string>();
Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {
    getItem: (key: string) => preferences.get(key) ?? null, setItem: (key: string, value: string) => preferences.set(key, value),
    removeItem: (key: string) => preferences.delete(key),
} });
Object.defineProperty(navigator, "locks", { value: { request: async (_name: string, _options: unknown, action: () => unknown) => action() }, configurable: true });
const { createBrowserModels, grokContentUrl } = await import("../src/services/api/models/browser");
const { useConfigStore, defaultConfig, createModelChannel, findGroupModel, getModelConfigIssue, showUseGoodAIChannels, updateChannels, loadChannelConfig, resolveModelForCapability } = await import("../src/stores/use-config-store");
const { useCallScriptStore, listCallScripts, callScriptSource } = await import("../src/stores/use-call-script-store");
const { activatePlugin, deactivatePlugin } = await import("../src/lib/plugins/runtime");
const events: any[] = [];
await activatePlugin({ name: "test-recorder", version: "1.0.0", infiniteCanvas: { id: "test-recorder", name: "test", client: "test.js" } }, {
    setup(ctx) { ctx.on("model.call.finished", (event) => events.push(event)); },
});
after(() => deactivatePlugin("test-recorder"));
const { initializeModels } = await import("../src/services/api/models/runtime");
const { waitForVideoGenerationTask, createVideoGenerationTask, prepareVideoGeneration } = await import("../src/services/api/video");
const { activateUseGoodAIAccount, connectUseGoodAI, readUseGoodAISnapshot, refreshUseGoodAIModels, selectUseGoodAIModelScript } = await import("../src/services/channels/usegoodai");
const { openUseGoodAIAccount, readUseGoodAIAccount, updateUseGoodAIAccount, readUseGoodAIHasImageSelection } = await import("../src/services/channels/usegoodai-storage");
const adapter = createBrowserModels();
initializeModels(adapter);

const model = "grok-video-test";
const videoBytes = Uint8Array.from([0, 0, 0, 20, 102, 116, 121, 112, 105, 115, 111, 109, 0, 0, 0, 0, 105, 115, 111, 109]);
const taskId = "task/a";
const content = "https://api.usegoodai.com/v1/videos/task%2Fa/content";
const callFor = (scriptId: string) => ({
    groupId: "group", model, apiKey: "test-key", baseUrl: "https://api.usegoodai.com", systemPrompt: "", reasoningEffort: "auto" as const,
    scriptId, script: builtinCallScripts.find((script) => script.id === scriptId)!.source,
});
function setup(scriptId = "grok-video-generations") {
    events.length = 0;
    const call = callFor(scriptId);
    useConfigStore.setState({ config: { ...defaultConfig, videoPollSeconds: "0.001", channels: [{ id: "manual", name: "test", baseUrl: call.baseUrl,
        groups: [{ id: "group", name: "test", apiKey: call.apiKey, models: [{ name: model, capability: "video", scriptId }] }] }] } });
    return call;
}
const completed = (url = "/v1/videos/task%2Fa/content") => ({ status: "done", video: { url, respect_moderation: true } });

test("受保护地址严格绑定当前任务；外域公开链接不带鉴权下载", () => {
    assert.equal(grokContentUrl("/v1/videos/task%2Fa/content", taskId), content);
    assert.equal(grokContentUrl(content, taskId), content);
    assert.equal(grokContentUrl("https://cdn.example/video.mp4", taskId), undefined);
    for (const url of ["//evil.example/v1/videos/task%2Fa/content", "/v1/videos/other/content", "/bad", "/x/../v1/videos/task%2Fa/content", "/v1/videos/task%2Fa/content?q=1", content + "#x", "https://user:pass@api.usegoodai.com/v1/videos/task%2Fa/content"]) {
        assert.throws(() => grokContentUrl(url, taskId), { code: "MODEL_RESULT_MISSING" });
    }
});

for (const scriptId of ["grok-video-generations", "grok2api-video"]) {
    test(`${scriptId} 旧源码快照完成后下载 Blob，记录不带 Key`, async (t) => {
        const call = setup(scriptId);
        t.mock.method(axios, "request", async (request: any) => {
            assert.equal(request.method, "get");
            return { data: completed(), status: 200, headers: {}, config: request };
        });
        let gets = 0;
        t.mock.method(globalThis, "fetch", async (url: any, init: any) => {
            gets++;
            assert.equal(url, content);
            assert.equal(init.redirect, "error");
            assert.equal(init.headers.Authorization, "Bearer test-key");
            return new Response(videoBytes, { headers: { "Content-Type": "application/octet-stream" } });
        });
        const result = await adapter.queryVideoTask({ call, taskId });
        assert.equal(result.status, "completed");
        if (result.status === "completed") {
            assert.deepEqual(new Uint8Array(await result.result.blob!.arrayBuffer()), videoBytes);
            assert.equal(result.result.url, undefined);
        }
        assert.equal(gets, 1);
        assert.ok(events.some((event) => event.upstream?.some((request: any) => request.url === content && request.response?.bytes > 0)));
        assert.ok(!JSON.stringify(events).includes("test-key"));
    });
}

test("状态查询期间换 Key，不得发送成片 GET", async (t) => {
    const call = setup();
    t.mock.method(axios, "request", async (request: any) => {
        const next = structuredClone(useConfigStore.getState().config);
        next.channels[0].groups[0].apiKey = "changed";
        useConfigStore.setState({ config: next });
        return { data: completed(), status: 200, headers: {}, config: request };
    });
    t.mock.method(globalThis, "fetch", async () => { assert.fail("不应下载"); });
    await assert.rejects(adapter.queryVideoTask({ call, taskId }), { code: "MODEL_VIDEO_CONNECTION_CHANGED" });
});

test("成片下载期间改变地址或停止，不交付迟到结果", async (t) => {
    const call = setup();
    t.mock.method(axios, "request", async (request: any) => ({ data: completed(), status: 200, headers: {}, config: request }));
    t.mock.method(globalThis, "fetch", async () => {
        const next = structuredClone(useConfigStore.getState().config);
        next.channels[0].baseUrl = "https://changed.example";
        useConfigStore.setState({ config: next });
        return new Response(videoBytes, { headers: { "Content-Type": "video/mp4" } });
    });
    await assert.rejects(adapter.queryVideoTask({ call, taskId }), { code: "MODEL_VIDEO_CONNECTION_CHANGED" });
});

test("网络失败按原任务续查，整个过程无创建请求", async (t) => {
    const call = setup();
    let queries = 0;
    t.mock.method(axios, "request", async (request: any) => {
        queries++;
        assert.equal(request.method, "get");
        return { data: completed(), status: 200, headers: {}, config: request };
    });
    let downloads = 0;
    t.mock.method(globalThis, "fetch", async () => {
        if (++downloads === 1) throw new TypeError("fetch failed");
        return new Response(videoBytes, { headers: { "Content-Type": "video/mp4" } });
    });
    const result = await waitForVideoGenerationTask(useConfigStore.getState().config, { model: "group::" + model, id: taskId, scriptId: call.scriptId, script: call.script });
    assert.deepEqual(new Uint8Array(await result.blob!.arrayBuffer()), videoBytes);
    assert.equal(queries, 2);
    assert.equal(downloads, 2);
});

test("429 保留 Retry-After，HTML/空结果拒绝，取消保持 AbortError", async (t) => {
    const call = setup();
    t.mock.method(axios, "request", async (request: any) => ({ data: completed(), status: 200, headers: {}, config: request }));
    const mock = t.mock.method(globalThis, "fetch", async () => new Response(JSON.stringify({ error: { message: "busy" } }), { status: 429, headers: { "Retry-After": "3" } }));
    await assert.rejects(adapter.queryVideoTask({ call, taskId }), { code: "MODEL_LIMITED", message: "busy", retryAfterMs: 3000 });
    for (const response of [new Response("<html>failed</html>", { headers: { "Content-Type": "text/html" } }), new Response(null), new Response("<html>error</html>", { headers: { "Content-Type": "application/octet-stream" } }), new Response('{"status":"error","detail":"failed"}', { headers: { "Content-Type": "application/octet-stream" } }), new Response('"upstream error"', { headers: { "Content-Type": "application/octet-stream" } }), new Response("<Error>AccessDenied</Error>", { headers: { "Content-Type": "application/xml" } }), new Response("Access Denied", { headers: { "Content-Type": "application/octet-stream" } }), new Response(new TextEncoder().encode("Access Denied"))]) {
        mock.mock.mockImplementation(async () => response);
        await assert.rejects(adapter.queryVideoTask({ call, taskId }), { code: "MODEL_RESULT_MISSING" });
    }
    const controller = new AbortController();
    mock.mock.mockImplementation(async () => { controller.abort(); throw new DOMException("stop", "AbortError"); });
    await assert.rejects(adapter.queryVideoTask({ call, taskId }, { signal: controller.signal }), { name: "AbortError" });
});

test("无 MIME 的二进制成片仍交付，读体异常和迟到取消不作为成功", async (t) => {
    const call = setup();
    t.mock.method(axios, "request", async (request: any) => ({ data: completed(), status: 200, headers: {}, config: request }));
    const mock = t.mock.method(globalThis, "fetch", async () => new Response(videoBytes));
    assert.equal((await adapter.queryVideoTask({ call, taskId })).status, "completed");
    mock.mock.mockImplementation(async () => new Response(new ReadableStream({ start(controller) { controller.error(new TypeError("body failed")); } })));
    await assert.rejects(adapter.queryVideoTask({ call, taskId }), { code: "MODEL_NETWORK" });
    class UnreadableBlob extends Blob {
        override slice() { return new Blob(["{\u0000"]); }
        override text(): Promise<string> { return Promise.reject(new TypeError("full body failed")); }
    }
    mock.mock.mockImplementation(async () => ({ ok: true, status: 200, blob: async () => new UnreadableBlob([videoBytes]) }) as Response);
    await assert.rejects(adapter.queryVideoTask({ call, taskId }), { code: "MODEL_NETWORK" });
    const controller = new AbortController();
    mock.mock.mockImplementation(async () => ({ ok: false, status: 403, text: async () => { controller.abort(); return "forbidden"; } }) as Response);
    await assert.rejects(adapter.queryVideoTask({ call, taskId }, { signal: controller.signal }), { name: "AbortError" });
});

test("带 Emoji 和 Unicode 控制外字符的纯文本错误不能保存为成片", async (t) => {
    const call = setup();
    t.mock.method(axios, "request", async (request: any) => ({ data: completed(), status: 200, headers: {}, config: request }));
    const mock = t.mock.method(globalThis, "fetch", async () => new Response("内容审核未通过 😥", { headers: { "Content-Type": "application/octet-stream" } }));
    await assert.rejects(adapter.queryVideoTask({ call, taskId }), { code: "MODEL_RESULT_MISSING" });
    mock.mock.mockImplementation(async () => new Response("访问失败 👨‍👩‍👧‍👦".repeat(100), { headers: { "Content-Type": "application/octet-stream" } }));
    await assert.rejects(adapter.queryVideoTask({ call, taskId }), { code: "MODEL_RESULT_MISSING" });
});

test("同 ID 自定义/插件脚本与执行器保持同样优先级", async (t) => {
    const original = callFor("gemini-image");
    const custom = { ...builtinCallScripts.find((item) => item.id === original.scriptId)!, source: 'async function main() { return ["https://example.com/custom.png"]; }' };
    const plugin = { ...custom, source: 'async function main() { return ["https://example.com/plugin.png"]; }' };
    useCallScriptStore.setState({ scripts: [custom], pluginScripts: [plugin] });
    t.after(() => useCallScriptStore.setState({ scripts: [], pluginScripts: [] }));
    assert.equal(callScriptSource(original.scriptId), "custom");
    assert.equal(listCallScripts().filter((item) => item.id === original.scriptId).length, 1);
    assert.equal(listCallScripts().find((item) => item.id === original.scriptId)?.source, custom.source);
    assert.deepEqual(await adapter.generateImages({ call: { ...original, script: custom.source }, prompt: "test", images: [], options: {} as never }), ["https://example.com/custom.png"]);
    const call = setup();
    const task = { ...call, script: 'async function main() { return { status: "completed", result: { url: "/custom/result" } }; }' };
    t.mock.method(globalThis, "fetch", async () => { assert.fail("自定义查询不应进入内置下载"); });
    assert.equal((await adapter.queryVideoTask({ call: task, taskId })).status, "completed");
});

test("真实 model.call.finished 失败事件对内嵌 Data URL 脱敏，调用方保留原错误", async (t) => {
    setup();
    const { observeModels } = await import("../src/services/api/models/observe");
    const { executeModel } = await import("@infinite-canvas/model-runtime/execute");
    const script = builtinCallScripts.find((item) => item.id === "usegoodai-responses-image")!;
    let raw = "upstream: data:image/png;charset=utf-8;base64,%69VBORw0KGgoAAAANSUhEUgAAAAE=";
    t.mock.method(axios, "request", async (request: any) => ({ data: { error: { message: raw } }, status: 200, headers: {}, config: request }));
    const observed = observeModels({ ...adapter, generateImages: (request, options) => executeModel({ action: "image", call: request.call, config: request.call,
        scripts: useCallScriptStore.getState(), options: { count: 1 }, onUpstream: options?.onUpstream }, {
        mapUrl: (url) => url, toBlob: async () => new Blob(), toDataUrl: async () => "", toPublicUrl: async () => "",
    }) });
    const assertUncertain = () => assert.rejects(observed.generateImages({ call: { ...callFor(script.id), model: "nano-banana-2" }, prompt: "test", images: [], options: {} as never }), (error: Error & { code?: string }) => {
        assert.equal(error.code, "MODEL_RESULT_UNCERTAIN");
        assert.match(error.message, /先在主站核对原任务/);
        assert.ok(error.message.endsWith(raw));
        return true;
    });
    await assertUncertain();
    assert.equal(events.length, 1);
    assert.ok(!JSON.stringify(events[0]).includes("iVBORw0KGgo"));
    assert.ok(!JSON.stringify(events[0]).includes("VBORw0KGgo"));
    raw = "upstream: ![image](data:image/png,%89%50%4e%47%0d%0a%1a%0a)";
    await assertUncertain();
    assert.equal(events.length, 2);
    assert.ok(!JSON.stringify(events[1]).includes("%89%50%4e"));
    raw = "upstream: data:,%89%50%4e%47%0d%0a%1a%0a";
    await assertUncertain();
    assert.equal(events.length, 3);
    assert.ok(!JSON.stringify(events[2]).includes("%89%50%4e"));
    const gif = "R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";
    raw = `upstream: data:image/gif;base64,${gif}\ndata:image/gif;base64,${gif}\nDone.`;
    await assertUncertain();
    assert.ok(!JSON.stringify(events.at(-1)).includes(gif));
    assert.match(events.at(-1).errorMessage, /Done\.$/);
    const percent = [...Buffer.from(gif, "base64")].map((byte) => "%" + byte.toString(16).padStart(2, "0")).join("");
    raw = "error: data:image/gif," + percent.slice(0, 60) + "\n" + percent.slice(60) + "\nDone.";
    await assertUncertain();
    assert.ok(!JSON.stringify(events.at(-1)).includes(percent.slice(60, 90)));
    assert.match(events.at(-1).errorMessage, /Done\.$/);
});

test("同 ID 自定义视频不被目录中继或内置素材上传分支接管", async (t) => {
    t.mock.method(axios, "request", async () => { assert.fail("不应发内置请求"); });
    for (const scriptId of ["grok-video-generations", "usegoodai-video"]) {
        setup(scriptId);
        const custom = { ...builtinCallScripts.find((item) => item.id === scriptId)!, source: 'async function main(params) { return { id: "custom-task" }; }' };
        useCallScriptStore.setState({ scripts: [custom] });
        const config = structuredClone(useConfigStore.getState().config);
        config.videoModel = "group::" + model;
        config.videoSeconds = "6.5";
        config.channels[0].groups[0].models[0].videoSpec = spec;
        useConfigStore.setState({ config });
        const task = await createVideoGenerationTask(config, "test", [], { beforeSubmit: async () => { assert.fail("不能进入内置上传分支"); } });
        assert.equal(task.id, "custom-task");
        assert.equal(task.scriptId, scriptId);
        assert.equal(task.script, custom.source);
    }
    useCallScriptStore.setState({ scripts: [] });
});

test("Grok 图片编辑保留同 ID 自定义来源，目标脚本被覆盖也不自动切换", async (t) => {
    const { requestGeneration } = await import("../src/services/api/image");
    t.after(() => useCallScriptStore.setState({ scripts: [], pluginScripts: [] }));
    let requests = 0;
    t.mock.method(axios, "request", async (request: any) => {
        requests++;
        assert.equal(request.url, "https://api.usegoodai.com/v1/images/edits");
        assert.deepEqual(request.data.image, { type: "image_url", url: "https://example.com/reference.png" });
        return { data: { data: [{ url: "https://example.com/builtin.png" }] }, status: 200, headers: {}, config: request };
    });
    for (const field of ["scripts", "pluginScripts"] as const) {
        for (const overriddenId of ["grok-image", "openai-image"]) {
            setup("grok-image");
            const custom = { ...builtinCallScripts.find((item) => item.id === overriddenId)!, source: 'async function main() { return ["https://example.com/custom.png"]; }' };
            useCallScriptStore.setState({ scripts: [], pluginScripts: [], [field]: [custom] });
            const config = structuredClone(useConfigStore.getState().config);
            config.model = "group::grok-imagine-image-2.0";
            config.channels[0].groups[0].models = [{ name: "grok-imagine-image-2.0", capability: "image", scriptId: "grok-image" }];
            useConfigStore.setState({ config });
            const result = await requestGeneration(config, "test", undefined, [{ url: "https://example.com/reference.png" }]);
            assert.equal(result[0].dataUrl, overriddenId === "grok-image" ? "https://example.com/custom.png" : "https://example.com/builtin.png");
        }
    }
    assert.equal(requests, 2);
});

test("通用视频被自定义覆盖时，默认 Grok 不显示或误用中继规格", async () => {
    const { getUseGoodAIVideoCatalog } = await import("../src/services/api/usegoodai-video-references");
    const custom = { ...builtinCallScripts.find((item) => item.id === "usegoodai-video")!, source: "async function main() {}" };
    useCallScriptStore.setState({ scripts: [custom] });
    const { spec: catalog, mainRelay } = getUseGoodAIVideoCatalog({ name: model, capability: "video", scriptId: "grok-video-generations", videoSpec: spec });
    assert.deepEqual({ spec: catalog, mainRelay }, { spec: undefined, mainRelay: false });
    useCallScriptStore.setState({ scripts: [] });
});

test("已保存手工 Web Nano 在装载用的统一构造路径修正，自定义保留", () => {
    const channel = createModelChannel({ baseUrl: "https://api.usegoodai.com", groups: [{ id: "g", name: "g", apiKey: "fake", models: [
        { name: "nano-banana-2", capability: "image", scriptId: "gemini-image" },
        { name: "nano-banana-pro", capability: "image", scriptId: "custom" },
    ] }] });
    assert.equal(channel.groups[0].models[0].scriptId, "usegoodai-responses-image");
    assert.equal(channel.groups[0].models[1].scriptId, "custom");
    useCallScriptStore.setState({ scripts: [], removedBuiltinIds: [], pluginScripts: [] });
});

test("新单不适用检查不阻断旧任务快照续查", async () => {
    const call = { ...setup("wan-video"), script: 'async function main() { return { status: "pending" }; }' };
    assert.deepEqual(await adapter.queryVideoTask({ call, taskId }), { status: "pending" });
    await assert.rejects(adapter.createVideoTask({ call: callFor("wan-video"), prompt: "test", images: [], options: {} as never }), { code: "MODEL_PARAMETER_INVALID" });
});

test("公开成片直接保留原 URL，不使用模型 Key 下载", async (t) => {
    const call = setup();
    const url = "https://cdn.example/video.mp4";
    t.mock.method(axios, "request", async (request: any) => ({ data: completed(url), status: 200, headers: {}, config: request }));
    t.mock.method(globalThis, "fetch", async () => { assert.fail("公开链接应留给原媒体读取路径"); });
    assert.deepEqual(await adapter.queryVideoTask({ call, taskId }), { status: "completed", result: { url, mimeType: "video/mp4" } });
});

const guard = { isCurrent: () => true };
const connection = { accountId: "1", groupId: "1", groupName: "test", apiKey: "test-key", purpose: "image" as const, protocol: "model-list" as const, modelId: "nano-banana-2" };
const managedId = "usegoodai-managed:1:1";
const spec: VideoRelaySpec = { protocol: "openai_video_relay", combinations: [{ resolution: "720p", seconds: { values: [6] }, references: { max_images: 1, max_videos: 0, max_audios: 0, max_total: 1 } }] };
async function reconnect() {
    return connectUseGoodAI(connection, guard, await readUseGoodAISnapshot("1", "1", "image"));
}
async function savedModel(name: string) {
    return (await readUseGoodAIAccount("1")).channels[0].groups[0].models.find((item) => item.name === name)!;
}

test("显式画图目标重连保留手选，隐藏默认不提前失败；视频自动与手选分别合并", async () => {
    await new Promise<void>((resolve, reject) => {
        const request = indexedDB.open("infinite-canvas-v1", 1);
        request.onupgradeneeded = () => request.result.createObjectStore("channels");
        request.onerror = () => reject(request.error);
        request.onsuccess = () => {
            const tx = request.result.transaction("channels", "readwrite");
            tx.objectStore("channels").put([], "channels");
            tx.oncomplete = () => { request.result.close(); resolve(); };
        };
    });
    const existingNanoVideo = "nano-banana-pro";
    const relayNanoVideo = "nano-banana-grok-video-demo";
    const restoredAccount = "18";
    const restoredId = `usegoodai-managed:${restoredAccount}:1`;
    await openUseGoodAIAccount(restoredAccount, guard);
    await updateUseGoodAIAccount(restoredAccount, guard, (record) => ({ ...record,
        selected: { image: { channelId: restoredId, modelId: connection.modelId, explicit: true } }, channels: [{
        id: restoredId, name: "test", baseUrl: "https://api.usegoodai.com", groups: [{ id: restoredId, name: "test", apiKey: "test-key", models: [
            { name: connection.modelId, capability: "image", scriptId: "usegoodai-responses-image" },
            { name: relayNanoVideo, capability: "video", scriptId: "usegoodai-video", videoSpec: spec },
        ] }],
    }] }));
    await activateUseGoodAIAccount(restoredAccount, guard);
    const savedRestoredVideo = async () => (await readUseGoodAIAccount(restoredAccount)).channels[0].groups[0].models.find(({ name }) => name === relayNanoVideo);
    const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
    Object.defineProperty(globalThis, "window", { configurable: true, value: Object.assign(new EventTarget(), { requestIdleCallback: (run: () => void) => run() }) });
    const beforeRefresh = catalogLoads;
    try {
        catalogNames = [connection.modelId, relayNanoVideo];
        catalogSpecs = new Map();
        unverifiedVideo = new Set([relayNanoVideo]);
        await refreshUseGoodAIModels();
        assert.equal((await savedRestoredVideo())?.capability, "video");
        catalogSpecs = undefined;
        catalogNames = [connection.modelId];
        await refreshUseGoodAIModels();
        assert.equal(catalogLoads, beforeRefresh + 2);
        assert.equal((await savedRestoredVideo())?.capability, "video");
        catalogNames = [connection.modelId, relayNanoVideo];
        catalogSpecs = new Map([[connection.modelId, spec]]);
        unverifiedVideo = undefined;
        await refreshUseGoodAIModels();
        assert.equal(catalogLoads, beforeRefresh + 3);
        assert.equal((await readUseGoodAIAccount(restoredAccount)).selected.image?.modelId, relayNanoVideo);
        assert.equal(useConfigStore.getState().config.imageModel, `${restoredId}::${relayNanoVideo}`);
        const partialNano = "nano-banana-runway-new";
        catalogNames = [partialNano];
        catalogSpecs = new Map();
        videoComplete = false;
        await refreshUseGoodAIModels();
        assert.equal(catalogLoads, beforeRefresh + 4);
        assert.equal((await savedRestoredVideo())?.capability, "image");
        const restored = await readUseGoodAIAccount(restoredAccount);
        assert.equal(restored.channels[0].groups[0].models.find(({ name }) => name === partialNano)?.capability, "image");
        useConfigStore.setState(({ config }) => ({ config: { ...config, imageModel: `${restoredId}::${connection.modelId}` } }));
        showUseGoodAIChannels({ ...restored, selected: {} });
        assert.equal(useConfigStore.getState().config.imageModel, `${restoredId}::${relayNanoVideo}`);
        await updateUseGoodAIAccount(restoredAccount, guard, (account) => ({ ...account, selected: {} }));
        useConfigStore.setState(({ config }) => ({ config: { ...config, channels: restored.channels, imageModel: "" } }));
        showUseGoodAIChannels({ ...restored, selected: {} });
        assert.equal(useConfigStore.getState().startupImageFallback, `${restoredId}::${relayNanoVideo}`);
        catalogNames = [connection.modelId, partialNano];
        catalogSpecs = new Map([[connection.modelId, spec]]);
        videoComplete = true;
        await refreshUseGoodAIModels();
        assert.equal((await readUseGoodAIAccount(restoredAccount)).selected.image, undefined);
        assert.equal(useConfigStore.getState().startupImageFallback, `${restoredId}::${partialNano}`);
        const manual = createModelChannel({ id: "manual-image", name: "manual", baseUrl: "https://api.usegoodai.com", groups: [{
            id: "manual-image", name: "manual", apiKey: "manual-key", models: [{ name: "gpt-image-2", capability: "image", scriptId: "openai-image" }],
        }] });
        useConfigStore.setState(({ config }) => ({ config: { ...config, channels: [...config.channels, manual], imageModel: `${restoredId}::${connection.modelId}` } }));
        showUseGoodAIChannels({ ...restored, selected: { image: null } });
        assert.equal(useConfigStore.getState().config.imageModel, "");
        await updateChannels([{ ...manual, name: "renamed" }]);
        assert.equal(useConfigStore.getState().config.imageModel, "");
        showUseGoodAIChannels({ ...restored, selected: { image: null } });
        assert.equal(useConfigStore.getState().config.imageModel, "");
        await updateUseGoodAIAccount(restoredAccount, guard, (account) => ({ ...account, selected: { image: null } }));
        savedChannels = [manual];
        useConfigStore.setState({ blockAutomaticImage: false });
        assert.equal(await readUseGoodAIHasImageSelection(), true);
        Object.defineProperty(globalThis, "location", { configurable: true, value: new URL("https://canvas.example/") });
        await loadChannelConfig(await readUseGoodAIHasImageSelection());
        assert.equal(useConfigStore.getState().config.imageModel, "");
    } finally {
        if (previousWindow) Object.defineProperty(globalThis, "window", previousWindow);
        else Reflect.deleteProperty(globalThis, "window");
        catalogSpecs = new Map([[model, spec], [existingNanoVideo, spec], [relayNanoVideo, spec]]);
        unverifiedVideo = undefined;
        videoComplete = true;
        savedChannels = [];
        catalogNames = [connection.modelId, model, existingNanoVideo, relayNanoVideo];
    }
    await activateUseGoodAIAccount("1", guard);
    assert.equal(await reconnect(), undefined);
    videoComplete = false;
    const validNames = catalogNames;
    catalogNames = [connection.modelId, model];
    assert.equal(await reconnect(), undefined);
    assert.equal((await savedModel(model)).capability, "video");
    catalogNames = validNames;
    videoComplete = true;
    const imageScript = { ...builtinCallScripts.find((item) => item.id === "openai-image")!, id: "custom-image" };
    const videoScript = { ...builtinCallScripts.find((item) => item.id === "openai-video")!, id: "custom-video" };
    useCallScriptStore.setState({ scripts: [imageScript, videoScript], removedBuiltinIds: ["usegoodai-responses-image"] });
    await selectUseGoodAIModelScript(managedId, { ...await savedModel(connection.modelId), scriptId: imageScript.id });
    await selectUseGoodAIModelScript(managedId, { ...await savedModel(existingNanoVideo), scriptId: videoScript.id });
    assert.equal(await reconnect(), undefined);
    assert.equal((await savedModel(connection.modelId)).scriptId, imageScript.id);
    assert.equal((await savedModel(model)).scriptId, "usegoodai-video");
    assert.equal((await savedModel(relayNanoVideo)).scriptId, "usegoodai-video");
    const guessedVideo = "nano-banana-pro-runway-preview";
    catalogNames.push(guessedVideo);
    catalogSpecs = undefined;
    assert.equal(await reconnect(), undefined);
    assert.equal((await savedModel(guessedVideo)).capability, "image");
    assert.equal((await savedModel(relayNanoVideo)).scriptId, "usegoodai-video");
    assert.deepEqual((await savedModel(relayNanoVideo)).videoSpec, spec);
    assert.equal((await savedModel(existingNanoVideo)).scriptId, videoScript.id);
    assert.equal(await connectUseGoodAI({ ...connection, modelId: existingNanoVideo }, guard, await readUseGoodAISnapshot("1", "1", "image")), "NO_USABLE_MODELS");
    assert.equal((await savedModel(existingNanoVideo)).capability, "video");
    catalogSpecs = new Map();
    catalogNames = ["a-video", ...catalogNames];
    useCallScriptStore.setState({ removedBuiltinIds: ["openai-video"] });
    useConfigStore.setState(({ config }) => ({ config: {
        ...config, channels: config.channels.filter(({ id }) => id === managedId), videoModel: `${managedId}::${relayNanoVideo}`,
    } }));
    assert.equal(await connectUseGoodAI({ accountId: "1", groupId: "1", groupName: "test", apiKey: "new-key" }, guard, await readUseGoodAISnapshot("1", "1")), undefined);
    assert.equal((await readUseGoodAIAccount("1")).channels[0].groups[0].apiKey, "new-key");
    const rotatedConfig = useConfigStore.getState().config;
    assert.equal(findGroupModel(rotatedConfig, rotatedConfig.videoModel)?.model?.name, model);
    assert.equal(Boolean(getModelConfigIssue(rotatedConfig, rotatedConfig.videoModel)), false);
    assert.equal(await reconnect(), undefined);
    for (const name of [guessedVideo, existingNanoVideo, relayNanoVideo]) {
        assert.deepEqual(await savedModel(name), { name, capability: "image", scriptId: "usegoodai-responses-image" });
    }
    assert.equal((await savedModel(model)).scriptId, "grok-video-generations");
    useCallScriptStore.setState({ removedBuiltinIds: [] });
    catalogSpecs = undefined;
    assert.equal(await connectUseGoodAI({ ...connection, modelId: guessedVideo }, guard, await readUseGoodAISnapshot("1", "1", "image")), undefined);
    assert.equal((await savedModel(guessedVideo)).capability, "image");
    const { modelId: _model, ...byPurpose } = connection;
    catalogNames = [guessedVideo, model];
    assert.equal(await connectUseGoodAI(byPurpose, guard, await readUseGoodAISnapshot("1", "1", "image")), undefined);
    assert.equal((await readUseGoodAIAccount("1")).selected.image?.modelId, guessedVideo);
    catalogNames = [connection.modelId, guessedVideo, model, existingNanoVideo, relayNanoVideo];
    assert.equal(await reconnect(), undefined);
    for (const scriptId of ["grok2api-video", "seedance-video"]) {
        await selectUseGoodAIModelScript(managedId, { ...await savedModel(model), scriptId });
        catalogSpecs = new Map([[model, spec]]);
        assert.equal(await reconnect(), undefined);
        assert.equal((await savedModel(model)).scriptId, scriptId);
        assert.deepEqual((await savedModel(model)).videoSpec, spec);
    }
    await selectUseGoodAIModelScript(managedId, { ...await savedModel(model), scriptId: "grok-video-generations" });
    const overriddenRelay = { ...builtinCallScripts.find((item) => item.id === "usegoodai-video")!, source: "async function main() {}" };
    useCallScriptStore.setState({ scripts: [imageScript, overriddenRelay] });
    assert.equal(await reconnect(), undefined);
    assert.equal((await savedModel(model)).scriptId, "grok-video-generations");
    useCallScriptStore.setState({ scripts: [imageScript] });
    await selectUseGoodAIModelScript(managedId, { ...await savedModel(model), scriptId: "seedance-video" });
    const textConnection = { ...connection, purpose: "text" as const, protocol: "responses" as const, modelId: "gpt-test" };
    catalogNames.push(textConnection.modelId);
    catalogSpecs = new Map([[model, spec], [connection.modelId, spec]]);
    useConfigStore.setState(({ config }) => ({ config: { ...config, imageModel: `${managedId}::${connection.modelId}` } }));
    assert.equal(await connectUseGoodAI(textConnection, guard, await readUseGoodAISnapshot("1", "1", "text")), undefined);
    assert.equal((await savedModel(textConnection.modelId)).scriptId, "openai-text");
    assert.equal((await savedModel(model)).scriptId, "seedance-video");
    assert.equal((await readUseGoodAIAccount("1")).selected.image?.modelId, guessedVideo);
    assert.equal(useConfigStore.getState().config.imageModel, `${managedId}::${guessedVideo}`);
    catalogSpecs = new Map([[model, spec]]);
    assert.equal(await reconnect(), undefined);
    catalogSpecs = new Map([[model, spec], [connection.modelId, spec]]);
    useConfigStore.setState(({ config }) => ({ config: { ...config, imageModel: `${managedId}::${connection.modelId}` } }));
    assert.equal(await connectUseGoodAI({ accountId: "1", groupId: "1", groupName: "test", apiKey: "test-key" }, guard, await readUseGoodAISnapshot("1", "1")), undefined);
    assert.equal((await savedModel(connection.modelId)).capability, "video");
    assert.equal((await readUseGoodAIAccount("1")).selected.image?.modelId, guessedVideo);
    assert.equal(useConfigStore.getState().config.imageModel, `${managedId}::${guessedVideo}`);
    useCallScriptStore.setState({ scripts: [], removedBuiltinIds: [] });
});

test("主站成片仅在顶层 INVALID_API_KEY 时记录原 Key 失效，嵌套上游 401 不误标", async (t) => {
    const call = { ...callFor("grok2api-video"), groupId: managedId };
    t.mock.method(axios, "request", async (request: any) => ({ data: completed(), status: 200, headers: {}, config: request }));
    const mock = t.mock.method(globalThis, "fetch", async () => new Response(JSON.stringify({ error: { code: "invalid_api_key", message: "upstream" } }), { status: 401 }));
    await assert.rejects(adapter.queryVideoTask({ call, taskId }), { code: "MODEL_INVALID_KEY" });
    assert.equal((await readUseGoodAIAccount("1")).invalidChannelIds?.includes(managedId) ?? false, false);
    mock.mock.mockImplementation(async () => new Response(JSON.stringify({ code: "INVALID_API_KEY", message: "gateway" }), { status: 401 }));
    await assert.rejects(adapter.queryVideoTask({ call, taskId }), { code: "MODEL_AUTH" });
    assert.ok((await readUseGoodAIAccount("1")).invalidChannelIds?.includes(managedId));
});

test("受管首次导入不把 Nano 或 Gemini 自动接到同 ID 覆盖脚本", async (t) => {
    t.after(() => useCallScriptStore.setState({ scripts: [], pluginScripts: [] }));
    for (const [index, field] of ["scripts", "pluginScripts"].entries()) {
        const replacements = ["usegoodai-responses-image", "openai-image"].map((id) => ({ ...builtinCallScripts.find((script) => script.id === id)!, source: 'async function main() { return ["https://example.com/custom.png"]; }' }));
        useCallScriptStore.setState({ scripts: [], pluginScripts: [], [field]: replacements });
        const accountId = String(index + 2);
        catalogNames = ["nano-banana-2", "gemini-image-preview"];
        catalogSpecs = new Map();
        await activateUseGoodAIAccount(accountId, guard);
        assert.equal(await connectUseGoodAI({ ...connection, accountId }, guard), "NO_USABLE_MODELS");
        assert.equal((await readUseGoodAIAccount(accountId)).channels.length, 0);
    }
});

test("受管新 Nano 使用可用兼容内置脚本，不接入被覆盖的旧默认", async (t) => {
    t.after(() => useCallScriptStore.setState({ scripts: [], pluginScripts: [] }));
    for (const [index, field] of ["scripts", "pluginScripts"].entries()) {
        const custom = { ...builtinCallScripts.find((script) => script.id === "gemini-image")!, source: "async function main() { return []; }" };
        useCallScriptStore.setState({ scripts: [], pluginScripts: [], [field]: [custom] });
        const accountId = String(index + 4);
        catalogNames = ["nano-banana-2"];
        catalogSpecs = new Map();
        await activateUseGoodAIAccount(accountId, guard);
        assert.equal(await connectUseGoodAI({ ...connection, accountId }, guard), undefined);
        assert.equal((await readUseGoodAIAccount(accountId)).channels[0].groups[0].models[0].scriptId, "usegoodai-responses-image");
    }
});

test("手工组的 Nano 改判后默认图和节点编辑不会自动使用另一组密钥", async (t) => {
    const { prepareImageRequest } = await import("../src/services/api/image");
    const previous = useConfigStore.getState().config;
    t.after(() => useConfigStore.setState({ config: previous }));
    const imageModel = { name: "gpt-image-2", capability: "image" as const, scriptId: "openai-image" };
    const make = (id: string, models: import("@infinite-canvas/shared/channels").ChannelModel[]) => createModelChannel({
        id, name: id, baseUrl: "https://api.usegoodai.com", groups: [{ id, name: id, apiKey: id, models }],
    });
    const before = make("group-a", [{ name: "nano-banana-2", capability: "image", scriptId: "usegoodai-responses-image" }]);
    const other = make("group-b", [imageModel]);
    const latest = make("group-a", [{ name: "nano-banana-2", capability: "video", scriptId: "usegoodai-video" }]);
    const current = "group-a::nano-banana-2";
    useConfigStore.setState({ config: { ...defaultConfig, imageModel: current, channels: [before, other] } });
    await updateChannels([latest, other]);
    showUseGoodAIChannels(await readUseGoodAIAccount("5"));
    const config = useConfigStore.getState().config;
    assert.equal(config.imageModel, current);
    await assert.rejects(prepareImageRequest(config, "test"), { code: "MODEL_CONFIG_MISSING" });
    assert.equal(resolveModelForCapability({ ...config, imageModel: "group-b::gpt-image-2" }, current, "image"), "");
    const changedToText = make("group-a", [{ name: "nano-banana-2", capability: "text", scriptId: "openai-text" }]);
    assert.equal(resolveModelForCapability({ ...config, imageModel: "group-b::gpt-image-2", channels: [changedToText, other] }, current, "image"), "");
    const unrelatedVideo = make("video-b", [{ name: "grok-video-test", capability: "video", scriptId: "grok2api-video" }]);
    useConfigStore.getState().updateConfig("videoModel", current);
    await updateChannels([before, other, unrelatedVideo]);
    assert.equal(useConfigStore.getState().config.videoModel, current);
    await assert.rejects(prepareVideoGeneration(useConfigStore.getState().config, "test"), { code: "MODEL_CONFIG_MISSING" });
    useConfigStore.getState().updateConfig("audioModel", current);
    const unrelatedAudio = make("audio-b", [{ name: "muse-tts", capability: "audio", scriptId: "openai-audio" }]);
    await updateChannels([before, other, unrelatedAudio]);
    assert.equal(useConfigStore.getState().config.audioModel, current);
    await updateChannels([make("group-a", [...latest.groups[0].models,
        { name: "gemini-legacy", capability: "image", scriptId: "gemini-image" }, imageModel]), other]);
    assert.equal(useConfigStore.getState().config.imageModel, "group-a::gpt-image-2");
    const restored = await readUseGoodAIAccount("5");
    showUseGoodAIChannels(restored);
    assert.equal(useConfigStore.getState().config.imageModel, "group-a::gpt-image-2");
    const managedA = "usegoodai-managed:5:2";
    showUseGoodAIChannels({ ...restored, channels: [...restored.channels, make(managedA, before.groups[0].models)] });
    useConfigStore.setState(({ config }) => ({ config: { ...config, imageModel: `${managedA}::nano-banana-2` } }));
    const changed = { ...restored, channels: [...restored.channels, make(managedA, [...latest.groups[0].models, imageModel])] };
    showUseGoodAIChannels(changed);
    showUseGoodAIChannels(changed);
    assert.equal(useConfigStore.getState().config.imageModel, `${managedA}::gpt-image-2`);
    useConfigStore.setState(({ config }) => ({ config: { ...config, imageModel: `${managedA}::nano-banana-2` } }));
    const removed = { ...restored, channels: [...restored.channels, make(managedA, [imageModel])] };
    showUseGoodAIChannels({ ...removed, selected: { image: { channelId: managedA, modelId: "gpt-image-2.6-sunburst" } } });
    assert.equal(useConfigStore.getState().config.imageModel, `${managedA}::gpt-image-2`);
    await updateChannels([other, unrelatedAudio]);
    showUseGoodAIChannels({ ...restored, channels: [...restored.channels, make(managedA, [imageModel,
        { name: "nano-banana-voice", capability: "audio", scriptId: "openai-audio" }])] });
    useConfigStore.getState().updateConfig("audioModel", `${managedA}::nano-banana-voice`);
    showUseGoodAIChannels(removed);
    assert.equal(useConfigStore.getState().config.audioModel, `${managedA}::nano-banana-voice`);
    const noSavedGroup = { ...removed, selected: { image: null } };
    showUseGoodAIChannels(noSavedGroup);
    assert.equal(useConfigStore.getState().config.imageModel, `${managedA}::gpt-image-2`);
    savedChannels = [other];
    t.after(() => { savedChannels = []; });
    await updateUseGoodAIAccount("5", guard, () => noSavedGroup);
    await loadChannelConfig(await readUseGoodAIHasImageSelection());
    showUseGoodAIChannels(noSavedGroup);
    assert.equal(useConfigStore.getState().config.imageModel, `${managedA}::gpt-image-2`);
    await updateUseGoodAIAccount("5", guard, () => restored);
    useConfigStore.getState().updateConfig("imageModel", "");
    await loadChannelConfig(await readUseGoodAIHasImageSelection());
    assert.equal(useConfigStore.getState().config.imageModel, "");
    showUseGoodAIChannels(restored);
    const restoredImage = `${restored.selected.image!.channelId}::${restored.selected.image!.modelId}`;
    assert.equal(useConfigStore.getState().config.imageModel, restoredImage);
    useConfigStore.getState().updateConfig("imageModel", "");
    await loadChannelConfig(true);
    showUseGoodAIChannels({ ...restored, channels: [], selected: {} });
    assert.equal(useConfigStore.getState().config.imageModel, "group-b::gpt-image-2");
    useConfigStore.getState().updateConfig("quality", "high");
    const savedDefault = () => [...preferences.values()].map((value) => JSON.parse(value)).find(({ state }) => state.config).state.config.imageModel;
    assert.equal(savedDefault(), "");
    savedChannels = [make("group-b", before.groups[0].models)];
    useConfigStore.getState().updateConfig("imageModel", "");
    await loadChannelConfig(false);
    assert.equal(useConfigStore.getState().config.imageModel, "group-b::nano-banana-2");
    await updateChannels([make("group-b", [...latest.groups[0].models, imageModel])]);
    assert.equal(useConfigStore.getState().config.imageModel, "group-b::gpt-image-2");
    assert.equal(savedDefault(), "");
    savedChannels = [other];
    showUseGoodAIChannels(restored);
    assert.equal(useConfigStore.getState().config.imageModel, restoredImage);
    useConfigStore.getState().updateConfig("imageModel", "");
    await loadChannelConfig(false);
    assert.equal(useConfigStore.getState().config.imageModel, "group-b::gpt-image-2");
    showUseGoodAIChannels(restored);
    assert.equal(useConfigStore.getState().config.imageModel, restoredImage);
    const invalid = { ...restored, channels: [make(restored.selected.image!.channelId, [
        { name: "nano-banana-different", capability: "image", scriptId: "deleted-script" }, ...restored.channels[0].groups[0].models,
    ])] };
    useConfigStore.getState().updateConfig("imageModel", `${restored.selected.image!.channelId}::nano-banana-different`);
    showUseGoodAIChannels(invalid);
    assert.equal(useConfigStore.getState().config.imageModel, restoredImage);
    useConfigStore.getState().updateConfig("imageModel", "group-b::gpt-image-2");
    showUseGoodAIChannels(restored, { replaceImage: true });
    const explicit = useConfigStore.getState().config.imageModel;
    assert.notEqual(explicit, "group-b::gpt-image-2");
    await useConfigStore.persist.rehydrate();
    assert.equal(useConfigStore.getState().config.imageModel, explicit);
});

test("显式 Responses 文本接入拒绝被覆盖的强制脚本，不写入渠道", async (t) => {
    t.after(() => useCallScriptStore.setState({ scripts: [], pluginScripts: [] }));
    for (const [index, field] of ["scripts", "pluginScripts"].entries()) {
        const custom = { ...builtinCallScripts.find((script) => script.id === "openai-text")!, source: "async function main() { return 'custom'; }" };
        useCallScriptStore.setState({ scripts: [], pluginScripts: [], [field]: [custom] });
        const accountId = String(index + 6);
        catalogNames = ["gpt-test"];
        catalogSpecs = new Map();
        await activateUseGoodAIAccount(accountId, guard);
        assert.equal(await connectUseGoodAI({ ...connection, accountId, purpose: "text", protocol: "responses", modelId: "gpt-test" }, guard), "NO_USABLE_MODELS");
        assert.equal((await readUseGoodAIAccount(accountId)).channels.length, 0);
    }
});
