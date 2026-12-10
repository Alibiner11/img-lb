import type { Connection, Edge, Node } from '@xyflow/react'
import type { CanvasNodeData } from '../../CanvasNodes'

export type CanvasInputKind = 'text' | 'image' | 'video' | 'unsupported'

export type ResolvedCanvasInput = {
  id: string
  title: string
  kind: CanvasInputKind
  text?: string
  assetId?: string
  mediaType?: string
}

function edgeOrder(edge: Edge, fallback: number) {
  const value = edge.data?.order
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

/** Read direct parents in persisted edge order. */
export function orderedIncomingEdges(edges: Edge[], targetId: string): Edge[] {
  return edges
    .map((edge, index) => ({ edge, index }))
    .filter(({ edge }) => edge.target === targetId)
    .sort((left, right) => edgeOrder(left.edge, left.index) - edgeOrder(right.edge, right.index))
    .map(({ edge }) => edge)
}

/** Allocate after every existing parent, including pre-order persisted edges. */
export function nextIncomingEdgeOrder(edges: Edge[], targetId: string): number {
  return orderedIncomingEdges(edges, targetId).reduce(
    (largest, edge, index) => Math.max(largest, edgeOrder(edge, index)),
    -1,
  ) + 1
}

/** Legacy drafts sometimes retain a source id without a corresponding edge. */
export function inputNodeIds(node: Node<CanvasNodeData>, edges: Edge[]): string[] {
  const linked = orderedIncomingEdges(edges, node.id).map((edge) => edge.source)
  const metadata = node.data.metadata
  const legacy = [metadata?.promptNodeId, metadata?.sourceNodeId]
    .filter((id): id is string => typeof id === 'string' && id.length > 0)
    // Older target-handle command nodes accidentally stored the node they
    // feed as a sourceNodeId. Their actual outgoing edge is authoritative.
    .filter((id) => !edges.some((edge) => edge.source === node.id && edge.target === id))
  return [...new Set([...linked, ...legacy])]
}

export function canvasInputKind(node: Node<CanvasNodeData>): CanvasInputKind {
  const capability = node.data.metadata?.capability
  const mediaType = node.data.metadata?.mediaType
  if (node.type === 'text' || capability === 'text-to-text' || capability === 'image-to-text' || capability === 'ocr' || capability === 'prompt-extraction') return 'text'
  if (node.type === 'image' || (typeof mediaType === 'string' && mediaType.startsWith('image/'))) return 'image'
  if (node.type === 'video' || (typeof mediaType === 'string' && mediaType.startsWith('video/'))) return 'video'
  return 'unsupported'
}

function canTargetAcceptInput(node: Node<CanvasNodeData>, input: CanvasInputKind): boolean {
  const capability = node.data.metadata?.capability
  if (node.type === 'text' || capability === 'text-to-text') return input === 'text'
  if (node.type === 'image') {
    const assetId = node.data.metadata?.assetId
    const ownsGeneration = node.data.metadata?.taskOwner === 'node'
      || (capability === 'text-to-image' && node.data.metadata?.generationKind === 'image')
    return (input === 'text' || input === 'image')
      && (typeof assetId !== 'string' || ownsGeneration)
  }
  if (capability === 'text-to-image') return input === 'text' || input === 'image'
  if (capability === 'text-to-video') return input === 'text'
  if (capability === 'image-to-video') return input === 'text' || input === 'image'
  if (capability === 'image-to-text' || capability === 'ocr' || capability === 'prompt-extraction' || capability === 'segmentation' || capability === 'image-inpaint') return input === 'image'
  return false
}

export function resolveCanvasInputs(node: Node<CanvasNodeData>, nodes: Node<CanvasNodeData>[], edges: Edge[]): ResolvedCanvasInput[] {
  const byId = new Map(nodes.map((item) => [item.id, item]))
  return inputNodeIds(node, edges).flatMap((id) => {
    const source = byId.get(id)
    if (!source) return []
    const kind = canvasInputKind(source)
    return [{
      id: source.id,
      title: source.data.title,
      kind,
      ...(kind === 'text' ? { text: source.data.body ?? '' } : {}),
      ...(kind === 'image' || kind === 'video' ? {
        assetId: typeof source.data.metadata?.assetId === 'string' ? source.data.metadata.assetId : undefined,
        mediaType: typeof source.data.metadata?.mediaType === 'string' ? source.data.metadata.mediaType : undefined,
      } : {}),
    }]
  })
}

/** Compose parent text before sending the generation request. */
export function buildResolvedPrompt(parentTexts: string[], ownPrompt: string): string {
  const used = new Set<number>()
  const resolvedOwnPrompt = ownPrompt
    .replace(/(\{\{Text\s*\d+\}\})\s*(?=\{\{Text\s*\d+\}\})/g, '$1\n')
    .replace(/\{\{Text\s*(\d+)\}\}/g, (token, rawIndex) => {
      const index = Number(rawIndex) - 1
      const text = parentTexts[index]
      if (!text) return token
      used.add(index)
      return text
    })
  return [parentTexts.filter((text, index) => Boolean(text) && !used.has(index)).join('\n'), resolvedOwnPrompt].filter(Boolean).join('\n')
}

export function resolvedNodePrompt(node: Node<CanvasNodeData>, nodes: Node<CanvasNodeData>[], edges: Edge[]): string {
  return buildResolvedPrompt(resolveCanvasInputs(node, nodes, edges).filter((input) => input.kind === 'text').map((input) => input.text ?? ''), node.data.body ?? '')
}

export function isValidCanvasConnection(nodes: Node<CanvasNodeData>[], edges: Edge[], connection: Connection): boolean {
  if (!connection.source || !connection.target || connection.source === connection.target) return false
  const source = nodes.find((node) => node.id === connection.source)
  const target = nodes.find((node) => node.id === connection.target)
  const input = source && canvasInputKind(source)
  if (!source || !target || !input || input === 'unsupported' || !canTargetAcceptInput(target, input)) return false
  // Each source node represents one semantic input. Multiple physical handles
  // must not create duplicate graph edges which the resolver would de-duplicate.
  return !edges.some((edge) => edge.source === connection.source && edge.target === connection.target)
}
