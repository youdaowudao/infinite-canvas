# Local Prompt Snapshot Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make the prompt center read a committed local snapshot and bundled prompt images in production, while updates happen only through a local manual sync command.

**Architecture:** Extract shared prompt filtering/localization helpers into `src/lib/prompt-library.ts`. Keep `/api/prompts` as the same HTTP contract, but load `src/prompt-snapshot.json` instead of fetching GitHub at request time. Add `scripts/sync-prompts.ts` to fetch upstream prompt sources and download reachable images into `public/prompt-assets/`.

**Tech Stack:** Next.js App Router, TypeScript, Bun test, Node/Bun runtime APIs.

---

### Task 1: Shared Prompt Library

**Files:**
- Create: `src/lib/prompt-library.ts`
- Create: `tests/prompt-library.test.ts`

- [ ] Write failing Bun tests for video filtering, response pagination, and image URL localization.
- [ ] Run `bun test tests/prompt-library.test.ts` and confirm it fails because the module does not exist.
- [ ] Implement `Prompt`, `PromptSnapshot`, `buildPromptListResponse`, `filterPromptsByEnabledFeatures`, and `localizePromptAssetUrls`.
- [ ] Run `bun test tests/prompt-library.test.ts` and confirm it passes.

### Task 2: API Snapshot Reader

**Files:**
- Modify: `src/app/api/prompts/route.ts`
- Create: `src/prompt-snapshot.json` through the sync script in Task 3.

- [ ] Replace runtime GitHub fetching with an import of the generated snapshot.
- [ ] Keep query parameter behavior unchanged: `keyword`, repeated `tag`, `category`, `page`, and `pageSize`.
- [ ] Keep video prompts in the snapshot but hide them at response time when `ENABLE_VIDEO_FEATURES` is false.
- [ ] Verify `curl http://127.0.0.1:3010/api/prompts?page=1\&pageSize=5` returns non-empty items after snapshot generation.

### Task 3: Local Sync Script

**Files:**
- Create: `scripts/sync-prompts.ts`
- Modify: `package.json`

- [ ] Move current upstream parser behavior into a local-only script.
- [ ] Download every reachable upstream image referenced by `coverUrl` or markdown preview into `public/prompt-assets/`.
- [ ] Rewrite downloaded image URLs to local `/prompt-assets/...` URLs in `src/prompt-snapshot.json`.
- [ ] Preserve prompts without upstream images, leaving their image fields empty instead of inventing placeholders.
- [ ] Add `prompts:sync` command for manual local refresh.

### Task 4: Generate Snapshot And Review

**Files:**
- Generate: `src/prompt-snapshot.json`
- Generate: `public/prompt-assets/**`
- Modify docs only if necessary for project progress notes.

- [ ] Run `bun run prompts:sync`.
- [ ] Check output counts for sources, total prompts, and downloaded images.
- [ ] Run focused tests and API smoke checks.
- [ ] Review `git diff` for accidental unrelated changes.
