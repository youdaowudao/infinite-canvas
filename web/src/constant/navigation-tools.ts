import { BookOpen, FileText, ImagePlus, Images, Maximize2, Video } from "lucide-react";

import { ENABLE_VIDEO_FEATURES } from "@/constant/feature-flags";

const allNavigationTools = [
    {
        slug: "canvas",
        label: "我的画布",
        icon: Maximize2,
    },
    {
        slug: "image",
        label: "生图工作台",
        icon: ImagePlus,
    },
    {
        slug: "video",
        label: "视频创作台",
        icon: Video,
    },
    {
        slug: "prompts",
        label: "提示词库",
        icon: FileText,
    },
    {
        slug: "assets",
        label: "我的素材",
        icon: Images,
    },
    {
        slug: "docs",
        label: "操作说明",
        icon: BookOpen,
    },
] as const;

export const navigationTools = allNavigationTools.filter((tool) => ENABLE_VIDEO_FEATURES || tool.slug !== "video");

export type NavigationToolSlug = (typeof allNavigationTools)[number]["slug"];
