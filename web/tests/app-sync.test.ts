import { afterEach, describe, expect, mock, test } from "bun:test";

type StoredItem = Record<string, unknown>;

const stores = new Map<string, Map<string, StoredItem>>();
const originalFetch = globalThis.fetch;
const originalWindow = (globalThis as typeof globalThis & { window?: unknown }).window;
let resetTouchedStores: Array<() => void> = [];

mock.module("localforage", () => {
    return {
        default: {
            config: () => {},
            createInstance: ({ storeName }: { storeName: string }) => {
                const store = stores.get(storeName) || new Map<string, StoredItem>();
                stores.set(storeName, store);
                return {
                    clear: async () => store.clear(),
                    getItem: async (key: string) => store.get(key) || null,
                    iterate: async (iterator: (value: StoredItem, key: string) => void) => {
                        store.forEach((value, key) => iterator(value, key));
                    },
                    removeItem: async (key: string) => {
                        store.delete(key);
                    },
                    setItem: async (key: string, value: StoredItem) => {
                        store.set(key, value);
                    },
                };
            },
            getItem: async () => null,
            removeItem: async () => {},
            setItem: async () => {},
        },
    };
});

describe("app sync", () => {
    afterEach(() => {
        resetTouchedStores.forEach((reset) => reset());
        resetTouchedStores = [];
        stores.clear();
        mock.restore();
        globalThis.fetch = originalFetch;
        const target = globalThis as typeof globalThis & { window?: unknown };
        if (originalWindow === undefined) {
            delete target.window;
        } else {
            target.window = originalWindow;
        }
    });

    test("skips the video workbench domain when video features are disabled", async () => {
        const { syncAppDataToWebdav } = await import("../src/services/app-sync");
        const { useAssetStore } = await import("../src/stores/use-asset-store");
        const { defaultWebdavSyncConfig } = await import("../src/stores/use-config-store");
        const { useCanvasStore } = await import("../src/app/(user)/canvas/stores/use-canvas-store");

        resetTouchedStores = [() => useCanvasStore.setState({ hydrated: false, projects: [] }), () => useAssetStore.setState({ hydrated: false, assets: [] })];
        useCanvasStore.setState({ hydrated: true, projects: [] });
        useAssetStore.setState({ hydrated: true, assets: [] });

        const requestedPaths: string[] = [];
        globalThis.window = {
            clearTimeout,
            setTimeout,
        } as unknown as Window & typeof globalThis;
        globalThis.fetch = mock(async (url: string | URL | Request, init?: RequestInit) => {
            const href = typeof url === "string" ? url : url instanceof URL ? url.href : url.url;
            requestedPaths.push(`${init?.method || "GET"} ${href}`);
            if (init?.method === "GET") return new Response(null, { status: 404 });
            return new Response("", { status: 201 });
        }) as unknown as typeof fetch;

        const result = await syncAppDataToWebdav({
            ...defaultWebdavSyncConfig,
            url: "https://webdav.example.test/root",
            directory: "sync",
        });

        expect(result.videoLogs).toBe(0);
        expect(requestedPaths.some((path) => path.includes("video-workbench"))).toBe(false);
    });
});
