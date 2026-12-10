import type { Edge, Node } from '@xyflow/react'
import type { CanvasNodeData } from '../../CanvasNodes'
import mockImage from '../../assets/demo-cobalt-cup.png'
import { PROJECT_SCHEMA_VERSION, type LocalProjectDocument } from '../../bridge/projectBridge'
import { newId } from '../../shared/id'

export const initialNodes: Node<CanvasNodeData>[] = [
  { id: 'idea', type: 'text', position: { x: 140, y: 240 }, data: { title: '场景提示词', body: '清晨的海边工作室，柔和侧光，深蓝色陶瓷杯。', subtitle: '提示词 · 中文' } },
  { id: 'image', type: 'image', position: { x: 500, y: 140 }, data: { title: '参考静帧', image: mockImage, subtitle: '示例素材 · 1920 × 1280', status: 'ready' } },
  { id: 'vision', type: 'task', position: { x: 860, y: 90 }, data: { title: '图生文分析', body: '选择画面描述、OCR 或创作提示词。', status: 'needs-setup', metadata: { capability: 'image-to-text', sourceNodeId: 'image' } } },
  { id: 'video', type: 'video', position: { x: 860, y: 390 }, data: { title: '图生视频', subtitle: '等待你配置模型与运动描述' } },
]

export const initialEdges: Edge[] = [
  { id: 'idea-image', source: 'idea', target: 'image', label: 'reference', type: 'default', data: { order: 0 } },
  { id: 'image-vision', source: 'image', target: 'vision', label: 'analysis-source', type: 'default', data: { order: 0 } },
  { id: 'image-video', source: 'image', target: 'video', label: 'source-image', type: 'default', data: { order: 0 } },
]

export function createProjectDocument(name: string, nodes: Node<CanvasNodeData>[] = [], edges: Edge[] = []): LocalProjectDocument {
  const timestamp = String(Date.now())
  return { schemaVersion: PROJECT_SCHEMA_VERSION, id: newId('project'), name, createdAt: timestamp, updatedAt: timestamp, nodes, edges, viewport: { x: 0, y: 0, zoom: 1 }, mediaLibrary: [] }
}
