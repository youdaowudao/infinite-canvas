import type { NextRequest } from "next/server";

import promptSnapshot from "@/prompt-snapshot.json";
import { ENABLE_VIDEO_FEATURES } from "@/constant/feature-flags";
import { buildPromptListResponse, type PromptSnapshot } from "@/lib/prompt-library";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * 读取随部署发布的提示词快照。
 *
 * 生产服务不会在用户请求时访问 GitHub；更新提示词需要在本地执行
 * `bun run prompts:sync` 重新生成 `src/prompt-snapshot.json` 和静态图片资源。
 */
export async function GET(request: NextRequest) {
    const params = request.nextUrl.searchParams;
    const snapshot = promptSnapshot as PromptSnapshot;
    const response = buildPromptListResponse(snapshot.items, {
        keyword: (params.get("keyword") || "").trim().toLowerCase(),
        tags: params.getAll("tag").filter(Boolean),
        category: params.get("category") || "",
        page: Math.max(1, Number(params.get("page")) || 1),
        pageSize: Math.max(1, Math.min(100, Number(params.get("pageSize")) || 20)),
        enableVideoFeatures: ENABLE_VIDEO_FEATURES,
    });

    return Response.json(response);
}
