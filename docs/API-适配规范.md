# Canvas Lab Provider 接入规范

本规范采用 GuGa-pet 已验证的多能力配置模式，并收窄到图片、视频、视觉理解和局部重绘工作流。

## 设计原则

1. 一份连接可以声明多个模型配置，每个模型的能力必须显式列出。
2. 画布连线不等于会被外发。创建任务时才冻结连接、模型、输入资产、蒙版和参数快照。
3. 凭证只可在桌面宿主读取。渲染进程、项目 JSON、任务快照、诊断包和错误消息只接收 `credentialRef` 或 `hasCredential`。
4. 缺少已验证能力、凭证或运行时适配器必须明确报错，不回退到模拟结果。

## 三层接入

| 层级 | 适用范围 | 示例 |
| --- | --- | --- |
| 预设协议 | 协议与任务模型已知 | OpenAI 兼容图片、视觉理解、异步图片或视频任务、Gemini、Anthropic |
| JSON 字段映射 | 异构但 JSON 请求和响应稳定 | 请求模板使用 `${input.*}`，响应只允许受限 JSONPath |
| 编译适配器 | 流式、二进制、签名、多阶段鉴权或专有协议 | 由应用发布的 Rust/TypeScript Adapter 注册，不执行用户脚本 |

`custom-mapping` 不提供任意 JavaScript 执行。它只可声明 HTTPS 或本机 HTTP 端点、`POST`/`PUT`、固定鉴权形式、JSON 模板、受限 JSONPath 和有上限的轮询策略。

## 支持的画布能力

- `text-to-image`
- `text-to-video`
- `image-to-video`
- `image-to-text`、`ocr`、`prompt-extraction`
- `image-inpaint`
- `segmentation`

服务商名称或模型名称不是能力证明。只有 Adapter 的验证结果与模型配置中的 capability 声明共同决定界面是否启用操作。

## 能力声明与任务契约

- 每个模型配置必须显式勾选经验证的 capability；设置页不再把视觉理解等能力写死为默认行为。
- 创建草稿时，画布保存所需 capability、输入节点 ID、模式/语言、蒙版笔触及有向角色边；这些数据进入项目清单，但不代表已经发起远端请求。
- 任务队列在每次展示时都按当前连接目录重新预检，而不信任创建草稿时的旧状态：未声明 capability 或找不到已启用模型时显示“待配置”；找到模型但未安装对应 Adapter 时显示“待适配”；只有已验证 Adapter 的草稿才可推进到“提交审阅”。
- 任何 Adapter 扩展 capability 或参数 schema，须保持对既有项目任务快照的读取兼容；弃用字段需经过版本迁移后才可删除。

## 主机边界

```text
React renderer
  └─ sanitized ConnectionView (无 API Key)
       └─ allow-listed Tauri command
            └─ CredentialStore + ProviderRegistry
                 └─ ProviderAdapter / download result to project assets
```

当前 Tauri 宿主由应用自身管理实际密钥，不会读取或写入 macOS Keychain、Windows Credential Manager。连接元数据仍不含密钥；密钥只写入应用配置目录中的私有 `provider-secrets.json`，在 macOS/Unix 上目录权限为 `0700`、文件权限为 `0600`。生成和轮询先复用当前宿主进程的私有内存缓存，重启后从该私有凭据库读取，不会触发系统钥匙串弹窗。凭据绝不经 IPC、项目文件、导出包或诊断包暴露；删除连接会清除对应凭据。该方案不提供 Keychain 的硬件/系统账户加密保护，用户选择它是为了免除系统授权弹窗；如需该层保护，应改回系统凭据库策略。

项目图片素材使用另一条受限的宿主通道：仅接受用户在界面中选择的 JPEG、PNG、WebP 或 GIF（单文件上限 30 MB），复制到该项目私有资产目录；项目 JSON 只保留 `assetId` 与 `mediaType`，打开项目时按引用加载预览。浏览器预览不会伪装为本地资产持久化。

### 连接测试的当前边界

- 用户在设置页主动点击“测试连接”时，`openai-compatible-*` 连接由宿主以 Bearer 鉴权请求 `GET {Base URL}/models`；`gemini-generate-content` 则以官方 `x-goog-api-key` 请求同一路径。默认超时 15 秒，最长 30 秒。Gemini 的 Base URL 应包含服务商文档指定的版本前缀（例如 `/v1beta`）。Anthropic Messages 没有文档化的免费模型目录探测，只检查本机凭证与配置，首次用户主动执行的任务才验证账户权限。
- 响应必须是 2 MB 以内的合法 JSON，且包含对应协议的模型目录（OpenAI `data[].id`，Gemini `models[].name`）。所有已启用模型必须精确匹配；Gemini 还须声明 `supportedGenerationMethods` 包含 `generateContent`。目录分页未包含所选模型时验证失败，不猜测为可用。HTTP 200 登录页、缺失模型、重定向均不视为成功。
- 测试开始即清除旧的验证标记，成功才由宿主写回；渲染层保存连接时不能自行指定验证时间或凭证引用。连接目录更新和验证互斥，防止后台测试为已经修改的凭证写回旧结果。
- 探测结果只返回已脱敏的可行动状态（凭证被拒绝、限流、超时、端点不兼容或网络不可达），不会把 API Key、请求头、完整响应或本机路径返回给渲染层。
- 该操作只证明基础鉴权与端点可达，**不**表示该服务一定支持某项图片、视频、视觉或蒙版能力；功能启用仍由模型 capability 声明和对应 Adapter 的校验共同决定。
- 已编译协议会按其自身契约测试或提交；没有编译 Adapter 的 `custom-mapping` / `custom-adapter` 连接仍只能保存配置，不会猜测端点或发送网络请求。

### 早期第三方异步图片扩展（2026-09-12）

- 新增 `wuyin-async-images` 与 `toapis-async-images` 编译适配器，能力限定为 `text-to-image`，支持参考图生成。具体参数、端点及边界见 [第三方 API 接入](第三方API接入.md)。
- ToAPIs 以 Bearer 鉴权探测 `/v1/models?type=all` 并匹配精确模型 ID。无音科技不提供文档化的免费鉴权探测；该协议允许已保存凭证的连接在用户执行生成时验证，设置页仅显示「检查配置」，不写入虚假的 `lastVerifiedAt`。
- `TaskRequest.image-generation` 新增可选 `options`；任务快照新增宿主拥有的 `executionTarget`、`nextPollAt`、`output`，均兼容旧记录。`remoteTaskId` 必须在收到提交响应后、下一次请求前持久化。
- 任务审阅可显式选择服务商与模型；原任务查询不得回到 POST 提交。远端终态失败与可恢复的查询/下载错误分别处理；下载后的作品保存到私有资产目录。

### 已实现执行路径与验收边界

- OpenAI 兼容图生文调用 `/chat/completions`；Gemini 图片生成及图生文调用 `/models/{模型 ID}:generateContent` 并使用 `x-goog-api-key`；Anthropic 图生文调用 `/messages` 并附带 `x-api-key` 与固定的 `anthropic-version`。Gemini 图片生成使用独立的 180 秒请求超时，连接探测超时不会截断长时生图请求。
- 网络操作通过后台线程执行；宿主在读取任务状态前取得项目/任务互斥标记，避免双击重复外发和执行/取消竞态。该互斥仅覆盖同一宿主进程，不代表跨进程锁或完整 Provider 并发调度已经实现。
- `TaskRequest.kind` 统一为 `text-generation`、`vision-analysis`、`image-generation`、`image-inpaint`、`video-generation`，读取时兼容早期 camelCase 快照。
- 响应采用有大小上限的读取，禁止自动重定向；错误不回显响应正文。图片和视频成功结果先做 URL、字节和 MIME/文件签名校验，再写入项目私有素材目录；项目 JSON 仅保存资产 ID。
- 本地 HTTP 与 Rust 单元测试覆盖模型目录、错误模型、登录页、鉴权失败、限流、轮询、下载和重定向等边界。真实令牌、精确模型 ID、计费调用、重启恢复与跨平台运行仍需独立端到端验收。

### 当前编译适配器（2026-10-13）

| 工作流 | 协议 / 适配器 | 关键执行边界 |
| --- | --- | --- |
| 文案与视觉理解 | `deepseek-chat`、`openai-compatible-vision`、`gemini-generate-content`、`anthropic-messages` | 文案或单张项目私有图片进入显式审阅；OCR、提示词提取只在模型 Profile 声明时可选。 |
| 图片生成与重绘 | `openai-compatible-images`、`gemini-interactions-image`、`bfl-flux-images`、`volcengine-seedream-images`、`wuyin-async-images`、`toapis-async-images` | 同步请求不自动重试；异步请求持久化远端任务 ID 或受限轮询 URL。局部重绘只向声明 `image-inpaint` 的协议提交原图和透明蒙版。 |
| 视频生成 | `gemini-video-generation`、`gemini-omni-video`、`bfl-flux3-video`、`volcengine-seedance-video`、`alibaba-wan-video`、`minimax-*-video`、`vidu-q3-video`、`pixverse-video`、`xai-grok-video`、`wuyin-async-video`、`toapis-async-video`、`async-video-task` | 提交成功后冻结远端 ID；后续只查询原任务。各适配器分别校验其已文档化的时长、比例、清晰度、音频和首帧规则。 |

任务状态为 `queued`、`uploading`、`running`、`completed`、`failed`、`cancelled` 或 `reauthorize`。模型并发以冻结任务的连接/模型为粒度管理；`429` 会为该模型通道写入可恢复的退避期限。任何“恢复”仅可使用原连接、原协议、原地址及已持久化的远端 ID/轮询 URL，不能变更配置后向新端点发送查询。

前端预设清单在 `src/providers/imageGeneration.ts`，宿主侧允许的能力由 `src-tauri/src/adapter_registry.rs` 判定。验证服务商时，以实际模型 ID、接口协议及账户调用结果为准，并区分官方端点和聚合平台路由。
