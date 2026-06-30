# Precommit Review Repair Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Repair all important pre-submit review findings so the web app passes type checking, build, tests, and formatting without hiding real errors.

**Architecture:** Treat the current `npx tsc --noEmit --pretty false` output as the failing regression test for type safety. Keep repairs small and local: wire missing callbacks instead of importing router into nested components, align prop contracts, narrow nullable DOM references, and make the video feature flag hide user-facing video entry points while keeping dormant implementation code in place.

**Tech Stack:** Next.js App Router, React, TypeScript strict mode, Ant Design, Tailwind, Bun tests, Prettier.

---

### Task 1: Canvas Type Safety And Video Entry Visibility

**Files:**

- Modify: `src/app/(user)/canvas/[id]/canvas-client-page.tsx`
- Modify: `src/app/(user)/canvas/components/canvas-toolbar.tsx`
- Modify: `src/app/(user)/canvas/components/canvas-assistant-panel.tsx`
- Modify: `src/app/(user)/canvas/components/canvas-image-toolbar-settings-modal.tsx`
- Modify: `src/app/(user)/canvas/components/canvas-node-hover-toolbar.tsx`
- Modify: `src/app/(user)/canvas/components/canvas-node-mask-edit-dialog.tsx`

- [x] **Step 1: Verify RED**

Run:

```bash
npx tsc --noEmit --pretty false
```

Expected: FAIL with errors in the canvas files above, including `Cannot find name 'router'`.

- [x] **Step 2: Fix `CanvasTopBar` navigation contract**

Add an `onDocs` callback prop to `CanvasTopBar`, pass `onDocs={() => router.push("/docs")}` from the parent, and change the menu item to call `onDocs`. Do not call `useRouter()` inside `CanvasTopBar`.

- [x] **Step 3: Hide canvas video entry points behind `ENABLE_VIDEO_FEATURES`**

Import `ENABLE_VIDEO_FEATURES` where needed. In the connection-create menu, only render the `视频生成` option when the flag is true. In `CanvasToolbar`, only render the `tool-video` button when the flag is true, and keep `toolLabel("tool-video")` for future compatibility.

- [x] **Step 4: Fix assistant copy and message role narrowing**

Await `copyToClipboard(value)` before the condition. Add a local type guard or explicit narrowed array so `buildToolAgentMessages` only maps `"user" | "assistant" | "system"` messages into `ResponseInputMessage`.

- [x] **Step 5: Fix nullable DOM and Ant Design style typing**

Only call `resizeObserver.observe(toolbar)` inside a block where `toolbar` and `resizeObserver` are both non-null. In the hover toolbar, avoid closing over nullable `node` in `openImageToolSettings` by copying `node.id` after the early return. Change the Ant Design tooltip style key from the invalid `body` key to the current supported key. In mask editing, use `event.currentTarget` or a guarded non-null canvas when calling `renderMaskPreview`.

- [x] **Step 6: Verify GREEN for canvas task**

Run:

```bash
npx tsc --noEmit --pretty false
```

Expected: no remaining errors from the canvas files in this task.

### Task 2: App Config, Sync, Page Contract, And Stream Type Safety

**Files:**

- Modify: `src/app/(user)/image/page.tsx`
- Modify: `src/app/(user)/video/page.tsx`
- Modify: `src/components/layout/app-config-modal.tsx`
- Modify: `src/services/app-sync.ts`
- Modify: `src/services/api/image.ts`
- Modify: `src/stores/use-config-store.ts`

- [x] **Step 1: Verify RED**

Run:

```bash
npx tsc --noEmit --pretty false
```

Expected: FAIL with `defaultTab` prop errors, `modelGroups` literal widening, `match.index` optional errors, and `decoded?.model` `never` errors.

- [x] **Step 2: Align `AssetPickerModal` call sites**

Remove the unsupported `defaultTab="my-assets"` prop from the image and video page call sites because `AssetPickerModal` currently only renders the local assets tab.

- [x] **Step 3: Make app config arrays preserve literal types**

Keep `modelGroups` as a literal-safe array before filtering, for example by using `satisfies ModelGroup[]`. Derive WebDAV progress domains from a filtered domain list so `video-workbench` is not shown when `ENABLE_VIDEO_FEATURES` is false.

- [x] **Step 4: Make app sync respect enabled domains**

Keep the `AppSyncResult` shape stable, but do not sync the hidden `video-workbench` domain when `ENABLE_VIDEO_FEATURES` is false. Return `videoLogs: 0` in that disabled case.

- [x] **Step 5: Fix stream parser and model normalization typing**

Read `match.index` into a local variable and guard `undefined` before slicing. In `normalizeModelOptionValue`, use `model` directly after the decoded branch returns; do not read `decoded?.model` after TypeScript has narrowed it away.

- [x] **Step 6: Verify GREEN for app task**

Run:

```bash
npx tsc --noEmit --pretty false
```

Expected: no remaining errors from the files in this task.

### Task 3: Formatting Gate And Build Type Gate

**Files:**

- Modify: `.prettierignore`
- Modify: `next.config.ts`
- Format: files reported by `npm run format:check`

- [x] **Step 1: Verify RED**

Run:

```bash
npm run format:check
npm run build
```

Expected: format check fails before repair. Build may pass before repair only because `next.config.ts` currently skips type validation.

- [x] **Step 2: Remove the build type-check bypass**

Remove the `typescript.ignoreBuildErrors` override from `next.config.ts` after `npx tsc --noEmit --pretty false` is clean.

- [x] **Step 3: Exclude generated and local diagnostic artifacts from Prettier**

Add `.playwright-cli/`, `tmp/`, `src/prompt-snapshot.json`, and `docs/superpowers/plans/` to `.prettierignore` so local browser snapshots, temporary recovery scripts, generated prompt snapshots, and Superpowers plans do not block source formatting.

- [x] **Step 4: Format remaining source files**

Run:

```bash
npx prettier --write .
```

Expected: Prettier updates remaining tracked source files that are intentionally covered by formatting.

- [x] **Step 5: Verify final gates**

Run:

```bash
npx tsc --noEmit --pretty false
bun test
npm run format:check
npm run build
git status --short
```

Expected: type check, tests, format check, and build all pass. `git status --short` should only show intended tracked changes before commit or final report.

### Task 4: WebDAV Video Sync Regression Test

**Files:**

- Create: `tests/app-sync.test.ts`
- Modify: `src/services/app-sync.ts`

- [x] **Step 1: Write the failing test**

Add a Bun test that imports `syncAppDataToWebdav` with `localforage` mocked, marks canvas and asset stores as hydrated, stubs `fetch`, and asserts that the default disabled video feature flag never reads or uploads `video-workbench/manifest.json`. The same test must assert `result.videoLogs === 0` so the public result contract remains stable while the hidden domain is skipped.

- [x] **Step 2: Run the focused test to verify RED**

Run:

```bash
bun test tests/app-sync.test.ts
```

Expected: FAIL because the current implementation still requests `video-workbench/manifest.json` when video features are disabled.

- [x] **Step 3: Skip the hidden video domain instead of silently syncing it**

In `syncAppDataToWebdav`, replace the eager `videoSync = syncDomain(...)` call with a disabled-domain result when `ENABLE_VIDEO_FEATURES` is false. The disabled result should contain `{ logs: [] }`, `mergedRemote: false`, and zero file/byte counts. Only call `syncDomain` for `video-workbench` when the feature flag is true.

- [x] **Step 4: Run the focused test to verify GREEN**

Run:

```bash
bun test tests/app-sync.test.ts
```

Expected: PASS and no recorded WebDAV path contains `video-workbench`.

### Task 5: Review Feedback Regression Tests

**Files:**

- Create: `tests/feature-flag-pages.test.ts`
- Create: `tests/canvas-upload-file.test.ts`
- Create: `src/app/(user)/canvas/utils/canvas-upload-file.ts`
- Modify: `src/app/(user)/video/page.tsx`
- Modify: `src/app/(user)/docs/page.tsx`
- Modify: `src/app/(user)/canvas/[id]/canvas-client-page.tsx`
- Modify: `tests/app-sync.test.ts`

- [x] **Step 1: Write failing page tests**

Add server-render tests proving the direct `/video` page renders a disabled state instead of the generator when `ENABLE_VIDEO_FEATURES` is false, and docs no longer render the video workflow section while the flag is disabled.

- [x] **Step 2: Verify RED**

Run:

```bash
bun test tests/feature-flag-pages.test.ts
```

Expected: FAIL before the page guard and docs filtering because `/video` still renders the generator and docs still include `视频节点`.

- [x] **Step 3: Add the page guard and docs filtering**

Import `ENABLE_VIDEO_FEATURES` in the video and docs pages. Return a lightweight disabled-state page from `/video` when the flag is false, and filter the docs video section plus page intro text with the same flag.

- [x] **Step 4: Tighten test cleanup**

Restore `globalThis.fetch`, restore or delete `globalThis.window`, and reset touched Zustand stores in `tests/app-sync.test.ts` after every run.

- [x] **Step 5: Close the canvas local video import path**

Add a focused upload-gate test and helper so canvas upload/drop accepts images and audio, but rejects local video files when `ENABLE_VIDEO_FEATURES` is false. Reuse the helper for the hidden file input `accept`, input uploads, and drag/drop filtering.

- [x] **Step 6: Verify GREEN**

Run:

```bash
bun test tests/feature-flag-pages.test.ts
bun test tests/app-sync.test.ts
bun test tests/canvas-upload-file.test.ts
```

Expected: both focused tests pass.
