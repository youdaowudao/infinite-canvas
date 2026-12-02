import assert from "node:assert/strict";
import { test } from "node:test";
import { uploadUseGoodAIReferences } from "../src/services/api/usegoodai-media";
import { validateUseGoodAIReferences } from "../src/services/api/usegoodai-reference-validation";
import { matchingVideoCombinations, videoCatalogPrice } from "../src/lib/video-relay";
import { videoRelaySpecSchema } from "@infinite-canvas/shared/channels";
import type { VideoRelaySpec } from "@infinite-canvas/shared/channels";
import type { VideoModelRequest } from "@infinite-canvas/shared/model-execution";

const root = "https://api.usegoodai.com/v1/media/uploads";
const files = [new Blob(["video"], { type: "video/mp4" }), new Blob(["audio"], { type: "audio/mpeg" })];
const expires = "2099-01-01T00:00:00Z";
const pending = (index: number) => ({ upload_id: "file-" + index, index, state: "pending",
    put: { method: "PUT", url: "https://storage.example.invalid/put-" + index, headers: { "Content-Type": files[index - 1].type, "If-None-Match": "*" }, expires_at: expires } });
const confirmed = (index: number) => ({ upload_id: "file-" + index, index, state: "confirmed", get_url: "https://storage.example.invalid/read-" + index + "?signature=synthetic" });
const batch = (state: string, items: object[]) => ({ batch_id: "batch-1", state, upload_before: expires, read_until: expires, files: items });
const json = (body: object, status = 200) => new Response(JSON.stringify(body), { status });

test("主站两控制请求与文件直传；存储请求不携带模型 Key", async (t) => {
    const requests: { url: string; options?: RequestInit }[] = [];
    t.mock.method(globalThis, "fetch", async (url: string, options?: RequestInit) => {
        requests.push({ url, options });
        if (url === root) return json(batch("pending", [pending(1), pending(2)]));
        if (url === root + "/batch-1/complete") return json(batch("ready", [confirmed(1), confirmed(2)]));
        return new Response(null, { status: 200 });
    });
    assert.deepEqual(await uploadUseGoodAIReferences(files, "test-key", { id: "client-1", resume: false }), [confirmed(1).get_url, confirmed(2).get_url]);
    assert.deepEqual(requests.map((r) => [r.options?.method, r.url]), [
        ["POST", root], ["PUT", pending(1).put.url], ["PUT", pending(2).put.url], ["POST", root + "/batch-1/complete"],
    ]);
    assert.deepEqual(JSON.parse(requests[0].options!.body as string), { client_batch_id: "client-1", files: files.map((file) => ({ size_bytes: file.size, content_type: file.type })) });
    for (const [index, request] of requests.slice(1, 3).entries()) {
        assert.equal(request.options?.body, files[index]);
        assert.equal(new Headers(request.options?.headers).has("Authorization"), false);
        assert.equal(request.options?.credentials, "omit");
        assert.equal(request.options?.redirect, "error");
    }
});

test("续传先确认原批次，仅重传未确认项", async (t) => {
    let checks = 0;
    const uploads: string[] = [];
    t.mock.method(globalThis, "fetch", async (url: string, options?: RequestInit) => {
        if (url === root) {
            assert.equal(JSON.parse(options!.body as string).client_batch_id, "original");
            return json(batch("pending", [pending(1), pending(2)]));
        }
        if (url === root + "/batch-1/complete") return ++checks === 1
            ? json(batch("pending", [confirmed(1), pending(2)]))
            : json(batch("ready", [confirmed(1), confirmed(2)]));
        uploads.push(url);
        return new Response(null, { status: 200 });
    });
    await uploadUseGoodAIReferences(files, "test-key", { id: "original", resume: true });
    assert.deepEqual(uploads, [pending(2).put.url]);
});

test("确认未完成不返回可提交生成的链接", async (t) => {
    t.mock.method(globalThis, "fetch", async (url: string) => {
        if (url === root || url === root + "/batch-1/complete") return json(batch("pending", [confirmed(1), pending(2)]));
        throw new TypeError("模拟断线");
    });
    await assert.rejects(uploadUseGoodAIReferences(files, "test-key", { id: "client-1", resume: false }), { code: "SCRIPT_REFERENCE_UPLOAD_FAILED" });
});

const options: VideoModelRequest["options"] = { seconds: "6", resolution: "720p", size: null, ratio: "16:9", mode: "reference", generateAudio: true, watermark: false };
const spec: VideoRelaySpec = { protocol: "openai_video_relay", combinations: [{
    resolution: "720p", seconds: { min: 4, max: 15 },
    references: { max_images: 2, max_videos: 1, max_audios: 1, max_total: 3, min_videos: 0, allow_image_base64: true, image_base64_max_bytes: 4, base64_total_max_bytes: 6 },
}, {
    resolution: "480p", seconds: { values: [6] },
    references: { max_images: 2, max_videos: 1, max_audios: 1, max_total: 3, min_videos: 0, allow_image_base64: true, image_base64_max_bytes: 10, base64_total_max_bytes: 20 },
}] };
const inline = (bytes: number) => "data:image/png;base64," + Buffer.alloc(bytes).toString("base64");

test("参考图按所选规格校验真实解码字节，不能混用另一档上限", () => {
    assert.doesNotThrow(() => validateUseGoodAIReferences(spec, [inline(4), inline(2)], 1, 0, options));
    assert.throws(() => validateUseGoodAIReferences(spec, [inline(5)], 0, 0, options), { code: "SCRIPT_REFERENCE_IMAGE_LIMIT" });
    assert.throws(() => validateUseGoodAIReferences(spec, [inline(4), inline(3)], 0, 0, options), { code: "SCRIPT_REFERENCE_IMAGE_LIMIT" });
    assert.doesNotThrow(() => validateUseGoodAIReferences(spec, [inline(5)], 0, 0, { ...options, resolution: "480p" }));
    assert.equal(matchingVideoCombinations(spec, "720p", 6, { images: 2, videos: 1, audios: 1 }).length, 0);
    assert.doesNotThrow(() => validateUseGoodAIReferences(spec, [inline(1), inline(1)], 1, 1, options));
});


test("永久批次冲突不可恢复，且不上传文件", async (t) => {
    let requests = 0;
    t.mock.method(globalThis, "fetch", async () => {
        requests++;
        return json({ code: "batch_conflict", message: "批次文件不匹配" }, 409);
    });
    await assert.rejects(uploadUseGoodAIReferences(files, "test-key", { id: "original", resume: true }), { code: "SCRIPT_REFERENCE_UPLOAD_REJECTED" });
    assert.equal(requests, 1);
});

test("拒绝非协议请求头，不把鉴权信息传给存储服务", async (t) => {
    let requests = 0;
    t.mock.method(globalThis, "fetch", async () => {
        requests++;
        const invalid = pending(1);
        return json(batch("pending", [{ ...invalid, put: { ...invalid.put, headers: { ...invalid.put.headers, Authorization: "synthetic-forbidden" } } }, pending(2)]));
    });
    await assert.rejects(uploadUseGoodAIReferences(files, "test-key", { id: "client-1", resume: false }), { code: "SCRIPT_REFERENCE_UPLOAD_FAILED" });
    assert.equal(requests, 1);
});

test("仅续领明确未见且授权已过期的原素材", async (t) => {
    let checks = 0;
    const calls: string[] = [];
    const expired = { upload_id: "file-2", index: 2, state: "pending" };
    t.mock.method(globalThis, "fetch", async (url: string, options?: RequestInit) => {
        calls.push(url);
        if (url === root) return json(batch("pending", [confirmed(1), expired]));
        if (url === root + "/batch-1/complete") {
            checks++;
            if (checks === 1) return json(batch("pending", [confirmed(1), expired]));
            if (checks === 2) {
                assert.deepEqual(JSON.parse(options!.body as string), { upload_ids: ["file-2"], renew_upload_ids: ["file-2"] });
                return json(batch("pending", [confirmed(1), pending(2)]));
            }
            return json(batch("ready", [confirmed(1), confirmed(2)]));
        }
        return new Response(null, { status: 200 });
    });
    await uploadUseGoodAIReferences(files, "test-key", { id: "original", resume: true });
    assert.deepEqual(calls.filter((url) => !url.startsWith(root)), [pending(2).put.url]);
});

test("普通参考图可用不等于开放首尾帧", () => {
    const explicit = { ...spec, combinations: spec.combinations.map((combo) => ({ ...combo, references: { ...combo.references, allow_first_frame: false } })) };
    assert.equal(matchingVideoCombinations(explicit, "720p", 6, { images: 1, videos: 0, audios: 0 }, "frames").length, 0);
    assert.doesNotThrow(() => validateUseGoodAIReferences(explicit, [inline(1)], 0, 0, { ...options, mode: "frames" }));
});

test("无图也按同一规格匹配参考音视频组合，图片格式错误不得上传", () => {
    assert.doesNotThrow(() => validateUseGoodAIReferences(spec, [], 0, 1, options));
    assert.doesNotThrow(() => validateUseGoodAIReferences(spec, [], 2, 0, options));
    assert.equal(matchingVideoCombinations(spec, "720p", 6, { images: 0, videos: 2, audios: 0 }).length, 0);
    assert.doesNotThrow(() => validateUseGoodAIReferences(spec, [], 1, 1, options));
    assert.throws(() => validateUseGoodAIReferences(spec, ["data:image/gif;base64,AA=="], 0, 0, options), { code: "SCRIPT_REFERENCE_IMAGE_LIMIT" });
    assert.throws(() => validateUseGoodAIReferences(spec, ["data:image/png;base64,???="], 0, 0, options), { code: "SCRIPT_REFERENCE_IMAGE_LIMIT" });
});

test("Base64 严格尾位和结尾与主站协议一致", () => {
    for (const value of ["AB==", "AAB=", "ABC\n", "AA==\n", "AA A="]) {
        assert.throws(() => validateUseGoodAIReferences(spec, ["data:image/png;base64," + value], 0, 0, options), { code: "SCRIPT_REFERENCE_IMAGE_LIMIT" });
    }
    for (const value of ["AA==", "AAA=", "AAAA"]) {
        assert.doesNotThrow(() => validateUseGoodAIReferences(spec, ["data:image/png;base64," + value], 0, 0, options));
    }
});

test("目录保留组合报价与扩展字段，按完整组合计价且不混用参考限制", () => {
    const catalog = videoRelaySpecSchema.parse({
        protocol: "openai_video_relay", operations: ["create"], combinations: [
            { resolution: "720p", seconds: { min: 1, max: 15 }, references: { min_videos: 0, max_videos: 0, max_audios: 0, max_images: 2, max_total: 2, require_image_or_video: false }, price: { unit: "per_output_second", amount: 0.1234 }, reference_video_status: "unsupported" },
            { resolution: "720p", seconds: { values: [3, 60] }, references: { min_videos: 1, max_videos: 1, max_audios: 0, max_images: 0, max_total: 1, require_image_or_video: false }, price: { unit: "per_item", amount: 9.8 } },
        ],
    });
    assert.deepEqual(catalog.operations, ["create"]);
    assert.equal(catalog.combinations[0].reference_video_status, "unsupported");
    const matching = (seconds: number, videos: number, images = 0) => matchingVideoCombinations(catalog, "720p", seconds, { videos, images, audios: 0 });
    assert.equal(videoCatalogPrice(matching(3, 0), 3, { images: 0, videos: 0, audios: 0 })?.total, 0.1234 * 3);
    assert.equal(videoCatalogPrice(matching(60, 1), 60, { images: 0, videos: 1, audios: 0 })?.total, 9.8);
    assert.equal(videoCatalogPrice(matching(60, 0), 60, { images: 0, videos: 0, audios: 0 }), undefined);
    assert.equal(videoCatalogPrice(matching(3, 1, 2), 3, { images: 2, videos: 1, audios: 0 }), undefined);
    assert.equal(videoCatalogPrice(matchingVideoCombinations(catalog, "720p", 3), 3), undefined);
    const ambiguous = { ...catalog, combinations: [...catalog.combinations, { ...catalog.combinations[0], references: { ...catalog.combinations[0].references, min_videos: undefined }, price: { unit: "per_item", amount: 3 } }] };
    const noRefs = { images: 0, videos: 0, audios: 0 };
    assert.equal(videoCatalogPrice(matchingVideoCombinations(ambiguous, "720p", 3, noRefs), 3, noRefs), undefined);
    assert.equal(videoCatalogPrice(matchingVideoCombinations(catalog, "720p", 3, { images: 1, videos: 0, audios: 0 }, "frames"), 3, { images: 1, videos: 0, audios: 0 }, "frames"), undefined);
});
