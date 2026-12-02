import assert from "node:assert/strict";
import { test } from "node:test";
import { uploadUseGoodAIReferences } from "../src/services/api/usegoodai-media";
import { validateUseGoodAIImages } from "../src/services/api/usegoodai-image-validation";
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
    assert.doesNotThrow(() => validateUseGoodAIImages(spec, [inline(4), inline(2)], 1, 0, options));
    assert.throws(() => validateUseGoodAIImages(spec, [inline(5)], 0, 0, options), { code: "SCRIPT_REFERENCE_IMAGE_LIMIT" });
    assert.throws(() => validateUseGoodAIImages(spec, [inline(4), inline(3)], 0, 0, options), { code: "SCRIPT_REFERENCE_IMAGE_LIMIT" });
    assert.doesNotThrow(() => validateUseGoodAIImages(spec, [inline(5)], 0, 0, { ...options, resolution: "480p" }));
    assert.throws(() => validateUseGoodAIImages(spec, [inline(1), inline(1)], 1, 1, options), { code: "SCRIPT_REFERENCE_IMAGE_LIMIT" });
});
