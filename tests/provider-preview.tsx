// Offline UI fixture, excluded from the production entry point. No provider calls.
import { useState } from 'react'
import { createRoot } from 'react-dom/client'
import { TaskReviewDialog } from '../src/features/tasks/TaskReviewDialog'
import { TaskQueue } from '../src/features/tasks/TaskQueue'
import { buildTaskReview, buildTaskSnapshot } from '../src/features/tasks/taskReview'
import { PROVIDER_PRESETS } from '../src/providers/imageGeneration'
import type { ProviderConnection, TaskSnapshot } from '../src/domain'
import type { CanvasNodeData } from '../src/CanvasNodes'
import type { Node } from '@xyflow/react'
import '../src/styles.css'
import '../src/neutral-theme.css'

const connections: ProviderConnection[] = PROVIDER_PRESETS.slice(0, 2).map((preset, index) => ({
  id: `fixture-provider-${index}`, displayName: preset.name, protocol: preset.protocol, baseUrl: preset.baseUrl,
  enabled: true, credentialRef: 'fixture-only', lastVerifiedAt: index === 1 ? '1' : undefined,
  modelProfiles: [{ id: preset.model, displayName: preset.model, enabled: true, capabilities: preset.capabilities, parameterSchema: {}, limits: {} }],
}))
const nodes: Node<CanvasNodeData>[] = [
  { id: 'task', type: 'task', position: { x: 0, y: 0 }, data: { title: '图片生成测试', status: 'needs-setup', metadata: { capability: 'text-to-image', promptNodeId: 'prompt' } } },
  { id: 'prompt', type: 'text', position: { x: 0, y: 0 }, data: { title: '提示词', body: '蓝色陶瓷杯，白色背景，摄影棚光线' } },
]
function Fixture() {
  const [open, setOpen] = useState(true)
  const [snapshot, setSnapshot] = useState<TaskSnapshot>()
  return <main><p>离线界面回归：不会保存凭证或发送 API 请求。</p><button onClick={() => setOpen(true)}>重新审阅</button><output style={{ whiteSpace: 'pre-wrap' }}>{snapshot ? `已冻结：${snapshot.modelId}\n${JSON.stringify(snapshot.request)}` : '尚未冻结'}</output>{open && <TaskReviewDialog taskId="task" nodes={nodes} edges={[]} connections={connections} onClose={() => setOpen(false)} onOpenSettings={() => setOpen(false)} onQueue={async (_, selection) => { const result = buildTaskSnapshot(buildTaskReview(nodes[0], nodes, [], connections, selection), 'fixture-project', () => 'fixture-task'); setSnapshot(result.snapshot); if (result.snapshot) setOpen(false); return Boolean(result.snapshot) }} />}{!open && <TaskQueue nodes={[{ ...nodes[0], data: { ...nodes[0].data, status: 'queued', metadata: { ...nodes[0].data.metadata, queuedTaskId: 'fixture-task', executionStatus: 'running', remoteTaskId: 'fixture-remote' } } }]} connections={connections} busyTaskIds={new Set()} onClose={() => setOpen(true)} onOpenSettings={() => setOpen(true)} onReview={() => setOpen(true)} onCancel={() => {}} onRunVision={() => {}} onRunImage={() => {}} />}</main>
}
createRoot(document.getElementById('root')!).render(<Fixture />)
