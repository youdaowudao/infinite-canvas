import { describe, expect, test } from "bun:test";

import { CANVAS_UPLOAD_ACCEPT, isCanvasUploadFile } from "../src/app/(user)/canvas/utils/canvas-upload-file";

function file(type: string, name: string) {
    return { type, name };
}

describe("canvas upload file gate", () => {
    test("does not accept local video files when video features are disabled", () => {
        expect(CANVAS_UPLOAD_ACCEPT).not.toContain("video/");
        expect(isCanvasUploadFile(file("video/mp4", "clip.mp4"))).toBe(false);
        expect(isCanvasUploadFile(file("image/png", "image.png"))).toBe(true);
        expect(isCanvasUploadFile(file("audio/mpeg", "voice.mp3"))).toBe(true);
        expect(isCanvasUploadFile(file("", "voice.wav"))).toBe(true);
    });
});
