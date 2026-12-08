import assert from "node:assert/strict";
import { test } from "node:test";
import { initializeStorage } from "../src/services/storage/runtime";
import { initializeNetwork } from "../src/services/network/runtime";
import { initializeChannels } from "../src/services/channels/runtime";
import { createMemoryStorage } from "./helpers/storage";

const storage = createMemoryStorage();
const read = storage.state.getItem;
storage.state.getItem = (key) => key === "infinite-canvas:call_scripts" ? Promise.resolve(JSON.stringify({ version: 99, state: {} })) as never : read(key);
initializeStorage(storage);
initializeNetwork({ kind: "browser", url: (url) => url });
let requests = 0;
initializeChannels({ load: async () => [], save: async (value) => value, listModels: async () => { requests++; return []; } });

test("脚本目录版本不可识别时，受管重连不以空目录替换当前配置", async () => {
    const { connectUseGoodAI } = await import("../src/services/channels/usegoodai");
    assert.equal(await connectUseGoodAI({ accountId: "1", groupId: "1", groupName: "test", apiKey: "fake", purpose: "image", protocol: "model-list" }, { isCurrent: () => true }), "NO_USABLE_MODELS");
    assert.equal(requests, 0);
});
