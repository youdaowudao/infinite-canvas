import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import axios from "axios";
import { executeModel, queryImageTask, submitImageTask } from "@infinite-canvas/model-runtime/execute";
import { normalizePluginImages, traceValue, redactMediaText, type ScriptHost } from "@infinite-canvas/model-runtime/script";
import { useGoodAIImageScript } from "@infinite-canvas/model-runtime/call-scripts/usegoodai";
import { builtinCallScripts } from "@infinite-canvas/model-runtime/call-scripts/builtin";
import { normalizeUseGoodAIModel, defaultUseGoodAIScriptId, detectUseGoodAIModel, useGoodAIScriptIssue, refreshUseGoodAINanoPurpose, refreshUseGoodAIVideoModel } from "../src/lib/model-utils";
import { imageRequestGeometry } from "../src/services/api/image-geometry";
import { fixedImageSize } from "../src/lib/media-size";
import { mediaDataUrlRanges } from "@infinite-canvas/model-runtime/image-data";
import { mountModels } from "../../server/src/server/models";
import { createHttpChannels } from "../src/services/channels/http";
import { museVideoSpec } from "./helpers/muse-video";

const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABAQMAAAAl21bKAAAAA1BMVEX/AAAZ4gk3AAAAK3RFWHRDcmVhdGlvbiBUaW1lAFR1ZSwgMDggRGVjIDIwMjYgMDU6MTg6MDUgR01U9B930AAAABx0RVh0U29mdHdhcmUASW1hZ2VTY3JpcHQgdjMuMjAuM3CbT5MAAAAKSURBVHheY2AAAAACAAHeno+/AAAAAElFTkSuQmCC";
const inline = `data:image/png;base64,${png}`;
const webp = "UklGRh4CAABXRUJQVlA4WAoAAAAgAAAAAAAAAAAASUNDUMgBAAAAAAHIAAAAAAQwAABtbnRyUkdCIFhZWiAH4AABAAEAAAAAAABhY3NwAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAQAA9tYAAQAAAADTLQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAlkZXNjAAAA8AAAACRyWFlaAAABFAAAABRnWFlaAAABKAAAABRiWFlaAAABPAAAABR3dHB0AAABUAAAABRyVFJDAAABZAAAAChnVFJDAAABZAAAAChiVFJDAAABZAAAAChjcHJ0AAABjAAAADxtbHVjAAAAAAAAAAEAAAAMZW5VUwAAAAgAAAAcAHMAUgBHAEJYWVogAAAAAAAAb6IAADj1AAADkFhZWiAAAAAAAABimQAAt4UAABjaWFlaIAAAAAAAACSgAAAPhAAAts9YWVogAAAAAAAA9tYAAQAAAADTLXBhcmEAAAAAAAQAAAACZmYAAPKnAAANWQAAE9AAAApbAAAAAAAAAABtbHVjAAAAAAAAAAEAAAAMZW5VUwAAACAAAAAcAEcAbwBvAGcAbABlACAASQBuAGMALgAgADIAMAAxADZWUDggMAAAANABAJ0BKgEAAQABQCYloAJ0ugH4AAOwAP7y63/82BXNc+/3/9Lg/S4P0uD/0pAAAA==";
const host: ScriptHost = {
    mapUrl: (url) => url,
    toBlob: async (source) => source instanceof Blob ? source : new Blob([Buffer.from(source.split(",")[1], "base64")]),
    toDataUrl: async (source) => {
        const blob = source instanceof Blob ? source : await host.toBlob(source);
        return `data:${blob.type};base64,${Buffer.from(await blob.arrayBuffer()).toString("base64")}`;
    },
    toPublicUrl: async () => { throw new Error("不应上传素材"); },
};
const root = "https://api.usegoodai.com";
const contentUrl = `${root}/v1/images/tasks/task-1/content/0?token=test-signature`;
const call = { scriptId: useGoodAIImageScript.id, script: useGoodAIImageScript.source };
const run = {
    config: { model: "nano-banana-2", apiKey: "test-key", baseUrl: `${root}/v1`, systemPrompt: "", reasoningEffort: "auto" },
    call, scripts: { scripts: [], removedBuiltinIds: [], pluginScripts: [] }, prompt: "画一朵花",
    options: { count: 1, ratio: "16:9", resolution: "8K" },
};
const completed = { status: "completed", result: { data: [{ url: contentUrl }, { url: `${root}/second` }] } };
function response(config: any, data: unknown, status = 200, headers = {}) {
    return { status, data, headers, config, statusText: "" };
}
function failure(config: any, status: number, type?: string, headers = {}) {
    return new axios.AxiosError("HTTP " + status, undefined, config, undefined, response(config, { error: { type, message: "主站原错" } }, status, headers));
}

test("通用 Images 返回按实际文件头标记 MIME，保留原件及 URL", async () => {
    const jpeg = "/9j/4AAQSkZJRgABAQ==";
    const url = "https://example.invalid/image.webp";
    assert.deepEqual(await normalizePluginImages([{ b64_json: webp, mime_type: "image/png" }, { b64_json: png }, { b64_json: jpeg }, { url }]),
        ["data:image/webp;base64," + webp, inline, "data:image/jpeg;base64," + jpeg, url]);
    assert.deepEqual(await normalizePluginImages([{ b64_json: "AA==" }]), ["data:image/png;base64,AA=="]);
});

test("Muse 两款新版复用目录识别与通用调用脚本", () => {
    assert.deepEqual(detectUseGoodAIModel("muse-image-2.0"), { name: "muse-image-2.0", capability: "image", scriptId: "openai-image" });
    assert.deepEqual(detectUseGoodAIModel("muse-video-2.0", new Map([["muse-video-2.0", museVideoSpec]])),
        { name: "muse-video-2.0", capability: "video", scriptId: "usegoodai-video", videoSpec: museVideoSpec });
});

test("真实 MIME、8K、原模型名和 Bearer；提交标记在参考图准备后且先于 POST", async (t) => {
    const order: string[] = [];
    const records: unknown[] = [];
    t.mock.method(axios, "request", async (request: any) => {
        order.push("POST");
        assert.equal(request.url, `${root}/v1beta/models/nano-banana-2:generateContent/async`);
        assert.equal(request.headers.Authorization, "Bearer test-key");
        assert.deepEqual(request.data, {
            contents: [{ role: "user", parts: [{ text: "画一朵花" }, { inlineData: { mimeType: "image/png", data: png } }] }],
            generationConfig: { responseModalities: ["IMAGE"], imageConfig: { aspectRatio: "16:9", imageSize: "8K" } },
        });
        return response(request, { id: "task-1", poll_url: "https://not-the-gateway.invalid/" }, 202);
    });
    const result = await submitImageTask({ ...run, inputs: async () => { order.push("参考图"); return { images: [inline] }; },
        beforeSubmit: async () => { order.push("标记"); }, onUpstream: (event) => records.push(event),
    }, host);
    assert.deepEqual(result, { id: "task-1" });
    assert.deepEqual(order, ["参考图", "标记", "POST"]);
    assert.doesNotMatch(JSON.stringify(records), /test-key|iVBOR/);
});

test("无效或截断的参考图在提交标记之前报错", async (t) => {
    const post = t.mock.method(axios, "request", async () => { throw new Error("不应发单"); });
    const mark = t.mock.fn(async () => undefined);
    for (const data of ["/9j/2w==", Buffer.from(png, "base64").subarray(0, -12).toString("base64")]) {
        await assert.rejects(submitImageTask({ ...run, inputs: async () => ({ images: [`data:image/png;base64,${data}`] }), beforeSubmit: mark }, host), { code: "MODEL_PARAMETER_INVALID" });
    }
    assert.equal(mark.mock.callCount(), 0);
    assert.equal(post.mock.callCount(), 0);
});

for (const [status, type, code] of [[403, "forbidden", "MODEL_AUTH"], [503, "IMAGE_TASK_UNAVAILABLE", "MODEL_BUSY"], [503, "other", "MODEL_RESULT_UNCERTAIN"], [500, "server_error", "MODEL_RESULT_UNCERTAIN"], [202, undefined, "MODEL_RESULT_UNCERTAIN"]] as const) {
    test(`提交 ${status} ${type ?? "缺 id"}：${code}，不补发`, async (t) => {
        const post = t.mock.method(axios, "request", async (request: any) => {
            if (status === 202) return response(request, { poll_url: "/not-an-id" }, status);
            throw failure(request, status, type);
        });
        await assert.rejects(submitImageTask(run, host), { code, ...(status === 202 ? {} : { message: code === "MODEL_RESULT_UNCERTAIN" ? /先在主站核对原任务[\s\S]*主站原错/ : "主站原错" }) });
        assert.equal(post.mock.callCount(), 1);
    });
}

test("受理前拒绝保留上游错误，调用记录和错误正文不保留签名", async (t) => {
    const records: unknown[] = [];
    t.mock.method(axios, "request", async (request: any) => {
        throw new axios.AxiosError("Forbidden", undefined, request, undefined, response(request, {
            error: { message: "读取失败：/v1/images/tasks/t/content/0?token=private-token——请联系支持" },
        }, 403));
    });
    await assert.rejects(submitImageTask({ ...run, onUpstream: (entry) => records.push(entry) }, host), {
        code: "MODEL_AUTH", message: "读取失败：[参考素材链接]——请联系支持",
    });
    assert.equal(records.length, 1);
    assert.doesNotMatch(JSON.stringify(records), /private-token/);
});

test("查询信封终态、暂态分类与固定查询路径", async (t) => {
    let payload: unknown;
    let status = 200;
    t.mock.method(axios, "request", async (request: any) => {
        assert.equal(request.method, "get");
        assert.equal(request.url, `${root}/v1/images/tasks/task-1`);
        assert.equal(request.headers.Authorization, "Bearer test-key");
        if (!status) throw new axios.AxiosError("Network Error", "ERR_NETWORK");
        if (status !== 200) throw failure(request, status, undefined, { "retry-after": "5" });
        return response(request, payload);
    });
    const query = () => queryImageTask({ ...run, taskId: "task-1" }, host);
    for (payload of [{ status: "processing" }, { status: "failed" }, { status: "failed", error: { message: " " } }, "not JSON"]) assert.deepEqual(await query(), { status: "pending" });
    for (status of [0, 429, 500, 503, 504]) {
        assert.deepEqual(await query(), { status: "pending", retryAfterMs: status ? 5000 : undefined });
    }
    status = 404;
    await assert.rejects(query(), { code: "MODEL_TASK_PAUSED", message: /原任务已受理.*主站原错/ });
    status = 200;
    payload = { status: "failed", http_status: 503, error: { type: "scheduler", message: "主站原错" } };
    await assert.rejects(query(), { code: "MODEL_TASK_FAILED", message: "主站原错" });
    payload = { status: "failed", error: { message: "主站原错" } };
    await assert.rejects(query(), { code: "MODEL_TASK_FAILED", message: "主站原错" });
    payload = { status: "unknown", error: { type: "result_unknown", message: "主站原错" } };
    await assert.rejects(query(), { code: "MODEL_RESULT_UNCERTAIN", message: /先在主站核对原任务[\s\S]*主站原错/ });
    for (payload of [{ status: "unknown" }, { status: "failed", error: { type: "result_unknown" } }, { status: "failed", error: { type: "image_result_unavailable" } }, { status: "completed" }, { status: "completed", image_url: "https://external.invalid/x" }]) {
        await assert.rejects(query(), { code: "MODEL_RESULT_UNCERTAIN" });
    }
});

test("Node 传输收到响应头后仍执行单次提交与查询超时，用户取消不变", async (t) => {
    const timeoutMs = 200;
    const seen: string[] = [];
    let completed = 0;
    let onHeaders: (() => void) | undefined;
    const server = createServer((req, res) => {
        seen.push(req.method!);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.write('{"id":"task-1","status":"pending","padding":"');
        const ticker = setInterval(() => res.write("x"), 10);
        const finish = setTimeout(() => { completed++; res.end('"}'); }, timeoutMs * 4);
        res.on("close", () => { clearInterval(ticker); clearTimeout(finish); });
        onHeaders?.();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    t.after(() => { server.closeAllConnections(); server.close(); });
    const { port } = server.address() as { port: number };
    const localHost = { ...host, mapUrl: (url: string) => `http://127.0.0.1:${port}${new URL(url).pathname}` };
    const timed = { ...run, options: { ...run.options, timeoutMs } };
    await assert.rejects(submitImageTask(timed, localHost), { code: "MODEL_RESULT_UNCERTAIN" });
    assert.deepEqual(await queryImageTask({ ...timed, taskId: "task-1" }, localHost), { status: "pending", retryAfterMs: undefined });
    const stop = new AbortController();
    onHeaders = () => stop.abort();
    await assert.rejects(submitImageTask({ ...timed, signal: stop.signal }, localHost), axios.isCancel);
    assert.deepEqual(seen, ["POST", "GET", "POST"]);
    assert.equal(completed, 0);
});

test("GET 200 正文断流仍按原号查询，不补发 POST", async (t) => {
    let queries = 0;
    let posts = 0;
    const server = createServer((req, res) => {
        if (req.method === "POST") {
            posts++;
            res.writeHead(202, { "Content-Type": "application/json" }).end('{"id":"task-1"}');
        } else if (req.url === "/v1/images/tasks/task-1") {
            res.writeHead(200, { "Content-Type": "application/json" });
            if (++queries === 1) res.write('{"status":', () => setImmediate(() => res.destroy()));
            else res.end(JSON.stringify(completed));
        } else if (req.url === new URL(contentUrl).pathname) {
            res.writeHead(200, { "Content-Type": "image/png" }).end(Buffer.from(png, "base64"));
        } else res.writeHead(404).end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    t.after(() => { server.closeAllConnections(); server.close(); });
    const { port } = server.address() as { port: number };
    const localHost = { ...host, mapUrl: (url: string) => `http://127.0.0.1:${port}${new URL(url).pathname}` };
    const { id: taskId } = await submitImageTask(run, localHost);
    const statuses: (number | undefined)[] = [];
    const query = () => queryImageTask({ ...run, taskId, onUpstream: ({ status }) => statuses.push(status) }, localHost);
    assert.deepEqual(await query(), { status: "pending", retryAfterMs: undefined });
    assert.equal((await query()).status, "completed");
    assert.deepEqual(statuses, [200, 200]);
    assert.equal(queries, 2);
    assert.equal(posts, 1);
});

test("上游错误正文的相对链接签名不进入调用记录或终态错误", async (t) => {
    const records: unknown[] = [];
    t.mock.method(axios, "request", async (request: any) => response(request, {
        status: "failed", error: { message: "读取失败：/v1/images/tasks/t/content/0?token=private-token（上游账号未启用生图）" },
    }));
    await assert.rejects(queryImageTask({ ...run, taskId: "task-1", onUpstream: (entry) => records.push(entry) }, host), {
        code: "MODEL_TASK_FAILED", message: "读取失败：[参考素材链接]（上游账号未启用生图）",
    });
    assert.equal(records.length, 1);
    assert.doesNotMatch(JSON.stringify(records), /private-token/);
});

test("无效的相对结果地址不下载，签名不进入调用记录", async (t) => {
    const records: unknown[] = [];
    t.mock.method(axios, "request", async (request: any) => response(request, {
        status: "completed", result: { data: [{ url: "/result?token=private-one" }] }, image_url: "../result?token=private-two",
    }));
    t.mock.method(globalThis, "fetch", async () => assert.fail("不能下载相对地址"));
    await assert.rejects(queryImageTask({ ...run, taskId: "task-1", onUpstream: (entry) => records.push(entry) }, host), { code: "MODEL_RESULT_UNCERTAIN" });
    assert.equal(records.length, 1);
    assert.doesNotMatch(JSON.stringify(records), /private-one|private-two/);
});

test("只下载第一个结果，不带凭据，不跟重定向；签名地址不进入调用记录", async (t) => {
    const records: unknown[] = [];
    const invalid = { url: `blob:${root}/expired` };
    const data = [invalid, ...completed.result.data];
    t.mock.method(axios, "request", async (request: any) => response(request, { ...completed, result: { data } }));
    const download = t.mock.method(globalThis, "fetch", async (url: string, options: RequestInit) => {
        assert.equal(url, contentUrl);
        assert.equal(options.credentials, "omit");
        assert.equal(options.redirect, "manual");
        assert.equal(options.headers, undefined);
        return new Response(Buffer.from(png, "base64"));
    });
    const result = await queryImageTask({ ...run, taskId: "task-1", onUpstream: (entry) => records.push(entry) }, host);
    assert.equal(result.status, "completed");
    if (result.status === "completed") assert.equal(await host.toDataUrl(result.blob), inline);
    assert.equal(download.mock.callCount(), 1);
    assert.doesNotMatch(JSON.stringify(records), /test-signature|\/second/);
    data.splice(1);
    await assert.rejects(queryImageTask({ ...run, taskId: "task-1" }, host), { code: "MODEL_RESULT_UNCERTAIN" });
    assert.equal(download.mock.callCount(), 1);
});

test("下载 503 含 Retry-After 可继续；404、410、无效字节为结果不明", async (t) => {
    t.mock.method(axios, "request", async (request: any) => response(request, completed));
    const download = t.mock.method(globalThis, "fetch", async () => new Response(JSON.stringify({ error: { type: "image_result_unavailable" } }), { status: 503, headers: { "retry-after": "4" } }));
    const query = () => queryImageTask({ ...run, taskId: "task-1" }, host);
    assert.deepEqual(await query(), { status: "pending", retryAfterMs: 4000 });
    for (const status of [404, 410, 200]) {
        download.mock.mockImplementation(async () => new Response("not an image", { status }));
        await assert.rejects(query(), { code: "MODEL_RESULT_UNCERTAIN" });
    }
});

test("兼容等待每张一单，查询 404 结束 await 且不自动补发", async (t) => {
    let posts = 0;
    let queries = 0;
    let unavailable = false;
    t.mock.method(axios, "request", async (request: any) => {
        if (request.method === "post") return response(request, { id: `task-${++posts}` }, 202);
        queries++;
        if (unavailable) throw failure(request, 404);
        return response(request, completed);
    });
    t.mock.method(globalThis, "fetch", async () => new Response(Buffer.from(png, "base64")));
    assert.deepEqual(await executeModel({ ...run, action: "image", options: { count: 2 } }, host), [inline, inline]);
    assert.equal(posts, 2);
    assert.equal(queries, 2);
    unavailable = true;
    await assert.rejects(executeModel({ ...run, action: "image" }, host), { code: "MODEL_TASK_PAUSED", message: /原任务已受理/ });
    assert.equal(posts, 3);
    assert.equal(queries, 3);
});

test("兼容等待已拒绝后，仍在准备的槽不发新 POST", async (t) => {
    let prepared = 0;
    let posts = 0;
    const waiting = Promise.withResolvers<void>();
    const delayed = Promise.withResolvers<void>();
    t.mock.method(axios, "request", async (request: any) => {
        if (request.method === "post") {
            await waiting.promise;
            return response(request, { id: `task-${++posts}` }, 202);
        }
        throw failure(request, 404);
    });
    await assert.rejects(executeModel({ ...run, action: "image", options: { count: 2 }, inputs: async () => ({ images: [inline] }) }, {
        ...host,
        toDataUrl: async (source) => {
            if (++prepared > 1) {
                waiting.resolve();
                await delayed.promise;
            }
            return host.toDataUrl(source);
        },
    }), { code: "MODEL_TASK_PAUSED" });
    delayed.resolve();
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(prepared, 2);
    assert.equal(posts, 1);
});

test("CLI execute 插件入口等待并保存图片，批次明确失败时原样返回且不补发", async (t) => {
    let handler: (req: any, res: any) => Promise<void>;
    const app = {
        get() {}, put() {},
        post(path: string, action: typeof handler) { if (path === "/api/models/execute") handler = action; },
    };
    const storage = {
        async read(collection: string) {
            if (collection === "privateChannels") return { value: [{ baseUrl: root, groups: [{ id: "image", apiKey: "test-key", models: [{ name: run.config.model, capability: "image", scriptId: call.scriptId }] }] }] };
        },
        async saveAsset(collection: string, key: string, stream: AsyncIterable<Buffer>, type: string) {
            assert.equal(collection, "images");
            assert.match(key, /^image:/);
            assert.equal(type, "image/png");
            const bytes = [];
            for await (const chunk of stream) bytes.push(chunk);
            assert.equal(Buffer.concat(bytes).toString("base64"), png);
        },
    };
    mountModels(app as never, storage as never, {} as never);
    let posts = 0;
    let fail = false;
    t.mock.method(axios, "request", async (request: any) => {
        if (request.method === "post") return response(request, { id: `task-${++posts}` }, 202);
        if (fail && request.url.endsWith("task-3")) return response(request, { status: "failed", error: { type: "scheduler", message: "主站原错" } });
        return response(request, completed);
    });
    t.mock.method(globalThis, "fetch", async () => new Response(Buffer.from(png, "base64")));
    async function invoke() {
        const events: any[] = [];
        await handler({ body: {
            action: "image", options: { count: 2 },
            call: { ...call, groupId: "image", model: run.config.model, systemPrompt: "", reasoningEffort: "auto" },
        } }, { on() {}, writeHead() {}, flushHeaders() {}, end() {}, write: (line: string) => events.push(JSON.parse(line.slice(6))) });
        return events.at(-1);
    }
    const success = await invoke();
    assert.equal(success.type, "result");
    assert.equal(success.result.length, 2);
    fail = true;
    assert.deepEqual(await invoke(), { type: "error", code: "MODEL_TASK_FAILED", message: "主站原错" });
    assert.equal(posts, 4);
});

test("本地渠道目录 API 将显式视频规格交给渠道 adapter，不用名称猜测 Nano 用途", async (t) => {
    const group = { id: "site", name: "site", apiKey: "test", models: [] };
    const channel = { id: "channel", name: "site", baseUrl: root, groups: [group] };
    let handler: (req: any, res: any) => Promise<void>;
    mountModels({ get() {}, put() {}, post(path: string, action: typeof handler) { if (path === "/api/channels/models") handler = action; } } as never,
        { read: async () => ({ value: [channel] }) } as never, {} as never);
    const nanoVideo = "nano-banana-video-demo";
    const nanoImage = "nano-banana-pro-runway-fashion";
    const nanoUnverified = "nano-banana-incomplete";
    const video = { protocol: "openai_video_relay", combinations: [] };
    let catalog: object[] = [{ id: nanoVideo, video }, { id: nanoImage }, { id: nanoUnverified, video: { protocol: video.protocol } }];
    t.mock.method(axios, "get", async () => ({ data: { data: catalog } }));
    t.mock.method(globalThis, "fetch", async (url: string, request: RequestInit) => {
        assert.equal(url, "/api/channels/models");
        let data: unknown;
        await handler({ body: JSON.parse(String(request.body)) }, { on() {}, json(value: unknown) { data = value; } });
        return Response.json(data);
    });
    let specs: unknown;
    let unverifiedVideo: string[] = [];
    const names = await createHttpChannels().listModels(channel, group, "openai", undefined, (value, unverified) => {
        specs = [...(value ?? [])];
        unverifiedVideo = [...(unverified ?? [])];
    });
    assert.deepEqual(names, [nanoUnverified, nanoImage, nanoVideo]);
    assert.deepEqual(specs, [[nanoVideo, video]]);
    assert.deepEqual(unverifiedVideo, [nanoUnverified]);
    assert.equal(refreshUseGoodAINanoPurpose({ name: nanoImage, capability: "audio" }, new Map(), [], true).capability, "image");
    catalog = [{ id: nanoVideo, video: { protocol: "another_video_protocol" } }, { id: "a-video", video }, {}];
    assert.deepEqual(await createHttpChannels().listModels(channel, group, "openai", undefined, (specs, unverified, complete) => {
        assert.equal(complete, false);
        assert.equal(unverified?.has(nanoVideo), false);
        assert.deepEqual([...(specs ?? [])], [["a-video", video]]);
    }), ["a-video", nanoVideo]);
});

test("调用记录脱敏保留图片后普通文本", () => {
    const wrapped = png.slice(0, 40) + "\n" + png.slice(40);
    const value = `data:image/png;base64,${wrapped}`;
    assert.equal(mediaDataUrlRanges(value + "\nDone.")[0].value, value);
    assert.match(redactMediaText(value + "\nDone."), /\nDone\.$/);
    assert.doesNotMatch(JSON.stringify(traceValue({ data: wrapped, text: value })), /iVBOR/);
    assert.equal(traceValue("ordinary words"), "ordinary words");
});

test("手工刷新对同 ID 自定义视频只更新规格，不替换脚本", () => {
    const previous = { name: "grok-video-test", capability: "video" as const, scriptId: "grok-video-generations" };
    const spec = { protocol: "openai_video_relay" as const, combinations: [] };
    const catalog = new Map([[previous.name, spec]]);
    assert.equal(refreshUseGoodAIVideoModel(previous, catalog, []).scriptId, "usegoodai-video");
    assert.deepEqual(refreshUseGoodAIVideoModel(previous, catalog, [{ id: previous.scriptId }]), { ...previous, videoSpec: spec });
    assert.deepEqual(refreshUseGoodAIVideoModel(previous, catalog, [{ id: "usegoodai-video" }]), { ...previous, videoSpec: spec });
    assert.equal(refreshUseGoodAIVideoModel(previous, catalog, null), previous);
    const nano = { name: "nano-banana-preview", capability: "image" as const, scriptId: call.scriptId };
    const nanoVideo = new Map([[nano.name, spec]]);
    const localVideo = refreshUseGoodAINanoPurpose(nano, nanoVideo, [], true);
    assert.deepEqual(localVideo, { name: nano.name, capability: "video", scriptId: "openai-video" });
    assert.equal(refreshUseGoodAINanoPurpose(localVideo, undefined, [], true), localVideo);
    assert.deepEqual(refreshUseGoodAINanoPurpose(localVideo, new Map(), [], true), nano);
});

test("沿用 geometry：手动像素无档位，undefined 旧意图仍保留原反推", () => {
    assert.equal(imageRequestGeometry("2048x2048", null).resolution, undefined);
    assert.equal(imageRequestGeometry("2048x2048", undefined).resolution, "2K");
});

test("8K 档位按意图保留，手填相同像素不会推断为 8K", () => {
    assert.deepEqual(imageRequestGeometry("8192x4608", { scale: "8k", ratio: "16:9" }), { size: "8192x4608", resolution: "8K", ratio: "16:9" });
    assert.equal(imageRequestGeometry("8192x4608", null).resolution, undefined);
    const panorama = fixedImageSize("3001x1800", null, "2:1");
    assert.deepEqual(imageRequestGeometry(panorama.size, panorama.imageSizeIntent, false, panorama.fixedImagePixelRatio), { size: "3001x1501", ratio: "2:1", resolution: undefined });
    const synchronous = fixedImageSize("2048x1152", null, "2:1");
    assert.equal(imageRequestGeometry(synchronous.size, synchronous.imageSizeIntent).resolution, "2K");
    const legacy = fixedImageSize("2048x1152", undefined, "2:1");
    assert.equal(imageRequestGeometry(legacy.size, legacy.imageSizeIntent, false, legacy.fixedImagePixelRatio).resolution, "2K");
    const panorama8k = fixedImageSize("8192x4608", { scale: "8k", ratio: "16:9" }, "2:1");
    assert.equal(imageRequestGeometry(panorama8k.size, panorama8k.imageSizeIntent, false, panorama8k.fixedImagePixelRatio).resolution, "8K");
    assert.deepEqual(imageRequestGeometry("1:1", { scale: "auto", ratio: "1:1" }), { size: "1024x1024", resolution: undefined, ratio: "1:1" });
});

test("归一化只改匹配的本站内置选择，原模型名称和自定义脚本保留", () => {
    const name = "NANO-BANANA-pro-runway-fashion";
    for (const id of [undefined, "gemini-image", "openai-chat-image", "openai-image"]) {
        assert.deepEqual(normalizeUseGoodAIModel({ name, capability: "image", scriptId: id }), { name, capability: "image", scriptId: call.scriptId });
    }
    assert.equal(detectUseGoodAIModel(name, new Map()).scriptId, call.scriptId);
    assert.equal(detectUseGoodAIModel(name).capability, "image");
    assert.equal(defaultUseGoodAIScriptId(name, "text"), "openai-text");
    assert.equal(normalizeUseGoodAIModel({ name: "nano-banana-2", capability: "image", scriptId: "custom" }).scriptId, "custom");
    assert.equal(normalizeUseGoodAIModel({ name: "nano-banana-2", capability: "image", scriptId: "gemini-image" }, [{ id: "gemini-image" }]).scriptId, "gemini-image");
    for (const name of ["gemini-image", "gemini-image-preview", " GEMINI-2.5-IMAGE "]) {
        assert.deepEqual(normalizeUseGoodAIModel({ name, capability: "image", scriptId: "gemini-image" }), { name, capability: "image", scriptId: "openai-image" });
    }
    assert.equal(normalizeUseGoodAIModel({ name: "muse-tts", capability: "audio" }).scriptId, "openai-audio");
});

test("已有模型和新目录自动匹配都不绑定被覆盖的目标脚本", () => {
    for (const [name, target] of [["nano-banana-2", "usegoodai-responses-image"], ["gemini-image-preview", "openai-image"], ["muse-tts", "openai-audio"]]) {
        const capability = name === "muse-tts" ? "audio" as const : "image" as const;
        const scriptId = capability === "audio" ? "openai-chat-audio" : "gemini-image";
        const original = { name, capability, scriptId };
        assert.deepEqual(normalizeUseGoodAIModel(original, [{ id: target }]), original);
        assert.equal(detectUseGoodAIModel(name, undefined, [{ id: target }]).scriptId, "");
    }
});

test("新 Nano 目录不把猜测的原默认 ID 当成用户绑定", () => {
    assert.equal(detectUseGoodAIModel("nano-banana-2", undefined, [{ id: "gemini-image" }]).scriptId, "usegoodai-responses-image");
    assert.equal(detectUseGoodAIModel("nano-banana-2", undefined, [{ id: "gemini-image" }, { id: "usegoodai-responses-image" }]).scriptId, "");
});

test("手工用途切换与新目录复用同一可用内置默认选择", () => {
    assert.equal(defaultUseGoodAIScriptId("nano-banana-2", "image", [{ id: "gemini-image" }]), "usegoodai-responses-image");
    assert.equal(defaultUseGoodAIScriptId("nano-banana-2", "image", [{ id: "usegoodai-responses-image" }]), "");
    assert.equal(defaultUseGoodAIScriptId("nano-banana-2", "text", []), "openai-text");
});

test("脚本适用矩阵精确到 ID、模型和源码，Agnes 图片不扩大禁止范围", () => {
    const script = (id: string) => builtinCallScripts.find((item) => item.id === id)!;
    assert.ok(useGoodAIScriptIssue("nano-banana-2", script("agnes-image")));
    assert.equal(useGoodAIScriptIssue("other-image", script("agnes-image")), undefined);
    assert.equal(useGoodAIScriptIssue("nano-banana-2", { ...script("gemini-image"), source: "custom" }), undefined);
    assert.ok(useGoodAIScriptIssue("video", script("wan-video")));
    for (const id of ["grok-video-generations", "grok2api-video", "seedance-video", "openai-audio", "agnes-text"]) {
        assert.equal(useGoodAIScriptIssue("model", script(id)), undefined);
    }
});
