/// <reference path="./binary-schema.d.ts" />
import { dataUriToBuffer } from "data-uri-to-buffer";
import { parse } from "js-binary-schema-parser";
import { buildStream } from "js-binary-schema-parser/lib/parsers/uint8.js";
import gifSchema from "js-binary-schema-parser/lib/schemas/gif.js";

/** 只识别文件头，不解码或改变原件。 */
export async function imageMimeType(bytes: Uint8Array) {
    const { ImageType } = await import("imagescript");
    const type = ImageType.getType(bytes);
    return type && ["png", "jpeg", "gif", "webp"].includes(type) ? `image/${type}` : undefined;
}

function gifDataLength(bytes: Uint8Array) {
    if (bytes.length < 13 || ![71, 73, 70, 56].every((byte, index) => bytes[index] === byte)) return;
    const stream = buildStream(bytes);
    // 兼容该 CommonJS 包在 Node 与浏览器打包器中的默认导出形式。
    parse(stream, (gifSchema as { default?: unknown }).default ?? gifSchema);
    return bytes[stream.pos] === 0x3b ? stream.pos + 1 : undefined;
}

/** 只沿容器段定位结尾；像素解码仍由 ImageScript 完成。 */
function jpegDataLength(bytes: Uint8Array) {
    if (bytes[0] !== 0xff || bytes[1] !== 0xd8) return;
    let position = 2;
    let scan = false;
    let scanData = false;
    while (position < bytes.length) {
        if (bytes[position++] !== 0xff) {
            if (!scan) return;
            scanData = true;
            continue;
        }
        while (bytes[position] === 0xff) position++;
        const marker = bytes[position++];
        if (marker === 0xd9) return scanData ? position : undefined;
        if (scan && (marker === 0 || (marker >= 0xd0 && marker <= 0xd7))) {
            if (marker === 0) scanData = true;
            continue;
        }
        if (marker === 0xd8 || marker === 1) continue;
        if (position + 2 > bytes.length) return;
        const length = bytes[position] * 256 + bytes[position + 1];
        if (length < 2 || position + length > bytes.length) return;
        position += length;
        scan = marker === 0xda || (scan && marker === 0xdc);
    }
}

function pngDataLength(bytes: Uint8Array) {
    if (![137, 80, 78, 71, 13, 10, 26, 10].every((byte, index) => bytes[index] === byte)) return;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let position = 8;
    while (position + 12 <= bytes.length) {
        const length = view.getUint32(position);
        const type = view.getUint32(position + 4);
        position += length + 12;
        if (position > bytes.length) return;
        if (type === 0x49454e44) return length === 0 ? position : undefined;
    }
}

function imageDataLength(bytes: Uint8Array) {
    if (bytes[0] === 0xff && bytes[1] === 0xd8) return jpegDataLength(bytes);
    if (bytes[0] === 137) return pngDataLength(bytes);
    if (bytes[0] === 71 && bytes[1] === 73 && bytes[2] === 70) return gifDataLength(bytes);
    if (bytes.length >= 12 && [82, 73, 70, 70].every((byte, index) => bytes[index] === byte) &&
        [87, 69, 66, 80].every((byte, index) => bytes[index + 8] === byte)) {
        const length = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(4, true) + 8;
        return length <= bytes.length ? length : undefined;
    }
}

/** 解码器可能容忍缺少容器末尾，保存或提交前仍要求完整结束标记。 */
export function completeImageContainer(bytes: Uint8Array, type?: string): boolean {
    return (!type || ["png", "jpeg", "gif", "webp"].includes(type)) && imageDataLength(bytes) === bytes.length;
}

/** Base64 先去空白并补位，避免依赖的浏览器入口与 Node Buffer 行为不同。 */
export function normalizedBase64DataUrl(value: string) {
    const comma = value.indexOf(",");
    const body = decodeURIComponent(value.slice(comma + 1)).replace(/\s/g, "");
    return value.slice(0, comma + 1) + body.padEnd(Math.ceil(body.length / 4) * 4, "=");
}

/** 图片输出和日志共用边界；一次解码后只检查各分隔点，避免反复解码增长的前缀。 */
export function mediaDataUrlRanges(text: string) {
    const headers = [...text.matchAll(/\bdata:[^\s,]*,/gi)];
    return headers.map((header, index) => {
        const start = header.index;
        const limit = headers[index + 1]?.index ?? text.length;
        const fragment = text.slice(start, limit);
        const payload = fragment.slice(header[0].length);
        const base64 = /;base64,$/i.test(header[0]);
        const points: { end: number; length: number; padding: number }[] = [];
        let logical = "";
        let length = 0;
        let padding = 0;
        let last = header[0].length;
        const point = () => { if (length) points.push({ end: last, length, padding }); };
        for (const token of payload.matchAll(/%[\da-f]{2}|[\s\S]/gi)) {
            const char = token[0].startsWith("%") ? String.fromCharCode(parseInt(token[0].slice(1), 16)) : token[0];
            const separator = /[\s"'<>()[\]`\\]/.test(token[0]);
            if (separator) point();
            if (base64) {
                if (/\s/.test(char)) continue;
                if (!/[A-Za-z0-9+/=]/.test(char) || (padding && char !== "=")) break;
                logical += char;
                if (char === "=") padding++;
            } else if (/^[\r\n\t]$/.test(token[0])) {
                continue;
            }
            length++;
            last = header[0].length + token.index + token[0].length;
        }
        point();
        let end = limit - start;
        try {
            // 末尾单个 Base64 字符不产生完整字节，不影响之前候选的解码。
            if (base64 && logical.length % 4 === 1) logical = logical.slice(0, -1);
            const input = base64 ? normalizedBase64DataUrl("data:;base64," + logical) : ("data:," + payload.replace(/[\r\n\t]/g, ""));
            const bytes = new Uint8Array(dataUriToBuffer(input).buffer);
            const imageEnd = imageDataLength(bytes);
            for (const point of points) {
                const count = base64 ? Math.floor(point.length * 3 / 4) - point.padding : point.length;
                if (base64 && point.length % 4 === 1) continue;
                if (count === imageEnd) {
                    end = point.end;
                }
            }
        } catch { /* 无有效候选时整段脱敏，生成端继续按实际图片校验。 */ }
        return { start, end: start + end, value: fragment.slice(0, end) };
    });
}
