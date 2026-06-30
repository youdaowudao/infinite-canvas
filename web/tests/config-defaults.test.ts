import { describe, expect, test } from "bun:test";

import { createModelChannel, defaultBaseUrlForApiFormat, defaultConfig } from "../src/stores/use-config-store";

const USEGOODAI_BASE_URL = "https://api.usegoodai.com";

describe("AI config defaults", () => {
    test("uses UseGoodAI as the default OpenAI-compatible endpoint", () => {
        expect(defaultConfig.baseUrl).toBe(USEGOODAI_BASE_URL);
        expect(defaultConfig.channels[0].baseUrl).toBe(USEGOODAI_BASE_URL);
        expect(defaultBaseUrlForApiFormat("openai")).toBe(USEGOODAI_BASE_URL);
    });

    test("pre-fills new OpenAI-compatible channels with UseGoodAI", () => {
        expect(createModelChannel().baseUrl).toBe(USEGOODAI_BASE_URL);
    });

    test("replaces the old OpenAI default without touching custom endpoints", () => {
        expect(createModelChannel({ baseUrl: "https://api.openai.com" }).baseUrl).toBe(USEGOODAI_BASE_URL);
        expect(createModelChannel({ baseUrl: "https://api.openai.com/" }).baseUrl).toBe(USEGOODAI_BASE_URL);
        expect(createModelChannel({ baseUrl: "https://api.openai.com/v1" }).baseUrl).toBe(USEGOODAI_BASE_URL);
        expect(createModelChannel({ baseUrl: "https://custom.example.com" }).baseUrl).toBe("https://custom.example.com");
    });
});
