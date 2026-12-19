import assert from "node:assert/strict";
import { test } from "node:test";
import { uploadUseGoodAIReferences } from "../src/services/api/usegoodai-media";
import { validateUseGoodAIReferences } from "../src/services/api/usegoodai-reference-validation";
import { matchingVideoCombinations, normalizeUseGoodAIVideoMode, normalizeVideoModeValue, videoCatalogMismatch, videoCatalogPrice } from "../src/lib/video-relay";
import { videoRelaySpecSchema } from "@infinite-canvas/shared/channels";
import type { VideoRelaySpec } from "@infinite-canvas/shared/channels";
import type { VideoModelRequest } from "@infinite-canvas/shared/model-execution";
import { museVideoSpec } from "./helpers/muse-video";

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
    assert.throws(() => validateUseGoodAIReferences(spec, [inline(1), inline(1)], 1, 1, options), { code: "MODEL_PARAMETER_INVALID" });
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
    assert.throws(() => validateUseGoodAIReferences(explicit, [inline(1)], 0, 0, { ...options, mode: "frames" }), { code: "MODEL_PARAMETER_INVALID" });
});

test("无图也按同一规格匹配参考音视频组合，图片格式错误不得上传", () => {
    assert.doesNotThrow(() => validateUseGoodAIReferences(spec, [], 0, 1, options));
    assert.throws(() => validateUseGoodAIReferences(spec, [], 2, 0, options), { code: "MODEL_PARAMETER_INVALID" });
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

const dynamicVideoPrice = { unit: "per_output_second", amount: .53, reference_billing_mode: "reference_seconds", reference_price_per_second: .30 };
const videoPriceReferences = { images: 0, videos: 2, audios: 0 };
function videoPriceCombination(price: NonNullable<VideoRelaySpec["combinations"][number]["price"]> = dynamicVideoPrice, limits?: unknown): VideoRelaySpec["combinations"][number] {
    return {
        resolution: "720p", seconds: { min: 1, max: 60 }, price,
        references: { min_videos: 1, max_videos: 9, max_images: 2, max_audios: 1, max_total: 12, upstream_duration_limits: limits },
    };
}

test("动态目录保留新字段，基础价与参考价已含倍率且只用本组合计费上界", () => {
    const cases = [
        { limits: { video_total_max_seconds: 30, video_max_seconds: 10, video_total_le_output: true }, cap: 6 },
        { limits: { video_total_max_seconds: 30 }, cap: 30 },
        { limits: { video_max_seconds: 10 }, cap: 20 },
        { limits: { video_total_le_output: true }, cap: 6 },
        { limits: { video_total_max_seconds: 30, video_max_seconds: 10, video_total_le_output: false }, cap: 20 },
        { limits: { video_max_seconds: 2.5 }, cap: 5 },
        { limits: { video_max_seconds: 10, video_min_seconds: .5, audio_total_max_seconds: 1 }, cap: 20 },
    ];
    for (const { limits, cap } of cases) {
        const catalog = videoRelaySpecSchema.parse({ protocol: "openai_video_relay", combinations: [videoPriceCombination(dynamicVideoPrice, limits)] });
        assert.deepEqual(catalog.combinations[0].price, dynamicVideoPrice);
        assert.deepEqual(catalog.combinations[0].references.upstream_duration_limits, limits);
        const price = videoCatalogPrice(catalog.combinations, 6, videoPriceReferences)!;
        assert.equal(price.baseTotal, 3.18);
        assert.deepEqual(price.reference, { amount: .30, seconds: cap, maximum: .30 * cap });
        assert.equal(price.total, 3.18 + .30 * cap);
    }
    const capped = videoPriceCombination(dynamicVideoPrice, { video_total_max_seconds: 30, video_max_seconds: 10 });
    assert.equal(videoCatalogPrice([capped], 6, { ...videoPriceReferences, videos: 9 })?.reference?.seconds, 30);
});

test("动态按条基础价、免费参考及零倍率目录均保留明确零金额", () => {
    const limits = { video_total_le_output: true };
    for (const [unit, amount, referenceAmount, base, maximum] of [
        ["per_item", 2, .30, 2, 1.8],
        ["per_item", 2, 0, 2, 0],
        ["per_output_second", 0, 0, 0, 0],
    ] as const) {
        const combo = videoPriceCombination({ ...dynamicVideoPrice, unit, amount, reference_price_per_second: referenceAmount }, limits);
        const price = videoCatalogPrice([combo], 6, videoPriceReferences)!;
        assert.equal(price.baseTotal, base);
        assert.equal(Number(price.reference!.maximum!.toPrecision(15)), maximum);
        assert.equal(Number(price.total!.toPrecision(15)), base + maximum);
    }
    const hugeCap = videoCatalogPrice([videoPriceCombination({ ...dynamicVideoPrice, unit: "per_item", amount: 2, reference_price_per_second: 0 }, { video_total_max_seconds: Number.MAX_VALUE })], 6, videoPriceReferences)!;
    assert.equal(hugeCap.reference?.seconds, Number.MAX_VALUE);
    assert.equal(hugeCap.total, 2);
});

test("动态缺失或异常上界只返回已知基础与参考单价，不把未知当零", () => {
    for (const limits of [undefined, null, [], "6", {}, { video_total_le_output: false }, { video_min_seconds: 1, audio_total_max_seconds: 8 },
        ...[0, -1, NaN, Infinity, "10", null].map((value) => ({ video_max_seconds: value, video_total_le_output: true })),
        { video_total_max_seconds: 0, video_total_le_output: true }, { video_max_seconds: Number.MAX_VALUE }, { video_total_le_output: "true" }]) {
        const price = videoCatalogPrice([videoPriceCombination(dynamicVideoPrice, limits)], 6, videoPriceReferences)!;
        assert.equal(price.baseTotal, 3.18);
        assert.deepEqual(price.reference, { amount: .30, seconds: undefined, maximum: undefined });
        assert.equal(price.total, undefined);
    }
    const free = videoCatalogPrice([videoPriceCombination({ ...dynamicVideoPrice, reference_price_per_second: 0 })], 6, videoPriceReferences)!;
    assert.equal(free.reference?.amount, 0);
    assert.equal(free.total, undefined);
});

test("多个候选逐个计算，不混合固定动态模式、参考价或限制", () => {
    const first = videoPriceCombination(dynamicVideoPrice, { video_total_le_output: true });
    for (const other of [
        videoPriceCombination({ unit: "per_output_second", amount: .53 }),
        videoPriceCombination({ ...dynamicVideoPrice, reference_price_per_second: .31 }, { video_total_le_output: true }),
        videoPriceCombination(dynamicVideoPrice, { video_total_max_seconds: 30 }),
        videoPriceCombination(dynamicVideoPrice),
        { ...first, references: { ...first.references, min_videos: undefined } },
    ]) assert.equal(videoCatalogPrice([first, other], 6, videoPriceReferences), undefined);
    const equivalent = videoPriceCombination(dynamicVideoPrice, { video_max_seconds: 3 });
    assert.equal(videoCatalogPrice([first, equivalent], 6, videoPriceReferences)?.total, 4.98);
    const unknown = videoPriceCombination(dynamicVideoPrice);
    assert.equal(videoCatalogPrice([unknown, unknown], 6, videoPriceReferences)?.total, undefined);
});

test("旧固定有参和V2V按原目录报价，不推断动态或叠加另一个无参价", () => {
    for (const price of [{ unit: "per_item", amount: 9.8 }, { unit: "per_item", amount: 0 }, { unit: "per_item", amount: Number.MAX_VALUE }, { unit: "per_output_second", amount: .53, reference_billing_mode: "", reference_price_per_second: 9 }]) {
        const quote = videoCatalogPrice([videoPriceCombination(price)], 6, videoPriceReferences)!;
        assert.equal(quote.total, price.unit === "per_item" ? price.amount : 3.18);
        assert.equal(quote.reference, undefined);
    }
});

test("未知模式、非法价格、计数和溢出不产生误导估价", () => {
    const limits = { video_total_le_output: true };
    for (const price of [
        { ...dynamicVideoPrice, reference_billing_mode: "future" },
        { ...dynamicVideoPrice, reference_billing_mode: null },
        { ...dynamicVideoPrice, unit: "future" },
        ...[undefined, null, "0", -1, NaN, Infinity].map((value) => ({ ...dynamicVideoPrice, reference_price_per_second: value })),
        ...[-1, NaN, Infinity, Number.MAX_VALUE].map((amount) => ({ ...dynamicVideoPrice, amount })),
        { ...dynamicVideoPrice, reference_price_per_second: Number.MAX_VALUE },
        { ...dynamicVideoPrice, unit: "per_item", amount: Number.MAX_VALUE, reference_price_per_second: Number.MAX_VALUE / 6 },
    ]) assert.equal(videoCatalogPrice([videoPriceCombination(price, limits)], 6, videoPriceReferences), undefined);
    const combo = videoPriceCombination(dynamicVideoPrice, limits);
    for (const seconds of [0, -1, .5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) assert.equal(videoCatalogPrice([combo], seconds, videoPriceReferences), undefined);
    for (const videos of [0, -1, .5, NaN, Infinity]) assert.equal(videoCatalogPrice([combo], 6, { ...videoPriceReferences, videos }), undefined);
    assert.equal(videoCatalogPrice([combo], 6), undefined);
    assert.equal(videoCatalogPrice([], 6, videoPriceReferences), undefined);
    assert.equal(videoCatalogPrice([videoPriceCombination({ ...dynamicVideoPrice, reference_price_per_second: Number.MIN_VALUE }, { video_total_max_seconds: .1 })], 6, videoPriceReferences), undefined);
});

test("目录约束已声明的完整与部分规格，未声明的能力可尝试且不换档", () => {
    const noRefs = { images: 0, videos: 0, audios: 0 };
    const catalog = (seconds: VideoRelaySpec["combinations"][number]["seconds"]): VideoRelaySpec => ({
        protocol: "openai_video_relay", combinations: [{ resolution: "720p", seconds, references: {} }],
    });
    const continuous = catalog({ min: 1, max: 15 });
    const discrete = catalog({ values: [10, 20, 30, 40, 50, 60] });
    for (const seconds of [1, 3, 15]) assert.equal(videoCatalogMismatch(continuous, "720p", seconds, noRefs), undefined);
    for (const seconds of [10, 20, 30, 40, 50, 60]) assert.equal(videoCatalogMismatch(discrete, "720p", seconds, noRefs), undefined);
    for (const [s, seconds] of [[continuous, 100], [continuous, 17], [discrete, 15], [discrete, 100]] as const) {
        assert.match(videoCatalogMismatch(s, "720p", seconds, noRefs)!, /未开放.*秒.*本次未提交/);
        assert.throws(() => validateUseGoodAIReferences(s, [], 0, 0, { ...options, seconds: String(seconds) }), { code: "MODEL_PARAMETER_INVALID" });
    }
    assert.match(videoCatalogMismatch(discrete, "1080p", 40, noRefs)!, /未开放 1080p/);
    for (const seconds of [{}, { min: 1 }, { values: [] }]) assert.equal(videoCatalogMismatch(catalog(seconds), "720p", 100, noRefs), undefined);
    assert.match(videoCatalogMismatch(catalog({ max: 15 }), "720p", 100, noRefs)!, /100 秒/);
    assert.equal(videoCatalogMismatch(undefined, "1440p", 100, noRefs), undefined);
    assert.equal(videoCatalogMismatch({ ...discrete, combinations: [] }, "1440p", 100, noRefs), undefined);
    const refreshed = catalog({ values: [10, 20, 30, 40, 50, 60, 100] });
    assert.equal(videoCatalogMismatch(refreshed, "720p", 100, noRefs), undefined);
    assert.doesNotThrow(() => validateUseGoodAIReferences(refreshed, [], 0, 0, { ...options, seconds: "100" }));
    assert.equal(normalizeUseGoodAIVideoMode("auto"), "reference");
    assert.equal(normalizeUseGoodAIVideoMode("frames"), "frames");
    assert.equal(normalizeVideoModeValue("auto", true), "reference");
    assert.equal(normalizeVideoModeValue("auto", false), "frames");
    const images = { images: 3, videos: 0, audios: 0 };
    const threeImages = { ...continuous, combinations: continuous.combinations.map((combo) => ({ ...combo, references: { max_images: 3 } })) };
    assert.equal(videoCatalogMismatch(threeImages, "720p", 3, images, normalizeUseGoodAIVideoMode("auto")), undefined);
    assert.match(videoCatalogMismatch(threeImages, "720p", 3, images, normalizeUseGoodAIVideoMode("frames"))!, /参考素材/);
});

test("Muse 实际组合独立角色、纯音频和 26/31 素材配额", () => {
    const noVideo = { images: 18, videos: 0, audios: 5, firstFrame: true, lastFrame: true, previousVideo: true, muteVoice: false };
    const withVideo = { ...noVideo, videos: 5 };
    const check = (counts: typeof noVideo) => matchingVideoCombinations(museVideoSpec, "720p", 4, counts, "reference", true, "21:9");
    assert.deepEqual(check(noVideo), [museVideoSpec.combinations[0]]);
    assert.deepEqual(check(withVideo), [museVideoSpec.combinations[1]]);
    for (const counts of [{ ...noVideo, images: 19 }, { ...withVideo, videos: 6 }, { ...withVideo, audios: 6 }]) assert.equal(check(counts).length, 0);
    const base = { images: 0, videos: 0, audios: 0 };
    assert.equal(matchingVideoCombinations(museVideoSpec, "720p", 4, { ...base, lastFrame: true }).length, 1);
    assert.equal(matchingVideoCombinations(museVideoSpec, "720p", 4, { ...base, audios: 5 }).length, 1);
    assert.equal(matchingVideoCombinations(museVideoSpec, "720p", 4, { ...base, previousVideo: true }).length, 1);
    for (const field of ["allow_frames_with_references", "allow_last_frame_without_first", "allow_previous_video", "allow_mute_voice"] as const) {
        const catalog = { ...museVideoSpec, combinations: museVideoSpec.combinations.map((combo) => ({ ...combo, references: { ...combo.references, [field]: undefined } })) };
        const counts = field === "allow_last_frame_without_first" ? { ...base, lastFrame: true } : noVideo;
        assert.equal(matchingVideoCombinations(catalog, "720p", 4, counts).length, 0);
    }
    const legacy = { ...museVideoSpec, combinations: [{ ...museVideoSpec.combinations[0], references: { ...museVideoSpec.combinations[0].references, max_images: 1, count_frames_as_images: false } }] };
    assert.equal(matchingVideoCombinations(legacy, "720p", 4, { ...base, images: 1, firstFrame: true, lastFrame: true }).length, 1);
});

test("指定帧与普通图的 Base64 字节共享同一行，比例及已有时长限制生效", () => {
    const row = museVideoSpec.combinations[0];
    const restricted = { ...museVideoSpec, combinations: [{ ...row, required_aspect_ratios: ["16:9"], references: { ...row.references, image_base64_max_bytes: 2, base64_total_max_bytes: 3 } }] };
    const frame = "data:image/png;base64,AAA=";
    assert.doesNotThrow(() => validateUseGoodAIReferences(restricted, ["data:image/png;base64,AA=="], 0, 0, options, true, { lastFrame: frame }));
    assert.throws(() => validateUseGoodAIReferences(restricted, [frame], 0, 0, options, true, { lastFrame: frame }), { code: "SCRIPT_REFERENCE_IMAGE_LIMIT" });
    assert.throws(() => validateUseGoodAIReferences(restricted, [], 0, 0, { ...options, ratio: "21:9" }, true), { code: "MODEL_PARAMETER_INVALID" });
    const duration = { ...museVideoSpec, combinations: [{ ...museVideoSpec.combinations[1], references: { ...museVideoSpec.combinations[1].references, upstream_duration_limits: { video_min_seconds: 4, video_max_seconds: 10, video_total_max_seconds: 12, audio_total_max_seconds: 5 } } }] };
    const counts = { images: 0, videos: 2, audios: 1, videoDurations: [7000, 7000], audioDurations: [1000] };
    assert.match(videoCatalogMismatch(duration, "720p", 6, counts)!, /合计最多 12 秒/);
    assert.equal(videoCatalogMismatch(duration, "720p", 6, { ...counts, videoDurations: [7000, undefined] }), undefined);
});
