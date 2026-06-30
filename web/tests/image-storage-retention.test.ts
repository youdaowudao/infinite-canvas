import { describe, expect, test } from "bun:test";

import { collectImageCleanupStorageKeys } from "../src/services/image-storage";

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
});
