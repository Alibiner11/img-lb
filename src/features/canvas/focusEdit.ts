import type { Edge, Node } from '@xyflow/react'
import type { CanvasNodeData } from '../../CanvasNodes'
import { canvasInputKind, nextIncomingEdgeOrder, orderedIncomingEdges } from './nodeGraph'

/** Store focus selections in the editable prompt. Convert them to a provider payload only when sending the task. */
export type FocusBox = [top: number, left: number, bottom: number, right: number]

export type FocusCandidate = {
  labelName: string
  labelDescription?: string
  box2d: FocusBox
}

export type FocusMark = FocusCandidate & {
  id: string
  targetNodeId: string
  candidates: FocusCandidate[]
  selectedIndex: number
  clickPosition: { x: number; y: number }
  isLoading?: boolean
}

type FocusPromptToken = {
  _focusMarkId: string
  nodeId: string
  label_name: string
  label_desc?: string
  box_2d: FocusBox
  isLoading?: boolean
}

const FOCUS_TOKEN = /\{\{focus_item:(\{.*?\})\}\}/g

function validBox(value: unknown): value is FocusBox {
  return Array.isArray(value)
    && value.length === 4
    && value.every((coordinate) => typeof coordinate === 'number' && Number.isFinite(coordinate) && coordinate >= 0 && coordinate <= 1)
}

function parseToken(raw: string): FocusPromptToken | null {
  try {
    const value = JSON.parse(raw) as Partial<FocusPromptToken>
    return typeof value._focusMarkId === 'string'
      && typeof value.nodeId === 'string'
      && typeof value.label_name === 'string'
      && validBox(value.box_2d)
      ? { ...value, _focusMarkId: value._focusMarkId, nodeId: value.nodeId, label_name: value.label_name, box_2d: value.box_2d }
      : null
  } catch {
    return null
  }
}

export function focusToken(mark: FocusMark): string {
  const token: FocusPromptToken = {
    _focusMarkId: mark.id,
    nodeId: mark.targetNodeId,
    label_name: mark.labelName,
    ...(mark.labelDescription ? { label_desc: mark.labelDescription } : {}),
    box_2d: mark.box2d,
    ...(mark.isLoading ? { isLoading: true } : {}),
  }
  return `{{focus_item:${JSON.stringify(token)}}}`
}

export function appendFocusToken(prompt: string, mark: FocusMark): string {
  return `${prompt.trimEnd()}${prompt.trim() ? ' ' : ''}${focusToken(mark)}`
}

export function removeFocusToken(prompt: string, markId: string): string {
  return prompt.replace(FOCUS_TOKEN, (full, raw: string) => parseToken(raw)?._focusMarkId === markId ? '' : full).replace(/\s{2,}/g, ' ').trim()
}

export function replaceFocusToken(prompt: string, mark: FocusMark): string {
  const next = focusToken(mark)
  let replaced = false
  const value = prompt.replace(FOCUS_TOKEN, (full, raw: string) => {
    if (parseToken(raw)?._focusMarkId !== mark.id) return full
    replaced = true
    return next
  })
  return replaced ? value : appendFocusToken(value, mark)
}

export function selectFocusCandidate(mark: FocusMark, selectedIndex: number): FocusMark {
  const candidate = mark.candidates[selectedIndex]
  return candidate ? { ...mark, ...candidate, selectedIndex, isLoading: false } : mark
}

export function isFocusTargetNode(node: Node<CanvasNodeData>, sourceNodeId: string | null): boolean {
  if (!sourceNodeId || node.id === sourceNodeId || !node.data.image) return false
  return canvasInputKind(node) === 'image'
}

/** Add a dependency once per target when focus mode ends. */
export function focusExitEdges(
  edges: Edge[],
  sourceNodeId: string,
  marks: FocusMark[],
  createId: (prefix: string) => string,
): Edge[] {
  const known = new Set(edges.flatMap((edge) => [`${edge.source}:${edge.target}`, `${edge.target}:${edge.source}`]))
  const next = [...edges]
  for (const targetNodeId of new Set(marks.filter((mark) => !mark.isLoading).map((mark) => mark.targetNodeId))) {
    const key = `${targetNodeId}:${sourceNodeId}`
    if (known.has(key)) continue
    next.push({
      id: createId('focus-edge'),
      source: targetNodeId,
      target: sourceNodeId,
      type: 'default',
      data: { order: nextIncomingEdgeOrder(next, sourceNodeId), focusEdit: true },
    })
    known.add(key)
    known.add(`${sourceNodeId}:${targetNodeId}`)
  }
  return next
}

/**
 * Exact observable composition rule: bind a normalized region to the ordered
 * incoming image it came from.  Prompt markup never reaches the provider.
 */
export function assembleFocusPrompt(
  prompt: string,
  targetNodeId: string,
  nodes: Node<CanvasNodeData>[],
  edges: Edge[],
): string {
  const imageInputs = orderedIncomingEdges(edges, targetNodeId)
    .map((edge) => edge.source)
    .filter((id) => {
      const node = nodes.find((item) => item.id === id)
      return Boolean(node && canvasInputKind(node) === 'image' && node.data.image)
    })
  return prompt.replace(FOCUS_TOKEN, (full, raw: string) => {
    const token = parseToken(raw)
    if (!token || token.isLoading) return full
    const imageIndex = imageInputs.indexOf(token.nodeId)
    return JSON.stringify({
      box_2d: token.box_2d,
      label_name: token.label_name,
      ...(token.label_desc ? { label_desc: token.label_desc } : {}),
      ...(imageIndex >= 0 ? { image_index: imageIndex } : {}),
    })
  })
}
