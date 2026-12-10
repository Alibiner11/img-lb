import type { Capability, ProviderConnection, ProviderProtocol } from '../domain'

export const PROVIDER_PRESETS: { name: string; protocol: ProviderProtocol; baseUrl: string; model: string; capabilities: Capability[] }[] = [
  { name: 'DeepSeek Flash', protocol: 'deepseek-chat', baseUrl: 'https://api.deepseek.com', model: 'deepseek-flash', capabilities: ['text-to-text'] },
  { name: 'DeepSeek Flash 视觉理解', protocol: 'deepseek-chat', baseUrl: 'https://api.deepseek.com', model: 'deepseek-flash', capabilities: ['image-to-text', 'ocr', 'prompt-extraction'] },
  { name: 'DeepSeek V4 Pro', protocol: 'deepseek-chat', baseUrl: 'https://api.deepseek.com', model: 'deepseek-v4-pro', capabilities: ['text-to-text'] },
  { name: 'OpenAI 图像生成', protocol: 'openai-compatible-images', baseUrl: 'https://api.openai.com/v1', model: 'gpt-image-1', capabilities: ['text-to-image', 'image-inpaint'] },
  { name: 'OpenAI 视觉理解', protocol: 'openai-compatible-vision', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4.1-mini', capabilities: ['image-to-text'] },
  { name: 'Google Gemini 图片生成', protocol: 'gemini-generate-content', baseUrl: 'https://generativelanguage.googleapis.com/v1beta', model: 'gemini-2.5-flash-image', capabilities: ['text-to-image'] },
  { name: 'Google Nano Banana 2.1', protocol: 'gemini-interactions-image', baseUrl: 'https://generativelanguage.googleapis.com/v1beta', model: 'gemini-nano-banana-2.1', capabilities: ['text-to-image'] },
  { name: 'Google Nano Banana 2 Lite', protocol: 'gemini-interactions-image', baseUrl: 'https://generativelanguage.googleapis.com/v1beta', model: 'gemini-3.1-flash-lite-image', capabilities: ['text-to-image'] },
  { name: 'Google Nano Banana Pro', protocol: 'gemini-interactions-image', baseUrl: 'https://generativelanguage.googleapis.com/v1beta', model: 'gemini-3-pro-image', capabilities: ['text-to-image'] },
  { name: 'Google Gemini 视觉理解', protocol: 'gemini-generate-content', baseUrl: 'https://generativelanguage.googleapis.com/v1beta', model: 'gemini-2.5-flash', capabilities: ['image-to-text'] },
  { name: 'Google Veo 3.1', protocol: 'gemini-video-generation', baseUrl: 'https://generativelanguage.googleapis.com/v1beta', model: 'veo-3.1-generate-preview', capabilities: ['text-to-video', 'image-to-video'] },
  { name: 'Google Veo 3.1 Fast', protocol: 'gemini-video-generation', baseUrl: 'https://generativelanguage.googleapis.com/v1beta', model: 'veo-3.1-fast-generate-preview', capabilities: ['text-to-video', 'image-to-video'] },
  { name: 'Google Veo 3.1 Lite', protocol: 'gemini-video-generation', baseUrl: 'https://generativelanguage.googleapis.com/v1beta', model: 'veo-3.1-lite-generate-preview', capabilities: ['text-to-video', 'image-to-video'] },
  { name: 'Google Gemini Omni Flash 1.1', protocol: 'gemini-omni-video', baseUrl: 'https://generativelanguage.googleapis.com/v1beta', model: 'gemini-omni-1.1-flash', capabilities: ['text-to-video', 'image-to-video'] },
  { name: 'Black Forest Labs FLUX.2 Pro', protocol: 'bfl-flux-images', baseUrl: 'https://api.bfl.ai', model: 'flux-2-pro', capabilities: ['text-to-image'] },
  { name: 'Black Forest Labs FLUX Kontext Pro', protocol: 'bfl-flux-images', baseUrl: 'https://api.bfl.ai', model: 'flux-kontext-pro', capabilities: ['text-to-image'] },
  { name: 'Black Forest Labs FLUX Kontext Max', protocol: 'bfl-flux-images', baseUrl: 'https://api.bfl.ai', model: 'flux-kontext-max', capabilities: ['text-to-image'] },
  { name: 'Black Forest Labs FLUX 3 Video', protocol: 'bfl-flux3-video', baseUrl: 'https://api.bfl.ai', model: 'flux-3-video', capabilities: ['text-to-video', 'image-to-video'] },
  { name: 'Recraft V4.1', protocol: 'openai-compatible-images', baseUrl: 'https://external.api.recraft.ai/v1', model: 'recraftv4_1', capabilities: ['text-to-image'] },
  { name: 'Recraft V4.1 Vector', protocol: 'openai-compatible-images', baseUrl: 'https://external.api.recraft.ai/v1', model: 'recraftv4_1_vector', capabilities: ['text-to-image'] },
  { name: 'xAI Grok Imagine Image', protocol: 'openai-compatible-images', baseUrl: 'https://api.x.ai/v1', model: 'grok-imagine-image', capabilities: ['text-to-image'] },
  { name: 'xAI Grok Imagine Image 2.0', protocol: 'openai-compatible-images', baseUrl: 'https://api.x.ai/v1', model: 'grok-imagine-image-2.0', capabilities: ['text-to-image'] },
  { name: 'xAI Grok Imagine Image Quality', protocol: 'openai-compatible-images', baseUrl: 'https://api.x.ai/v1', model: 'grok-imagine-image-quality', capabilities: ['text-to-image'] },
  { name: '火山方舟 Doubao Seedream 5.0 Pro', protocol: 'volcengine-seedream-images', baseUrl: 'https://ark.cn-beijing.volces.com/api/v3', model: 'doubao-seedream-5-0-pro-260628', capabilities: ['text-to-image'] },
  { name: '火山方舟 Doubao Seedream 5.0 Flash', protocol: 'volcengine-seedream-images', baseUrl: 'https://ark.cn-beijing.volces.com/api/v3', model: 'doubao-seedream-5-0-flash-260915', capabilities: ['text-to-image'] },
  { name: '火山方舟 Doubao Seedance 2.5', protocol: 'volcengine-seedance-video', baseUrl: 'https://ark.cn-beijing.volces.com/api/v3', model: 'doubao-seedance-2-5-260628', capabilities: ['text-to-video'] },
  { name: '火山方舟 Doubao Seedance 2.0', protocol: 'volcengine-seedance-video', baseUrl: 'https://ark.cn-beijing.volces.com/api/v3', model: 'doubao-seedance-2-0-260128', capabilities: ['text-to-video'] },
  { name: '火山方舟 Doubao Seedance 2.0 Fast', protocol: 'volcengine-seedance-video', baseUrl: 'https://ark.cn-beijing.volces.com/api/v3', model: 'doubao-seedance-2-0-fast-260128', capabilities: ['text-to-video'] },
  { name: '火山方舟 Doubao Seedance 2.0 Mini', protocol: 'volcengine-seedance-video', baseUrl: 'https://ark.cn-beijing.volces.com/api/v3', model: 'doubao-seedance-2-0-mini-260615', capabilities: ['text-to-video'] },
  { name: '阿里云百炼 Wan 3.0 Video', protocol: 'alibaba-wan-video', baseUrl: 'https://dashscope.aliyuncs.com/api/v1', model: 'wan3.0-video', capabilities: ['text-to-video', 'image-to-video'] },
  { name: '阿里云百炼 Wan 2.6 文生视频', protocol: 'alibaba-wan-video', baseUrl: 'https://dashscope.aliyuncs.com/api/v1', model: 'wan2.6-t2v', capabilities: ['text-to-video'] },
  { name: '阿里云百炼 Wan 2.6 图生视频 Flash', protocol: 'alibaba-wan-video', baseUrl: 'https://dashscope.aliyuncs.com/api/v1', model: 'wan2.6-i2v-flash', capabilities: ['image-to-video'] },
  { name: 'MiniMax H3', protocol: 'minimax-h3-video', baseUrl: 'https://api.minimax.io', model: 'MiniMax-H3', capabilities: ['text-to-video'] },
  { name: 'MiniMax H3 Max', protocol: 'minimax-h3-video', baseUrl: 'https://api.minimax.io', model: 'MiniMax-H3-Max', capabilities: ['text-to-video'] },
  { name: 'MiniMax Hailuo 2.3', protocol: 'minimax-hailuo-video', baseUrl: 'https://api.minimax.io', model: 'MiniMax-Hailuo-2.3', capabilities: ['text-to-video', 'image-to-video'] },
  { name: 'MiniMax Hailuo 2.3 Fast', protocol: 'minimax-hailuo-video', baseUrl: 'https://api.minimax.io', model: 'MiniMax-Hailuo-2.3-Fast', capabilities: ['image-to-video'] },
  { name: 'Vidu Q3 Pro', protocol: 'vidu-q3-video', baseUrl: 'https://api.vidu.com', model: 'viduq3-pro', capabilities: ['text-to-video', 'image-to-video'] },
  { name: 'Vidu Q3 Turbo', protocol: 'vidu-q3-video', baseUrl: 'https://api.vidu.com', model: 'viduq3-turbo', capabilities: ['text-to-video', 'image-to-video'] },
  { name: 'Vidu Q3 Pro Fast', protocol: 'vidu-q3-video', baseUrl: 'https://api.vidu.com', model: 'viduq3-pro-fast', capabilities: ['text-to-video', 'image-to-video'] },
  { name: 'PixVerse V6', protocol: 'pixverse-video', baseUrl: 'https://app-api.pixverse.ai', model: 'v6', capabilities: ['text-to-video', 'image-to-video'] },
  { name: 'xAI Grok Imagine Video', protocol: 'xai-grok-video', baseUrl: 'https://api.x.ai', model: 'grok-imagine-video', capabilities: ['text-to-video', 'image-to-video'] },
  { name: 'xAI Grok Imagine Video 1.5', protocol: 'xai-grok-video', baseUrl: 'https://api.x.ai', model: 'grok-imagine-video-1.5', capabilities: ['text-to-video', 'image-to-video'] },
  { name: 'xAI Grok Imagine Video 1.5 Lite', protocol: 'xai-grok-video', baseUrl: 'https://api.x.ai', model: 'grok-imagine-video-1.5-lite', capabilities: ['text-to-video', 'image-to-video'] },
  { name: 'Anthropic Claude 视觉理解', protocol: 'anthropic-messages', baseUrl: 'https://api.anthropic.com/v1', model: 'claude-sonnet-4-5', capabilities: ['image-to-text'] },
  { name: '阿里云百炼千问视觉', protocol: 'openai-compatible-vision', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', model: 'qwen3-vl-plus', capabilities: ['image-to-text'] },
  { name: '无音科技 GPT-Image-2.5-flare', protocol: 'wuyin-async-images', baseUrl: 'https://api.wuyinkeji.com', model: 'gpt-image-2.5-flare', capabilities: ['text-to-image'] },
  { name: '无音科技 GPT-Image-2.5', protocol: 'wuyin-async-images', baseUrl: 'https://api.wuyinkeji.com', model: 'gpt-image-2.5', capabilities: ['text-to-image'] },
  { name: '无音科技 GPT-Image-2.5-sunburst', protocol: 'wuyin-async-images', baseUrl: 'https://api.wuyinkeji.com', model: 'gpt-image-2.5-sunburst', capabilities: ['text-to-image'] },
  { name: '无音科技 Wan 3.0', protocol: 'wuyin-async-video', baseUrl: 'https://api.wuyinkeji.com', model: 'wan-3.0', capabilities: ['text-to-video'] },
  { name: 'ToAPIs 图片', protocol: 'toapis-async-images', baseUrl: 'https://toapis.cn/v1', model: 'gpt-image-2', capabilities: ['text-to-image'] },
  { name: 'ToAPIs GPT-Image-2 官方', protocol: 'toapis-async-images', baseUrl: 'https://toapis.cn/v1', model: 'gpt-image-2-official', capabilities: ['text-to-image', 'image-inpaint'] },
  { name: 'ToAPIs Sora2 VVIP', protocol: 'toapis-async-video', baseUrl: 'https://toapis.cn/v1', model: 'sora-2-vvip', capabilities: ['text-to-video', 'image-to-video'] },
  { name: 'ToAPIs Veo3.1 Fast Official', protocol: 'toapis-async-video', baseUrl: 'https://toapis.cn/v1', model: 'Veo3.1-fast-official', capabilities: ['text-to-video', 'image-to-video'] },
  { name: 'ToAPIs Veo3.1 Quality Official', protocol: 'toapis-async-video', baseUrl: 'https://toapis.cn/v1', model: 'Veo3.1-quality-official', capabilities: ['text-to-video', 'image-to-video'] },
  { name: 'ToAPIs Veo3.1 Lite Official', protocol: 'toapis-async-video', baseUrl: 'https://toapis.cn/v1', model: 'Veo3.1-lite-official', capabilities: ['text-to-video', 'image-to-video'] },
  { name: 'ToAPIs Seedance 2', protocol: 'toapis-async-video', baseUrl: 'https://toapis.cn/v1', model: 'seedance-2', capabilities: ['text-to-video', 'image-to-video'] },
  { name: 'ToAPIs Seedance 2 Fast', protocol: 'toapis-async-video', baseUrl: 'https://toapis.cn/v1', model: 'seedance-2-fast', capabilities: ['text-to-video', 'image-to-video'] },
  { name: 'ToAPIs Seedance 2 Mini', protocol: 'toapis-async-video', baseUrl: 'https://toapis.cn/v1', model: 'seedance-2-mini', capabilities: ['text-to-video', 'image-to-video'] },
  { name: 'ToAPIs 视觉', protocol: 'openai-compatible-vision', baseUrl: 'https://toapis.cn/v1', model: 'gpt-5.6-terra', capabilities: ['image-to-text'] },
]

/** Mirrors native executable capabilities, not every future protocol in settings. */
export function supportsExecution(protocol: ProviderProtocol, capability: Capability): boolean {
  if (protocol === 'deepseek-chat') return capability === 'text-to-text' || ['image-to-text', 'ocr', 'prompt-extraction'].includes(capability)
  if (protocol === 'async-video-task' || protocol === 'toapis-async-video' || protocol === 'gemini-video-generation' || protocol === 'gemini-omni-video') return capability === 'text-to-video' || capability === 'image-to-video'
  if (protocol === 'gemini-interactions-image') return capability === 'text-to-image'
  if (protocol === 'bfl-flux-images') return capability === 'text-to-image'
  if (protocol === 'bfl-flux3-video') return capability === 'text-to-video' || capability === 'image-to-video'
  if (protocol === 'volcengine-seedream-images') return capability === 'text-to-image'
  if (protocol === 'volcengine-seedance-video') return capability === 'text-to-video'
  if (protocol === 'alibaba-wan-video') return capability === 'text-to-video' || capability === 'image-to-video'
  if (protocol === 'minimax-h3-video') return capability === 'text-to-video'
  if (protocol === 'minimax-hailuo-video') return capability === 'text-to-video' || capability === 'image-to-video'
  if (protocol === 'vidu-q3-video') return capability === 'text-to-video' || capability === 'image-to-video'
  if (protocol === 'pixverse-video') return capability === 'text-to-video' || capability === 'image-to-video'
  if (protocol === 'xai-grok-video') return capability === 'text-to-video' || capability === 'image-to-video'
  if (protocol === 'wuyin-async-video') return capability === 'text-to-video'
  if (protocol === 'wuyin-async-images') return capability === 'text-to-image'
  if (protocol === 'toapis-async-images') return capability === 'text-to-image' || capability === 'image-inpaint'
  if (protocol === 'gemini-generate-content') return capability === 'text-to-image' || ['image-to-text', 'ocr', 'prompt-extraction'].includes(capability)
  if (protocol === 'anthropic-messages') return ['image-to-text', 'ocr', 'prompt-extraction'].includes(capability)
  if (protocol === 'openai-compatible-images') return capability === 'text-to-image' || capability === 'image-inpaint'
  return protocol === 'openai-compatible-vision' && ['image-to-text', 'ocr', 'prompt-extraction'].includes(capability)
}

export function usesAsyncImages(protocol?: ProviderProtocol): boolean {
  return protocol === 'wuyin-async-images' || protocol === 'toapis-async-images'
}

/** Exact controls accepted by each implemented text-to-image adapter. */
export function imageGenerationReviewFields(protocol?: ProviderProtocol, modelId?: string): Array<'size' | 'resolution' | 'quality' | 'background' | 'maskUrl' | 'referenceUrls'> {
  if (protocol === 'wuyin-async-images') {
    if (modelId === 'gpt-image-2.5') return ['size', 'referenceUrls']
    return ['size', 'quality', 'background', 'maskUrl', 'referenceUrls']
  }
  if (protocol === 'toapis-async-images') return ['size', 'resolution', 'quality', 'background', 'referenceUrls']
  if (protocol === 'openai-compatible-images') return ['size', 'quality', 'background']
  return []
}

/** Synchronous image endpoints cannot reliably resume an interrupted request. */
export function hasSynchronousImageBillingRisk(protocol?: ProviderProtocol): boolean {
  return protocol === 'openai-compatible-images'
}

/** Omni returns a Files URI only after the initial paid Interactions request. */
export function hasSynchronousVideoBillingRisk(protocol?: ProviderProtocol): boolean {
  return protocol === 'gemini-omni-video'
}

export function canSubmitUnprobed(connection: ProviderConnection): boolean {
  // Many providers offer no harmless verification endpoint. A configured,
  // enabled model can therefore submit its first task; adapter/capability
  // checks still happen before the request is sent.
  return Boolean(connection.credentialRef)
}

export function imageInputProblem(protocol: ProviderProtocol, localImageCount: number, referenceUrlCount: number): string | undefined {
  if (localImageCount + referenceUrlCount > 6) return '每个任务最多使用 6 张参考图。'
  if (localImageCount && protocol === 'wuyin-async-images') return '无音科技暂不支持上传本地参考图，请移除图片连线并填写公开 HTTPS 图片地址。'
  if ((localImageCount || referenceUrlCount) && !usesAsyncImages(protocol)) return '该图片适配器当前只支持文本提示词。'
  return undefined
}
