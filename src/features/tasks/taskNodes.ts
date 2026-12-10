import type { Node } from '@xyflow/react'
import type { CanvasNodeData } from '../../CanvasNodes'
import type { Capability } from '../../domain'

const executableCapabilities: readonly Capability[] = [
  'text-to-text',
  'text-to-image',
  'text-to-video',
  'image-to-video',
  'image-to-text',
  'ocr',
  'prompt-extraction',
  'image-inpaint',
  'segmentation',
]

export function nodeCapability(node: Node<CanvasNodeData>): Capability | null {
  const capability = node.data.metadata?.capability
  return typeof capability === 'string' && executableCapabilities.includes(capability as Capability)
    ? capability as Capability
    : null
}

/**
 * A task belongs to the canvas node the user configured.  Node type is only a
 * renderer concern: image, video, text and legacy task cards can all own the
 * exact same durable task lifecycle.
 */
export function isExecutableCanvasNode(node: Node<CanvasNodeData>): boolean {
  return nodeCapability(node) !== null
}

/** New direct nodes keep their prompt in their own editor instead of a helper prompt node. */
export function isDirectTaskOwner(node: Node<CanvasNodeData>): boolean {
  if (node.data.metadata?.taskOwner === 'node') return true
  // Projects created before taskOwner was persisted already keep their prompt
  // in a direct image node. Preserve that behavior when they are reopened.
  return node.type === 'image'
    && node.data.metadata?.capability === 'text-to-image'
    && node.data.metadata?.generationKind === 'image'
}

export type TaskResult =
  | { kind: 'text'; content: string; taskId: string; subtitle: string }
  | { kind: 'media'; preview: string; assetId: string; mediaType: string; subtitle: string; taskId?: string }

/**
 * The reference runtime calls its node-data update API with the original
 * nodeId for every result type.  Keep that invariant explicit and pure: this
 * helper only maps an existing owner; it cannot append a node or alter edges.
 */
export function injectTaskResult(
  nodes: Node<CanvasNodeData>[],
  taskNodeId: string,
  result: TaskResult,
): Node<CanvasNodeData>[] {
  return nodes.map((node) => {
    if (node.id !== taskNodeId || !isExecutableCanvasNode(node)) return node
    if (result.kind === 'text') {
      return {
        ...node,
        data: {
          ...node.data,
          body: result.content,
          status: 'ready',
          subtitle: result.subtitle,
          metadata: { ...node.data.metadata, taskInfo: { status: 'completed', taskId: result.taskId, injectType: 'text' } },
        },
      }
    }
    return {
      ...node,
      data: {
        ...node.data,
        image: result.preview,
        status: 'ready',
        subtitle: result.subtitle,
        metadata: {
          ...node.data.metadata,
          assetId: result.assetId,
          mediaType: result.mediaType,
          taskInfo: {
            status: 'completed',
            taskId: result.taskId ?? node.data.metadata?.remoteTaskId ?? node.data.metadata?.queuedTaskId ?? result.assetId,
            injectType: 'src',
          },
        },
      },
    }
  })
}
