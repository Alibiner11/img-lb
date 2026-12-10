import { useCallback, useEffect, useRef, useState } from 'react'
import type { Edge, Node } from '@xyflow/react'
import type { CanvasNodeData } from '../../CanvasNodes'

type CanvasSnapshot = {
  nodes: Node<CanvasNodeData>[]
  edges: Edge[]
}

const HISTORY_LIMIT = 50

/** Local, project-scoped history. Persisted canvas data is never mutated in place. */
export function useCanvasHistory(nodes: Node<CanvasNodeData>[], edges: Edge[], setNodes: (nodes: Node<CanvasNodeData>[]) => void, setEdges: (edges: Edge[]) => void) {
  const current = useRef<CanvasSnapshot | null>(null)
  const past = useRef<CanvasSnapshot[]>([])
  const future = useRef<CanvasSnapshot[]>([])
  const restoring = useRef(false)
  const skipNextChange = useRef(false)
  const [, setRevision] = useState(0)

  useEffect(() => {
    const snapshot = { nodes, edges }
    if (!current.current) {
      current.current = snapshot
      return
    }
    if (current.current.nodes === nodes && current.current.edges === edges) return
    if (skipNextChange.current) {
      current.current = snapshot
      skipNextChange.current = false
      return
    }
    if (restoring.current) {
      current.current = snapshot
      restoring.current = false
      return
    }
    past.current = [...past.current, current.current].slice(-HISTORY_LIMIT)
    future.current = []
    current.current = snapshot
    setRevision((value) => value + 1)
  }, [edges, nodes])

  const resetHistory = useCallback((nextNodes: Node<CanvasNodeData>[], nextEdges: Edge[]) => {
    current.current = { nodes: nextNodes, edges: nextEdges }
    past.current = []
    future.current = []
    restoring.current = false
    setRevision((value) => value + 1)
  }, [])

  const ignoreNextChange = useCallback(() => {
    skipNextChange.current = true
  }, [])

  const undo = useCallback(() => {
    const previous = past.current.pop()
    if (!previous || !current.current) return
    future.current.push(current.current)
    restoring.current = true
    current.current = previous
    setNodes(previous.nodes)
    setEdges(previous.edges)
    setRevision((value) => value + 1)
  }, [setEdges, setNodes])

  const redo = useCallback(() => {
    const next = future.current.pop()
    if (!next || !current.current) return
    past.current.push(current.current)
    restoring.current = true
    current.current = next
    setNodes(next.nodes)
    setEdges(next.edges)
    setRevision((value) => value + 1)
  }, [setEdges, setNodes])

  return { undo, redo, canUndo: past.current.length > 0, canRedo: future.current.length > 0, resetHistory, ignoreNextChange }
}
