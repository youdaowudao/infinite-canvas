import { describe, expect, test } from "bun:test";

import { ALL_PROMPTS_OPTION, buildPromptListResponse, filterPromptsByEnabledFeatures, localizePromptAssetUrls, removeRemotePromptAssetUrls, type Prompt } from "../src/lib/prompt-library";

const prompts: Prompt[] = [
    {
        id: "image-1",
        title: "写实产品图",
        coverUrl: "https://example.com/product.png",
        prompt: "Create a product poster",
        tags: ["product", "poster"],
        category: "image",
        githubUrl: "https://github.com/example/image",
        preview: "![](https://example.com/product.png)\n\n![](https://example.com/detail.png)",
        createdAt: "",
        updatedAt: "",
    },
    {
        id: "video-1",
        title: "Seedance 视频模板",
        coverUrl: "https://example.com/video.png",
        prompt: "Create a seedance video",
        tags: ["seedance"],
        category: "video",
        githubUrl: "https://github.com/example/video",
        preview: "![](https://example.com/video.png)",
        createdAt: "",
        updatedAt: "",
    },
    {
        id: "image-2",
        title: "角色头像",
        coverUrl: "",
        prompt: "Create a character avatar",
        tags: ["character"],
        category: "image",
        githubUrl: "https://github.com/example/image",
        preview: "",
        createdAt: "",
        updatedAt: "",
    },
];

describe("prompt library", () => {
    test("hides video prompts only when video features are disabled", () => {
        expect(filterPromptsByEnabledFeatures(prompts, false).map((item) => item.id)).toEqual(["image-1", "image-2"]);
        expect(filterPromptsByEnabledFeatures(prompts, true).map((item) => item.id)).toEqual(["image-1", "video-1", "image-2"]);
    });

    test("builds paged responses with filters and stable tag/category options", () => {
        const response = buildPromptListResponse(prompts, { keyword: "产品", category: ALL_PROMPTS_OPTION, tags: [], page: 1, pageSize: 1, enableVideoFeatures: false });

        expect(response.items.map((item) => item.id)).toEqual(["image-1"]);
        expect(response.total).toBe(1);
        expect(response.tags).toEqual(["product", "poster"]);
        expect(response.categories).toEqual(["image"]);
    });

    test("deduplicates repeated tags inside a prompt before returning options", () => {
        const response = buildPromptListResponse([{ ...prompts[0], tags: ["product", "product", "poster"] }], { keyword: "", category: ALL_PROMPTS_OPTION, tags: [], page: 1, pageSize: 20, enableVideoFeatures: false });

        expect(response.tags).toEqual(["product", "poster"]);
        expect(response.items[0].tags).toEqual(["product", "poster"]);
    });

    test("localizes cover and preview image URLs when downloaded assets exist", () => {
        const localized = localizePromptAssetUrls(
            prompts[0],
            new Map([
                ["https://example.com/product.png", "/prompt-assets/image-1/product.png"],
                ["https://example.com/detail.png", "/prompt-assets/image-1/detail.png"],
            ]),
        );

        expect(localized.coverUrl).toBe("/prompt-assets/image-1/product.png");
        expect(localized.preview).toBe("![](/prompt-assets/image-1/product.png)\n\n![](/prompt-assets/image-1/detail.png)");
    });

    test("removes remote image URLs that were not bundled", () => {
        const cleaned = removeRemotePromptAssetUrls(prompts[0]);

        expect(cleaned.coverUrl).toBe("");
        expect(cleaned.preview).toBe("");
    });
});
