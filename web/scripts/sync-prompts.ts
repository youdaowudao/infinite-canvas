import { mkdir, rm, writeFile } from "node:fs/promises";
import { basename, dirname, extname, join } from "node:path";

import { extractMarkdownImageUrls, localizePromptAssetUrls, removeRemotePromptAssetUrls, type Prompt, type PromptSnapshot } from "../src/lib/prompt-library";

type PromptCategory = {
    category: string;
    githubUrl: string;
    build: () => Promise<Omit<Prompt, "category" | "githubUrl">[]>;
};

type SyncStats = {
    sourceCounts: Array<{ category: string; count: number }>;
    sourceFailures: Array<{ category: string; error: string }>;
    imageFailureSamples: Array<{ url: string; error: string }>;
    imageTotal: number;
    imageDownloaded: number;
    imageFailed: number;
};

const snapshotPath = new URL("../src/prompt-snapshot.json", import.meta.url);
const assetRoot = new URL("../public/prompt-assets", import.meta.url);
const publicRootPath = join(process.cwd(), "public");
const assetPublicBase = "/prompt-assets";
const imageConcurrency = 8;
const textTimeoutMs = 60000;
const imageTimeoutMs = 5000;
const imageFailureSampleLimit = 20;
const skippedImageHosts = new Set(["pbs.twimg.com"]);
const optionalSourceCategories = new Set(["gpt-image-2-prompts"]);
const minimumPromptCount = Number(process.env.PROMPTS_MIN_COUNT || 800);

const gptImage2RawBase = "https://raw.githubusercontent.com/EvoLinkAI/awesome-gpt-image-2-API-and-Prompts/main";
const awesomeGptImageRawBase = "https://raw.githubusercontent.com/ZeroLu/awesome-gpt-image/main";
const awesomeGpt4oImagePromptsBase = "https://raw.githubusercontent.com/ImgEdify/Awesome-GPT4o-Image-Prompts/main";
const youMindGptImage2RawBase = "https://raw.githubusercontent.com/YouMind-OpenLab/awesome-gpt-image-2/main";
const youMindNanoBananaProRawBase = "https://raw.githubusercontent.com/YouMind-OpenLab/awesome-nano-banana-pro-prompts/main";
const davidWuGptImage2RawBase = "https://raw.githubusercontent.com/davidwuw0811-boop/awesome-gpt-image2-prompts/main";
const gptImage2CaseFiles = ["README.md", "cases/ad-creative.md", "cases/character.md", "cases/comparison.md", "cases/ecommerce.md", "cases/portrait.md", "cases/poster.md", "cases/ui.md"];

const categories: PromptCategory[] = [
    { category: "gpt-image-2-prompts", githubUrl: "https://github.com/EvoLinkAI/awesome-gpt-image-2-API-and-Prompts", build: buildGptImage2Prompts },
    { category: "awesome-gpt-image", githubUrl: "https://github.com/ZeroLu/awesome-gpt-image", build: buildAwesomeGptImagePrompts },
    { category: "awesome-gpt4o-image-prompts", githubUrl: "https://github.com/ImgEdify/Awesome-GPT4o-Image-Prompts", build: buildAwesomeGpt4oImagePrompts },
    { category: "youmind-gpt-image-2", githubUrl: "https://github.com/YouMind-OpenLab/awesome-gpt-image-2", build: () => buildYouMindPrompts(youMindGptImage2RawBase, "youmind-gpt-image-2", "gpt-image-2") },
    { category: "youmind-nano-banana-pro", githubUrl: "https://github.com/YouMind-OpenLab/awesome-nano-banana-pro-prompts", build: () => buildYouMindPrompts(youMindNanoBananaProRawBase, "youmind-nano-banana-pro", "nano-banana-pro") },
    { category: "davidwu-gpt-image2-prompts", githubUrl: "https://github.com/davidwuw0811-boop/awesome-gpt-image2-prompts", build: buildDavidWuGptImage2Prompts },
];

/**
 * 本地同步提示词快照和静态图片资源。
 *
 * 该脚本只在开发机手动运行；生产服务不会执行这里的远程请求。
 * 单个上游源解析失败会中断同步，避免生成“看似成功但为空”的快照。
 */
async function main() {
    const stats: SyncStats = { sourceCounts: [], sourceFailures: [], imageFailureSamples: [], imageTotal: 0, imageDownloaded: 0, imageFailed: 0 };
    const items: Prompt[] = [];

    for (const category of categories) {
        let sourceItems: Omit<Prompt, "category" | "githubUrl">[] = [];
        try {
            sourceItems = await category.build();
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            stats.sourceFailures.push({ category: category.category, error: message });
            console.warn(`[prompts:sync] 来源同步失败: ${category.category} (${message})`);
        }
        stats.sourceCounts.push({ category: category.category, count: sourceItems.length });
        items.push(...sourceItems.map((item) => ({ ...item, category: category.category, githubUrl: category.githubUrl })));
    }

    const blockingFailures = stats.sourceFailures.filter((item) => !optionalSourceCategories.has(item.category));
    if (blockingFailures.length) throw new Error(`关键提示词来源同步失败，已停止写入快照: ${blockingFailures.map((item) => item.category).join(", ")}`);
    if (items.length < minimumPromptCount) throw new Error(`提示词同步结果只有 ${items.length} 条，低于阈值 ${minimumPromptCount}，已停止写入快照`);

    const assetUrls = await downloadPromptImages(items, stats);
    const localizedItems = items.map((item) => removeRemotePromptAssetUrls(localizePromptAssetUrls(item, assetUrls)));
    const snapshot: PromptSnapshot = { generatedAt: new Date().toISOString(), items: localizedItems };

    await writeFile(snapshotPath, `${JSON.stringify(snapshot, null, 2)}\n`);
    reportStats(stats, localizedItems.length);
}

async function buildGptImage2Prompts() {
    const data = (await fetchJson<{ records?: Array<{ title?: string; tweet_url?: string; image_dir?: string; category?: string; added_at?: string }> }>(gptImage2RawBase, "data/ingested_tweets.json")).records || [];
    const cases = new Map<string, string>();
    const markdowns = await Promise.all(gptImage2CaseFiles.map((file) => fetchText(gptImage2RawBase, file)));
    markdowns.forEach((markdown) => collectGptImage2Cases(cases, markdown));
    const items: Omit<Prompt, "category" | "githubUrl">[] = [];
    data.forEach((item) => {
        const prompt = cases.get(item.tweet_url || "");
        if (!item.title || !prompt || !item.image_dir) return;
        const image = `${gptImage2RawBase}/${item.image_dir}/output.jpg`;
        items.push({
            id: `gpt-image-2-prompts-${leftPad(items.length + 1)}`,
            title: item.title,
            coverUrl: image,
            prompt,
            tags: tagsFromCategory(item.category || ""),
            preview: markdownPreview([image]),
            createdAt: item.added_at || "",
            updatedAt: item.added_at || "",
        });
    });
    return items;
}

function collectGptImage2Cases(cases: Map<string, string>, markdown: string) {
    for (const match of markdown.matchAll(/### Case \d+: \[[^\]]+]\(([^)]+)\).*?\*\*Prompt:\*\*\s*\r?\n\s*```[\w-]*\r?\n(.*?)\r?\n```/gs)) {
        cases.set(match[1], match[2].trim());
    }
}

async function buildAwesomeGptImagePrompts() {
    const markdown = await fetchText(awesomeGptImageRawBase, "README.zh-CN.md");
    const items: Omit<Prompt, "category" | "githubUrl">[] = [];
    for (const section of splitBeforeHeading(markdown, "## ")) {
        const tags = tagsFromHeading(firstMatch(section, /^##\s+(.+)$/m));
        for (const block of splitBeforeHeading(section, "### ")) {
            const title = firstMatch(block, /^###\s+(.+)$/m)
                .replace(/\[([^\]]+)]\([^)]+\)/g, "$1")
                .trim();
            const prompt = firstMatch(block, /\*\*提示词:\*\*\s*\r?\n\s*```[\w-]*\r?\n(.*?)\r?\n```/s).trim();
            if (!title || !prompt) continue;
            const images = extractMarkdownImages(awesomeGptImageRawBase, block);
            items.push(defaultPrompt(`awesome-gpt-image-${leftPad(items.length + 1)}`, title, prompt, images[0] || "", tags, markdownPreview(images)));
        }
    }
    return items;
}

async function buildAwesomeGpt4oImagePrompts() {
    const markdown = await fetchText(awesomeGpt4oImagePromptsBase, "README.zh-CN.md");
    const items: Omit<Prompt, "category" | "githubUrl">[] = [];
    for (const block of splitBeforeHeading(markdown, "### ")) {
        const title = firstMatch(block, /^###\s+(.+)$/m).trim();
        const prompt = firstMatch(block, /- \*\*提示词文本：\*\*\s*`(.*?)`/s).trim();
        if (!title || !prompt) continue;
        const images = extractMarkdownImages(awesomeGpt4oImagePromptsBase, block);
        items.push(defaultPrompt(`awesome-gpt4o-image-prompts-${leftPad(items.length + 1)}`, title, prompt, images[0] || "", ["gpt4o"], markdownPreview(images)));
    }
    return items;
}

async function buildYouMindPrompts(baseUrl: string, idPrefix: string, modelTag: string) {
    const markdown = await fetchText(baseUrl, "README_zh.md");
    const items: Omit<Prompt, "category" | "githubUrl">[] = [];
    for (const block of splitBeforeHeading(markdown, "### ")) {
        const title = firstMatch(block, /^###\s+No\.\s*\d+:\s*(.+)$/m).trim();
        const prompt = firstMatch(block, /#### .*?提示词\s*\r?\n\s*```[\w-]*\r?\n(.*?)\r?\n```/s).trim();
        if (!title || !prompt) continue;
        const images = extractMarkdownImages(baseUrl, block);
        items.push(defaultPrompt(`${idPrefix}-${leftPad(items.length + 1)}`, title, prompt, images[0] || "", youMindTags(title, modelTag), markdownPreview(images)));
    }
    return items;
}

async function buildDavidWuGptImage2Prompts() {
    const data = await fetchJson<Array<{ id?: number; title_en?: string; title_cn?: string; category?: string; category_cn?: string; prompt?: string; note?: string; author?: string; source?: string; needs_ref?: boolean; image?: string }>>(
        davidWuGptImage2RawBase,
        "prompts.json",
    );
    return data
        .map((item, index) => {
            const title = (item.title_cn || item.title_en || "").trim();
            const prompt = (item.prompt || "").trim();
            if (!title || !prompt) return null;
            const image = absoluteImage(davidWuGptImage2RawBase, item.image || "");
            const preview = [item.title_en, item.note, image ? `![](${image})` : ""].filter(Boolean).join("\n\n");
            return defaultPrompt(`davidwu-gpt-image2-prompts-${leftPad(item.id || index + 1)}`, title, prompt, image, davidWuTags(item), preview);
        })
        .filter((item): item is Omit<Prompt, "category" | "githubUrl"> => Boolean(item));
}

async function downloadPromptImages(items: Prompt[], stats: SyncStats) {
    const allUrls = Array.from(new Set(items.flatMap((item) => [item.coverUrl, ...extractMarkdownImageUrls(item.preview)]).filter(isRemoteUrl)));
    const urls = allUrls.filter((url) => !skippedImageHosts.has(new URL(url).hostname));
    const skipped = allUrls.length - urls.length;
    stats.imageTotal = urls.length;
    stats.imageFailed += skipped;
    if (skipped) stats.imageFailureSamples.push({ url: "pbs.twimg.com/*", error: `当前环境跳过 ${skipped} 张 Twitter 图片` });
    await rm(assetRoot, { recursive: true, force: true });
    await mkdir(assetRoot, { recursive: true });

    const results = await mapWithConcurrency(urls, imageConcurrency, async (url, index) => {
        const localPath = imageAssetPath(url, index);
        const filePath = join(publicRootPath, localPath);
        try {
            const response = await fetchWithTimeout(url, imageTimeoutMs);
            if (!response.ok) throw new Error(`HTTP ${response.status}`);
            const bytes = Buffer.from(await response.arrayBuffer());
            if (!bytes.length) throw new Error("empty image");
            await mkdir(dirname(filePath), { recursive: true });
            await writeFile(filePath, bytes);
            stats.imageDownloaded += 1;
            return [url, localPath] as const;
        } catch (error) {
            stats.imageFailed += 1;
            if (stats.imageFailureSamples.length < imageFailureSampleLimit) {
                stats.imageFailureSamples.push({ url, error: error instanceof Error ? error.message : String(error) });
            }
            return null;
        }
    });

    return new Map(results.filter((item): item is readonly [string, string] => Boolean(item)));
}

function imageAssetPath(url: string, index: number) {
    const parsed = new URL(url);
    const source = sanitizePathPart(parsed.hostname.replace(/^raw\.githubusercontent\.com$/, "githubusercontent"));
    const originalName = sanitizePathPart(basename(parsed.pathname)) || `image-${index + 1}`;
    const extension = extname(originalName) || imageExtensionFromUrl(url);
    const stem = sanitizePathPart(originalName.slice(0, originalName.length - extname(originalName).length)) || `image-${index + 1}`;
    return join(assetPublicBase, source, `${String(index + 1).padStart(5, "0")}-${stem}${extension}`).replaceAll("\\", "/");
}

function imageExtensionFromUrl(url: string) {
    if (/\.(png|jpe?g|webp|gif|avif)(?:\?|#|$)/i.test(url)) return "";
    return ".jpg";
}

async function fetchText(baseUrl: string, file: string) {
    const url = `${baseUrl}/${file}`;
    let lastError: unknown;
    for (let attempt = 1; attempt <= 2; attempt += 1) {
        try {
            const response = await fetchWithTimeout(url, textTimeoutMs);
            if (!response.ok) throw new Error(`HTTP ${response.status}`);
            return response.text();
        } catch (error) {
            lastError = error;
        }
    }
    throw new Error(`${url} 拉取失败: ${lastError instanceof Error ? lastError.message : String(lastError)}`);
}

async function fetchWithTimeout(url: string, timeoutMs: number) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    try {
        return await fetch(url, { signal: controller.signal });
    } finally {
        clearTimeout(timeout);
    }
}

async function fetchJson<T>(baseUrl: string, file: string) {
    return JSON.parse(await fetchText(baseUrl, file)) as T;
}

function defaultPrompt(id: string, title: string, prompt: string, coverUrl: string, tags: string[], preview: string): Omit<Prompt, "category" | "githubUrl"> {
    return { id, title, coverUrl, prompt, tags, preview, createdAt: "", updatedAt: "" };
}

function splitBeforeHeading(markdown: string, prefix: string) {
    const blocks: string[] = [];
    let current: string[] = [];
    for (const line of markdown.split("\n")) {
        if (line.startsWith(prefix) && current.length) {
            blocks.push(current.join("\n"));
            current = [];
        }
        current.push(line);
    }
    blocks.push(current.join("\n"));
    return blocks;
}

function firstMatch(value: string, pattern: RegExp) {
    return pattern.exec(value)?.[1] || "";
}

function extractMarkdownImages(baseUrl: string, markdown: string) {
    return Array.from(markdown.matchAll(/!\[[^\]]*]\(([^)]+)\)/g), (match) => absoluteImage(baseUrl, match[1])).filter(Boolean);
}

function absoluteImage(baseUrl: string, image: string) {
    if (!image) return "";
    if (/^https?:\/\//i.test(image)) return image;
    return `${baseUrl}/${image.replace(/^\.?\//, "")}`;
}

function tagsFromCategory(category: string) {
    return splitTags(category.replace(/\s+Cases$/i, ""), /\s*(?:&|and)\s*/);
}

function tagsFromHeading(heading: string) {
    return splitTags(heading.replace(/[^\p{L}\p{N}/&、与 ]/gu, ""), /\s*(?:\/|&|、|与)\s*/);
}

function youMindTags(title: string, modelTag: string) {
    const [, prefix] = title.match(/^(.+?) - /) || [];
    return [modelTag, ...tagsFromHeading(prefix || "")];
}

function davidWuTags(item: { category_cn?: string; category?: string; author?: string; source?: string; needs_ref?: boolean }) {
    const tags = splitTags([item.category_cn, item.category, item.author, item.source].filter(Boolean).join("/"), /\//);
    if (item.needs_ref) tags.push("需要参考图");
    return tags;
}

function splitTags(value: string, pattern: RegExp) {
    return value
        .split(pattern)
        .map((tag) => tag.trim().toLowerCase())
        .filter(Boolean);
}

function markdownPreview(images: string[]) {
    return images
        .filter(Boolean)
        .map((image) => `![](${image})`)
        .join("\n\n");
}

function leftPad(value: number) {
    return String(value).padStart(4, "0");
}

function isRemoteUrl(value: string) {
    return /^https?:\/\//i.test(value);
}

function sanitizePathPart(value: string) {
    return value
        .toLowerCase()
        .replace(/[^a-z0-9._-]+/g, "-")
        .replace(/^-+|-+$/g, "")
        .slice(0, 80);
}

async function mapWithConcurrency<T, R>(items: T[], concurrency: number, worker: (item: T, index: number) => Promise<R>) {
    const results: R[] = new Array(items.length);
    let cursor = 0;
    await Promise.all(
        Array.from({ length: Math.min(concurrency, items.length) }, async () => {
            while (cursor < items.length) {
                const index = cursor;
                cursor += 1;
                results[index] = await worker(items[index], index);
            }
        }),
    );
    return results;
}

function reportStats(stats: SyncStats, total: number) {
    console.info("[prompts:sync] 来源统计");
    stats.sourceCounts.forEach((item) => console.info(`- ${item.category}: ${item.count}`));
    if (stats.sourceFailures.length) {
        console.info("[prompts:sync] 失败来源");
        stats.sourceFailures.forEach((item) => console.info(`- ${item.category}: ${item.error}`));
    }
    console.info(`[prompts:sync] 提示词总数: ${total}`);
    console.info(`[prompts:sync] 图片: ${stats.imageDownloaded}/${stats.imageTotal} 已下载, ${stats.imageFailed} 失败`);
    if (stats.imageFailureSamples.length) {
        console.info("[prompts:sync] 图片失败样例");
        stats.imageFailureSamples.forEach((item) => console.info(`- ${item.url}: ${item.error}`));
    }
    console.info(`[prompts:sync] 快照: ${snapshotPath.pathname}`);
    console.info(`[prompts:sync] 静态资源: ${assetRoot.pathname}`);
}

main().catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
});
