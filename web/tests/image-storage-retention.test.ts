import { describe, expect, test } from "bun:test";

import { collectImageCleanupStorageKeys, reuseStoredImageMetadata, shouldReuseStoredImage } from "../src/services/image-storage";

describe("image storage retention", () => {
    test("keeps images referenced only by image generation logs", () => {
        const keys = collectImageCleanupStorageKeys({ assets: [], projects: [] }, [
            {
                id: "log-1",
                images: [{ storageKey: "image:history-result", dataUrl: "" }],
                references: [{ storageKey: "image:history-reference", dataUrl: "" }],
            },
        ]);

        expect([...keys].sort()).toEqual(["image:history-reference", "image:history-result"]);
    });

    test("keeps image keys from every persisted owner", () => {
        const keys = collectImageCleanupStorageKeys(
            {
                assets: [{ data: { storageKey: "image:asset" } }],
                projects: [{ nodes: [{ metadata: { storageKey: "image:canvas" } }] }],
                extra: { sessions: [{ messages: [{ images: [{ storageKey: "image:assistant" }] }] }] },
            },
            [{ images: [{ storageKey: "image:history" }], references: [{ storageKey: "image:history-reference" }] }],
        );

        expect([...keys].sort()).toEqual(["image:asset", "image:assistant", "image:canvas", "image:history", "image:history-reference"]);
    });

    test("reuses existing image key when a renderable source and stored blob exist", () => {
        expect(shouldReuseStoredImage({ dataUrl: "blob:http://local/image", storageKey: "image:existing" }, true)).toBe(true);
    });

    test("does not reuse missing or empty image sources", () => {
        expect(shouldReuseStoredImage({ dataUrl: "", storageKey: "image:existing" }, true)).toBe(false);
        expect(shouldReuseStoredImage({ dataUrl: "blob:http://local/image", storageKey: "image:existing" }, false)).toBe(false);
        expect(shouldReuseStoredImage({ dataUrl: "blob:http://local/image" }, true)).toBe(false);
    });

    test("reuses metadata without changing the existing key", () => {
        const reused = reuseStoredImageMetadata(
            { dataUrl: "blob:http://local/image", storageKey: "image:existing", width: 10, height: 20, bytes: 30, mimeType: "image/png" },
            "blob:http://local/image",
        );

        expect(reused).toEqual({ url: "blob:http://local/image", storageKey: "image:existing", width: 10, height: 20, bytes: 30, mimeType: "image/png" });
    });
});
