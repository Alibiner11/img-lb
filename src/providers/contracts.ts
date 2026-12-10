import type { Capability, ProviderProtocol } from '../domain'

export type ProtocolMeta = {
  id: ProviderProtocol
  label: string
  layer: 1 | 2 | 3
  capabilities: Capability[] | 'any'
  hint: string
}

/**
 * Protocol compatibility is intentionally narrower than the UI's provider list.
 * A connection is selectable only after an installed adapter reports the exact
 * operation capability. This prevents an OpenAI-shaped endpoint from being
 * presented as an arbitrary media or inpaint API.
 */
export const PROVIDER_PROTOCOLS: readonly ProtocolMeta[] = [
  { id: 'deepseek-chat', label: 'DeepSeek 文案与视觉', layer: 1, capabilities: ['text-to-text', 'image-to-text', 'ocr', 'prompt-extraction'], hint: 'DeepSeek 官方 Chat Completions；deepseek-flash 支持视觉理解，固定官方域名与模型白名单' },
  { id: 'openai-compatible-images', label: 'OpenAI 兼容 - 图片', layer: 1, capabilities: ['text-to-image', 'image-inpaint'], hint: '标准 images/generations 与 images/edits 请求' },
  { id: 'openai-compatible-vision', label: 'OpenAI 兼容 - 视觉', layer: 1, capabilities: ['image-to-text', 'ocr', 'prompt-extraction'], hint: '视觉聊天或 Responses 请求' },
  { id: 'openai-compatible-transcription', label: 'OpenAI 兼容 - 转写', layer: 1, capabilities: ['ocr'], hint: '仅为未来媒体转写预留' },
  { id: 'wuyin-async-images', label: '无音科技 / 速创 - 图片', layer: 1, capabilities: ['text-to-image'], hint: '文档 80：GPT-Image-2.5-flare，异步图片生成与 URL 参考图；首次生成时验证密钥及额度' },
  { id: 'wuyin-async-video', label: '无音科技 / 速创 - Wan 3.0 视频', layer: 1, capabilities: ['text-to-video'], hint: '文档 77：Wan 3.0 异步文生视频；图生视频仅接受公开 HTTPS URL，不上传画布私有图片' },
  { id: 'toapis-async-images', label: 'ToAPIs - 图片', layer: 1, capabilities: ['text-to-image', 'image-inpaint'], hint: '统一异步图片接口，支持上传本地参考图和异步蒙版重绘；国内使用 https://toapis.cn/v1' },
  { id: 'toapis-async-video', label: 'ToAPIs - 视频', layer: 1, capabilities: ['text-to-video', 'image-to-video'], hint: '统一异步视频接口；本地图片会先上传为 image_urls，国内使用 https://toapis.cn/v1' },
  { id: 'async-image-task', label: '异步图片任务', layer: 1, capabilities: ['text-to-image', 'image-inpaint'], hint: '提交任务后按 task ID 查询结果' },
  { id: 'async-video-task', label: '异步视频任务', layer: 1, capabilities: ['text-to-video', 'image-to-video'], hint: '提交任务、轮询、下载结果' },
  { id: 'gemini-video-generation', label: 'Google Veo', layer: 1, capabilities: ['text-to-video', 'image-to-video'], hint: 'Google Gemini API Veo 长任务生成与受保护下载' },
  { id: 'gemini-interactions-image', label: 'Google Nano Banana', layer: 1, capabilities: ['text-to-image'], hint: 'Google Gemini Interactions API 当前 Nano Banana 图片生成' },
  { id: 'gemini-omni-video', label: 'Google Omni Flash', layer: 1, capabilities: ['text-to-video', 'image-to-video'], hint: 'Google Gemini Interactions API 的 Omni Flash 视频与 Files URI 轮询下载' },
  { id: 'bfl-flux-images', label: 'Black Forest Labs FLUX', layer: 1, capabilities: ['text-to-image'], hint: 'BFL 官方异步图片任务与轮询 URL' },
  { id: 'bfl-flux3-video', label: 'Black Forest Labs FLUX 3', layer: 1, capabilities: ['text-to-video', 'image-to-video'], hint: 'BFL 官方 FLUX 3 异步视频任务、轮询 URL 与受限下载' },
  { id: 'volcengine-seedream-images', label: '火山方舟 Seedream', layer: 1, capabilities: ['text-to-image'], hint: 'Volcengine Ark 官方同步图片生成 API' },
  { id: 'volcengine-seedance-video', label: '火山方舟 Seedance', layer: 1, capabilities: ['text-to-video'], hint: 'Volcengine Ark 官方异步视频生成任务' },
  { id: 'alibaba-wan-video', label: '阿里云百炼通义万相', layer: 1, capabilities: ['text-to-video', 'image-to-video'], hint: 'Wan 官方异步视频任务与私有 Base64 首帧输入' },
  { id: 'minimax-h3-video', label: 'MiniMax H3', layer: 1, capabilities: ['text-to-video'], hint: 'MiniMax 官方 V2 H3 异步视频任务' },
  { id: 'minimax-hailuo-video', label: 'MiniMax Hailuo', layer: 1, capabilities: ['text-to-video', 'image-to-video'], hint: 'MiniMax 官方 V1 Hailuo 异步视频任务与私有 Base64 首帧输入' },
  { id: 'vidu-q3-video', label: 'Vidu Q3', layer: 1, capabilities: ['text-to-video', 'image-to-video'], hint: 'Vidu 官方异步视频任务与私有 Base64 首帧输入' },
  { id: 'pixverse-video', label: 'PixVerse V6', layer: 1, capabilities: ['text-to-video', 'image-to-video'], hint: 'PixVerse 官方异步视频任务与私有图片上传' },
  { id: 'xai-grok-video', label: 'xAI Grok Imagine', layer: 1, capabilities: ['text-to-video', 'image-to-video'], hint: 'xAI 官方 Grok Imagine 异步视频任务与私有 Base64 首帧输入' },
  { id: 'gemini-generate-content', label: 'Google Gemini', layer: 1, capabilities: ['text-to-image', 'image-to-text', 'ocr', 'prompt-extraction'], hint: '官方 generateContent 多模态请求' },
  { id: 'anthropic-messages', label: 'Anthropic Claude', layer: 1, capabilities: ['image-to-text', 'ocr', 'prompt-extraction'], hint: '官方 Messages 多模态请求' },
  { id: 'custom-mapping', label: '字段映射', layer: 2, capabilities: 'any', hint: 'JSON 模板和 JSONPath，不执行任意代码' },
  { id: 'custom-adapter', label: '开发者适配器', layer: 3, capabilities: 'any', hint: '仅安装并注册的编译适配器可用' },
]

export function protocolMeta(protocol: ProviderProtocol): ProtocolMeta {
  const value = PROVIDER_PROTOCOLS.find((item) => item.id === protocol)
  if (!value) throw new Error(`Unsupported provider protocol: ${protocol}`)
  return value
}
