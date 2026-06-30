import React from "react";
import { describe, expect, mock, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";

mock.module("@/components/prompts/prompt-select-dialog", () => ({
    PromptSelectDialog: () => null,
}));

describe("feature-flagged pages", () => {
    test("renders a disabled-state page instead of the video generator when video features are disabled", async () => {
        const { default: VideoPage } = await import("../src/app/(user)/video/page");

        const html = renderToStaticMarkup(React.createElement(VideoPage));

        expect(html).toContain("视频能力已临时隐藏");
        expect(html).not.toContain("开始生成");
        expect(html).not.toContain("提示词");
    });

    test("hides video workflow docs when video features are disabled", async () => {
        const { default: DocsPage } = await import("../src/app/(user)/docs/page");

        const html = renderToStaticMarkup(React.createElement(DocsPage));

        expect(html).not.toContain("视频节点");
        expect(html).not.toContain("生成视频");
        expect(html).not.toContain("文字、图片和视频节点");
    });
});
