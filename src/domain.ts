export type Capability =
  | 'text-to-text'
  | 'text-to-image'
  | 'text-to-video'
  | 'image-to-video'
  | 'image-to-text'
  | 'ocr'
  | 'prompt-extraction'
  | 'image-inpaint'
  | 'segmentation'

/**
 * Mirrors the three-layer provider strategy used by the local GuGa-pet host:
 * first use a protocol contract, then declarative mappings, and finally a
 * compiled adapter. A renderer may never execute provider supplied code.
 */
export type ProviderProtocol =
  | 'openai-compatible-images'
  | 'openai-compatible-vision'
  | 'openai-compatible-transcription'
  | 'async-image-task'
  | 'wuyin-async-images'
  | 'wuyin-async-video'
  | 'toapis-async-images'
  | 'toapis-async-video'
  | 'async-video-task'
  | 'gemini-video-generation'
  | 'gemini-interactions-image'
  | 'gemini-omni-video'
  | 'bfl-flux-images'
  | 'bfl-flux3-video'
  | 'volcengine-seedream-images'
  | 'volcengine-seedance-video'
  | 'alibaba-wan-video'
  | 'minimax-h3-video'
  | 'minimax-hailuo-video'
  | 'vidu-q3-video'
  | 'pixverse-video'
  | 'xai-grok-video'
  | 'deepseek-chat'
  | 'gemini-generate-content'
  | 'anthropic-messages'
  | 'custom-mapping'
  | 'custom-adapter'

export type TaskStatus = 'queued' | 'uploading' | 'running' | 'completed' | 'failed' | 'cancelled' | 'reauthorize'

export interface ModelProfile {
  id: string
  displayName: string
  capabilities: Capability[]
  enabled: boolean
  parameterSchema: Record<string, unknown>
  limits: Record<string, unknown>
  /** Per-model media submission limit. Missing values retain the legacy connection-wide limit. */
  maxConcurrentTasks?: number
}

/** Stored in the project database. credentialRef deliberately never contains a secret. */
export interface ProviderConnection {
  id: string
  displayName: string
  protocol: ProviderProtocol
  baseUrl: string
  modelProfiles: ModelProfile[]
  credentialRef?: string
  enabled: boolean
  mapping?: CustomMappingSpec
  adapterId?: string
  timeoutMs?: number
  maxConcurrentTasks?: number
  /** Set only by the host after a successful, credential-backed connection test. */
  lastVerifiedAt?: string
}

export type TaskSnapshotInput =
  | { nodeId: string; kind: 'text'; text: string; assetId?: never; mediaType?: never }
  | { nodeId: string; kind: 'image'; text?: never; assetId: string; mediaType: 'image/jpeg' | 'image/png' | 'image/webp' | 'image/gif' }
  | { nodeId: string; kind: 'video'; text?: never; assetId: string; mediaType: 'video/mp4' | 'video/quicktime' }

export type ImageGenerationOptions = {
  size?: string
  resolution?: string
  quality?: string
  background?: string
  /** Public HTTPS mask URL for adapters whose official image-edit endpoint accepts one. */
  maskUrl?: string
  referenceUrls?: string[]
}

/**
 * Provider-neutral controls captured with a video task.  A model may reject
 * any field it has not declared in its own capability profile; the host never
 * silently substitutes a duration, camera move, or audio setting.
 */
export type VideoGenerationOptions = {
  aspectRatio?: string
  resolution?: string
  durationSeconds?: number
  cameraMotion?: string
  generateAudio?: boolean
}

export type TaskRequestSnapshot = {
  kind: 'text-generation'
  prompt: string
  mode: '创作' | '改写' | '翻译'
} | {
  kind: 'vision-analysis'
  mode: '画面描述' | '提取画中文字（OCR）' | '生成创作提示词'
  language: '简体中文' | 'English'
} | { kind: 'image-generation'; prompt: string; options?: ImageGenerationOptions }
  | { kind: 'video-generation'; prompt: string; mode: 'text-to-video' | 'image-to-video'; options?: VideoGenerationOptions }
  /**
   * The original image remains the single image input. The selection is a
   * separate private PNG asset, so an adapter can use a real edit API without
   * treating the visible scribble preview as the source image.
   */
  | { kind: 'image-inpaint'; prompt: string; maskAssetId: string; compositePreviewAssetId?: string }

/** Immutable, versioned work item written by the native host before execution. */
export interface TaskSnapshot {
  textOutput?: string
  schemaVersion: number
  id: string
  projectId: string
  taskNodeId: string
  capability: Capability
  connectionId: string
  modelId: string
  createdAt: string
  updatedAt: string
  status: TaskStatus
  executionTarget?: { protocol: string; baseUrl: string }
  nextPollAt?: number
  capacityQueueEnteredAt?: string
  capacityQueuePosition?: number
  rateLimitedUntil?: number
  rateLimitAttempts?: number
  output?: { assetId: string; mediaType: string }
  remoteTaskId?: string
  error?: string
  request?: TaskRequestSnapshot
  inputs: TaskSnapshotInput[]
}

/** JSON-only custom API mapping. No JavaScript, executable URLs, or hooks. */
export interface CustomMappingSpec {
  endpoint: string
  method: 'POST' | 'PUT'
  auth: { type: 'bearer' | 'header' | 'none'; keyName?: string }
  requestTemplate: Record<string, unknown>
  response: {
    taskIdPath?: string
    statusPath?: string
    contentPath?: string
    imageUrlPath?: string
    videoUrlPath?: string
    errorPath?: string
  }
  poll?: { endpointTemplate: string; intervalMs: number; maxAttempts: number }
}
