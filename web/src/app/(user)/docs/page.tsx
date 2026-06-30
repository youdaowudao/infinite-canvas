import Link from "next/link";
import { ArrowRight, BookOpen, ImagePlus, MessageSquareText, MousePointer2, Video } from "lucide-react";

import { ENABLE_VIDEO_FEATURES } from "@/constant/feature-flags";

const allSections = [
    {
        id: "text-node",
        title: "文本节点",
        description: "文本节点用于保存提示词、草稿、说明文案和 AI 生成的文字结果。它既可以作为独立文本内容，也可以作为下游生成配置节点的输入。",
        items: ["双击文本节点内容区域，可以直接编辑节点里的文字。", "选中文本节点后，点击顶部工具栏的“编辑文字”，进入文字编辑状态。", "顶部工具栏的“缩小”和“放大”用于调整文本节点字号。"],
        icon: MessageSquareText,
    },
    {
        id: "text-dialog",
        title: "用下方对话框生成或修改文本",
        description: "文本节点下方对话框只用于生成或改写文本，不承担生图功能。",
        items: [
            "选中文本节点后，点击顶部工具栏的“编辑”，打开节点下方对话框。",
            "当文本节点为空时，输入框用于填写想生成的文本内容；点击发送后，结果会回填到当前文本节点。",
            "当文本节点已有内容时，输入框用于填写想把本段文本修改成什么；点击发送后，会在右侧生成新的文本节点，并自动连接原节点和新节点。",
            "输入内容可以手写，也可以从提示词库选择。",
            "对话框里的模型下拉来自全局配置里已拉取的模型列表；选择结果只作用于当前节点，不会修改其它节点或全局默认模型。",
            "如果下拉中没有可用模型，请先打开配置弹窗，添加我的模型，并设置默认生图模型和默认文本模型。",
        ],
        icon: MousePointer2,
    },
    {
        id: "text-to-image",
        title: "用文本节点生成图片",
        description: "先在文本节点里准备好生图提示词，再让画布自动创建生成配置节点。",
        items: [
            "点击文本节点顶部工具栏的“生图”按钮。",
            "系统会在文本节点右侧自动创建一个生成配置节点，并连接文本节点到生成配置节点。",
            "生成配置节点会读取上游文本内容作为生图提示词，并立即开始生成图片。",
            "后续需要调整模型、比例、数量时，可以在生成配置节点里修改后再次生成。",
        ],
        icon: ImagePlus,
    },
    {
        id: "image-to-image",
        title: "用图片节点继续生成图片",
        description: "图片节点可以直接生成新图，也可以把已有图片作为参考图继续生成。",
        items: [
            "选中空图片节点后点击“生成”，会直接在当前节点里生成结果，不再额外保留一个空框。",
            "当数量为 1 时，生成结果会直接回填到当前图片节点。",
            "当数量大于 1 时，当前图片节点会作为主图节点，右侧继续生成对应数量的子图节点。",
            "如果图片节点本身已经有内容，则会沿用已有图片作为参考图，再生成新的图片批次。",
            "每个生成出来的图片节点都会记录提示词、生成类型、模型、尺寸、质量、数量和参考图引用，方便后续重试。",
            "如果重试时参考图已经丢失或无法恢复，系统会直接提示，避免误发空的图生图请求。",
        ],
        icon: ImagePlus,
    },
    {
        id: "video-node",
        title: "视频节点",
        description: "视频节点用于保存、播放和生成视频内容，也可以接收文本、图片、配置节点提供的输入。",
        items: [
            "工具栏可以新建视频节点，也可以拖入或上传本地视频文件。",
            "视频节点使用原生播放器展示内容，可在节点内直接播放、暂停和拖动进度。",
            "空视频节点下方对话框可输入提示词生成视频，结果会回填到当前节点。",
            "从文本、图片或配置节点创建视频生成时，会在右侧生成新的视频节点并自动连接。",
            "生成配置节点的视频模式会读取上游文本作为提示词，读取上游图片作为参考图，读取上游视频作为参考视频，并在输入预览里显示参考视频。",
            "本地素材由前端读取后传给兼容接口，是否可用取决于你配置的模型服务能力。",
        ],
        icon: Video,
    },
];
const sections = allSections.filter((section) => ENABLE_VIDEO_FEATURES || section.id !== "video-node");

const workflow = [
    "新建文本节点，写入图片创作想法。",
    "打开文本节点下方对话框，让 AI 优化或扩写这段提示词。",
    "改写结果会生成到新的文本节点，保留原始文本方便对比。",
    "确认文本节点内容后，点击顶部工具栏“生图”。",
    "在自动创建的生成配置节点中继续调整图片参数或重新生成。",
];

export default function DocsPage() {
    return (
        <main className="h-full overflow-y-auto bg-background text-stone-950 dark:text-stone-100">
            <div className="mx-auto grid max-w-7xl gap-10 px-6 py-10 lg:grid-cols-[240px_minmax(0,1fr)]">
                <aside className="hidden lg:block">
                    <div className="sticky top-10 border-l border-stone-200 pl-5 dark:border-stone-800">
                        <p className="text-xs font-medium uppercase tracking-[0.18em] text-stone-400">操作说明</p>
                        <nav className="mt-5 space-y-1">
                            {sections.map((section) => (
                                <a
                                    key={section.id}
                                    href={`#${section.id}`}
                                    className="block rounded-md px-2 py-1.5 text-sm text-stone-500 transition hover:bg-stone-100 hover:text-stone-950 dark:text-stone-400 dark:hover:bg-stone-900 dark:hover:text-stone-100"
                                >
                                    {section.title}
                                </a>
                            ))}
                            <a href="#workflow" className="block rounded-md px-2 py-1.5 text-sm text-stone-500 transition hover:bg-stone-100 hover:text-stone-950 dark:text-stone-400 dark:hover:bg-stone-900 dark:hover:text-stone-100">
                                推荐流程
                            </a>
                        </nav>
                    </div>
                </aside>

                <article className="min-w-0 pb-16">
                    <header className="border-b border-stone-200 pb-10 dark:border-stone-800">
                        <div className="mb-6 flex size-11 items-center justify-center rounded-lg bg-stone-950 text-white dark:bg-stone-100 dark:text-stone-950">
                            <BookOpen className="size-5" />
                        </div>
                        <h1 className="max-w-3xl text-4xl font-semibold tracking-normal text-stone-950 sm:text-5xl dark:text-stone-100">画布节点操作手册</h1>
                        <p className="mt-5 max-w-3xl text-base leading-8 text-stone-500 dark:text-stone-400">
                            {ENABLE_VIDEO_FEATURES ? "本文档记录画布节点的主要用途和操作流程，帮助你在站内完成文字、图片和视频节点的常用操作。" : "本文档记录画布节点的主要用途和操作流程，帮助你在站内完成文字和图片节点的常用操作。"}
                        </p>
                        <div className="mt-8 flex flex-wrap gap-3">
                            <Link href="/canvas" className="inline-flex items-center gap-2 rounded-md bg-stone-950 px-4 py-2.5 text-sm font-medium text-white transition hover:bg-stone-800 dark:bg-stone-100 dark:text-stone-950 dark:hover:bg-stone-300">
                                打开我的画布
                                <ArrowRight className="size-4" />
                            </Link>
                        </div>
                    </header>

                    <div className="divide-y divide-stone-200 dark:divide-stone-800">
                        {sections.map((section) => {
                            const Icon = section.icon;
                            return (
                                <section key={section.id} id={section.id} className="scroll-mt-24 py-10">
                                    <div className="grid gap-5 md:grid-cols-[180px_minmax(0,1fr)]">
                                        <div className="flex items-start gap-3">
                                            <div className="flex size-9 shrink-0 items-center justify-center rounded-md border border-stone-200 text-stone-700 dark:border-stone-800 dark:text-stone-200">
                                                <Icon className="size-4" />
                                            </div>
                                            <h2 className="text-xl font-semibold tracking-normal text-stone-950 dark:text-stone-100">{section.title}</h2>
                                        </div>
                                        <div>
                                            <p className="text-base leading-8 text-stone-600 dark:text-stone-300">{section.description}</p>
                                            <ul className="mt-5 space-y-3 text-sm leading-7 text-stone-600 dark:text-stone-300">
                                                {section.items.map((item) => (
                                                    <li key={item} className="flex gap-3">
                                                        <span className="mt-3 size-1.5 shrink-0 rounded-full bg-stone-400 dark:bg-stone-500" />
                                                        <span>{item}</span>
                                                    </li>
                                                ))}
                                            </ul>
                                        </div>
                                    </div>
                                </section>
                            );
                        })}

                        <section id="workflow" className="scroll-mt-24 py-10">
                            <div className="grid gap-5 md:grid-cols-[180px_minmax(0,1fr)]">
                                <h2 className="text-xl font-semibold tracking-normal text-stone-950 dark:text-stone-100">推荐流程</h2>
                                <ol className="space-y-4">
                                    {workflow.map((item, index) => (
                                        <li key={item} className="grid grid-cols-[2rem_minmax(0,1fr)] gap-3 text-sm leading-7 text-stone-600 dark:text-stone-300">
                                            <span className="flex size-8 items-center justify-center rounded-md bg-stone-100 text-xs font-semibold text-stone-700 dark:bg-stone-900 dark:text-stone-200">{index + 1}</span>
                                            <span>{item}</span>
                                        </li>
                                    ))}
                                </ol>
                            </div>
                        </section>
                    </div>
                </article>
            </div>
        </main>
    );
}
