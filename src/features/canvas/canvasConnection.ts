import { addEdge, type Connection, type Edge } from '@xyflow/react'
import { nextIncomingEdgeOrder } from './nodeGraph'

/**
 * The only write path for a user-drawn canvas connection.
 *
 * Canvas Lab deliberately stores the semantic `default` edge type. The canvas
 * maps that type to its Bezier renderer, while historic `smoothstep` records
 * remain readable without creating new legacy edges.
 */
export function appendCanvasConnection(current: Edge[], connection: Connection): Edge[] {
  if (!connection.source || !connection.target || connection.source === connection.target) return current
  const duplicate = current.some((edge) => edge.source === connection.source && edge.target === connection.target)
  if (duplicate) return current
  // Presentation is intentionally not persisted per edge. A shared canvas
  // rule keeps existing and newly drawn Bezier paths visually continuous.
  const nextOrder = nextIncomingEdgeOrder(current, connection.target)
  return addEdge({ ...connection, type: 'default', data: { order: nextOrder } }, current)
}
