# Canvas Lab

Canvas Lab 是一款本地优先的 AI 无限画布桌面应用。你可以在同一张画布上组织文案、图片和视频，把素材连接到生成任务，再将结果回写画布，继续编辑或用于下一步。工作区保存在本机，连接模型服务时使用你自己的 API 凭据。

项目当前处于 v0.1.0 开发阶段，可从源码启动。产品范围见 [项目设计](docs/PRD-个人AI无限画布.md)。

## 当前实现

- React Flow 无限画布、可追溯有向边、本地撤销/重做（最多 50 步）与 `⌘/Ctrl+Z`。
- 版本化本地项目仓储：项目、节点、连线、视口、项目私有素材和任务快照自动恢复，并以原子写入防止半写入。
- 文本、图片、视频、图生文、文生图、文生视频、图生视频和局部重绘任务节点；图片导入、结果预览与任务输出回写画布。
- 直接父节点的文字按连线顺序合成提示词；`{{Text N}}` 占位符可引用指定的上游文字。图生视频严格要求一张私有图片，文生视频拒绝媒体输入，不会静默丢弃连线。
- 任务审阅、不可变任务快照、按模型独立的并发队列与限流退避。异步 Provider 在拿到远端任务 ID 后只轮询原任务；重启后可恢复查询，不会因恢复重复创建付费任务。
- 设置页提供 56 个内置 Provider/模型预设、逐模型能力声明、连接测试与每模型并发上限。API Key 只由 Tauri 宿主写入应用配置目录的私有凭据库，不进入项目、任务记录或渲染进程。

## 已编译的能力

| 工作流 | 当前适配器范围 |
| --- | --- |
| 文案与图生文 | DeepSeek、OpenAI-compatible 视觉、Gemini、Anthropic、百炼 Qwen-VL、ToAPIs 视觉 |
| 文生图 | OpenAI、Gemini、Nano Banana、BFL FLUX、Recraft、xAI Grok、火山 Seedream、无音科技、ToAPIs |
| 局部重绘 | OpenAI-compatible Images 与 ToAPIs；必须提供一张项目私有原图和执行蒙版 |
| 文生视频 | Google Veo / Omni、BFL FLUX 3、火山 Seedance、百炼 Wan、MiniMax、Vidu、PixVerse、xAI、无音科技、ToAPIs，以及受限的通用异步视频协议 |
| 图生视频 | Google Veo / Omni、BFL FLUX 3、百炼 Wan、MiniMax Hailuo、Vidu、PixVerse、xAI、ToAPIs 与通用异步视频协议；每次只接受一张项目私有首帧 |

表中列出应用内已编译的适配器。实际可用模型取决于服务商、地区、账户和额度。模型预设见 [预设清单](src/providers/imageGeneration.ts)，执行契约见 [API 适配规范](docs/API-适配规范.md)。

## 当前边界

- 没有 SQLite 索引、`.aicanvas` 导入导出、文件夹、跨设备同步、视频延长/编辑、首尾帧、视频分割或可用的智能分割能力。
- Provider 的真实鉴权、额度、模型可见性、输出质量、下载策略和跨平台行为必须用用户自己的账户独立验收；连接测试不能替代生成验收。
- 远端提交前未取得任务 ID 的网络中断可能造成计费状态不确定，应用不会自动重新 POST；用户需核对服务商记录。
- 当前项目清单使用版本化 JSON 和原子写入；编译、单元测试或任务卡片完成都不能替代完整的真实账户端到端验收。

无音科技和 ToAPIs 的配置方法见 [第三方 API 接入](docs/第三方API接入.md)。模块边界和交付要求见 [开发规范](docs/开发规范.md)。

## 本地运行

准备 Git、Node.js 22.12 或更高版本，以及 Rust stable 和操作系统所需的 [Tauri 2 构建依赖](https://v2.tauri.app/start/prerequisites/)。

```bash
git clone https://github.com/Alibiner11/img-lb.git
cd img-lb
npm ci
npm run tauri dev
```

打开应用后，可先创建空白画布。使用模型生成时，在设置中添加服务商连接并测试配置。`npm run dev` 只启动浏览器预览。项目素材持久化、凭据库和模型执行需要 Tauri 桌面宿主。

构建前端页面可运行 `npm run build`，生成本机平台的桌面构建产物可运行 `npm run tauri build`。完整本地回归使用 `npm run check`。

## 仓库结构与协作

- `src/` 包含画布、项目库、任务审阅和设置界面，以及前端调用 Tauri 的接口。
- `src-tauri/` 包含桌面宿主、项目和凭据存储、任务队列与模型适配器。
- `tests/` 包含前端回归用例。`docs/` 包含产品设计与接口规范。

提交问题、参与开发及维护发布，请参阅 [协作与维护规范](CONTRIBUTING.md)。请通过 [安全政策](SECURITY.md) 私密报告漏洞。

## 许可证

项目原创代码和文档采用 [MIT 许可证](LICENSE)，允许商业使用、修改和再分发。分发时须保留版权与许可声明。第三方依赖及服务分别适用其许可证和使用条款。
