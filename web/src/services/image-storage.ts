"use client";

import localforage from "localforage";

import { nanoid } from "nanoid";
import { readImageMeta } from "@/lib/image-utils";

export type UploadedImage = {
    url: string;
    storageKey: string;
    width: number;
    height: number;
    bytes: number;
    mimeType: string;
};

/**
 * 可被写入或复用的本地图片输入。
 *
 * `storageKey` 指向当前 origin 的 `image_files` Blob；`dataUrl` 是当前页面可读取的图片地址。
 * 两者同时存在且 Blob 仍存在时应复用原 key，避免历史记录、素材库和参考图产生重复副本。
 */
export type StoredImageInput = {
    dataUrl?: string | null;
    storageKey?: string | null;
    width?: number;
    height?: number;
    bytes?: number;
    mimeType?: string;
};

const store = localforage.createInstance({ name: "infinite-canvas", storeName: "image_files" });
const imageLogStore = localforage.createInstance({ name: "infinite-canvas", storeName: "image_generation_logs" });
const objectUrls = new Map<string, string>();

export async function uploadImage(input: string | Blob): Promise<UploadedImage> {
    const blob = typeof input === "string" ? await (await fetch(input)).blob() : input;
    const storageKey = `image:${nanoid()}`;
    await store.setItem(storageKey, blob);
    const url = URL.createObjectURL(blob);
    objectUrls.set(storageKey, url);
    const meta = await readImageMeta(url);
    return { url, storageKey, width: meta.width, height: meta.height, bytes: blob.size, mimeType: blob.type || meta.mimeType };
}

/**
 * 确保图片已经写入本地 `image_files`，并优先复用仍然有效的 `storageKey`。
 *
 * 如果 key 指向的 Blob 已丢失但 `dataUrl` 仍可读取，会重新保存生成新 key；如果两者都不可用，
 * 调用方应把结果视为本地文件缺失，而不是继续渲染空地址。
 */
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

/**
 * 判断当前图片是否可以安全复用原有 `storageKey`。
 */
export function shouldReuseStoredImage(image: StoredImageInput, blobExists: boolean) {
    return Boolean(image.storageKey && blobExists && typeof image.dataUrl === "string" && image.dataUrl.trim());
}

/**
 * 用已有 `storageKey` 组装上传结果元数据，不产生新的 Blob 副本。
 */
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

export async function resolveImageUrl(storageKey?: string, fallback = "") {
    if (!storageKey) return fallback;
    const cached = objectUrls.get(storageKey);
    if (cached) return cached;
    const blob = await store.getItem<Blob>(storageKey);
    if (!blob) return fallback;
    const url = URL.createObjectURL(blob);
    objectUrls.set(storageKey, url);
    return url;
}

export async function getImageBlob(storageKey: string) {
    return store.getItem<Blob>(storageKey);
}

export async function setImageBlob(storageKey: string, blob: Blob) {
    await store.setItem(storageKey, blob);
    const url = URL.createObjectURL(blob);
    objectUrls.set(storageKey, url);
    return url;
}

export async function imageToDataUrl(image: { url?: string; dataUrl?: string; storageKey?: string }) {
    const url = image.dataUrl || (await resolveImageUrl(image.storageKey, image.url || ""));
    if (!url || url.startsWith("data:")) return url;
    return blobToDataUrl(await (await fetch(url)).blob());
}

export async function deleteStoredImages(keys: Iterable<string>) {
    await Promise.all(
        Array.from(new Set(keys)).map(async (key) => {
            const url = objectUrls.get(key);
            if (url) URL.revokeObjectURL(url);
            objectUrls.delete(key);
            await store.removeItem(key);
        }),
    );
}

export async function cleanupUnusedImages(usedData: unknown) {
    const usedKeys = collectImageCleanupStorageKeys(usedData, await readImageGenerationLogs());
    const unused: string[] = [];
    await store.iterate((_value, key) => {
        if (!usedKeys.has(key)) unused.push(key);
    });
    await deleteStoredImages(unused);
}

/**
 * 汇总图片清理时必须保留的 `storageKey`。
 *
 * 生图历史记录的图片正文保存在 `image_files`，日志里只保留 `storageKey`；如果清理只看画布
 * 和素材，会把仍可从历史记录打开的图片误删。
 */
export function collectImageCleanupStorageKeys(usedData: unknown, imageLogs: unknown[]) {
    const keys = collectImageStorageKeys(usedData);
    imageLogs.forEach((log) => collectImageStorageKeys(log, keys));
    return keys;
}

export function collectImageStorageKeys(value: unknown, keys = new Set<string>()) {
    if (!value || typeof value !== "object") return keys;
    if ("storageKey" in value && typeof value.storageKey === "string" && value.storageKey.startsWith("image:")) keys.add(value.storageKey);
    Object.values(value).forEach((item) => (Array.isArray(item) ? item.forEach((child) => collectImageStorageKeys(child, keys)) : collectImageStorageKeys(item, keys)));
    return keys;
}

async function readImageGenerationLogs() {
    const logs: unknown[] = [];
    await imageLogStore.iterate((value) => {
        if (value && typeof value === "object") logs.push(value);
    });
    return logs;
}

function blobToDataUrl(blob: Blob) {
    return new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result || ""));
        reader.onerror = () => reject(new Error("读取图片失败"));
        reader.readAsDataURL(blob);
    });
}
