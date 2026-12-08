import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import http from "node:http";
import https from "node:https";
const axiosPackage = createRequire(new URL("../../model-runtime/package.json", import.meta.url)).resolve("axios/package.json");
const { default: axios } = await import(new URL("./index.js", pathToFileURL(axiosPackage)).href);
import { beforeEach, test } from "node:test";
import { createMemoryStorage } from "./helpers/storage";
import { initializeStorage, storage } from "../src/services/storage/runtime";
import { initializeNetwork } from "../src/services/network/runtime";
import { initializeChannels } from "../src/services/channels/runtime";
import { initializeModels } from "../src/services/api/models/runtime";
import { videoReferenceChoices, videoScriptMismatch, videoCatalogMismatch } from "../src/lib/video-relay";
import { validateUseGoodAIReferences } from "../src/services/api/usegoodai-reference-validation";
import type { VideoRelaySpec } from "@infinite-canvas/shared/channels";

initializeStorage(createMemoryStorage());
initializeNetwork({ kind: "browser", url: (url) => url });
let catalog = new Map<string, VideoRelaySpec>();
let failure: Error | undefined;
let reads = 0;
let beforeCatalogResponse: (() => void) | undefined;
const catalogReplies: (() => Promise<Map<string, VideoRelaySpec>>)[] = [];
initializeChannels({ load: async () => [], save: async (value) => value, listModels: async (_channel, _group, _format, _signal, receive) => {
    reads++;
    if (failure) throw failure;
    beforeCatalogResponse?.();
    receive?.(catalogReplies.length ? await catalogReplies.shift()!() : catalog);
    return ["test-video"];
} });
let submissions = 0;
let lastRequest: unknown;
initializeModels({ generateImages: async () => [], generateAudio: async () => new Blob(), generateText: async () => "", fetchText: async () => new Response(),
    createVideoTask: async (request, options) => { options?.validateBeforeVideoSubmit?.(); submissions++; lastRequest = request; return { id: "test-task" }; },
    queryVideoTask: async () => ({ status: "pending" }),
});
const preferenceStorage = new Map<string, string>();
let storageFails = false;
Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {
    getItem: (key: string) => preferenceStorage.get(key) ?? null,
    setItem: (key: string, value: string) => { if (storageFails) throw new Error("quota"); preferenceStorage.set(key, value); },
    removeItem: (key: string) => preferenceStorage.delete(key),
} });
const { defaultConfig, useConfigStore, saveVideoReferenceMode, validVideoReferenceModes, resolveModelRequestConfig, updateChannels } = await import("../src/stores/use-config-store");
const { callScriptsReady, useCallScriptStore } = await import("../src/stores/use-call-script-store");
const { prepareVideoGeneration, createVideoGenerationTask } = await import("../src/services/api/video");
const { videoReferencePreference, readUseGoodAIVideoSpec, cachedUseGoodAIVideoSpec, cacheUseGoodAIVideoSpecs, beginUseGoodAIVideoSpecRead, copyUseGoodAIVideoSpecs, isUseGoodAIVideoSpecReadCurrent } = await import("../src/services/api/usegoodai-video-references");
await callScriptsReady;
beforeEach((t) => {
    const unexpectedNetwork = () => { throw new Error("协议回归禁止真实网络请求"); };
    t.mock.method(http, "request", unexpectedNetwork);
    t.mock.method(https, "request", unexpectedNetwork);
    t.mock.method(globalThis, "fetch", unexpectedNetwork);
    t.mock.method(axios, "request", unexpectedNetwork);
});

const noReferences = { min_videos: 0, max_images: 0, max_videos: 0, max_audios: 0, max_total: 2, allow_first_frame: false, allow_last_frame: false, require_image_or_video: false };
const spec: VideoRelaySpec = { protocol: "openai_video_relay", combinations: [{ resolution: "720p", seconds: { min: 5, max: 15 }, references: { ...noReferences, max_images: 2, allow_first_frame: true, allow_last_frame: true } }] };
const image = { id: "one", name: "one", type: "image/png", url: "https://example.invalid/a.png" };
function config(scriptId = "usegoodai-video", withSpec = true) {
    const value = { ...defaultConfig, model: "one::test-video", videoModel: "one::test-video", videoSeconds: "10", videoMode: "reference", channels: [{ id: "channel", name: "test", baseUrl: "https://example.invalid", groups: [{ id: "one", name: "one", apiKey: "synthetic", models: [{ name: "test-video", capability: "video" as const, scriptId, ...(withSpec ? { videoSpec: spec } : {}) }] }] }] };
    useConfigStore.setState({ config: value });
    return value;
}

test("用途能力逐行核实：零图成功不开放首帧，缺失字段不当成禁用", () => {
    const textOnly = { ...spec, combinations: [{ ...spec.combinations[0], references: noReferences }] };
    assert.deepEqual(videoReferenceChoices(textOnly, "720p", 10), { reference: false, first: false, last: false });
    const unknown = { ...spec, combinations: [{ ...spec.combinations[0], references: {} }] };
    assert.deepEqual(videoReferenceChoices(unknown, "720p", 10), { reference: undefined, first: undefined, last: undefined });
    const onlyFirst = { ...spec, combinations: [{ ...spec.combinations[0], references: { ...noReferences, allow_first_frame: true } }] };
    assert.deepEqual(videoReferenceChoices(onlyFirst, "720p", 10), { reference: false, first: true, last: false });
    assert.equal(videoReferenceChoices(spec, "720p", 20).first, undefined);
});

test("分组偏好只改变普通调用，显式卡片优先；零图不应用图片偏好", () => {
    const value = config();
    saveVideoReferenceMode(value.model, "frames");
    assert.equal(videoReferencePreference(value, value.model, 1).mode, "frames");
    assert.equal(videoReferencePreference(value, "test-video", 1).mode, "frames");
    assert.equal(videoReferencePreference(value, value.model, 0).mode, "reference");
    assert.equal(videoReferencePreference(value, value.model, 1, "reference").mode, "reference");
    assert.deepEqual(validVideoReferenceModes({ "one::a": "frames", "two::a": "reference", "::a": "frames", bad: "frames", "one::b": "unknown" }), { "one::a": "frames", "two::a": "reference" });
    saveVideoReferenceMode(value.model);
    assert.equal(videoReferencePreference(value, value.model, 1).mode, "reference");
});

test("准备只读取一次目录；明确帧用途以原字段提交；连接变更不提交", async () => {
    const value = config("openai-video", false);
    value.videoMode = "frames";
    catalog = new Map([["test-video", spec]]);
    const before = reads;
    const ready = await prepareVideoGeneration(value, "test", [image], { protectVideoMode: true, strictVideoMode: true });
    assert.equal(ready.request.call.scriptId, "usegoodai-video");
    assert.equal(ready.actualMode, "frames");
    const count = submissions;
    await createVideoGenerationTask(value, "test", [image], { protectVideoMode: true }, ready);
    assert.equal(reads, before + 1);
    assert.equal(submissions, count + 1);
    assert.equal((lastRequest as { options: { mode: string } }).options.mode, "frames");
    useConfigStore.setState({ config: { ...value, channels: [{ ...value.channels[0], groups: [{ ...value.channels[0].groups[0], apiKey: "another-synthetic" }] }] } });
    await assert.rejects(createVideoGenerationTask(value, "test", [image], { protectVideoMode: true }, ready));
    assert.equal(submissions, count + 1);
});

test("标准单图协议不冒充首帧；旧单图可用且记录真实用途；无图可文生", async () => {
    catalog = new Map();
    const value = config("openai-video", false);
    value.videoMode = "frames";
    const count = submissions;
    await assert.rejects(prepareVideoGeneration(value, "test", [image], { strictVideoMode: true }), /不能指定首尾帧/);
    const legacy = await prepareVideoGeneration(value, "test", [image]);
    assert.equal(legacy.request.call.scriptId, "openai-video");
    assert.equal(legacy.actualMode, "reference");
    await assert.doesNotReject(prepareVideoGeneration(value, "test", [], { strictVideoMode: true }));
    assert.equal(submissions, count);
});

test("目录读取失败保持零发单；明确主站脚本保留原特定例外", async () => {
    catalog = new Map();
    failure = new Error("offline");
    const count = submissions;
    await assert.rejects(prepareVideoGeneration(config("openai-video", false), "test", [image]), /暂时无法核实/);
    await assert.doesNotReject(prepareVideoGeneration(config("usegoodai-video", false), "test", [image]));
    failure = undefined;
    assert.equal(submissions, count);
});


test("准备在写记录之前拒绝最终协议的多图及混用冲突", async () => {
    catalog = new Map();
    await assert.rejects(prepareVideoGeneration(config("openai-video", false), "test", [image, { ...image, id: "two" }], { protectVideoMode: true }), /仅支持一张参考图/);
    const value = config("usegoodai-video", false);
    value.videoMode = "frames";
    failure = new Error("offline");
    await assert.rejects(prepareVideoGeneration(value, "test", [image], { protectVideoMode: true, audios: [{ id: "audio", name: "audio", type: "audio/mp3", url: "https://example.invalid/audio.mp3" }] }), /不能与参考视频、音频混用/);
    failure = undefined;
});

test("素材读取期间换Key：真实浏览器适配器不发生成POST且报告明确未提交", async (t) => {
    const { createBrowserModels } = await import("../src/services/api/models/browser");
    catalog = new Map();
    const value = config("openai-video", false);
    const prepared = await prepareVideoGeneration(value, "test", [image], { protectVideoMode: true });
    let posts = 0;
    t.mock.method(axios, "request", async () => { posts++; return { data: { id: "should-not-submit" }, status: 200, headers: {}, config: {} }; });
    t.mock.method(globalThis, "fetch", async () => {
        useConfigStore.setState({ config: { ...value, channels: [{ ...value.channels[0], groups: [{ ...value.channels[0].groups[0], apiKey: "changed-synthetic" }] }] } });
        return new Response("synthetic-image", { headers: { "content-type": "image/png" } });
    });
    await assert.rejects(createBrowserModels().createVideoTask(prepared.request, { validateBeforeVideoSubmit: prepared.assertCurrent }), { code: "SCRIPT_REFERENCE_UPLOAD_FAILED" });
    assert.equal(posts, 0);
});

test("浏览器适配器实际使用被mock的ESM传输实例，允许的请求确实被截获", async (t) => {
    const { createBrowserModels } = await import("../src/services/api/models/browser");
    const value = config();
    const ready = await prepareVideoGeneration(value, "test", [], { protectVideoMode: true });
    let posts = 0;
    t.mock.method(axios, "request", async (request: { method: string }) => {
        assert.equal(request.method, "post");
        posts++;
        return { data: { id: "intercepted-task" }, status: 200, headers: {}, config: {} };
    });
    const task = await createBrowserModels().createVideoTask(ready.request, { validateBeforeVideoSubmit: ready.assertCurrent });
    assert.equal("id" in task ? task.id : undefined, "intercepted-task");
    assert.equal(posts, 1);
});

test("目录恢复后的最终脚本被删除也使准备结果失效", async () => {
    const value = config("openai-video", false);
    catalog = new Map([["test-video", spec]]);
    const prepared = await prepareVideoGeneration(value, "test", [image], { protectVideoMode: true });
    const previous = useCallScriptStore.getState().removedBuiltinIds;
    useCallScriptStore.setState({ removedBuiltinIds: [...previous, "usegoodai-video"] });
    try { assert.throws(prepared.assertCurrent, { code: "SCRIPT_REFERENCE_UPLOAD_FAILED" }); }
    finally { useCallScriptStore.setState({ removedBuiltinIds: previous }); }
});

test("偏好保存失败保留内存选择，不吞掉其他配置操作的存储错误", () => {
    const value = config();
    storageFails = true;
    try {
        assert.doesNotThrow(() => saveVideoReferenceMode(value.model, "frames"));
        assert.equal(videoReferencePreference(value, value.model, 1).mode, "frames");
        assert.throws(() => useConfigStore.getState().updateConfig("videoMode", "reference"), /quota/);
    } finally { storageFails = false; }
});


test("同连接更新目录后按最新组合复核，不使用旧规格发单", async () => {
    const value = config();
    const prepared = await prepareVideoGeneration(value, "test", [image], { protectVideoMode: true });
    const forbidden = { ...spec, combinations: [{ ...spec.combinations[0], references: noReferences }] };
    useConfigStore.setState({ config: { ...value, channels: [{ ...value.channels[0], groups: [{ ...value.channels[0].groups[0], models: [{ ...value.channels[0].groups[0].models[0], videoSpec: forbidden }] }] }] } });
    assert.throws(prepared.assertCurrent, { code: "MODEL_PARAMETER_INVALID" });
    await assert.rejects(prepareVideoGeneration(value, "test", [image], { protectVideoMode: true }), { code: "MODEL_PARAMETER_INVALID" });
});

test("默认Grok准备阶段拒绝参考视频，但保留指定帧与音频组合", async () => {
    const value = config("grok-video-generations", false);
    const model = value.channels[0].groups[0].models[0];
    model.name = "grok-video";
    value.model = value.videoModel = "one::grok-video";
    value.videoMode = "frames";
    catalog = new Map();
    useConfigStore.setState({ config: value });
    await assert.rejects(prepareVideoGeneration(value, "test", [image], { protectVideoMode: true, videos: [{ id: "video", name: "video", type: "video/mp4", url: "https://example.invalid/v.mp4" }] }), /不支持参考视频/);
    await assert.doesNotReject(prepareVideoGeneration(value, "test", [image], { protectVideoMode: true, strictVideoMode: true, audios: [{ id: "audio", name: "audio", type: "audio/mp3", url: "https://example.invalid/a.mp3" }] }));
});


test("目录刷新改变最终调用协议时取消准备，不沿旧协议发单", async () => {
    catalog = new Map();
    const value = config("openai-video", false);
    const ready = await prepareVideoGeneration(value, "test", [image], { protectVideoMode: true });
    useConfigStore.setState({ config: { ...value, channels: [{ ...value.channels[0], groups: [{ ...value.channels[0].groups[0], models: [{ ...value.channels[0].groups[0].models[0], videoSpec: spec }] }] }] } });
    assert.throws(ready.assertCurrent, { code: "SCRIPT_REFERENCE_UPLOAD_FAILED" });
});

test("已知调用协议的用途冲突可供面板和提交共用，未知能力不误禁", () => {
    assert.match(videoScriptMismatch("grok-video-generations", "frames", { images: 3, videos: 0, audios: 0 }, true)!, /最多使用两张/);
    assert.equal(videoScriptMismatch("grok-video-generations", "frames", { images: 3, videos: 0, audios: 0 }), undefined);
    assert.match(videoScriptMismatch("openai-video", "frames", { images: 1, videos: 0, audios: 0 }, true)!, /不能指定首尾帧/);
    assert.equal(videoScriptMismatch(undefined, "frames", { images: 1, videos: 0, audios: 0 }, true), undefined);
});

test("提交前目录收窄素材组合或Base64限制均为明确未提交，真实适配器零POST", async (t) => {
    const { createBrowserModels } = await import("../src/services/api/models/browser");
    let posts = 0;
    t.mock.method(axios, "request", async () => { posts++; return { data: { id: "should-not-submit" }, status: 200, headers: {}, config: {} }; });
    const inlineImage = { ...image, url: "data:image/png;base64,YQ==" };
    for (const restrictions of [{ max_images: 0 }, { allow_image_base64: false }, { image_base64_max_bytes: 0 }, { allow_image_base64: false, min_videos: undefined }, { image_base64_max_bytes: 0, min_videos: undefined }]) {
        const value = config();
        const ready = await prepareVideoGeneration(value, "test", [inlineImage], { protectVideoMode: true });
        let beforeSubmit = false;
        await assert.rejects(createBrowserModels().createVideoTask(ready.request, {
            validateBeforeVideoSubmit: ready.assertCurrent,
            beforeSubmit: async () => {
                beforeSubmit = true;
                const latest = { ...spec, combinations: [{ ...spec.combinations[0], references: { ...spec.combinations[0].references, ...restrictions } }] };
                useConfigStore.setState({ config: { ...value, channels: [{ ...value.channels[0], groups: [{ ...value.channels[0].groups[0], models: [{ ...value.channels[0].groups[0].models[0], videoSpec: latest }] }] }] } });
            },
        }), { code: "SCRIPT_REFERENCE_UPLOAD_FAILED" });
        assert.equal(beforeSubmit, true);
    }
    assert.equal(posts, 0);
});

test("未知字段不抵消明确传输禁令，但存在未禁止的候选仍可提交；参考视频禁令说明具体原因", () => {
    const options = { seconds: "10", resolution: "720p", mode: "reference" as const, ratio: "16:9", size: null, generateAudio: true, watermark: false, pollIntervalMs: 1000 };
    const forbidden = { ...spec.combinations[0], references: { max_images: 1, max_total: 1, allow_image_base64: false } };
    const partial: VideoRelaySpec = { ...spec, combinations: [forbidden] };
    assert.throws(() => validateUseGoodAIReferences(partial, ["data:image/png;base64,YQ=="], 0, 0, options, true), { code: "SCRIPT_REFERENCE_IMAGE_LIMIT" });
    assert.doesNotThrow(() => validateUseGoodAIReferences(partial, ["data:image/png;base64,YQ=="], 0, 0, options));
    partial.combinations.push({ ...forbidden, references: { max_images: 1, max_total: 1 } });
    assert.doesNotThrow(() => validateUseGoodAIReferences(partial, ["data:image/png;base64,YQ=="], 0, 0, options, true));
    const noVideo: VideoRelaySpec = { ...spec, combinations: [{ ...spec.combinations[0], reference_video_status: "unsupported", references: { max_images: 1 } }] };
    assert.match(videoCatalogMismatch(noVideo, "720p", 10, { images: 0, videos: 1, audios: 0 })!, /当前组合不支持参考视频/);
    noVideo.combinations[0].reference_video_status = "not_open_for_group";
    assert.match(videoCatalogMismatch(noVideo, "720p", 10, { images: 0, videos: 1, audios: 0 }, "reference", true)!, /当前分组未开放参考视频/);
    assert.equal(videoCatalogMismatch(noVideo, "720p", 10, { images: 0, videos: 1, audios: 0 }), undefined);
});

test("已知Base64与用途冲突在准备阶段拒绝，普通参考的许可不能替代帧组合", async () => {
    const value = config();
    value.videoMode = "frames";
    const model = value.channels[0].groups[0].models[0];
    model.videoSpec = { ...spec, combinations: [
        { ...spec.combinations[0], references: { ...noReferences, allow_first_frame: true, allow_image_base64: false } },
        { ...spec.combinations[0], references: { ...noReferences, max_images: 1, allow_image_base64: true } },
    ] };
    const inlineImage = { ...image, url: "data:image/png;base64,YQ==" };
    const before = submissions;
    await assert.rejects(prepareVideoGeneration(value, "test", [inlineImage], { protectVideoMode: true, strictVideoMode: true }), { code: "SCRIPT_REFERENCE_IMAGE_LIMIT" });
    value.videoMode = "reference";
    await assert.doesNotReject(prepareVideoGeneration(value, "test", [inlineImage], { protectVideoMode: true, strictVideoMode: true }));
    assert.equal(submissions, before);
});

test("较早目录回执不能覆盖新目录的Base64禁令，准备前仍应拒绝", async () => {
    const value = config("usegoodai-video", false);
    const forbidden = { ...spec, combinations: [{ ...spec.combinations[0], references: { ...spec.combinations[0].references, allow_image_base64: false } }] };
    catalog = new Map([["test-video", spec]]);
    beforeCatalogResponse = () => useConfigStore.setState({ config: { ...value, channels: [{ ...value.channels[0], groups: [{ ...value.channels[0].groups[0], models: [{ ...value.channels[0].groups[0].models[0], videoSpec: forbidden }] }] }] } });
    try {
        await assert.rejects(prepareVideoGeneration(value, "test", [{ ...image, url: "data:image/png;base64,YQ==" }], { protectVideoMode: true }), { code: "SCRIPT_REFERENCE_IMAGE_LIMIT" });
    } finally { beforeCatalogResponse = undefined; }
});

test("较早目录的禁令不覆盖新目录已放宽的Base64许可", async () => {
    const value = config("usegoodai-video", false);
    const forbidden = { ...spec, combinations: [{ ...spec.combinations[0], references: { ...spec.combinations[0].references, allow_image_base64: false } }] };
    catalog = new Map([["test-video", forbidden]]);
    beforeCatalogResponse = () => useConfigStore.setState({ config: { ...value, channels: [{ ...value.channels[0], groups: [{ ...value.channels[0].groups[0], models: [{ ...value.channels[0].groups[0].models[0], videoSpec: spec }] }] }] } });
    try {
        await assert.doesNotReject(prepareVideoGeneration(value, "test", [{ ...image, url: "data:image/png;base64,YQ==" }], { protectVideoMode: true }));
    } finally { beforeCatalogResponse = undefined; }
});

test("同模型并发懒读乱序返回时，较早请求不能覆盖后发请求的目录", async () => {
    const value = config("usegoodai-video", false);
    const call = resolveModelRequestConfig(value, value.model);
    let firstReply!: (value: Map<string, VideoRelaySpec>) => void;
    let secondReply!: (value: Map<string, VideoRelaySpec>) => void;
    catalogReplies.push(() => new Promise((resolve) => { firstReply = resolve; }), () => new Promise((resolve) => { secondReply = resolve; }));
    const first = readUseGoodAIVideoSpec(call);
    const second = readUseGoodAIVideoSpec(call);
    const newest = { ...spec, combinations: [{ ...spec.combinations[0], references: { ...spec.combinations[0].references, allow_image_base64: false } }] };
    secondReply(new Map([["test-video", newest]]));
    assert.equal(await second, newest);
    firstReply(new Map([["test-video", spec]]));
    assert.equal(await first, spec);
    assert.equal(cachedUseGoodAIVideoSpec(value.channels[0].groups[0].models[0]), newest);
});

test("模型对象更换且新目录确认无规格时，不用旧回执的传输禁令", async () => {
    const value = config("usegoodai-video", false);
    let finishOld!: (value: Map<string, VideoRelaySpec>) => void;
    catalogReplies.push(() => new Promise((resolve) => { finishOld = resolve; }));
    const preparing = prepareVideoGeneration(value, "test", [{ ...image, url: "data:image/png;base64,YQ==" }], { protectVideoMode: true });
    await new Promise((resolve) => setTimeout(resolve, 0));
    const next = { ...value, channels: [{ ...value.channels[0], groups: [{ ...value.channels[0].groups[0], models: [{ ...value.channels[0].groups[0].models[0] }] }] }] };
    useConfigStore.setState({ config: next });
    catalog = new Map();
    await readUseGoodAIVideoSpec(resolveModelRequestConfig(next, next.model));
    const forbidden = { ...spec, combinations: [{ ...spec.combinations[0], references: { ...spec.combinations[0].references, allow_image_base64: false } }] };
    finishOld(new Map([["test-video", forbidden]]));
    await assert.doesNotReject(preparing);
});

test("并发候选准备中先发先返回时可用本次目录，不因后发尚未返回而误取消", async () => {
    const value = config("openai-video", false);
    let firstReply!: (value: Map<string, VideoRelaySpec>) => void;
    let secondReply!: (value: Map<string, VideoRelaySpec>) => void;
    catalogReplies.push(() => new Promise((resolve) => { firstReply = resolve; }), () => new Promise((resolve) => { secondReply = resolve; }));
    const first = prepareVideoGeneration(value, "first", [image], { protectVideoMode: true });
    const second = prepareVideoGeneration(value, "second", [image], { protectVideoMode: true });
    await new Promise((resolve) => setTimeout(resolve, 0));
    firstReply(new Map([["test-video", spec]]));
    assert.equal((await first).request.call.scriptId, "usegoodai-video");
    secondReply(new Map([["test-video", spec]]));
    await assert.doesNotReject(second);
});

test("相同模型列表刷新确认无规格也清除懒读缓存，旧回执不能再写回", async () => {
    const value = config("usegoodai-video", false);
    const model = value.channels[0].groups[0].models[0];
    catalog = new Map([["test-video", spec]]);
    await readUseGoodAIVideoSpec(resolveModelRequestConfig(value, value.model));
    assert.equal(cachedUseGoodAIVideoSpec(model), spec);
    cacheUseGoodAIVideoSpecs([model], new Map());
    assert.equal(cachedUseGoodAIVideoSpec(model), undefined);
    const before = reads;
    await assert.doesNotReject(prepareVideoGeneration(value, "test", [image], { protectVideoMode: true }));
    assert.equal(reads, before);
});

test("并发先返回的目录在本地图片读取后仍拦截Base64禁令", async (t) => {
    const { createBrowserModels } = await import("../src/services/api/models/browser");
    const previous = Object.getOwnPropertyDescriptor(globalThis, "FileReader");
    Object.defineProperty(globalThis, "FileReader", { configurable: true, value: class {
        result = "";
        onload?: () => void;
        readAsDataURL(blob: Blob) { void blob.arrayBuffer().then((bytes) => { this.result = `data:${blob.type};base64,${Buffer.from(bytes).toString("base64")}`; this.onload?.(); }); }
    } });
    t.after(() => { if (previous) Object.defineProperty(globalThis, "FileReader", previous); else Reflect.deleteProperty(globalThis, "FileReader"); });
    const value = config("openai-video", false);
    let firstReply!: (value: Map<string, VideoRelaySpec>) => void;
    let secondReply!: (value: Map<string, VideoRelaySpec>) => void;
    catalogReplies.push(() => new Promise((resolve) => { firstReply = resolve; }), () => new Promise((resolve) => { secondReply = resolve; }));
    const localImage = { id: "local", name: "local.png", type: "image/png", storageKey: "synthetic-local" };
    await storage.images.setItem(localImage.storageKey, new Blob(["a"], { type: "image/png" }));
    const first = prepareVideoGeneration(value, "first", [localImage], { protectVideoMode: true });
    const second = prepareVideoGeneration(value, "second", [image], { protectVideoMode: true });
    await new Promise((resolve) => setTimeout(resolve, 0));
    const forbidden = { ...spec, combinations: [{ ...spec.combinations[0], references: { ...spec.combinations[0].references, allow_image_base64: false } }] };
    firstReply(new Map([["test-video", forbidden]]));
    const ready = await first;
    let posts = 0;
    t.mock.method(axios, "request", async () => { posts++; return { data: { id: "unexpected" }, status: 200, headers: {}, config: {} }; });
    try {
        await assert.rejects(createBrowserModels().createVideoTask(ready.request, { validateBeforeVideoSubmit: ready.assertCurrent }), { code: "SCRIPT_REFERENCE_IMAGE_LIMIT" });
        assert.equal(posts, 0);
    } finally {
        secondReply(new Map([["test-video", forbidden]]));
        await second;
    }
});

test("三次并发读取采用最新成功回执，尚未返回的后发请求不挡住更新", async () => {
    const value = config("usegoodai-video", false);
    const call = resolveModelRequestConfig(value, value.model);
    const replies: ((value: Map<string, VideoRelaySpec>) => void)[] = [];
    for (let index = 0; index < 3; index++) catalogReplies.push(() => new Promise((resolve) => { replies.push(resolve); }));
    const first = readUseGoodAIVideoSpec(call), second = readUseGoodAIVideoSpec(call), third = readUseGoodAIVideoSpec(call);
    replies[0](new Map([["test-video", spec]]));
    await first;
    const forbidden = { ...spec, combinations: [{ ...spec.combinations[0], references: { ...spec.combinations[0].references, allow_image_base64: false } }] };
    replies[1](new Map([["test-video", forbidden]]));
    await second;
    assert.equal(cachedUseGoodAIVideoSpec(value.channels[0].groups[0].models[0]), forbidden);
    replies[2](new Map([["test-video", forbidden]]));
    await third;
});

test("准备完成后模型对象重建且目录未确认，实际提交取消", async () => {
    const value = config("usegoodai-video", false);
    catalog = new Map([["test-video", spec]]);
    const ready = await prepareVideoGeneration(value, "test", [image], { protectVideoMode: true });
    useConfigStore.setState({ config: { ...value, channels: [{ ...value.channels[0], groups: [{ ...value.channels[0].groups[0], models: [{ ...value.channels[0].groups[0].models[0] }] }] }] } });
    assert.throws(ready.assertCurrent, { code: "SCRIPT_REFERENCE_UPLOAD_FAILED" });
});

test("刷新回执优先于旧持久化规格并按发起顺序应用，发布新对象保留已确认空目录", () => {
    const value = config();
    const model = value.channels[0].groups[0].models[0];
    const oldVersion = beginUseGoodAIVideoSpecRead();
    const newVersion = beginUseGoodAIVideoSpecRead();
    const forbidden = { ...spec, combinations: [{ ...spec.combinations[0], references: { ...spec.combinations[0].references, allow_image_base64: false } }] };
    cacheUseGoodAIVideoSpecs([model], new Map([[model.name, forbidden]]), newVersion);
    cacheUseGoodAIVideoSpecs([model], new Map([[model.name, spec]]), oldVersion);
    assert.equal(cachedUseGoodAIVideoSpec(model), forbidden);
    assert.equal(isUseGoodAIVideoSpecReadCurrent([model], oldVersion), false);
    cacheUseGoodAIVideoSpecs([model], new Map());
    assert.equal(cachedUseGoodAIVideoSpec(model), undefined);
    const published = { ...model };
    copyUseGoodAIVideoSpecs([model], [published]);
    assert.equal(cachedUseGoodAIVideoSpec(published), undefined);
});

test("后台发布模型对象后，较新懒读回执仍更新当前对象并拒绝已知禁令", async () => {
    const value = config("usegoodai-video", false);
    const oldModel = value.channels[0].groups[0].models[0];
    const oldVersion = beginUseGoodAIVideoSpecRead();
    let respond!: (value: Map<string, VideoRelaySpec>) => void;
    catalogReplies.push(() => new Promise((resolve) => { respond = resolve; }));
    const preparing = prepareVideoGeneration(value, "test", [{ ...image, url: "data:image/png;base64,YQ==" }], { protectVideoMode: true });
    await new Promise((resolve) => setTimeout(resolve, 0));
    cacheUseGoodAIVideoSpecs([oldModel], new Map([[oldModel.name, spec]]), oldVersion);
    const published = { ...oldModel, videoSpec: spec };
    cacheUseGoodAIVideoSpecs([published], new Map([[oldModel.name, spec]]), oldVersion);
    useConfigStore.setState({ config: { ...value, channels: [{ ...value.channels[0], groups: [{ ...value.channels[0].groups[0], models: [published] }] }] } });
    const forbidden = { ...spec, combinations: [{ ...spec.combinations[0], references: { ...spec.combinations[0].references, allow_image_base64: false } }] };
    respond(new Map([[oldModel.name, forbidden]]));
    await assert.rejects(preparing, { code: "SCRIPT_REFERENCE_IMAGE_LIMIT" });
    assert.equal(cachedUseGoodAIVideoSpec(published), forbidden);
});

test("实际渠道改名重建模型时保留新目录版本，晚到旧回执不能覆盖", async () => {
    const value = config("usegoodai-video", false);
    value.channels[0].baseUrl = "https://api.usegoodai.com";
    const oldVersion = beginUseGoodAIVideoSpecRead();
    const model = value.channels[0].groups[0].models[0];
    const forbidden = { ...spec, combinations: [{ ...spec.combinations[0], references: { ...spec.combinations[0].references, allow_image_base64: false } }] };
    cacheUseGoodAIVideoSpecs([model], new Map([[model.name, forbidden]]));
    await updateChannels([{ ...value.channels[0], name: "renamed" }]);
    const next = useConfigStore.getState().config.channels[0].groups[0].models[0];
    assert.notEqual(next, model);
    assert.equal(cachedUseGoodAIVideoSpec(next), forbidden);
    assert.equal(isUseGoodAIVideoSpecReadCurrent([next], oldVersion), false);
    cacheUseGoodAIVideoSpecs([next], new Map([[next.name, spec]]), oldVersion);
    assert.equal(cachedUseGoodAIVideoSpec(next), forbidden);
});

test("重载得到不同持久化目录时，不把本页旧缓存覆盖到新规格", () => {
    const value = config();
    const old = value.channels[0].groups[0].models[0];
    cacheUseGoodAIVideoSpecs([old], new Map([[old.name, spec]]));
    const currentSpec = { ...spec, combinations: [{ ...spec.combinations[0], references: noReferences }] };
    const reloaded = { ...old, videoSpec: currentSpec };
    copyUseGoodAIVideoSpecs([old], [reloaded]);
    assert.equal(cachedUseGoodAIVideoSpec(reloaded), currentSpec);
});
