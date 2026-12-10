# 无音科技与 ToAPIs 接入

本文记录无音科技和 ToAPIs 的专用协议。完整 Provider 预设见 [预设清单](../src/providers/imageGeneration.ts)。真实生成能力需用实际账户验证。

## 兼容性结论

仅修改 OpenAI 或 Gemini 的 Base URL 不能使用无音科技、ToAPIs 的异步媒体接口。本项目为它们保留独立的宿主适配器、设置预设、任务审阅、参数冻结、异步查询、项目私有作品保存和恢复查询路径。

| 服务 | 协议选择 | 当前可执行范围 | Base URL | 模型 ID |
| --- | --- | --- | --- | --- |
| 无音科技 / 速创 | 无音科技 / 速创 - 图片 | 文档 80 的文本生图、公开 URL 参考图 | `https://api.wuyinkeji.com` | `gpt-image-2.5-flare` |
| 无音科技 / 速创 | 无音科技 / 速创 - Wan 3.0 视频 | 异步文生视频；不上传画布私有首帧 | `https://api.wuyinkeji.com` | `wan-3.0` |
| ToAPIs | ToAPIs - 图片 | 统一异步生图；公开 URL 或本地图片参考 | `https://toapis.cn/v1`（国内）或 `https://toapis.com/v1` | 预设 `gpt-image-2`，可填写同协议的其他图片模型 ID |
| ToAPIs | ToAPIs - 视频 | 异步文生视频与单图生视频；宿主先上传项目私有首帧 | `https://toapis.cn/v1`（国内）或 `https://toapis.com/v1` | `sora-2-vvip`、`veo3.1-fast`、`veo3.1-quality`、`veo3.1-lite` |
| ToAPIs | OpenAI 兼容 - 视觉 | 现有图片描述、OCR、创作提示词分析 | `https://toapis.cn/v1` | 预设 `gpt-5.6-terra`，以账户可用模型为准 |

ToAPIs 其他图片模型只复用统一提交/查询协议；不同模型的参数、参考图数量、透明背景支持仍以其文档和账户权限为准。本次没有宣称接通全部模型的专有参数。

ToAPIs 图片预设中的 `gpt-image-2-official` 声明 `image-inpaint`，因此可接收项目私有原图与执行蒙版；是否接受具体可选参数仍由远端账户和模型决定。无音科技只开放文生视频，且其图生视频公开 URL 约束不能由本项目把私有首帧静默上传到第三方图床绕过。分割、视频延长、视频编辑、首尾帧和音频编辑仍不在可提交范围。设置或任务中的能力声明不能绕过宿主适配器检查。

## 使用步骤

1. 在桌面应用打开「设置 → 模型与 API → 添加连接」，选择服务商预设，填写自己的 API Key。密钥保存在 Canvas Lab 的本机私有凭据库，不会访问系统钥匙串。
2. ToAPIs 点击「测试连接」，成功后可创建任务。无音科技的「检查配置」只验证本地字段与凭证可读取，首次点击执行生成时才验证真实密钥与额度。
3. 在画布创建文生图、文生视频或图生视频草稿，进入任务队列的「审阅输入」，选择本次使用的服务商与模型。ToAPIs 图生视频必须且只能连接一张项目私有图片；无音科技只接受文生视频。
4. 按需要填写尺寸、分辨率、质量、透明背景和参考图地址；留空采用适配器或模型默认值。每次生成一张图片。
5. 点击「冻结为待提交」保存请求。检查冻结记录后，点击对应的执行按钮发起实际生成，此时按服务商规则计费。
6. 正常情况下自动查询并把图片或视频作品加入画布。断网、关闭项目或退出应用后，可重新打开项目并点击「继续查询原任务」；已保存作品但未加入画布的任务可点击取回。

文生图当前使用一个提示词节点；多个文本输入需先合并。图生文当前使用一张图片，额外输入会在审阅和宿主检查时阻止提交，避免被忽略。冻结前会先完成画布保存，并保留提示词的原始空白和换行。

### 参考图

- ToAPIs：将项目内图片连线到图片任务，执行时由宿主上传至该连接的 `/v1/uploads/images`，使用返回 URL 填充 `reference_images`。每张最大 10 MB，本应用总共允许 6 张（含手填 URL），模型更低的限制仍然生效。
- 无音科技：文档只给出公开 URL 输入，未给出本地图片上传接口。当前需填写公开 HTTPS 图片地址；本地图片连线会在冻结前阻止提交，不会暗中上传至其他图床。最多 6 张是本应用限制。
- 本应用只接受 HTTPS 参考地址。图片 URL 本身必须可被服务商访问；需要浏览器登录的图片链接不能使用。

### 参数差异

无音科技文档 80 的 `aspectRatio` 是像素尺寸，例如 `1024x1024`、`1280x720`、`2048x2048`，不是 `16:9`。质量默认 `medium`，支持 `low/medium/high`；参考图按英文逗号拼接为 `urls`。模型 ID 用于选择固定的 `image_gpt_2.5_flare` 路径，不发送 `model` 字段。

ToAPIs 的 `gpt-image-2` 使用 `size` 比例（例如 `16:9`）、`resolution`（例如 `2k`），其他模型可能需要不同格式；空参数不发送。参考图使用 `reference_images` 数组，固定 `n: 1` 与 `response_format: url`。

## 宿主实现

- 无音科技：`Authorization: <key>`；POST `/api/async/image_gpt_2.5_flare`，从 `data.id` 取任务 ID；GET `/api/async/detail?id=...`，解析 `data.status` 的 0/1/2/3 状态。密钥不拼进 URL。
- ToAPIs：Bearer 鉴权；POST `/v1/images/generations`；GET `/v1/images/generations/{id}`；解析 `queued/in_progress/completed/failed`，优先读取 `result.data[0].url`，兼容文档示例中的顶层 `url`。
- ToAPIs 图片连接探测使用 `/v1/models?type=all`。默认 `/models` 只返回文本模型，会误判图片模型缺失。
- 已保存的异步 ID、下次查询时间和输出素材引用属于宿主数据。后续执行只查询同一个远端任务；参数、模型、协议及地址在冻结时记录，地址/协议变化会阻止误向新端点查询。
- 查询间隔至少 6 秒并加少量抖动；429/503 响应中数字形式的 `Retry-After` 优先使用，缺失时等待 30 秒。过长等待交回用户稍后继续查询。每轮前端最多自动查询 120 次。
- 生成 POST 不自动重试。网络中断且没有取得任务 ID 时，界面要求核对服务商记录，避免重复计费。远端明确失败保留失败状态；查询或下载错误保留远端 ID。
- 下载不携带 API Key，校验 HTTPS、公共目标地址、最多 3 次重定向、30 MB 限制和 JPEG/PNG/WebP/GIF 文件签名，拒绝 HTML/JSON 假图片。输出使用任务 ID 保存为项目私有素材；同一输出取回使用固定画布节点 ID。
- 任务 schema 仍为版本 1，新增字段均可缺省，兼容既有图片请求与旧的 camelCase 请求标签。既有任务若没有输出记录，不能凭空恢复其结果。
- 同一画布任务节点只允许一个未取消的任务记录，撤销画布操作或重复点击不能绕过宿主防重；再次生成需要新建任务节点。恢复以最新创建的任务为准，旧的取消记录或迟到响应不会覆盖新任务。
- 已有远端任务可在模型目录发生变化后继续查询，但仍需要启用原连接、配置凭证并保持原地址和协议。图生文同样校验冻结地址，分析文本持久保存，可在重新打开项目后取回。
- 图片落盘后若完成状态写入被中断，可从本地素材恢复，无需重新生成或重新下载；「待核对」任务的「检查本地结果」只检查已有输出，不会重新提交。重复取回保留已有结果节点的位置、标题及文本修订。
- 切换项目前等待画布保存，连续切换只接纳最后选择的项目；迟到的生成结果不会写入其他项目。

## 文档不完整的部分与真实验收

无音科技的结果详情页只说明状态和错误字段，没有展示成功结果中的图片字段。适配器对 `data.result` 字符串、数组及 URL 对象等有限常见形态做兼容解析，属于待真实响应确认的兼容假设；不会递归扫描响应中的任意 URL。未匹配时保留任务 ID 并提示确认格式。

无音科技也没有在所给文档中提供无费用鉴权或模型列表接口。因此「检查配置」不会生成测试图片，也不会伪造远端验证时间。ToAPIs 的模型列表验证只证明令牌和模型可见性，不证明具体图片质量、余额或全部参数可用。

本轮没有使用真实 API Key 或发起计费生成。真实账户仍需各完成一次生成；重点核对无音科技成功结果字段、CDN 下载、ToAPIs 参考图上传和应用重启后取回结果。测试不覆盖所有模型、Windows 私有凭据库的文件权限或服务商生产故障。

## 回归验证

```bash
npm run test:providers
npm run build
cargo test --manifest-path src-tauri/Cargo.toml --lib
cargo clippy --manifest-path src-tauri/Cargo.toml --lib -- -D warnings
```

设置页已手动验证两个预设。通过 `npm run dev` 打开 `/tests/provider-preview.html` 可使用离线界面测试页，验证服务商切换、参数填写、冻结内容和「继续查询原任务」入口；该测试页不会访问生成服务，未包含在生产构建入口中。

`/tests/workspace-preview.html` 使用真实项目状态 Hook 和内存 IPC 模拟，覆盖立即保存、切换前保存、连续切换慢响应、跨项目结果隔离、重复取回保留编辑，以及本机错误信息传递。点击「运行回归测试」可看到逐项结果，不使用真实项目或 API Key。

为本地参考图上传启用了现有 `reqwest` 的 `multipart` 功能，锁文件新增 `mime_guess` 和 `unicase` 两个依赖；没有升级现有网络库版本。

## 官方文档

- [无音科技文档 80](https://api.wuyinkeji.com/doc/80)
- [无音科技结果详情](https://api.wuyinkeji.com/doc/47)
- [ToAPIs 快速开始](https://docs.toapis.com/docs/cn/quickstart)
- [ToAPIs GPT-Image-2](https://docs.toapis.com/docs/cn/api-reference/images/gpt-image-2/generation)
- [ToAPIs 图片任务状态](https://docs.toapis.com/docs/cn/api-reference/tasks/image-status)
- [ToAPIs 图片上传](https://docs.toapis.com/docs/cn/api-reference/uploads/images)
- [ToAPIs 模型目录](https://docs.toapis.com/docs/cn/api-reference/chat/list-models)
- [ToAPIs 异步限流](https://docs.toapis.com/docs/cn/api-reference/rate-limits/async-tasks)
