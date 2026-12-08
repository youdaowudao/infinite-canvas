import assert from "node:assert/strict";
import { test } from "node:test";
import axios from "axios";
import { executeModel } from "@infinite-canvas/model-runtime/execute";
import { traceValue, redactMediaText, type ScriptHost } from "@infinite-canvas/model-runtime/script";
import { useGoodAIImageScript } from "@infinite-canvas/model-runtime/call-scripts/usegoodai";
import { builtinCallScripts } from "@infinite-canvas/model-runtime/call-scripts/builtin";
import { normalizeUseGoodAIModel, defaultUseGoodAIScriptId, detectUseGoodAIModel, useGoodAIScriptIssue, refreshUseGoodAIVideoModel } from "../src/lib/model-utils";
import { imageRequestGeometry } from "../src/services/api/image-geometry";
import { lexer, walkTokens } from "marked";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { crc32 } from "node:zlib";
import { mediaDataUrlRanges, normalizedBase64DataUrl } from "@infinite-canvas/model-runtime/image-data";

const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABAQMAAAAl21bKAAAAA1BMVEX/AAAZ4gk3AAAAK3RFWHRDcmVhdGlvbiBUaW1lAFR1ZSwgMDggRGVjIDIwMjYgMDU6MTg6MDUgR01U9B930AAAABx0RVh0U29mdHdhcmUASW1hZ2VTY3JpcHQgdjMuMjAuM3CbT5MAAAAKSURBVHheY2AAAAACAAHeno+/AAAAAElFTkSuQmCC";
const jpeg = "/9j/4AAQSkZJRgABAQAAAQABAAD/4QC8RXhpZgAATU0AKgAAAAgAAwExAAIAAAAUAAAAMgEyAAIAAAAUAAAARodpAAQAAAABAAAAWgAAAABJbWFnZVNjcmlwdCB2My4yMC4zADIwMjY6MTI6MDggMDU6MTg6MDUAAASQAAAHAAAABDAyMzKQAwACAAAAFAAAAJCQEAACAAAABwAAAKSQEQACAAAABwAAAKwAAAAAMjAyNjoxMjowOCAwNToxODowNQArMDA6MDAAACswMDowMAAA/9sAQwADAgIDAgIDAwMDBAMDBAUIBQUEBAUKBwcGCAwKDAwLCgsLDQ4SEA0OEQ4LCxAWEBETFBUVFQwPFxgWFBgSFBUU/9sAQwEDBAQFBAUJBQUJFA0LDRQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQU/8AAEQgAAQABAwEiAAIRAQMRAf/EABUAAQEAAAAAAAAAAAAAAAAAAAAI/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/EABUBAQEAAAAAAAAAAAAAAAAAAAcJ/8QAFBEBAAAAAAAAAAAAAAAAAAAAAP/aAAwDAQACEQMRAD8AnQAGKpv/2Q==";
const webp = "UklGRuoAAABXRUJQVlA4WAoAAAAIAAAAAAAAAAAAVlA4TA8AAAAvAAAAAAcQ/Y/+ByKi/wEARVhJRrQAAABNTQAqAAAACAADATEAAgAAABQAAAAyATIAAgAAABQAAABGh2kABAAAAAEAAABaAAAAAEltYWdlU2NyaXB0IHYzLjIwLjMAMjAyNjoxMjowOCAwNToxODowNQAABJAAAAcAAAAEMDIzMpADAAIAAAAUAAAAkJAQAAIAAAAHAAAApJARAAIAAAAHAAAArAAAAAAyMDI2OjEyOjA4IDA1OjE4OjA1ACswMDowMAAAKzAwOjAwAAA=";
const gif = "R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";
const inline = (data = png, mime = "image/png") => `data:${mime};base64,${data}`;
const host: ScriptHost = {
    mapUrl: (url) => url,
    toBlob: async (source) => source instanceof Blob ? source : (await fetch(source)).blob(),
    toDataUrl: async (source) => {
        const blob = source instanceof Blob ? source : await host.toBlob(source);
        return `data:${blob.type};base64,${Buffer.from(await blob.arrayBuffer()).toString("base64")}`;
    },
    toPublicUrl: async () => { throw new Error("不应上传素材"); },
};
const config = { model: "nano-banana-2", apiKey: "test-key", baseUrl: "https://api.usegoodai.com", systemPrompt: "", reasoningEffort: "auto" as const };
const saved = { scripts: [], removedBuiltinIds: [], pluginScripts: [] };
const call = { scriptId: useGoodAIImageScript.id, script: useGoodAIImageScript.source };
const run = (options: Record<string, unknown>, images: string[] = [], onUpstream?: (entry: unknown) => void, model = config.model) => executeModel({
    action: "image", config: { ...config, model }, call, scripts: saved, prompt: "画一朵花", options: { count: 1, ...options },
    inputs: async () => ({ images }), onUpstream,
}, host);

for (const model of ["nano-banana-2", "nano-banana-2.1", "nano-banana-pro"]) {
    for (const [ratio, resolution] of [[undefined, undefined], ["auto", "auto"], ["16:9", undefined], [undefined, "2K"], ["2:1", "512"]]) {
        test(`${model} 独立比例/档位 ${ratio}/${resolution} 保持实际 Responses 请求`, async (t) => {
            const requests: any[] = [];
            t.mock.method(axios, "request", async (request: any) => {
                requests.push(request);
                return { data: { input: [{ url: "https://wrong.invalid" }], output: [{ type: "image", b64_json: png }] }, status: 200, headers: {}, config: request };
            });
            assert.deepEqual(await run({ ratio, resolution }, [], undefined, model), [inline()]);
            assert.equal(requests.length, 1);
            assert.equal(requests[0].url, "https://api.usegoodai.com/v1/responses");
            assert.equal(requests[0].headers.Authorization, "Bearer test-key");
            assert.deepEqual(requests[0].data, { model, input: [{ role: "user", content: [{ type: "input_text", text: "画一朵花" }] }], stream: false,
                response_format: { type: "image", mime_type: "image/png", ...(ratio && ratio !== "auto" ? { aspect_ratio: ratio } : {}), ...(resolution && resolution !== "auto" ? { image_size: resolution } : {}) } });
        });
    }
}

test("PNG/JPEG/WebP 参考保持真实 MIME，插件 count=2 只发两单，回包错标 MIME 纠正并去重", async (t) => {
    const requests: any[] = [];
    const events: any[] = [];
    t.mock.method(axios, "request", async (request: any) => {
        requests.push(request);
        return { data: { output: [{ content: [{ type: "output_text", text: `![结果](${inline(jpeg)})` }, { type: "image", image_base64: jpeg }] }] }, status: 200, headers: {}, config: request };
    });
    const result = await run({ count: 2 }, [inline(), inline(jpeg), inline(webp, "image/webp")], (entry) => events.push(entry));
    assert.equal(requests.length, 2);
    assert.deepEqual(result, [inline(jpeg, "image/jpeg"), inline(jpeg, "image/jpeg")]);
    assert.deepEqual(requests[0].data.input[0].content.slice(1).map((item: any) => item.image_url), [inline(), inline(jpeg, "image/jpeg"), inline(webp, "image/webp")]);
    const stored = JSON.stringify(events);
    assert.ok(!stored.includes(png) && !stored.includes(jpeg) && !stored.includes(webp));
    assert.ok(!stored.includes("test-key"));
});

for (const source of [inline(gif, "image/gif"), "data:image/svg+xml;base64,PHN2Zy8+", "data:image/png;base64,invalid!"]) {
    test("非法参考图在 count=2 的任何 POST 前失败：" + source.slice(0, 28), async (t) => {
        let requests = 0;
        t.mock.method(axios, "request", async () => { requests++; throw new Error("不应发单"); });
        await assert.rejects(run({ count: 2 }, [inline(), source]), { code: "MODEL_PARAMETER_INVALID", message: /PNG、JPEG 或 WebP/ });
        assert.equal(requests, 0);
    });
}

for (const output of [[], [{ type: "output_text", text: "拒绝生成" }], [{ b64_json: "bad" }]]) {
    test("无有效图片只报原请求失败，不补发", async (t) => {
        let requests = 0;
        t.mock.method(axios, "request", async (request: any) => {
            requests++;
            return { data: { output }, status: 200, headers: {}, config: request };
        });
        await assert.rejects(run({}), { code: "MODEL_RESULT_MISSING" });
        assert.equal(requests, 1);
    });
}

test("短裸图片和错误正文脱敏，普通短文本与原输入不变", () => {
    const value = { b64_json: png, data: png, text: `错误 ![图](${inline()})`, ordinary: "hello", metadata: { data: "ok" } };
    const traced = traceValue(value);
    assert.ok(!JSON.stringify(traced).includes(png));
    assert.match(value.text, /iVBOR/);
    assert.equal((traced as any).ordinary, "hello");
    assert.equal((traced as any).metadata.data, "ok");
    assert.ok(!redactMediaText(value.text).includes(png));
    assert.equal(traceValue("ordinary words ".repeat(80)), "ordinary words ".repeat(80));
    assert.match((traceValue({ payload: "A-_A".repeat(251) }) as { payload: string }).payload, /^\[base64 数据/);
});

test("解析器接受的图片字段和换行 Base64 均不进入统计", async (t) => {
    const wrapped = png.slice(0, 30) + "\n" + png.slice(30);
    const outputs = [
        { type: "image", url: wrapped }, { type: "image", image_url: { url: wrapped } },
        { type: "image", b64_json: wrapped }, { type: "image", image_base64: wrapped },
        { type: "image", b64_json: png.slice(0, 30) + " " + png.slice(30) },
        { type: "output_text", text: `![encoded](data:image/png;base64,%69${png.slice(1)})` },
        { type: "output_text", text: `![result](data:image/png;charset=utf-8;base64,${png})` },
    ];
    const records: unknown[] = [];
    t.mock.method(axios, "request", async (request: any) => ({ data: { output: outputs }, status: 200, headers: {}, config: request }));
    assert.deepEqual(await run({}, [], (record) => records.push(record)), [inline()]);
    assert.ok(!JSON.stringify(records).includes(png.slice(0, 30)));
    assert.ok(!redactMediaText(`failed: data:image/png;charset=utf-8;base64,${wrapped}`).includes(png.slice(0, 30)));
});

test("非图片输出节点的任意 URL 不作为成功图片", async (t) => {
    t.mock.method(axios, "request", async (request: any) => ({ data: { output: [{ type: "tool_call", url: "https://example.com/tool" }] }, status: 200, headers: {}, config: request }));
    await assert.rejects(run({}), { code: "MODEL_RESULT_MISSING" });
});

test("显式拒绝/工具节点即使附带图片字节也不是图片输出，编码字段不能冒充链接", async (t) => {
    const mock = t.mock.method(axios, "request", async (request: any) => ({ data: { output: [{ type: "refusal", b64_json: png }] }, status: 200, headers: {}, config: request }));
    await assert.rejects(run({}), { code: "MODEL_RESULT_MISSING" });
    for (const output of [{ type: "tool_call", image_base64: png }, { b64_json: "https://example.com/result.png" }]) {
        mock.mock.mockImplementation(async (request: any) => ({ data: { output: [output] }, status: 200, headers: {}, config: request }));
        await assert.rejects(run({}), { code: "MODEL_RESULT_MISSING" });
    }
});

test("只有 JPEG 文件头的截断数据不能提交或保存", async (t) => {
    let requests = 0;
    t.mock.method(axios, "request", async (request: any) => {
        requests++;
        return { data: { output: [{ b64_json: "/9j/2w==" }] }, status: 200, headers: {}, config: request };
    });
    await assert.rejects(run({}, [inline("/9j/2w==", "image/jpeg")]), { code: "MODEL_PARAMETER_INVALID" });
    assert.equal(requests, 0);
    await assert.rejects(run({}), { code: "MODEL_RESULT_MISSING" });
});

test("缺失 IEND 的 PNG 不得提交或保存；拒绝节点不递归取图", async (t) => {
    const truncated = Buffer.from(png, "base64").subarray(0, -12).toString("base64");
    let requests = 0;
    let output: unknown[] = [{ type: "image", b64_json: truncated }];
    t.mock.method(axios, "request", async (request: any) => {
        requests++;
        return { data: { output }, status: 200, headers: {}, config: request };
    });
    await assert.rejects(run({}, [inline(truncated)]), { code: "MODEL_PARAMETER_INVALID" });
    assert.equal(requests, 0);
    await assert.rejects(run({}), { code: "MODEL_RESULT_MISSING" });
    output = [{ type: "refusal", content: [{ type: "image", b64_json: png }, { type: "output_text", text: `![image](${inline()})` }] }];
    await assert.rejects(run({}), { code: "MODEL_RESULT_MISSING" });
});

test("不带 base64 标记的百分号图片输出可解码，但统计完整脱敏", async (t) => {
    const raw = [...Buffer.from(png, "base64")].map((byte) => "%" + byte.toString(16).padStart(2, "0")).join("");
    let text = `![image](data:image/png,${raw})`;
    const records: unknown[] = [];
    t.mock.method(axios, "request", async (request: any) => ({ data: { output: [{ type: "output_text", text }] }, status: 200, headers: {}, config: request }));
    assert.deepEqual(await run({}, [], (record) => records.push(record)), [inline()]);
    assert.ok(!JSON.stringify(records).includes(raw.slice(0, 25)));
    assert.ok(!redactMediaText("error " + text).includes(raw.slice(0, 25)));
    text = "image: data:image/png," + raw;
    assert.deepEqual(await run({}), [inline()]);
    text = "image: data:," + raw;
    assert.deepEqual(await run({}), [inline()]);
    assert.ok(!redactMediaText("error " + text).includes(raw.slice(0, 25)));
});

test("完整单行 Data URL 后的说明文字不被作为编码续行", async (t) => {
    let text = inline() + "\nDone.";
    const records: unknown[] = [];
    t.mock.method(axios, "request", async (request: any) => ({ data: { output: [{ type: "output_text", text }] }, status: 200, headers: {}, config: request }));
    assert.deepEqual(await run({}, [], (record) => records.push(record)), [inline()]);
    assert.match(JSON.stringify(records), /Done\./);
    assert.ok(!JSON.stringify(records).includes(png));
    assert.match(redactMediaText(text), /\nDone\.$/);
    text = inline(jpeg, "image/jpeg") + "\nDone";
    assert.deepEqual(await run({}), [inline(jpeg, "image/jpeg")]);
    assert.match(redactMediaText(text), /\nDone$/);
});

test("浏览器和 Node 的实际解码入口对折行与无补位 Base64 一致", async () => {
    const require = createRequire(import.meta.resolve("@infinite-canvas/model-runtime/image-data"));
    const nodeUrl = pathToFileURL(require.resolve("data-uri-to-buffer"));
    const node = await import(nodeUrl.href);
    const browser = await import(new URL("./index.js", nodeUrl).href);
    for (const [base64, mime] of [[png, "image/png"], [jpeg, "image/jpeg"], [webp, "image/webp"], [gif, "image/gif"]]) {
        const unpadded = base64.replace(/=+$/, "");
        for (const encoded of [base64, unpadded, unpadded.match(/.{1,31}/g)!.join("\n"), "%" + unpadded.charCodeAt(0).toString(16) + unpadded.slice(1)]) {
            const value = `data:${mime};base64,${encoded}`;
            const range = mediaDataUrlRanges(value + "\nDone.")[0];
            assert.equal(range.value, value);
            const normalized = normalizedBase64DataUrl(range.value);
            assert.deepEqual(new Uint8Array(node.dataUriToBuffer(normalized).buffer), new Uint8Array(Buffer.from(base64, "base64")));
            assert.deepEqual(new Uint8Array(browser.dataUriToBuffer(normalized).buffer), new Uint8Array(node.dataUriToBuffer(normalized).buffer));
            assert.match(redactMediaText(value + "\nDone."), /\nDone\.$/);
        }
    }
});

test("GIF 注释中的分号不是图片结尾，折行后编码必须完整读取并脱敏", async (t) => {
    const bytes = Buffer.from(gif, "base64");
    const encoded = Buffer.concat([bytes.subarray(0, 19), Buffer.from([0x21, 0xfe, 2, 0x61, 0x3b, 0]), bytes.subarray(19)]).toString("base64");
    const value = `data:image/gif;base64,${encoded.slice(0, 32)}\n${encoded.slice(32)}`;
    const text = value + "\nDone.";
    const records: unknown[] = [];
    t.mock.method(axios, "request", async (request: any) => ({ data: { output: [{ type: "output_text", text }] }, status: 200, headers: {}, config: request }));
    assert.equal(mediaDataUrlRanges(text)[0].value, value);
    assert.deepEqual(await run({}, [], (record) => records.push(record)), [inline(encoded, "image/gif")]);
    assert.ok(!JSON.stringify(records).includes(encoded.slice(32)));
    assert.match(JSON.stringify(records), /Done\./);
});

test("截断 GIF 注释不暴露后半段；完整 GIF 后的 Ow 仍是普通说明", async (t) => {
    const bytes = Buffer.from(gif, "base64");
    const broken = Buffer.concat([bytes.subarray(0, 19), Buffer.from([0x21, 0xfe, 2, 0x61, 0x3b, 0]), bytes.subarray(19, -1)]).toString("base64");
    let text = `data:image/gif;base64,${broken.slice(0, 32)}\n${broken.slice(32)}`;
    const records: any[] = [];
    t.mock.method(axios, "request", async (request: any) => ({ data: { output: [{ type: "output_text", text }] }, status: 200, headers: {}, config: request }));
    await assert.rejects(run({}, [], (record) => records.push(record)), { code: "MODEL_RESULT_MISSING" });
    assert.ok(!JSON.stringify(records).includes(broken.slice(32)));
    text = inline(gif, "image/gif") + "\nOw";
    assert.deepEqual(await run({}, [], (record) => records.push(record)), [inline(gif, "image/gif")]);
    assert.match(records.at(-1).response.output[0].text, /\nOw$/);
    assert.equal(redactMediaText("metadata:pending, retry later."), "metadata:pending, retry later.");
});

test("GIF 纯文本扩展是合法图片，按真实容器结尾读取", async (t) => {
    const bytes = Buffer.from(gif, "base64");
    const extension = Buffer.from([0x21, 1, 12, 0, 0, 0, 0, 1, 0, 1, 0, 1, 1, 0, 1, 1, 65, 0]);
    const encoded = Buffer.concat([bytes.subarray(0, 19), extension, bytes.subarray(19)]).toString("base64");
    t.mock.method(axios, "request", async (request: any) => ({ data: { output: [{ b64_json: encoded }] }, status: 200, headers: {}, config: request }));
    assert.deepEqual(await run({}), [inline(encoded, "image/gif")]);
});

test("JPEG 元数据和 PNG 文本块中的结束标记不截断输出或泄露统计", async (t) => {
    const jpg = Buffer.from(jpeg, "base64");
    const pngBytes = Buffer.from(png, "base64");
    const fakeEnd = pngBytes.subarray(-12);
    let keyword = "note";
    while ((pngBytes.length - 12 + 8 + keyword.length + 1 + 12) % 3) keyword += "x";
    const body = Buffer.concat([Buffer.from("tEXt" + keyword + "\0"), fakeEnd]);
    const chunk = Buffer.alloc(body.length + 8);
    chunk.writeUInt32BE(body.length - 4);
    body.copy(chunk, 4);
    chunk.writeUInt32BE(crc32(body), chunk.length - 4);
    const cases = [
        { bytes: Buffer.concat([jpg.subarray(0, 2), Buffer.from([255, 254, 0, 7, 65, 255, 217, 66, 67]), jpg.subarray(2)]), split: 12, mime: "image/jpeg", cut: 2 },
        { bytes: Buffer.concat([Buffer.from([255, 216, 255, 225, 0, 8, 65, 66, 67, 68, 255, 217]), jpg.subarray(2)]), split: 16, mime: "image/jpeg", cut: 2 },
        { bytes: Buffer.concat([pngBytes.subarray(0, -12), chunk, fakeEnd]), split: (pngBytes.length - 12 + body.length + 4) / 3 * 4, mime: "image/png", cut: 12 },
    ];
    let text = "";
    const records: unknown[] = [];
    t.mock.method(axios, "request", async (request: any) => ({ data: { output: [{ type: "output_text", text }] }, status: 200, headers: {}, config: request }));
    for (const value of cases) {
        for (const truncated of [false, true]) {
            const encoded = (truncated ? value.bytes.subarray(0, -value.cut) : value.bytes).toString("base64");
            text = `data:${value.mime};base64,${encoded.slice(0, value.split)}\n${encoded.slice(value.split)}`;
            if (truncated) await assert.rejects(run({}, [], (record) => records.push(record)), { code: "MODEL_RESULT_MISSING" });
            else assert.deepEqual(await run({}, [], (record) => records.push(record)), [inline(encoded, value.mime)]);
            assert.ok(!JSON.stringify(records.at(-1)).includes(encoded.slice(value.split)));
        }
    }
});

test("只有 JPEG 帧头而没有扫描和像素数据时，参考图零 POST 且输出拒收", async (t) => {
    const bytes = Buffer.from(jpeg, "base64");
    const bad = Buffer.concat([bytes.subarray(0, bytes.indexOf(Buffer.from([255, 218]))), Buffer.from([255, 217])]).toString("base64");
    let requests = 0;
    t.mock.method(axios, "request", async (request: any) => { requests++; return { data: { output: [{ b64_json: bad }] }, status: 200, headers: {}, config: request }; });
    await assert.rejects(run({}, [inline(bad, "image/jpeg")]), { code: "MODEL_PARAMETER_INVALID" });
    assert.equal(requests, 0);
    await assert.rejects(run({}), { code: "MODEL_RESULT_MISSING" });
    assert.equal(requests, 1);
});

test("结构化和 Markdown 输出都接受大小写混合的 Data URL", async (t) => {
    let output: unknown[] = [{ type: "image", url: "DATA:image/png;base64," + png }];
    t.mock.method(axios, "request", async (request: any) => ({ data: { output }, status: 200, headers: {}, config: request }));
    assert.deepEqual(await run({}), [inline()]);
    output = [{ type: "output_text", text: "![image](DaTa:image/png;base64," + png + ")" }];
    assert.deepEqual(await run({}), [inline()]);
});

test("完整像素但缺失 JPEG/GIF 结束符或 WebP RIFF 字节的文件仍拒绝", async (t) => {
    let output: unknown[] = [];
    let requests = 0;
    t.mock.method(axios, "request", async (request: any) => {
        requests++;
        return { data: { output }, status: 200, headers: {}, config: request };
    });
    for (const [data, mime, cut] of [[jpeg, "image/jpeg", 2], [gif, "image/gif", 1], [webp, "image/webp", 1]] as const) {
        const truncated = Buffer.from(data, "base64").subarray(0, -cut).toString("base64");
        const prior = requests;
        if (mime !== "image/gif") {
            await assert.rejects(run({}, [inline(truncated, mime)]), { code: "MODEL_PARAMETER_INVALID" });
            assert.equal(requests, prior);
        }
        output = [{ type: "image", b64_json: truncated }];
        await assert.rejects(run({}), { code: "MODEL_RESULT_MISSING" });
    }
});

test("手工刷新对同 ID 自定义视频只更新规格，不替换脚本", () => {
    const previous = { name: "grok-video-test", capability: "video" as const, scriptId: "grok-video-generations" };
    const spec = { protocol: "openai_video_relay" as const, combinations: [] };
    const catalog = new Map([[previous.name, spec]]);
    assert.equal(refreshUseGoodAIVideoModel(previous, catalog, []).scriptId, "usegoodai-video");
    assert.deepEqual(refreshUseGoodAIVideoModel(previous, catalog, [{ id: previous.scriptId }]), { ...previous, videoSpec: spec });
    assert.deepEqual(refreshUseGoodAIVideoModel(previous, catalog, [{ id: "usegoodai-video" }]), { ...previous, videoSpec: spec });
    assert.equal(refreshUseGoodAIVideoModel(previous, catalog, null), previous);
});

test("连续两张图片与折行图片后的说明被独立处理且全部脱敏", async (t) => {
    const uri = inline();
    const jpegUri = inline(jpeg, "image/jpeg");
    let text = `结果：${uri}\n${jpegUri}\nDone.`;
    const records: unknown[] = [];
    t.mock.method(axios, "request", async (request: any) => ({ data: { output: [{ type: "output_text", text }] }, status: 200, headers: {}, config: request }));
    assert.deepEqual(await run({}, [], (record) => records.push(record)), [uri, jpegUri]);
    assert.ok(!JSON.stringify(records).includes(png));
    assert.ok(!JSON.stringify(records).includes(jpeg));
    assert.match(redactMediaText(text), /Done\.$/);
    text = "image: data:image/png;base64," + png.slice(0, 40) + "\n" + png.slice(40) + "\nDone.";
    assert.deepEqual(await run({}), [uri]);
    assert.match(redactMediaText(text), /Done\.$/);
    const raw = [...Buffer.from(png, "base64")].map((byte) => "%" + byte.toString(16).padStart(2, "0")).join("");
    text = "image: data:image/png," + raw.slice(0, 60) + "\n" + raw.slice(60) + "\nDone.";
    assert.deepEqual(await run({}), [uri]);
    assert.ok(!redactMediaText(text).includes(raw.slice(60, 90)));
    assert.match(redactMediaText(text), /Done\.$/);
});

test("沿用 geometry：手动像素无档位，undefined 旧意图仍保留原反推", () => {
    assert.equal(imageRequestGeometry("2048x2048", null).resolution, undefined);
    assert.equal(imageRequestGeometry("2048x2048", undefined).resolution, "2K");
});

test("归一化只改匹配的本站内置选择，原模型名称和自定义脚本保留", () => {
    for (const id of [undefined, "gemini-image", "openai-chat-image", "openai-image"]) {
        assert.equal(normalizeUseGoodAIModel({ name: "nano-banana-2", capability: "image", scriptId: id }).scriptId, call.scriptId);
    }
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
