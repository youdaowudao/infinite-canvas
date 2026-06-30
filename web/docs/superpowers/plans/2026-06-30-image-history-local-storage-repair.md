# Image History Local Storage Repair Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 修复生图历史记录在本地 IndexedDB 图片 Blob 被清理或重复保存后恢复失败的问题，避免空 `src`、误显示“生成中”和素材库有图但历史丢图。

**Architecture:** 保持当前“浏览器本地 IndexedDB/localforage 按当前 origin 存储”的架构，不引入服务器同步，不写死端口。把图片持久化收敛到一个可复用 helper：已有 `storageKey` 且 Blob 存在时复用，否则才重新保存；清理逻辑收集所有本地持久化引用后再删除 Blob；UI 对缺失图片只显示明确失败状态。

**Tech Stack:** Next.js App Router、React、TypeScript、localforage、Zustand、Bun test。

---

### Task 1: 锁定引用保护行为

**Files:**
- Modify: `web/tests/image-storage-retention.test.ts`
- Modify: `web/src/services/image-storage.ts`

- [ ] **Step 1: Write the failing test**

Add a test that proves cleanup key collection keeps image keys from assets, canvas/project-like data, image logs, and assistant/session-like extra data in one pass:

```ts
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
```

- [ ] **Step 2: Run test to verify current behavior**

Run: `bun test tests/image-storage-retention.test.ts`

Expected: pass for the existing history-retention test; new test should pass if current recursive collector is already sufficient. If it passes, do not add unnecessary production code for this task.

- [ ] **Step 3: Confirm no implementation needed or make minimal fix**

If the new test fails, update `collectImageStorageKeys` only enough to recursively collect nested `storageKey` values starting with `image:`.

- [ ] **Step 4: Run test**

Run: `bun test tests/image-storage-retention.test.ts`

Expected: all tests in this file pass.

### Task 2: 复用已有图片 storageKey

**Files:**
- Modify: `web/tests/image-storage-retention.test.ts`
- Modify: `web/src/services/image-storage.ts`

- [ ] **Step 1: Write the failing tests**

Add pure tests for the decision logic, avoiding browser IndexedDB mocks:

```ts
import { shouldReuseStoredImage } from "../src/services/image-storage";

test("reuses existing image key when a renderable source and stored blob exist", () => {
    expect(shouldReuseStoredImage({ dataUrl: "blob:http://local/image", storageKey: "image:existing" }, true)).toBe(true);
});

test("does not reuse missing or empty image sources", () => {
    expect(shouldReuseStoredImage({ dataUrl: "", storageKey: "image:existing" }, true)).toBe(false);
    expect(shouldReuseStoredImage({ dataUrl: "blob:http://local/image", storageKey: "image:existing" }, false)).toBe(false);
    expect(shouldReuseStoredImage({ dataUrl: "blob:http://local/image" }, true)).toBe(false);
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `bun test tests/image-storage-retention.test.ts`

Expected: fail because `shouldReuseStoredImage` does not exist yet.

- [ ] **Step 3: Implement minimal API**

In `web/src/services/image-storage.ts`, export:

```ts
export type StoredImageInput = {
    dataUrl?: string | null;
    storageKey?: string | null;
    width?: number;
    height?: number;
    bytes?: number;
    mimeType?: string;
};

export function shouldReuseStoredImage(image: StoredImageInput, blobExists: boolean) {
    return Boolean(image.storageKey && blobExists && typeof image.dataUrl === "string" && image.dataUrl.trim());
}
```

- [ ] **Step 4: Run test**

Run: `bun test tests/image-storage-retention.test.ts`

Expected: all tests in this file pass.

### Task 3: 实现 ensureStoredImage 并接入生图页

**Files:**
- Modify: `web/tests/image-storage-retention.test.ts`
- Modify: `web/src/services/image-storage.ts`
- Modify: `web/src/app/(user)/image/page.tsx`

- [ ] **Step 1: Write the failing test**

Add a pure unit test for metadata reuse:

```ts
import { reuseStoredImageMetadata } from "../src/services/image-storage";

test("reuses metadata without changing the existing key", () => {
    const reused = reuseStoredImageMetadata(
        { id: "img-1", dataUrl: "blob:http://local/image", storageKey: "image:existing", durationMs: 12, width: 10, height: 20, bytes: 30, mimeType: "image/png" },
        "blob:http://local/image",
    );

    expect(reused).toEqual({ url: "blob:http://local/image", storageKey: "image:existing", width: 10, height: 20, bytes: 30, mimeType: "image/png" });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `bun test tests/image-storage-retention.test.ts`

Expected: fail because `reuseStoredImageMetadata` does not exist yet.

- [ ] **Step 3: Implement metadata helper and async storage helper**

In `web/src/services/image-storage.ts`, add:

```ts
export function reuseStoredImageMetadata(image: StoredImageInput, url: string): UploadedImage {
    return {
        url,
        storageKey: image.storageKey || "",
        width: image.width || 0,
        height: image.height || 0,
        bytes: image.bytes || 0,
        mimeType: image.mimeType || "image/png",
    };
}

export async function ensureStoredImage(image: StoredImageInput): Promise<UploadedImage> {
    const storageKey = image.storageKey || "";
    const blob = storageKey ? await getImageBlob(storageKey) : null;
    if (shouldReuseStoredImage(image, Boolean(blob))) {
        const url = await resolveImageUrl(storageKey, image.dataUrl || "");
        if (url) return reuseStoredImageMetadata(image, url);
    }
    if (!image.dataUrl?.trim()) throw new Error("图片文件已丢失或无法读取");
    return uploadImage(image.dataUrl);
}
```

- [ ] **Step 4: Use helper in image page**

In `web/src/app/(user)/image/page.tsx`, import `ensureStoredImage` and replace repeated `uploadImage(image.dataUrl)` for generated result reuse:

- generation log images
- add result to references
- save result to assets
- insert picked image asset if it already carries `storageKey`

Do not change unrelated UI.

- [ ] **Step 5: Run focused tests**

Run: `bun test tests/image-storage-retention.test.ts tests/image-result-state.test.ts`

Expected: all tests pass.

### Task 4: 恢复失败时不渲染空 src

**Files:**
- Modify: `web/tests/image-result-state.test.ts`
- Modify: `web/src/lib/image-result-state.ts`
- Modify: `web/src/app/(user)/image/page.tsx`

- [ ] **Step 1: Add failing test for whitespace and missing image**

Extend existing tests so `hasSuccessfulImageResult` rejects blank source and `getImageResultViewState` returns failed for success-with-empty-image.

- [ ] **Step 2: Run test**

Run: `bun test tests/image-result-state.test.ts`

Expected: pass if current helper already covers it. If it passes, do not add unnecessary code.

- [ ] **Step 3: Confirm page uses helper**

Verify `ImageResultCard` routes success-with-empty-source to `FailedImageCard`.

- [ ] **Step 4: Run focused tests**

Run: `bun test tests/image-result-state.test.ts`

Expected: all tests pass.

### Task 5: 文档和最终验证

**Files:**
- Modify: `docs/content/docs/progress/pending-test.mdx`

- [ ] **Step 1: Update pending-test doc**

Add one concise bullet describing:

```md
- 生图历史本地存储：生成结果、历史记录和素材库优先复用已有本地图片 `storageKey`，图片清理会保留历史引用；恢复失败时显示明确失败状态，不再传入空 `src`。
```

- [ ] **Step 2: Run verification**

Run:

```bash
bun test tests/image-storage-retention.test.ts tests/image-result-state.test.ts
node --check tmp/diagnose-image-storage.js
git diff --check
```

Expected: all commands exit 0.

- [ ] **Step 3: Commit**

Run:

```bash
git status --short
git add web/src/services/image-storage.ts web/src/app/\(user\)/image/page.tsx web/src/lib/image-result-state.ts web/tests/image-storage-retention.test.ts web/tests/image-result-state.test.ts docs/content/docs/progress/pending-test.mdx
git commit -m "fix: repair local image history storage"
git status --short
```

Expected: fix commit created and working tree clean, except ignored local diagnostic cache.
