import type { Edge, Node } from '@xyflow/react'
import type { CanvasNodeData } from '../../CanvasNodes'
import type { Capability, ImageGenerationOptions, ProviderConnection, TaskRequestSnapshot, TaskSnapshot, TaskSnapshotInput, VideoGenerationOptions } from '../../domain'
import { assessTaskReadiness, type TaskReadiness, type TaskTarget } from './readiness'
import { imageInputProblem } from '../../providers/imageGeneration'
import { inpaintPromptTextProblem } from '../canvas/drafts'
import { isDirectTaskOwner } from './taskNodes'
import { buildResolvedPrompt, canvasInputKind, inputNodeIds, orderedIncomingEdges } from '../canvas/nodeGraph'
import { assembleFocusPrompt } from '../canvas/focusEdit'

export type TaskSelection = TaskTarget & { options?: ImageGenerationOptions | VideoGenerationOptions }

function preferredNodeTarget(task: Node<CanvasNodeData>): TaskTarget | undefined {
  const settings = task.data.metadata?.generationSettings
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) return undefined
  const { connectionId, modelId } = settings as Record<string, unknown>
  return typeof connectionId === 'string' && connectionId && typeof modelId === 'string' && modelId
    ? { connectionId, modelId }
    : undefined
}

type TaskInput = {
  id: string
  title: string
  kind: '提示词' | '图片素材' | '视频素材' | '画布节点'
  detail: string
  text?: string
  assetId?: string
  mediaType?: string
}

export type TaskReview = {
  taskId: string
  taskTitle: string
  capability: Capability | null
  readiness: TaskReadiness
  inputs: TaskInput[]
  lineage: Array<{ sourceId: string; label: string }>
  request?: TaskRequestSnapshot
  textGenerationUsesFinalPrompt?: boolean
  ownerUsesResolvedPrompt?: boolean
  blockingReason?: string
}

function describeInput(node: Node<CanvasNodeData>): TaskInput {
  const kind = canvasInputKind(node)
  if (kind === 'text') {
    const text = node.data.body ?? ''
    return { id: node.id, title: node.data.title, kind: '提示词', detail: text || '空文本节点', text }
  }
  if (kind === 'image') {
    const assetId = node.data.metadata?.assetId
    return {
      id: node.id,
      title: node.data.title,
      kind: '图片素材',
      detail: typeof assetId === 'string' ? '项目私有资产引用' : node.data.subtitle ?? '画布图片素材',
      assetId: typeof assetId === 'string' ? assetId : undefined,
      mediaType: typeof node.data.metadata?.mediaType === 'string' ? node.data.metadata.mediaType : undefined,
    }
  }
  if (kind === 'video') {
    const assetId = node.data.metadata?.assetId
    return {
      id: node.id,
      title: node.data.title,
      kind: '视频素材',
      detail: typeof assetId === 'string' ? '项目私有视频资产引用' : node.data.subtitle ?? '画布视频素材',
      assetId: typeof assetId === 'string' ? assetId : undefined,
      mediaType: typeof node.data.metadata?.mediaType === 'string' ? node.data.metadata.mediaType : undefined,
    }
  }
  return { id: node.id, title: node.data.title, kind: '画布节点', detail: node.data.subtitle ?? '作为任务上游输入' }
}

/**
 * Produces a display-only review from persisted graph facts. It deliberately
 * returns asset references and text metadata, never image bytes or credentials.
 */
export function buildTaskReview(task: Node<CanvasNodeData>, nodes: Node<CanvasNodeData>[], edges: Edge[], connections: ProviderConnection[], selection?: TaskSelection): TaskReview {
  // A node-level choice is a preference for this task, not cosmetic text. An
  // explicit review selection may replace it; a removed/disabled preferred
  // model deliberately leaves the task unready instead of silently switching.
  const readiness = assessTaskReadiness(task, connections, selection ?? preferredNodeTarget(task))
  const ids = inputNodeIds(task, edges)
  const byId = new Map(nodes.map((node) => [node.id, node]))
  const missing = ids.filter((id) => !byId.has(id))
  const inputs = ids.flatMap((id) => {
    const node = byId.get(id)
    return node ? [describeInput(node)] : []
  })
  const lineage = orderedIncomingEdges(edges, task.id)
    .map((edge) => ({ sourceId: edge.source, label: typeof edge.label === 'string' ? edge.label : '输入连线' }))
  const request = taskRequest(task, inputs, nodes, edges)

  let blockingReason: string | undefined
  if (missing.length > 0) blockingReason = '任务引用了已不存在的输入节点，不能创建提交快照。'
  else if (inputs.length === 0 && !isDirectTaskOwner(task) && request?.kind !== 'video-generation' && request?.kind !== 'text-generation') blockingReason = '任务没有可审阅的上游输入，不能创建提交快照。'
  else if (readiness.label !== '可提交') blockingReason = readiness.reason
  if (!blockingReason && !request) blockingReason = '任务缺少有效的请求参数。'
  if (!blockingReason && request?.kind === 'image-generation' && !isDirectTaskOwner(task) && inputs.filter((input) => input.kind === '提示词').length !== 1) blockingReason = '文生图目前使用一个提示词节点，请先合并多个文本输入。'
  if (!blockingReason && request?.kind === 'vision-analysis' && (inputs.length !== 1 || inputs[0].kind !== '图片素材')) blockingReason = '图生文目前使用一张图片，请移除额外输入，避免输入被忽略。'
  if (!blockingReason && request?.kind === 'text-generation' && inputs.some((input) => input.kind !== '提示词')) blockingReason = '文案生成只接收文本节点作为上游输入。'
  if (!blockingReason && request?.kind === 'image-inpaint' && (inputs.length !== 1 || inputs[0].kind !== '图片素材')) blockingReason = '局部重绘必须绑定一张项目私有原图，请移除额外输入后重试。'
  if (!blockingReason && request?.kind === 'video-generation') {
    const imageCount = inputs.filter((input) => input.kind === '图片素材').length
    const videoCount = inputs.filter((input) => input.kind === '视频素材').length
    if (request.mode === 'text-to-video' && (imageCount || videoCount)) blockingReason = '文生视频不接收图片或视频输入；请新建图生视频任务。'
    if (request.mode === 'image-to-video' && (imageCount !== 1 || videoCount)) blockingReason = '图生视频必须且只能绑定一张项目私有图片。'
  }
  if (!blockingReason && request?.kind === 'image-inpaint') blockingReason = inpaintPromptTextProblem(request.prompt)
  if (request?.kind === 'image-generation') {
    const imageOptions = selection?.options as ImageGenerationOptions | undefined
    request.options = imageOptions && {
      ...imageOptions,
      ...(imageOptions.maskUrl ? { maskUrl: imageOptions.maskUrl.trim() } : {}),
      ...(imageOptions.referenceUrls ? { referenceUrls: imageOptions.referenceUrls.map((url) => url.trim()).filter(Boolean) } : {}),
    }
    const connection = connections.find((item) => item.id === readiness.connectionId)
    if (!blockingReason && connection) blockingReason = imageInputProblem(connection.protocol, inputs.filter((input) => input.kind === '图片素材').length, request.options?.referenceUrls?.length ?? 0)
  }

  return {
    taskId: task.id,
    taskTitle: task.data.title,
    capability: readiness.capability,
    readiness,
    inputs,
    lineage,
    request,
    textGenerationUsesFinalPrompt: task.type === 'text' && request?.kind === 'text-generation',
    ownerUsesResolvedPrompt: isDirectTaskOwner(task)
      && (request?.kind === 'image-generation' || request?.kind === 'video-generation'),
    blockingReason,
  }
}

/** Converts reviewed graph facts into the only shape the host accepts for queue persistence. */
export function buildTaskSnapshot(review: TaskReview, projectId: string, createId: (prefix: string) => string): { snapshot?: TaskSnapshot; reason?: string } {
  if (review.blockingReason) return { reason: review.blockingReason }
  if (!review.capability || !review.readiness.connectionId || !review.readiness.modelId) return { reason: '任务缺少已验证的连接或模型。' }
  // Keep each connected text node as the frozen source for legacy task cards.
  // A self-contained text-generation node has no parent, so its resolved
  // prompt remains its sole input.
  const usesOwnerResolvedPrompt = review.request?.kind === 'text-generation' && review.textGenerationUsesFinalPrompt
    || review.ownerUsesResolvedPrompt === true
  const ownerResolvedPrompt = review.request && 'prompt' in review.request ? review.request.prompt : ''
  const textGenerationInputs = review.request?.kind === 'text-generation' && !review.textGenerationUsesFinalPrompt
    ? review.inputs.filter((input) => input.kind === '提示词')
    : []
  const inputs: TaskSnapshotInput[] = usesOwnerResolvedPrompt
    ? [{ nodeId: review.taskId, kind: 'text', text: ownerResolvedPrompt }]
    : textGenerationInputs.length
    ? textGenerationInputs.map((input) => ({ nodeId: input.id, kind: 'text' as const, text: input.text ?? '' }))
    : review.request?.kind === 'text-generation'
      ? [{ nodeId: review.taskId, kind: 'text', text: review.request.prompt }]
      : []
  for (const input of review.request?.kind === 'text-generation' ? [] : review.inputs) {
    if (usesOwnerResolvedPrompt && input.kind === '提示词') continue
    if (input.kind === '提示词') {
      if (!input.text?.trim()) return { reason: '任务提示词不能为空。' }
      inputs.push({ nodeId: input.id, kind: 'text', text: input.text })
      continue
    }
    if (input.kind === '图片素材') {
      if (!input.assetId || !isImageMediaType(input.mediaType)) return { reason: '图片输入必须先导入为项目私有素材，才能冻结任务。' }
      inputs.push({ nodeId: input.id, kind: 'image', assetId: input.assetId, mediaType: input.mediaType })
      continue
    }
    if (input.kind === '视频素材') {
      if (!input.assetId || !isVideoMediaType(input.mediaType)) return { reason: '视频输入必须先导入为项目私有 MP4 或 MOV 素材，才能冻结任务。' }
      inputs.push({ nodeId: input.id, kind: 'video', assetId: input.assetId, mediaType: input.mediaType })
      continue
    }
    return { reason: '当前任务包含不支持的上游节点，请改用文本或项目图片素材。' }
  }
  if (review.request?.kind === 'video-generation' && !inputs.some((input) => input.kind === 'text')) {
    inputs.unshift({ nodeId: review.taskId, kind: 'text', text: review.request.prompt })
  }
  const now = String(Date.now())
  return { snapshot: { schemaVersion: 1, id: createId('task'), projectId, taskNodeId: review.taskId, capability: review.capability, connectionId: review.readiness.connectionId, modelId: review.readiness.modelId, createdAt: now, updatedAt: now, status: 'queued', request: review.request, inputs } }
}

function taskRequest(task: Node<CanvasNodeData>, inputs: TaskInput[], nodes: Node<CanvasNodeData>[], edges: Edge[]): TaskRequestSnapshot | undefined {
  if (task.data.metadata?.capability === 'text-to-text') {
    const parentTexts = inputs.filter((input) => input.kind === '提示词').map((input) => input.text ?? '')
    // The body of a legacy task card describes the card itself. It is not a
    // source prompt; only connected text should be submitted. Native text
    // generation nodes, however, use their own body as the prompt template.
    const prompt = task.type === 'task'
      ? parentTexts.some(Boolean) ? parentTexts.filter(Boolean).join('\n') : task.data.body ?? ''
      : buildFinalTextPrompt(parentTexts, task.data.body ?? '')
    if (!prompt?.trim()) return undefined
    const settings = task.data.metadata?.generationSettings
    const mode = settings && typeof settings === 'object' && !Array.isArray(settings) ? (settings as Record<string, unknown>).mode ?? '创作' : '创作'
    if (mode !== '创作' && mode !== '改写' && mode !== '翻译') return undefined
    return { kind: 'text-generation', prompt, mode }
  }
  if (task.data.metadata?.capability === 'text-to-image') {
    const rawPrompt = isDirectTaskOwner(task)
      ? buildResolvedPrompt(inputs.filter((input) => input.kind === '提示词').map((input) => input.text ?? ''), task.data.body ?? '')
      : inputs.find((input) => input.kind === '提示词')?.text
    const prompt = rawPrompt && assembleFocusPrompt(rawPrompt, task.id, nodes, edges)
    return prompt ? { kind: 'image-generation', prompt } : undefined
  }
  if (task.data.metadata?.capability === 'image-inpaint') {
    const prompt = task.data.metadata.prompt
    const maskAssetId = task.data.metadata.maskAssetId
    const compositePreviewAssetId = task.data.metadata.compositePreviewAssetId
    if (typeof prompt !== 'string' || !prompt.trim() || typeof maskAssetId !== 'string' || !maskAssetId) return undefined
    return {
      kind: 'image-inpaint',
      prompt,
      maskAssetId,
      ...(typeof compositePreviewAssetId === 'string' && compositePreviewAssetId ? { compositePreviewAssetId } : {}),
    }
  }
  const capability = task.data.metadata?.capability
  if (capability === 'text-to-video' || capability === 'image-to-video') {
    const prompt = (isDirectTaskOwner(task)
      ? buildResolvedPrompt(inputs.filter((input) => input.kind === '提示词').map((input) => input.text ?? ''), task.data.body ?? '')
      : task.data.body ?? inputs.find((input) => input.kind === '提示词')?.text ?? '').trim()
    if (!prompt) return undefined
    const raw = task.data.metadata?.generationSettings
    const settings = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : {}
    const duration = settings.duration
    const parsedDuration = typeof duration === 'string' ? Number.parseInt(duration, 10) : undefined
    return {
      kind: 'video-generation',
      prompt,
      mode: capability,
      options: {
        ...(typeof settings.ratio === 'string' && settings.ratio !== '自适应' ? { aspectRatio: settings.ratio } : {}),
        ...(typeof settings.resolution === 'string' && settings.resolution !== '自适应' ? { resolution: settings.resolution } : {}),
        ...(parsedDuration && parsedDuration > 0 ? { durationSeconds: parsedDuration } : {}),
        ...(typeof settings.cameraMotion === 'string' ? { cameraMotion: settings.cameraMotion } : {}),
        ...(typeof settings.generateAudio === 'boolean' ? { generateAudio: settings.generateAudio } : {}),
      },
    }
  }
  if (task.data.metadata?.capability !== 'image-to-text') return undefined
  const mode = task.data.metadata.mode
  const language = task.data.metadata.language
  if ((mode !== '画面描述' && mode !== '提取画中文字（OCR）' && mode !== '生成创作提示词') || (language !== '简体中文' && language !== 'English')) return undefined
  return { kind: 'vision-analysis', mode, language }
}

/** Compose the final prompt from parent text and the current node prompt. */
export function buildFinalTextPrompt(parentTexts: string[], nodePrompt: string): string {
  const consumed = new Set<number>()
  const marker = /\{\{Text\s*(\d+)\}\}/g
  const resolvedPrompt = nodePrompt
    .replace(/(\{\{Text\s*\d+\}\})\s*(?=\{\{Text\s*\d+\}\})/g, '$1\n')
    .replace(marker, (token, rawIndex: string) => {
      const index = Number(rawIndex) - 1
      const text = parentTexts[index]
      if (!text) return token
      consumed.add(index)
      return text
    })
  return [
    parentTexts.filter((text, index) => Boolean(text) && !consumed.has(index)).join('\n'),
    resolvedPrompt,
  ].filter(Boolean).join('\n')
}

function isImageMediaType(value: string | undefined): value is Extract<TaskSnapshotInput, { kind: 'image' }>['mediaType'] {
  return value === 'image/jpeg' || value === 'image/png' || value === 'image/webp' || value === 'image/gif'
}

function isVideoMediaType(value: string | undefined): value is Extract<TaskSnapshotInput, { kind: 'video' }>['mediaType'] {
  return value === 'video/mp4' || value === 'video/quicktime'
}
