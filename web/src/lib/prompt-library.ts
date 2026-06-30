export const ALL_PROMPTS_OPTION = "全部";

export type Prompt = {
    id: string;
    title: string;
    coverUrl: string;
    prompt: string;
    tags: string[];
    category: string;
    githubUrl: string;
    preview: string;
    createdAt: string;
    updatedAt: string;
};

export type PromptSnapshot = {
    generatedAt: string;
    items: Prompt[];
};

export type PromptListResponse = {
    items: Prompt[];
    tags: string[];
    categories: string[];
    total: number;
};

export type PromptListOptions = {
    keyword: string;
    category: string;
    tags: string[];
    page: number;
    pageSize: number;
    enableVideoFeatures: boolean;
};

/**
 * 根据当前产品开关过滤提示词快照。
 *
 * 快照文件保留完整上游数据；运行时只负责隐藏当前关闭的功能入口，
 * 避免以后恢复视频能力时必须重新同步提示词。
 */
export function filterPromptsByEnabledFeatures(items: Prompt[], enableVideoFeatures: boolean) {
    if (enableVideoFeatures) return items;
    return items.filter((item) => !isVideoPrompt(item));
}

/**
 * 构建提示词列表接口响应。
 *
 * 返回的 `tags` 会跟随关键词和分类变化，但不受当前标签筛选影响，
 * 这样用户取消或切换标签时仍能看到当前范围内的可选标签。
 */
export function buildPromptListResponse(items: Prompt[], options: PromptListOptions): PromptListResponse {
    const enabledItems = filterPromptsByEnabledFeatures(items, options.enableVideoFeatures).map(normalizePrompt);
    const withoutTagFilter = filterPrompts(enabledItems, { keyword: options.keyword, category: options.category, tags: [] });
    const filtered = filterPrompts(enabledItems, options);

    return {
        items: filtered.slice((options.page - 1) * options.pageSize, options.page * options.pageSize),
        tags: collectTags(withoutTagFilter),
        categories: collectCategories(enabledItems),
        total: filtered.length,
    };
}

function normalizePrompt(item: Prompt): Prompt {
    return { ...item, tags: Array.from(new Set(item.tags.filter(Boolean))) };
}

/**
 * 将提示词中的远程图片 URL 替换为已下载的本地静态资源 URL。
 *
 * 同步脚本只替换确实下载成功的图片；失败或不存在的上游图片会保留原值，
 * 后续由调用方决定是否清空或继续使用远程地址。
 */
export function localizePromptAssetUrls(item: Prompt, assetUrls: Map<string, string>): Prompt {
    return {
        ...item,
        coverUrl: assetUrls.get(item.coverUrl) || item.coverUrl,
        preview: replaceMarkdownImageUrls(item.preview, assetUrls),
    };
}

/**
 * 移除未能打包进部署产物的远程图片引用。
 *
 * 同步脚本会先执行本地化替换；剩余 `http(s)` 图片说明下载失败或上游无效，
 * 生产包不再保留这些远程引用，避免浏览器访问提示词中心时继续依赖上游图片。
 */
export function removeRemotePromptAssetUrls(item: Prompt): Prompt {
    return {
        ...item,
        coverUrl: isRemoteUrl(item.coverUrl) ? "" : item.coverUrl,
        preview: removeRemoteMarkdownImages(item.preview),
    };
}

export function extractMarkdownImageUrls(markdown: string) {
    return Array.from(markdown.matchAll(/!\[[^\]]*]\(([^)]+)\)/g), (match) => match[1]).filter(Boolean);
}

export function replaceMarkdownImageUrls(markdown: string, assetUrls: Map<string, string>) {
    return markdown.replace(/(!\[[^\]]*]\()([^)]+)(\))/g, (match, prefix: string, url: string, suffix: string) => {
        return `${prefix}${assetUrls.get(url) || url}${suffix}`;
    });
}

function isVideoPrompt(item: Prompt) {
    const text = [item.title, item.prompt, item.category, ...item.tags].join(" ").toLowerCase();
    return /\b(video|videos|sora|veo|seedance|kling|hailuo|runway|pika)\b/.test(text) || text.includes("视频");
}

function removeRemoteMarkdownImages(markdown: string) {
    return markdown
        .split(/\n{2,}/)
        .filter((block) => {
            const urls = extractMarkdownImageUrls(block);
            return !urls.length || urls.some((url) => !isRemoteUrl(url));
        })
        .join("\n\n")
        .trim();
}

function isRemoteUrl(value: string) {
    return /^https?:\/\//i.test(value);
}

function filterPrompts(items: Prompt[], options: { keyword: string; category: string; tags: string[] }) {
    return items.filter((item) => {
        if (isActiveOption(options.category) && item.category !== options.category) return false;
        if (options.tags.length && !options.tags.some((tag) => item.tags.includes(tag))) return false;
        if (!options.keyword) return true;
        return [item.title, item.prompt, item.category, ...item.tags].join(" ").toLowerCase().includes(options.keyword.toLowerCase());
    });
}

function collectTags(items: Prompt[]) {
    return Array.from(new Set(items.flatMap((item) => item.tags).filter(Boolean)));
}

function collectCategories(items: Prompt[]) {
    return Array.from(new Set(items.map((item) => item.category).filter(Boolean)));
}

function isActiveOption(value: string) {
    return value && value !== ALL_PROMPTS_OPTION && value !== "all";
}
