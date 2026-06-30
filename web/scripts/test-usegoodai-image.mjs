import { writeFile, mkdir } from "node:fs/promises";
import path from "node:path";

/**
 * 用最小 OpenAI 兼容请求验证中转站是否支持生图，并把返回图片保存到项目内。
 * 用法：
 * `OPENAI_API_KEY=xxx node scripts/test-usegoodai-image.mjs`
 */
async function main() {
    const apiKey = process.env.OPENAI_API_KEY?.trim();
    if (!apiKey) {
        throw new Error("缺少 OPENAI_API_KEY 环境变量");
    }

    const baseUrl = "https://api.usegoodai.com";
    const outputDir = path.resolve("tmp/generated-images");
    const outputPath = path.join(outputDir, `usegoodai-${Date.now()}.png`);

    const response = await fetch(`${baseUrl}/v1/images/generations`, {
        method: "POST",
        headers: {
            Authorization: `Bearer ${apiKey}`,
            "Content-Type": "application/json",
        },
        body: JSON.stringify({
            model: "gpt-image-2",
            prompt: "一个红苹果放在纯白背景上，棚拍产品风格，主体居中，光线干净。",
            size: "1024x1024",
        }),
    });

    const data = await response.json();
    if (!response.ok) {
        throw new Error(`生图请求失败：${response.status} ${JSON.stringify(data)}`);
    }

    const imageBase64 = data?.data?.[0]?.b64_json;
    if (!imageBase64) {
        throw new Error(`接口未返回 b64_json：${JSON.stringify(data).slice(0, 500)}`);
    }

    await mkdir(outputDir, { recursive: true });
    await writeFile(outputPath, Buffer.from(imageBase64, "base64"));

    console.log(JSON.stringify({ ok: true, outputPath, model: data.model, revisedPrompt: data.data?.[0]?.revised_prompt || "" }, null, 2));
}

main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
});
