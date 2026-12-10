import type { Edge, Node } from '@xyflow/react'
import type { CanvasNodeData } from '../../CanvasNodes'
import type { Capability } from '../../domain'
import type { InpaintDraft, VisionDraft } from './CanvasModals'

type IdFactory = (prefix: string) => string
type CapabilityCheck = (capability: Capability) => boolean

export type DraftMutation = {
  nodes: Node<CanvasNodeData>[]
  edges: Edge[]
  message: string
  /** The reviewable task created by this draft, when it has one. */
  taskId?: string
}

/** The native host rejects longer prompts; validate before creating image assets. */
export const MAX_INPAINT_PROMPT_CHARS = 10_000

function composeInpaintPrompt(instruction: string): string {
  return [
    '只编辑主图中由蒙版指定的选区。',
    `编辑要求：${instruction.trim()}`,
    '必须保持选区外区域的构图、主体、比例、光线、颜色和细节不变。',
    '不要在输出中显示涂鸦、笔触、蒙版、选区或其他编辑标记。',
  ].join('\n')
}

/** Returns a user-safe explanation rather than letting the host reject assets later. */
export function inpaintPromptProblem(instruction: string): string | undefined {
  const trimmed = instruction.trim()
  if (!trimmed) return '请填写局部重绘的编辑指令。'
  const length = composeInpaintPrompt(trimmed).length
  if (length > MAX_INPAINT_PROMPT_CHARS) return `局部重绘的完整提示词不能超过 ${MAX_INPAINT_PROMPT_CHARS.toLocaleString('zh-CN')} 个字符（当前 ${length.toLocaleString('zh-CN')} 个），请缩短编辑指令。`
  return undefined
}

/** Validates the final, fixed-constraint prompt—not only the user-entered text. */
export function inpaintPromptTextProblem(prompt: string): string | undefined {
  if (!prompt.trim()) return '局部重绘提示词不能为空。'
  if (prompt.length > MAX_INPAINT_PROMPT_CHARS) return `局部重绘的完整提示词不能超过 ${MAX_INPAINT_PROMPT_CHARS.toLocaleString('zh-CN')} 个字符（当前 ${prompt.length.toLocaleString('zh-CN')} 个）。`
  return undefined
}

export function buildInpaintPrompt(instruction: string): string {
  const problem = inpaintPromptProblem(instruction)
  if (problem) throw new Error(problem)
  return composeInpaintPrompt(instruction)
}

function lineageEdge(id: IdFactory, source: string, target: string, role: string): Edge {
  return { id: id('edge'), source, target, label: role, type: 'default', data: { order: 0 } }
}

function availability(check: CapabilityCheck, capability: Capability, label: string) {
  return check(capability) ? `已匹配 ${label} 能力。运行时 Adapter 验证后才可提交。` : `请先配置声明 ${label} 能力的模型。`
}

export function createTextToImageDraft(input: {
  prompt: string
  createId: IdFactory
  hasCapability: CapabilityCheck
  preferredTarget?: { connectionId: string; modelId: string }
  /** Retained for call-site compatibility; direct nodes are always their own target. */
  targetNodeId?: string
}): DraftMutation {
  const taskId = input.targetNodeId ?? input.createId('image')
  return {
    nodes: [
      { id: taskId, type: 'image', position: { x: 570, y: 640 }, data: { title: '图片生成', body: input.prompt, image: '', subtitle: availability(input.hasCapability, 'text-to-image', '文生图'), status: 'needs-setup', metadata: { capability: 'text-to-image', generationKind: 'image', taskOwner: 'node', generationSettings: input.preferredTarget } } },
    ],
    edges: [],
    message: '图片生成节点已创建；提示词、任务状态和结果都会保留在该节点内。',
    taskId,
  }
}

export function createImageToVideoDraft(input: { sourceId: string; createId: IdFactory; hasCapability: CapabilityCheck }): DraftMutation {
  const taskId = input.createId('video-task')
  return {
    nodes: [{ id: taskId, type: 'task', position: { x: 1180, y: 390 }, data: { title: '图生视频任务', body: `源图已明确绑定。补充运动、镜头、节奏与时长。${availability(input.hasCapability, 'image-to-video', '图生视频')}`, status: 'needs-setup', metadata: { capability: 'image-to-video', sourceNodeId: input.sourceId } } }],
    edges: [lineageEdge(input.createId, input.sourceId, taskId, 'source-image')],
    message: '图生视频草稿已加入画布，源图片已显式绑定。',
    taskId,
  }
}

export function createVisionDraft(input: { sourceId: string; draft: VisionDraft; createId: IdFactory; hasCapability: CapabilityCheck }): DraftMutation {
  const taskId = input.createId('vision-task')
  return {
    nodes: [{ id: taskId, type: 'task', position: { x: 900, y: 110 }, data: { title: '图生文任务', body: `${input.draft.mode} · ${input.draft.language}。${availability(input.hasCapability, 'image-to-text', '图生文')}`, status: 'needs-setup', metadata: { capability: 'image-to-text', sourceNodeId: input.sourceId, ...input.draft } } }],
    edges: [lineageEdge(input.createId, input.sourceId, taskId, 'analysis-source')],
    message: '图生文草稿已创建。图片尚未发送给任何服务。',
    taskId,
  }
}

export function createInpaintDraft(input: {
  sourceId: string
  draft: InpaintDraft
  maskAssetId: string
  compositePreviewAssetId: string
  createId: IdFactory
  hasCapability: CapabilityCheck
}): DraftMutation {
  const taskId = input.createId('inpaint-task')
  const prompt = buildInpaintPrompt(input.draft.instruction)
  return {
    nodes: [{ id: taskId, type: 'task', position: { x: 900, y: 600 }, data: { title: '局部重绘任务', body: `${input.draft.instruction} · 已保存透明选区 PNG 与白色涂鸦预览。${availability(input.hasCapability, 'image-inpaint', '局部重绘')}`, status: 'needs-setup', metadata: { capability: 'image-inpaint', sourceNodeId: input.sourceId, instruction: input.draft.instruction, prompt, maskAssetId: input.maskAssetId, compositePreviewAssetId: input.compositePreviewAssetId } } }],
    edges: [lineageEdge(input.createId, input.sourceId, taskId, 'source-image')],
    message: '局部重绘草稿已创建；透明选区与白色涂鸦预览作为项目私有素材保存。',
    taskId,
  }
}
