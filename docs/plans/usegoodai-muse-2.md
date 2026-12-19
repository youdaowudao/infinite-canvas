# Muse 2.0 画布接入方案

已完成现有画布代码核查、主站参数补充、双 Codex 设计讨论及两名独立 Reviewer 的设计审查，用户已确认实施。两款模型及通用视频扩展作为一次开发交付。画布依据本地 main 的 `cf3ed32`，主站依据已部署的 `68c8c332b` 协议与主站负责人提供的供应商实际请求和成片证据。

## 1. 目标与实际改动

通过网页版画布现有 UseGoodAI 分组及 API Key 使用 `muse-image-2.0`、`muse-video-2.0`。复用通用图片、视频协议、模型目录、素材上传、生成记录和任务恢复机制。

| 项目 | 原有能力 | 本次增量 |
| --- | --- | --- |
| 模型入口 | 设置 → 渠道分组 → 拉取模型，或连接主站；节点中选择模型 | 复用。主站已经在组 8 开放两个新版 ID，画布刷新目录自动读取。旧 muse-image 由主站对客目录控制 |
| 图片 | Images 协议文生图、单/多图编辑、逐张提交、结果保存 | 修复公共图片结果的真实 MIME 识别，尺寸、参考图和请求参数沿现有协议 |
| 视频基础 | 通用 JSON 视频脚本、目录规格、普通图/视频/音频参考、传统首尾帧、上传以及任务续查 | 扩展同一目录匹配器，实现独立首尾帧、混合素材、续写源、人物静音 |
| 画布操作 | 接线、组引用、@ 素材、节点参数、内置/外部 Agent | 复用参考栏和视频设置，增加明确角色及静音选择；Agent 复用同一生成链路 |
| 保存与恢复 | 节点元数据、生成素材快照、上传回执、已受理任务号 | 保存新增角色与静音设置，历史重试用原快照；复用现有上传和查询机制 |

代码改动集中于网页工作台、共享类型及内置调用脚本。数据继续使用画布现有节点元数据、素材引用及 StorageAdapter。主站操作由原项目负责人处理，画布无需新服务、接口、密钥配置或数据表。

主站负责人已完成运营配置，并使用组 8 实际客户 Key 独立请求 `GET /v1/models`，HTTP 200，两个新版 ID 均已可见。图片条目的 object 为 model，无 video 元数据。下文的视频组合为主站实际返回值，可直接作为本地模拟目录的依据。画布开发完成后刷新现有渠道，核对脚本绑定和端到端请求。主站真实生成尚未执行，供应商直连实际生成证据已齐备。

## 2. 图片 muse-image-2.0

### 2.1 已验证的真实协议

主站原负责人经用户批准完成六笔定向实测，全部 HTTP 200、每笔一张、无重发。以下尺寸和格式均据原件核实。

| 请求 | 原件结果 |
| --- | --- |
| 文生，`n:1`，省略 size/output_format/response_format | URL，WebP 1792×1344。顶层回显 1024×1024、PNG 与原件不符 |
| 文生，`size:"1280x720"`，PNG、b64_json | Base64 PNG 1280×720，验证当前画布文生基础协议 |
| 单 PNG 编辑，`size:"auto"`、`aspect_ratio:"9:16"`、quality high、透明背景、PNG、b64_json | Base64 WebP 1600×1600，quality 回显 high，背景 opaque |
| 十图编辑，重复 `image[]`（9 PNG、1 WebP），`size:"16:9"`、PNG、b64_json | Base64 WebP 2048×1152，十图输入成功 |
| 单 PNG 编辑，`size:"768x1024"`、PNG、b64_json | Base64 WebP 768×1024 |
| 文生，`size:"2K"`、`aspect_ratio:"9:16"`、PNG、b64_json | Base64 PNG 1792×1344，实际与省略尺寸样片相同 |

文生使用 `POST /v1/images/generations`，JSON 示例如下。

```json
{
  "model": "muse-image-2.0",
  "prompt": "红色立方体的产品照片",
  "n": 1,
  "size": "1280x720",
  "output_format": "png",
  "response_format": "b64_json"
}
```

编辑使用 `POST /v1/images/edits` multipart，普通字段同上，单图用 `image`，多图用重复 `image[]` 并保持输入顺序。主站兼容 Images 测试同时覆盖该型号的生成、JSON 编辑、multipart 编辑和模型映射。

- `model-utils.ts` 已将新版型号识别为 image，默认 `openai-image`。原 `imageRequestGeometry` 将画幅和档位转成明确 WxH，自动尺寸可以省略 size；这条路径与已实测成功的协议一致。K 档、独立 aspect_ratio、quality/background 的接受不代表供应商保证生成效果，继续使用现有控制和实际原件尺寸。
- 画布每个批量槽位原本就单独发 `n:1`。参考图通过现有连线、原图编辑、@ 引用及原件读取提交。十图 PNG/WebP 已实测成功。JPEG、其他像素边界和文件字节限制未完成供应商实测，以服务实际响应为准。无需新增型号规格表或本地数量限制。
- 保留通用 `openai-image` 同步请求与原有结果保存流程。当前脚本 multipart 文件名固定 ref.png，Blob MIME 与内容本身会保留。验收包含实际 WebP 参考图，确认现有链路。
- 配置、选路、请求示例与模型服务验证均已具备，图片唯一明确的代码缺口是下述 MIME 问题。

### 2.2 修复真实 MIME

`packages/model-runtime/src/script.ts` 的 `normalizePluginImages` 目前将裸 `b64_json` 一律封为 image/png。三笔真实编辑返回 WebP，且顶层 output_format 仍可能回显 PNG。原件内容、文件 MIME、下载和后续参考图需一致。

复用已安装的 ImageScript 3.20.3 的 `ImageType.getType`，该库识别 PNG、JPEG、GIF、RIFF-WebP 所需文件头最多 12 字节，并已用于 `usegoodai-image-task.ts` 的 `verifiedImageBlob`。在现有 `image-data.ts` 共享轻量类型识别，普通 Base64 返回只读取识别所需前缀，按已识别的真实类型构造 data URL。未知格式沿原声明或现有回退行为。URL 返回仍沿现有网络读取；`image-storage.ts` 的 `resolveImageInput` 对新取得的原件 Blob 同样通过文件头纠正类型（仅必要时重新标记 MIME），供画布和创作页保存真实原件、宽高及文件类型。原件字节原样保存，已保存 storageKey 继续复用，跨域仅能显示外链的旧路径保留其 MIME 未知状态。同步生成无需复用异步任务的完整容器检查和像素解码。

涉及 `packages/model-runtime/src/{script,execute,image-data}.ts`（如需调整 normalize 为异步，仅沿已有调用点）及 `packages/workbench/src/services/image-storage.ts`。验证已有 PNG/JPEG 及 Grok 编辑逻辑、URL 回包、WebP 裸 Base64 和保存/刷新/再作参考。现有 `openai.ts` 请求已具备基础接入。

## 3. 视频 muse-video-2.0

### 3.1 已验证的参数与目录契约

`GET /v1/models` 的 `data[].video` 结构已部署，protocol 为 openai_video_relay，operations 包括 create/status/download/list。画布 `fetchChannelModels` 已解析该目录，由 `detectUseGoodAIModel` 匹配内置 `usegoodai-video`。刷新、缓存目录和恢复默认脚本沿原路径。

- 上游实测 720p、4 秒、21:9 成片，3/31 秒拒绝。组 8 当前实际目录为 720p、4–30 整秒。供应商能力资料为默认 4 秒/16:9，支持 16:9、9:16、4:3、3:4、1:1、21:9。主站 arrays 协议的比例格式为正整数:正整数，组 8 实际目录未返回 `required_aspect_ratios`。现有 21:9 和其他预设已具备，明确比例目录行才据其限制。
- 主站负责人确认普通 20 图（含首尾帧）+ 5 普通视频 + 5 音频同笔完成，纯音频成功。续写源于普通视频计数之外，但占 max_total 的一个名额。组 8 当前目录有普通视频行的总上限为 31，允许普通 30 份及一个续写源。31 份全量混用尚未做真实生成，客户端组合按目录判定。
- 首尾帧独立、混参、单尾帧、续写单独/混参、人物静音 true/false 均已实际成片。续写使用源视频原件 URL，生成新的延续片段。静音 true 成片仍有 AAC 音轨，缺省语义未证实。
- 图片支持 HTTP(S) URL 和主站接收的 RFC4648 裸 Base64 或 PNG/JPEG/WebP data URL。URL 和 PNG data URL 已实际验证，客户端继续使用原规范 data URL 路径。视频、音频、续写源均须 HTTP(S) URL，复用现有上传。
- 组 8 当前实际目录的单图片解码上限为 29,999,999 字节，解码合计 50,331,648 字节，请求体最高 67,108,864 字节。客户端依据目录实际单图/总字节上限，并按目录的 `max_create_body_bytes` 检查实际提交 JSON 的 UTF-8 字节数。供应商对视频容器、帧率、时长等其余资料尚未逐项验证，组 8 未返回 `upstream_duration_limits`，客户端依据目录真实声明处理。

组 8 主站实际读回的组合，可直接复现为本地模拟目录。

| references | 无普通参考视频行 | 有普通参考视频行 |
| --- | --- | --- |
| resolution / seconds | 720p / 4–30 | 720p / 4–30 |
| min_videos / max_videos | 0 / 0 | 1 / 5 |
| max_images / max_audios / max_total | 20 / 5 / 26 | 20 / 5 / 31 |
| allow_audio_only | true | false |
| require_image_or_video | false | false |

两行实际的 `allow_first_frame`、`allow_last_frame`、`allow_image_base64`、`allow_frames_with_references`、`allow_last_frame_without_first`、`count_frames_as_images`、`allow_previous_video`、`allow_mute_voice` 均为 true，两行的 `image_base64_max_bytes` 都是 29999999，`base64_total_max_bytes` 都是 50331648，`max_create_body_bytes` 为 67108864。`required_aspect_ratios`、`upstream_duration_limits` 均未返回。运行时继续随所选 Key 的目录刷新读取这些字段。

主站创建请求 JSON 示例如下，各素材字段按实际选择独立发送。

```json
{
  "model": "muse-video-2.0",
  "prompt": "延续上一段动作，参考人物与音频，过渡至尾帧。",
  "seconds": 4,
  "resolution": "720p",
  "aspect_ratio": "21:9",
  "first_frame": "https://example.com/start.png",
  "last_frame": "https://example.com/end.png",
  "images": ["https://example.com/ref.png"],
  "videos": ["https://example.com/ref.mp4"],
  "audios": ["https://example.com/ref.mp3"],
  "previous_video": { "video_url": "https://example.com/previous.mp4" },
  "mute_voice": false
}
```

现有 `POST /v1/videos` 一次创建一个任务，与主站省略 n 或指定 n:1 的语义一致。沿用当前无 n 字段的脚本。seconds 为整数，由主站转换供应商字段格式。只指定尾帧时 JSON 中只有 last_frame。续写源严格使用上述对象，禁止把任务号作为视频 URL。查询和成片下载沿用 `GET /v1/videos/{id}` 和 `/{id}/content`。

### 3.2 组合判定共用一处

在 `packages/shared/src/channels.ts` 将新增五个 bool 字段及 `required_aspect_ratios` 明确类型化，沿用现有 passthrough。扩展 `packages/workbench/src/lib/video-relay.ts` 的匹配器，按同一组合行判断实际分辨率、整数秒数、比例、普通素材与独立角色；UI、准备请求、转换后的传输校验和提交前复核复用这一套。

| 字段 | 含义与判断 |
| --- | --- |
| allow_first_frame / allow_last_frame | 首尾各一个独立槽。传统模式继续使用原字段语义，显式槽须确认支持 |
| allow_last_frame_without_first | 独立尾帧须明确 true |
| allow_frames_with_references | 有任一帧且有普通图/视频/音频或续写源时须明确 true |
| count_frames_as_images | true 时 max_images 统计普通图片数 + 已选帧数；否则只统计普通图片数 |
| allow_previous_video | 续写须明确 true，续写源单独占一个总素材名额 |
| allow_mute_voice | true 与 false 都是显式设置，均须明确支持；默认省略 |
| max_total | 普通图 + 视频 + 音频 + 两个实际帧 + 实际续写源 |
| min_videos / max_videos / reference_video_status | 只统计普通参考视频，续写源不能满足普通视频门槛。明确禁止的视频组合不能提交 |
| require_image_or_video / allow_audio_only | 任一普通图、普通视频、首尾帧或续写源都计作视觉素材，无视觉素材时据目录判断纯音频 |
| allow_image_base64 / image_base64_max_bytes / base64_total_max_bytes | 普通图与实际首尾帧统一确认格式、单图及合计大小 |
| required_aspect_ratios | 非空时检查同一组合的实际发送比例（含自适应省略的情况）；缺省行继续使用原预设和自定义。主站比例须为两个正整数 |
| upstream_duration_limits | 若真实目录声明视频/音频单段或总时长限制，仅利用原来已有且可信的 ReferenceVideo/Audio.durationMs 判定明确冲突。历史引用未保存时长时同样视为未知，由主站裁定，不发额外素材探测请求或增设时长快照字段。续写时长仅按目录明确口径处理 |

新五个 bool 在主站 Go 目录结构使用 omitempty，缺项表示该扩展未声明开放。显式新角色、人物静音仅在实际内置通用视频协议且已有有效目录明确允许时提交。沿用现有目录缓存语义，同一连接的暂不可用、不完整刷新仍可使用上一次成功读取的有效缓存，普通模式保留原行为；成功完整刷新若撤销对应规格、通用协议或扩展能力，提交前依据最新结果拒绝。此前从未取得有效目录、最新有效目录已撤销能力或切换为自定义协议时，明确扩展请求需提示刷新/调整，避免静默丢字段。复用原缓存与刷新，不引入额外状态或查询。实际新请求由主站按当前配置最终裁决。

模式选择中的候选角色按当前分辨率、秒数、比例及对应能力判断，允许用户逐步补齐素材。最终提交必须有完整可用组合。不得拼接各行上限或自动增减素材。现有脚本约束、目录匹配、准备请求、浏览器转换前检查、脚本落字段各层的重复互斥改用真实请求的普通数组与角色计数。传统 `frames` 请求在统一计算/脚本边界按原前两张图解释；传统请求的互斥继续保留。

### 3.3 素材角色与人物静音交互

复用参考内容栏的图片/视频缩略项和视频设置面板。目录明确提供混参、单独尾帧或续写时，原缩略项显示可选用途及当前用途标签。普通图片可指定首帧/尾帧，普通视频可指定续写源，均可恢复普通参考。按当前画布主题使用现有菜单和轻量标签。一槽选择一个来源，重新指定即明确替换。现有节点、连线、组选择、素材库和 @ 输入全部复用。

- 目标视频节点保存可选 `videoReferenceRoles: { firstFrame?: string, lastFrame?: string, previousVideo?: string }`，值为实际来源节点 ID。它描述目标对已连接素材的用途，组内实际素材节点也能设置。不新增连接 schema、模式枚举、端口、全局素材状态或全局角色偏好。
- 角色对象缺省时，原 `videoMode` 及分组/模型用途偏好仍适用。用户首次在旧 frames 请求中进入明确角色选择，先将当前实际首尾图映射到对应槽，再应用用户动作。确认明确角色后按普通数组加独立槽生成，停用该节点的旧高级用途选择。对象存在但为空表示明确恢复普通参考，阻止历史 frames 偏好覆盖。若切换到不支持的模型或目录，已有非空角色保留可见的冲突提示与清除入口。空对象仅表示普通参考，可继续调用旧脚本，并允许用户明确清除该对象、重新使用原高级用途设置。
- `canvas-resource-references.ts` 与 `canvas-node-generation.ts` 已统一处理连线、组展开、资源读取及节点 ID 去重。渲染和执行使用同一角色解析。@ 继续筛选普通素材，明确指定的帧及续写源独立纳入请求和中断信号。普通图片、视频、音频编号按最终数组顺序生成；指定帧或续写源的 @ 提示词使用对应角色名，因引用顺序改变时也不会把尾帧改成首帧。角色缺失或资源类型不符时提示用户清除/重选，沿原引用关系解析处理分组和断连失效，避免另建全局清理机制。若两槽选择同一原件，按两个实际帧槽计数。
- 人物静音放入现有视频设置，有效目录允许时展示「默认 / 开启 / 关闭」。开启/关闭对应 true/false，默认省略。编辑值采用 `videoMuteVoice?: boolean | null`，null 用于明确恢复默认。若当前模型或目录不再开放，但已有显式 true 或 false，仍显示该设置的冲突和恢复默认入口。文案保持「人物静音」，实际成片可能仍含其他声音，也不替代已有 generateAudio。
- 面板修改复用现有事务写入并等待回执，后续提交从当前目标节点获取明确角色和参数。UI 用途项和装配由 `canvas-node-reference-bar.tsx`、`canvas-node-prompt-panel.tsx`、`canvas-node-generation.ts`、`canvas-video-settings-popover.tsx` 及共用 `video-settings-panel.tsx` 处理。

### 3.4 调用和上传链路

现有 `VideoModelRequest` 的 images/videos/audios 数组保持为普通素材，补可选 firstFrame/lastFrame/previousVideo 三个 `ModelMediaInput` 和 options.muteVoice?:boolean。已转换的可选槽以 string 经 ModelInputs、ScriptArgs 和 runScript 手工构造的 params 传到原 `usegoodai-video` 脚本。明确角色请求使用现有 reference mode，脚本直接按三个字段分别构造 JSON；旧 frames 请求继续按旧数组顺序映射。显式 false 依据布尔类型判断传输。

`services/api/video.ts` 的 `prepareVideoGeneration` 和 `assertCurrent`、`services/api/models/browser.ts` 的 `readReferences`、`services/api/usegoodai-reference-validation.ts`、`packages/model-runtime/src/call-scripts/usegoodai.ts` 必须共同调整。

1. 准备时按原件引用计算普通素材和实际角色，复用目录，校验协议和完整组合。
2. 浏览器复用同一批 `readReferences`。顺序为普通图片 → 已存在的首/尾帧 → 普通视频 → 普通音频 → 续写源，保留实际槽索引和普通数组边界，保证缺首有尾仍落到正确字段。图片包含两帧统一走原 data URL 检查；视频/音频/续写源使用原 HTTP(S) URL 或进入现有主站临时媒体上传/自定义对象存储路径。
3. 本地续写源加入原上传批次及输入指纹。扩展原普通视频/音频指纹序列，追加续写原件标识及对应文件摘要；保留现有上传回执、相同批次复用语义和映射顺序。
4. 实际素材转换后及提交前复核同一目录行的角色与字节限制、当前账号/模型/脚本/设置。主站通用视频的原 HTTP 执行入口复用最终 JSON 的一次序列化，结构化日志沿用原对象，将实际 UTF-8 字节数交给原提交前校验，超过当前有效目录的 `max_create_body_bytes` 时在写入提交标记及 POST 前拒绝，缺省上限沿用服务裁决。原 `validateBeforeVideoSubmit`、`beforeSubmit` 和 `assertCurrent` 继续承担校验与保存职责，标记写入后、实际网络发出前仍复核当前目录与实际请求体字节数。新角色及历史重试均使用这些保护。明确不合法时本次没有 POST。
5. 原脚本查询分支、失败提示、503 受理不确定但返回任务号的恢复继续沿原机制。视频结果保存为新片段，按已有视频节点结果展示、播放、下载。

上述增加的请求字段是为向已部署协议传达明确角色和静音。共用类型涉及 `packages/shared/src/model-execution.ts`、`packages/model-runtime/src/{execute,script}.ts`、`call-scripts/{template,usegoodai}.ts`。脚本说明、参数模板和实际调用一致。目录变化继续走原刷新机制。

### 3.5 持久化、重试和 Agent

| 入口 | 实现方式 |
| --- | --- |
| 节点编辑 | `videoReferenceRoles` 与 `videoMuteVoice` 是下一次生成的当前选择。Agent 和 UI 使用同样的 schema，明确 null 清空静音，false 保留 |
| 生成快照 | 原 `metadata.references` 保存实际原件 URL/storageKey，为对应条目增可选 role（firstFrame/lastFrame/previousVideo/reference）。明确角色请求的普通图片、视频、音频条目均标为 reference，独立槽保留其角色。当前 `metadata.prompt` 和 `videoMode` 仍可能被设置及 Agent 编辑覆盖，因此为明确角色（含空对象）或明确使用人物静音设置（含 null 默认）新增一个 `videoRequest?: { prompt: string, mode: "reference" \| "frames", muteVoice?: boolean }` 快照，保存真实有效提示词（可为空）、实际模式及实际布尔静音，默认省略 muteVoice；常规旧路径的新生成清除旧 videoRequest。本字段存在即表示采用新快照语义，无需额外标识或复制其他原有参数字段 |
| 重试 | 新 videoRequest 快照与实际 references 对应，重试直接使用其 prompt、mode、muteVoice 和保存原件/角色，默认时省略静音；完全绕过实时提示词、连接、角色及其资源中断信号，保证 Agent 修改 prompt 和文本引用变动不会影响历史请求。旧记录没有 videoRequest 时保持原 mode/数组及旧重试提示词行为。无 references（包括尚未建立首个快照的草稿）时复用正常生成入口建立快照。其他原有记录参数按原规则读取 |
| 上传途中、尚未受理 | 复用 `webVideoUpload` 及原提交保护。追加续写源到相同的上传指纹，复用可继续的未提交批次，提交结果不明时按原确认/查询规则处理 |
| 已拿任务号 | `web-video-task.ts` 按原项目/节点/运行号、原模型、脚本和连接证明只查旧任务；不重新构造生成请求或再上传 |
| 复制、导出 | 在 shared canvas schema 中补严格可选角色/布尔及实际请求快照。原资源快照扩展 role 后仍按原 kind 与 storageKey 遍历和重映射。复制粘贴复用 clipboard 现有 ID 映射，按粘贴后真实入边及组展开可达的节点选择对应新 ID 或原 ID。若复制目标和组成员但未复制所属组，目标仍连接原组，保留该角色来源的原 ID，并使该角色的 @ 标识映射一致。已失效的角色仍提示重选，原有任务绑定分离行为保持。原件及有效提示词快照保持原生成记录语义，临时上传签名链接仅用于请求 |
| 画布 Agent | `canvas_list_models` 目前返回模型 ID/用途/名称/默认状态，复用 `findGroupModel` 和 `getUseGoodAIVideoCatalog` 已取得的协议、规格、引用能力，无新增目录请求；`canvas_create_generation_flow` 增可选 videoReferenceRoles 和 videoMuteVoice，角色源须为 referenceNodeIds 展开后的实际素材节点 ID，沿原 canvas_apply_ops 创建与提交，等待已有写入回执。canvas_get_nodes 的显式摘要白名单补编辑角色/静音。内置与 MCP 使用共享工具定义及相同 nodeGenerate/目录校验 |
| 创作页与插件 | 现有创作页只接普通图片列表，共用设置组件上只在有相应画布入口提交能力时渲染新增角色和静音控件。原创作页、创作页 Agent 卡片及插件 generateVideo/submitVideo 的旧参数、普通图/frames 回归 |

涉及 `packages/shared/src/canvas/schema/canvas.ts`、`tools/{schemas,operations,tools}.ts`，`packages/workbench/src/pages/canvas/hooks/use-node-generation.ts`、`lib/canvas/{canvas-node-factory,canvas-generation-helpers,clipboard}.ts`、`lib/agent/agent-site-tools.ts` 及现有工具说明。复用 archive-resources、StorageAdapter 和 web-video-task 已有机制。旧节点可直接读取可选字段，暂无独立数据迁移。

## 4. 验收

在用户确认后使用现有模型协议测试、定向模拟目录/请求和网页人工验收。真实生成另经用户授权。正常旧行为需要回归。

| 场景 | 必须验证 |
| --- | --- |
| 图片 | 文生、单图、十图参考 PNG/WebP、自动尺寸与指定 WxH，正确 HTTP 路径、单次 n:1、普通字段和引用顺序。Base64 PNG/JPEG/WebP、URL 返回按原件识别，实际字节、宽高、缩略图、下载、刷新后再作参考；现有 Grok/其他图片协议回归 |
| 目录识别 | 合成目录正确匹配两个脚本；刷新后的真实目录验证模型 ID、组合能力及传输限制。目录缺失、新扩展未声明和同 ID 自定义脚本下不能默默发送不受支持的新增字段；旧传统路径保持 |
| 视频规格 | 720p、4/30 秒、21:9、其他已有预设及自定义；明确目录下拒绝 3/31 秒、非整数和不合法比例。指定 required_aspect_ratios 时按对应行匹配 |
| 视频素材 | 纯音频、普通多图/视频/音频；首帧/首尾帧旧模式及独立尾帧；混参、续写单独/混参；用实际目录验证 20 图含帧、5 普通视频、5 音频，无普通视频 max_total=26、带普通视频 max_total=31，以及前提/配额拒绝。额外续写源计总数不计普通视频数 |
| 实际请求 | 首/尾帧独立，不用数组位置猜；续写源是 previous_video.video_url，不进入 videos；mute_voice true/false 正确传输，默认省略。普通与帧的 Base64 格式及单图/总字节，HTTP(S) 原件复用和同一批本地音视频/续写上传 |
| 保存和恢复 | 用途/静音切换与刷新、@ 重排、组素材、相同来源、失效角色提示、复制/导出（含复制目标和成员但未复制所在组）；Agent 修改提示词、文本引用改变后，新生成使用当前选择，历史重试使用原有效提示词及角色快照，清空值及 false 正确；中断上传按原批次恢复，已拿任务号的刷新只查询旧任务 |
| Agent 和旧入口 | 内置/外部 Agent 创建相同角色及静音流程，实际 JSON 与普通按钮相同；旧节点、模型目录、脚本、创作页与插件原调用回归。失败说明及提交结果不明沿现有处理 |

### 4.1 本地协议自动化测试（实施后执行）

沿用工作台 Node 原生测试运行器、tsx 和现有模拟传输。所有用例使用合成目录、测试媒体和模拟 API 响应，先核对实际捕获的请求，再断言结果和 POST/GET 次数。按下面的现有测试文件补齐本次变更所需的协议覆盖。

| 测试文件 | 本次必须覆盖的新增场景及已有回归 |
| --- | --- |
| `call-scripts.test.ts` | Muse 图片的文生及单/多图编辑，n:1、自动省略 size、显式像素尺寸、实际 multipart 顺序；原生 PNG/JPEG/WebP Base64 的真实 MIME 识别与 URL 返回，现有其他 Images 脚本回归。通用视频独立/混合首尾帧（只有尾帧时无 first_frame）、续写对象、静音 true/false/缺省，旧 frames/普通参考字段不变 |
| `usegoodai-protocol.test.ts` | 两个模型的合成目录读取、脚本选择及刷新；显式尺寸设置原样进入现有协议；通用图片结果归一化及真实格式回归；用户覆盖的脚本与旧模型仍按各自选路 |
| `usegoodai-media.test.ts` | 同一规格组合的配额与新 flags。20 图含帧、21 图拒绝，5 普通视频/音频与 6 个拒绝，无普通视频且含续写合计 26 允许、有普通视频且含续写合计 31 允许，任一上限超出拒绝，普通视频门槛、纯音频/视觉素材要求、count_frames_as_images true/false；使用较小的合成字节上限验证两帧纳入 Base64 单图/合计校验，避免为测试分配大文件。续写源参与原上传批次、传输索引及续传，已有批次冲突和上传异常回归 |
| `video-reference-preferences.test.ts` | 请求准备到浏览器适配器真实捕获的 JSON，分辨率、整秒范围、比例、帧/普通素材/续写边界与静音准入。首次目录缺失、flags 缺省/false、同 ID 自定义脚本、失效角色、上传期间改变 Key 或成功刷新后目录/能力收窄时验证明确未提交、零 POST；同连接暂不可用/不完整刷新保留先前有效目录语义；使用小的合成 max_create_body_bytes 验证合法单图/合计但实际 JSON 超限时无标记、零 POST；旧用途偏好与传统脚本约束继续回归 |
| `usegoodai-video-download.test.ts` | 已受理视频任务按原 ID 查询/下载，网络失败、连接变化、既有脚本恢复及公开结果链接路径沿现有用例回归，确认查询路径不产生新创建请求 |

从仓库根目录执行定向协议回归。

```bash
pnpm --dir packages/workbench exec node --import tsx --test \
  tests/call-scripts.test.ts \
  tests/usegoodai-protocol.test.ts \
  tests/usegoodai-media.test.ts \
  tests/video-reference-preferences.test.ts \
  tests/usegoodai-video-download.test.ts
```

如需做完整工作台 Node 回归，沿项目约定显式跳过会构建临时插件的测试，核对日志中的实际执行项目及跳过项。

```bash
pnpm --dir packages/workbench exec node --import tsx --test \
  --test-skip-pattern="构建后的插件共享宿主" tests/*.test.ts
```

### 4.2 本地网页验收（实施后执行）

用 `pnpm dev:web` 启动原网页版开发服务，使用独立浏览器测试页及合成渠道配置，拦截主站协议请求并返回合成目录、上传结果、图片原件及视频任务状态。保留用户正在使用的浏览器页面。查看实际捕获的请求体和网络记录，确认以下交互与持久化表现。

- 图片生成与编辑（含真实有效的 PNG/WebP 测试原件及模拟 JPEG），自动/指定尺寸，结果声明与原件类型不一致时仍保存真实 MIME，下载和刷新后使用原件再编辑。
- 画布节点、参考栏、组展开及 @ 引用选择首尾帧/续写源，单独尾帧、混参、同一图片两槽、重排提示词、失效角色、兼容目录/不兼容目录切换及清除冲突。验证浅/深主题、键盘、焦点、菜单关闭和设置保存。
- 人物静音的默认/开启/关闭切换及刷新，目录不支持而已有 false 时仍能清除。保存之后再修改设置及 Agent 提示词、文本引用，验证历史重试用原角色、原静音、原有效提示词及原件快照，普通生成使用当前选择。复制、粘贴（目标+完整组、目标+组成员但不含组）、项目导出/导入后角色及 @ 对应正确。
- 模拟上传中断、已上传项恢复、切换账号、已受理任务刷新与查询、受理不确定，检查原批次及任务号复用，并确认恢复已受理任务时只有 GET 查询/下载。
- 内置 Agent 和外部 MCP 共用工具创建角色化流程，核对其 `autoRun` 请求与普通按钮一致；创作页、创作页 Agent 和既有插件旧调用回归。

主站准入已完成，本地模拟验收采用主站负责人验证过的组 8 实际目录。画布开发完成后刷新现有渠道核对真实目录及实际调用，真实生成测试依用户授权执行。

## 5. 实施记录

已按统一方案实现，使用现有模型接口、素材上传、保存和任务恢复。首次指定用途时将编辑器内已识别的旧参考标签转换成现有 `@[node:ID]` 标识，后续按实际提交的普通素材顺序显示编号、按角色显示首帧/尾帧/续写源。原有显示型引用在旧入口沿用，已使用稳定节点标识的提示词在恢复旧用途设置后继续沿用稳定标识。组内素材的复制引用按实际入边重映射，Agent 可更新当前草稿。完整目录明确撤销规格时同时撤销按需缓存，暂不可用或不完整时复用已有有效规格。

本地验收使用合成 Key、真实格式测试媒体及拦截请求，未执行真实付费生成。工作台 Node 回归在补入 Vite 原有的版本号变量后 372 项通过；跳过项目规定的临时插件构建用例。独立 Chromium 模拟验收覆盖八类场景，包含图片生成与十图编辑、角色混参、同号刷新续查及历史重试、Agent、组成员复制、同图双帧与引用编辑、纯音频，以及实际渠道设置中的目录撤销和暂不可用。主站真实生成仍待授权验收。
