import { describe, expect, test } from "bun:test";

import { getImageResultViewState, hasRenderableImageSource } from "../src/lib/image-result-state";

describe("image result state", () => {
    test("treats empty image sources as not renderable", () => {
        expect(hasRenderableImageSource({ dataUrl: "" })).toBe(false);
        expect(hasRenderableImageSource({ dataUrl: "   " })).toBe(false);
        expect(hasRenderableImageSource(undefined)).toBe(false);
    });

    test("keeps data URLs and object URLs renderable", () => {
        expect(hasRenderableImageSource({ dataUrl: "data:image/png;base64,abc" })).toBe(true);
        expect(hasRenderableImageSource({ dataUrl: "blob:http://localhost/image" })).toBe(true);
    });

    test("does not show missing successful images as pending", () => {
        expect(getImageResultViewState({ status: "success", image: { dataUrl: "" } })).toBe("failed");
        expect(getImageResultViewState({ status: "success", image: undefined })).toBe("failed");
        expect(getImageResultViewState({ status: "pending" })).toBe("pending");
    });
});
