type RenderableImage = {
    dataUrl?: string | null;
};

type ImageResultLike = {
    status: "pending" | "success" | "failed";
    image?: RenderableImage | null;
};

export type ImageResultViewState = "pending" | "success" | "failed";

/**
 * 判断图片结果是否拥有可交给浏览器渲染的地址。
 *
 * 空字符串常见于只保存了 `storageKey`、但本地 Blob 恢复失败的历史记录；这类值不能传给
 * `<img>` 或 `Next/Image` 的 `src`，否则开发环境会持续抛出空 src 警告。
 */
export function hasRenderableImageSource<T extends RenderableImage>(image?: T | null): image is T & { dataUrl: string } {
    return typeof image?.dataUrl === "string" && image.dataUrl.trim().length > 0;
}

/**
 * 将业务结果转换为渲染状态，避免缺失图片误落入“生成中”占位。
 */
export function getImageResultViewState(result: ImageResultLike): ImageResultViewState {
    if (result.status === "pending") return "pending";
    if (result.status === "success" && hasRenderableImageSource(result.image)) return "success";
    return "failed";
}

/**
 * 收窄成功结果中的图片对象，供 React 分支安全传给图片卡片。
 */
export function hasSuccessfulImageResult<T extends ImageResultLike>(result: T): result is T & { status: "success"; image: NonNullable<T["image"]> & { dataUrl: string } } {
    return result.status === "success" && hasRenderableImageSource(result.image);
}
