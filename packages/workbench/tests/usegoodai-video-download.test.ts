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
let catalogSpecs = new Map<string, VideoRelaySpec>();
initializeChannels({ load: async () => [], save: async (value) => value, listModels: async (_channel, _group, _format, _signal, onVideoModels) => {
    onVideoModels?.(catalogSpecs);
    return catalogNames;
} });
Object.defineProperty(globalThis, "indexedDB", { value: indexedDB, configurable: true });
Object.defineProperty(navigator, "locks", { value: { request: async (_name: string, _options: unknown, action: () => unknown) => action() }, configurable: true });
const { createBrowserModels, grokContentUrl } = await import("../src/services/api/models/browser");
const { useConfigStore, defaultConfig, createModelChannel } = await import("../src/stores/use-config-store");
const { useCallScriptStore, listCallScripts, callScriptSource } = await import("../src/stores/use-call-script-store");
const { activatePlugin, deactivatePlugin } = await import("../src/lib/plugins/runtime");
const events: any[] = [];
await activatePlugin({ name: "test-recorder", version: "1.0.0", infiniteCanvas: { id: "test-recorder", name: "test", client: "test.js" } }, {
    setup(ctx) { ctx.on("model.call.finished", (event) => events.push(event)); },
});
after(() => deactivatePlugin("test-recorder"));
const { initializeModels } = await import("../src/services/api/models/runtime");
const { waitForVideoGenerationTask, createVideoGenerationTask } = await import("../src/services/api/video");
const { activateUseGoodAIAccount, connectUseGoodAI, readUseGoodAISnapshot, selectUseGoodAIModelScript } = await import("../src/services/channels/usegoodai");
const { readUseGoodAIAccount } = await import("../src/services/channels/usegoodai-storage");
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
    await assert.rejects(observed.generateImages({ call: { ...callFor(script.id), model: "nano-banana-2" }, prompt: "test", images: [], options: {} as never }), { message: raw });
    assert.equal(events.length, 1);
    assert.ok(!JSON.stringify(events[0]).includes("iVBORw0KGgo"));
    assert.ok(!JSON.stringify(events[0]).includes("VBORw0KGgo"));
    raw = "upstream: ![image](data:image/png,%89%50%4e%47%0d%0a%1a%0a)";
    await assert.rejects(observed.generateImages({ call: { ...callFor(script.id), model: "nano-banana-2" }, prompt: "test", images: [], options: {} as never }), { message: raw });
    assert.equal(events.length, 2);
    assert.ok(!JSON.stringify(events[1]).includes("%89%50%4e"));
    raw = "upstream: data:,%89%50%4e%47%0d%0a%1a%0a";
    await assert.rejects(observed.generateImages({ call: { ...callFor(script.id), model: "nano-banana-2" }, prompt: "test", images: [], options: {} as never }), { message: raw });
    assert.equal(events.length, 3);
    assert.ok(!JSON.stringify(events[2]).includes("%89%50%4e"));
    const gif = "R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";
    raw = `upstream: data:image/gif;base64,${gif}\ndata:image/gif;base64,${gif}\nDone.`;
    await assert.rejects(observed.generateImages({ call: { ...callFor(script.id), model: "nano-banana-2" }, prompt: "test", images: [], options: {} as never }), { message: raw });
    assert.ok(!JSON.stringify(events.at(-1)).includes(gif));
    assert.match(events.at(-1).errorMessage, /Done\.$/);
    const percent = [...Buffer.from(gif, "base64")].map((byte) => "%" + byte.toString(16).padStart(2, "0")).join("");
    raw = "error: data:image/gif," + percent.slice(0, 60) + "\n" + percent.slice(60) + "\nDone.";
    await assert.rejects(observed.generateImages({ call: { ...callFor(script.id), model: "nano-banana-2" }, prompt: "test", images: [], options: {} as never }), { message: raw });
    assert.ok(!JSON.stringify(events.at(-1)).includes(percent.slice(60, 90)));
    assert.match(events.at(-1).errorMessage, /Done\.$/);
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



test("公开成片直接保留原 URL，不使用模型 Key 下载", async (t) => {
    const call = setup();
    const url = "https://cdn.example/video.mp4";
    t.mock.method(axios, "request", async (request: any) => ({ data: completed(url), status: 200, headers: {}, config: request }));
    t.mock.method(globalThis, "fetch", async () => { assert.fail("公开链接应留给原媒体读取路径"); });
    assert.deepEqual(await adapter.queryVideoTask({ call, taskId }), { status: "completed", result: { url, mimeType: "video/mp4" } });
});

