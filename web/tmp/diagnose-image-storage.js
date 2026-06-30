// 只读诊断脚本：在当前页面控制台运行，读取当前 origin 下的 IndexedDB/localforage 数据。
// 不修改任何业务数据，不依赖端口号，不扫描本机文件系统。
(async () => {
    const DB_NAME = "infinite-canvas";
    const STORES = {
        images: "image_files",
        imageLogs: "image_generation_logs",
        appState: "app_state",
    };
    const ASSET_STORE_KEY = "infinite-canvas:asset_store";

    const openDb = () =>
        new Promise((resolve, reject) => {
            const request = indexedDB.open(DB_NAME);
            request.onerror = () => reject(request.error);
            request.onsuccess = () => resolve(request.result);
        });

    const readStoreEntries = (db, storeName) =>
        new Promise((resolve, reject) => {
            if (!db.objectStoreNames.contains(storeName)) {
                resolve([]);
                return;
            }
            const tx = db.transaction(storeName, "readonly");
            const store = tx.objectStore(storeName);
            const entries = [];
            const request = store.openCursor();
            request.onerror = () => reject(request.error);
            request.onsuccess = () => {
                const cursor = request.result;
                if (!cursor) {
                    resolve(entries);
                    return;
                }
                entries.push([cursor.key, cursor.value]);
                cursor.continue();
            };
        });

    const sha256 = async (blob) => {
        if (!(blob instanceof Blob)) return "";
        const buffer = await blob.arrayBuffer();
        const hash = await crypto.subtle.digest("SHA-256", buffer);
        return Array.from(new Uint8Array(hash))
            .map((byte) => byte.toString(16).padStart(2, "0"))
            .join("");
    };

    const parseJson = (value) => {
        if (typeof value !== "string") return null;
        try {
            return JSON.parse(value);
        } catch {
            return null;
        }
    };

    const collectStorageKeys = (value, keys = new Set()) => {
        if (typeof value === "string") {
            if (value.startsWith("image:")) keys.add(value);
            return keys;
        }
        if (!value || typeof value !== "object") return keys;
        if (typeof value.storageKey === "string" && value.storageKey.startsWith("image:")) keys.add(value.storageKey);
        Object.values(value).forEach((child) => {
            if (Array.isArray(child)) child.forEach((item) => collectStorageKeys(item, keys));
            else collectStorageKeys(child, keys);
        });
        return keys;
    };

    const db = await openDb();
    const imageEntries = await readStoreEntries(db, STORES.images);
    const logEntries = await readStoreEntries(db, STORES.imageLogs);
    const appEntries = await readStoreEntries(db, STORES.appState);

    const imageBlobs = await Promise.all(
        imageEntries.map(async ([key, value]) => ({
            key,
            isBlob: value instanceof Blob,
            type: value instanceof Blob ? value.type : typeof value,
            bytes: value instanceof Blob ? value.size : 0,
            hash: value instanceof Blob ? await sha256(value) : "",
        })),
    );
    const imageKeySet = new Set(imageBlobs.map((item) => item.key));
    const imageHashByKey = new Map(imageBlobs.map((item) => [item.key, item.hash]));

    const logs = logEntries.map(([key, value]) => ({ key, value }));
    const logRows = logs.flatMap(({ key, value }) => {
        const images = Array.isArray(value?.images) ? value.images : [];
        return images.map((image, index) => ({
            logKey: key,
            logId: value?.id || "",
            title: value?.title || "",
            time: value?.time || "",
            imageIndex: index,
            imageId: image?.id || "",
            storageKey: image?.storageKey || "",
            dataUrlLength: typeof image?.dataUrl === "string" ? image.dataUrl.length : -1,
            existsInImageFiles: imageKeySet.has(image?.storageKey),
            blobBytes: imageKeySet.has(image?.storageKey) ? imageBlobs.find((item) => item.key === image.storageKey)?.bytes || 0 : 0,
            blobHash: imageHashByKey.get(image?.storageKey) || "",
        }));
    });

    const assetRaw = appEntries.find(([key]) => key === ASSET_STORE_KEY)?.[1];
    const assetPersist = parseJson(assetRaw);
    const assets = Array.isArray(assetPersist?.state?.assets) ? assetPersist.state.assets : [];
    const assetRows = assets
        .filter((asset) => asset?.kind === "image")
        .map((asset) => ({
            assetId: asset.id || "",
            title: asset.title || "",
            source: asset.source || "",
            storageKey: asset.data?.storageKey || "",
            existsInImageFiles: imageKeySet.has(asset.data?.storageKey),
            blobBytes: imageKeySet.has(asset.data?.storageKey) ? imageBlobs.find((item) => item.key === asset.data.storageKey)?.bytes || 0 : 0,
            blobHash: imageHashByKey.get(asset.data?.storageKey) || "",
            metadataPrompt: asset.metadata?.prompt || "",
        }));

    const allReferencedImageKeys = new Set([
        ...logRows.map((item) => item.storageKey).filter(Boolean),
        ...assetRows.map((item) => item.storageKey).filter(Boolean),
        ...collectStorageKeys(assetPersist),
    ]);
    const orphanBlobRows = imageBlobs.filter((blob) => !allReferencedImageKeys.has(blob.key));
    const missingHistoryRows = logRows.filter((row) => row.storageKey && !row.existsInImageFiles);

    const report = {
        origin: location.origin,
        dbName: DB_NAME,
        storeNames: Array.from(db.objectStoreNames),
        counts: {
            imageFiles: imageBlobs.length,
            imageLogs: logs.length,
            imageLogImages: logRows.length,
            imageAssets: assetRows.length,
            missingHistoryImages: missingHistoryRows.length,
            orphanImageBlobs: orphanBlobRows.length,
        },
        imageBlobs,
        historyImages: logRows,
        imageAssets: assetRows,
        missingHistoryImages: missingHistoryRows,
        orphanImageBlobs: orphanBlobRows,
    };

    console.log("[image-storage-diagnosis]", report);
    console.table(logRows);
    console.table(assetRows);
    if (missingHistoryRows.length) console.table(missingHistoryRows);
    window.__imageStorageDiagnosis = report;
})();
