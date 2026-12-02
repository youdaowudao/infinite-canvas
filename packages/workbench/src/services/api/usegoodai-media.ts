import { z } from "zod";
import { ModelExecutionError } from "@infinite-canvas/shared/model-http";
import { USEGOODAI_API_URL } from "../../constant/usegoodai";

const httpsUrl = z.string().url().refine((value) => {
    if (!URL.canParse(value)) return false;
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password && !url.hash;
});
const fileSchema = z.object({
    upload_id: z.string().min(1),
    index: z.number().int().positive(),
    state: z.enum(["pending", "confirmed", "rejected", "unknown"]),
    put: z.object({ method: z.literal("PUT"), url: httpsUrl, headers: z.record(z.string()), expires_at: z.string() }).optional(),
    get_url: httpsUrl.optional(),
});
const batchSchema = z.object({
    batch_id: z.string().min(1),
    state: z.enum(["pending", "ready"]),
    upload_before: z.string(),
    read_until: z.string(),
    files: z.array(fileSchema),
});
type Batch = z.infer<typeof batchSchema>;

function failed(message?: string) {
    return new ModelExecutionError("SCRIPT_REFERENCE_UPLOAD_FAILED", message);
}

/** 主站控制接口只接收小 JSON；媒体字节只写指定的临时地址。 */
export async function uploadUseGoodAIReferences(files: Blob[], apiKey: string, receipt: { id: string; resume: boolean }, signal?: AbortSignal): Promise<string[]> {
    const request = async (path: string, data: object, expectedId?: string): Promise<Batch> => {
        signal?.throwIfAborted();
        let response: Response;
        try {
            response = await fetch(USEGOODAI_API_URL + "/v1/media/uploads" + path, {
                method: "POST",
                headers: { Authorization: "Bearer " + apiKey, "Content-Type": "application/json" },
                body: JSON.stringify(data),
                credentials: "omit",
                redirect: "error",
                signal,
            });
        } catch {
            signal?.throwIfAborted();
            throw failed("无法连接主站素材服务，视频尚未提交，请重试原上传。");
        }
        const body = await response.json().catch(() => undefined);
        signal?.throwIfAborted();
        if (response.status === 410) throw new ModelExecutionError("SCRIPT_REFERENCE_UPLOAD_EXPIRED");
        if (!response.ok) {
            const code = body?.code ?? body?.error?.code ?? body?.error?.type;
            const detail = typeof body?.message === "string" ? body.message : typeof body?.error?.message === "string" ? body.error.message : undefined;
            // 上传地址及签名只用于传输，不进入错误提示或诊断记录。
            const message = detail?.replace(/https?:\/\/[^\s]+/gi, "[素材地址]");
            if (response.status === 409 && ["batch_conflict", "object_mismatch"].includes(code)) {
                throw new ModelExecutionError("SCRIPT_REFERENCE_UPLOAD_REJECTED", message ? `参考素材：${message}（视频尚未提交，原批次不可继续）` : undefined);
            }
            throw failed(message ? `参考素材：${message}（视频尚未提交）` : undefined);
        }
        const decoded = batchSchema.safeParse(body);
        if (!decoded.success) throw failed("主站素材服务返回格式不正确，视频尚未提交。");
        const batch = decoded.data;
        if (expectedId && expectedId !== batch.batch_id || batch.files.length !== files.length ||
            new Set(batch.files.map((file) => file.upload_id)).size !== files.length ||
            batch.files.some((file, index) => file.index !== index + 1)) throw failed("主站素材批次与本次文件不匹配，视频尚未提交。");
        if (!Number.isFinite(Date.parse(batch.upload_before)) || !Number.isFinite(Date.parse(batch.read_until))) throw failed("主站素材有效期无效，视频尚未提交。");
        if (Date.now() >= Date.parse(batch.upload_before)) throw new ModelExecutionError("SCRIPT_REFERENCE_UPLOAD_EXPIRED");
        return batch;
    };
    let batch = await request("", {
        client_batch_id: receipt.id,
        files: files.map((file) => ({ size_bytes: file.size, content_type: file.type })),
    });
    const batchId = batch.batch_id;
    const complete = (data: object = {}) => request("/" + encodeURIComponent(batchId) + "/complete", data, batchId);
    // 重试先确认原对象，不能因 PUT 响应丢失就重复上传成功项。
    if (receipt.resume || batch.state === "ready") batch = await complete();
    if (batch.state !== "ready") {
        const expired = batch.files.filter((file) => file.state === "pending" && !file.put).map((file) => file.upload_id);
        if (receipt.resume && expired.length) batch = await complete({ upload_ids: expired, renew_upload_ids: expired });
        if (batch.files.some((file) => file.state === "rejected" || file.state === "unknown")) throw failed();
        if (batch.state !== "ready") {
            for (const file of batch.files) {
                signal?.throwIfAborted();
                if (file.state !== "pending" || !file.put) continue;
                const expires = Date.parse(file.put.expires_at);
                if (!Number.isFinite(expires)) throw failed("主站返回的上传授权期限无效，视频尚未提交。");
                if (Date.now() >= expires) continue;
                let headers: Headers;
                try { headers = new Headers(file.put.headers); }
                catch { throw failed("主站返回的上传授权请求头不符合协议，视频尚未提交。"); }
                if ([...headers.keys()].some((name) => name !== "content-type" && name !== "if-none-match") ||
                    headers.get("content-type") !== files[file.index - 1].type || headers.get("if-none-match") !== "*") {
                    throw failed("主站返回的上传授权请求头不符合协议，视频尚未提交。");
                }
                try {
                    await fetch(file.put.url, {
                        method: "PUT",
                        headers,
                        body: files[file.index - 1],
                        credentials: "omit",
                        redirect: "error",
                        signal,
                    });
                } catch {
                    // CORS、断线、响应丢失均可能已经写入；由 complete 核验，不能猜测结果。
                    signal?.throwIfAborted();
                }
            }
            batch = await complete();
        }
    }
    if (batch.state !== "ready" || batch.files.some((file) => file.state !== "confirmed" || !file.get_url)) throw failed("部分参考素材尚未确认，视频未提交。重试将继续原上传批次。");
    return batch.files.map((file) => file.get_url!);
}
