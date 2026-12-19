import { videoRelaySpecSchema } from "@infinite-canvas/shared/channels";

// 主站组 8 已读回的 Muse Video 2.0 规格，用于无网络的协议回归。
export const museVideoSpec = videoRelaySpecSchema.parse({
    protocol: "openai_video_relay", operations: ["create", "status", "download", "list"], max_create_body_bytes: 67108864,
    combinations: [false, true].map((withVideo) => ({
        resolution: "720p", seconds: { min: 4, max: 30 },
        references: {
            min_videos: withVideo ? 1 : 0, max_videos: withVideo ? 5 : 0, max_images: 20, max_audios: 5, max_total: withVideo ? 31 : 26,
            allow_first_frame: true, allow_last_frame: true, allow_frames_with_references: true, allow_last_frame_without_first: true,
            count_frames_as_images: true, allow_previous_video: true, allow_mute_voice: true, allow_audio_only: !withVideo, require_image_or_video: false,
            allow_image_base64: true, image_base64_max_bytes: 29999999, base64_total_max_bytes: 50331648,
        },
    })),
});
