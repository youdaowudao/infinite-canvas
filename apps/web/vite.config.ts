import { readFileSync } from "node:fs";
import type { Plugin } from "vite";
import { workbenchViteConfig } from "../../packages/workbench/vite";

const config = workbenchViteConfig(new URL("./", import.meta.url));
const license: Plugin = {
    name: "usegoodai-web-license",
    generateBundle() {
        this.emitFile({ type: "asset", fileName: "licenses/infinite-canvas.txt", source: readFileSync(new URL("../../LICENSE", import.meta.url), "utf8") });
    },
};

export default {
    ...config,
    plugins: [...(config.plugins ?? []), license],
};
