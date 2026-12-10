// Offline regression harness: every native command is intercepted in memory.
import { useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { flushSync } from 'react-dom'
import { mockIPC } from '@tauri-apps/api/mocks'
import { useProjectWorkspace } from '../src/features/projects/useProjectWorkspace'
import type { LocalProjectDocument } from '../src/bridge/projectBridge'
import { runQueuedImageTask } from '../src/bridge/taskBridge'

Object.assign(globalThis, { isTauri: true })
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
const documents = new Map<string, LocalProjectDocument>(['project-a', 'project-b'].map((id) => [id, {
  schemaVersion: 1, id, name: id, createdAt: '1', updatedAt: '1', viewport: { x: 0, y: 0, zoom: 1 }, edges: [],
  nodes: [
    { id: 'prompt', type: 'text', position: { x: 0, y: 0 }, data: { title: '提示词', body: '原始文本' } },
    { id: 'task', type: 'task', position: { x: 100, y: 0 }, data: { title: '任务', metadata: { capability: 'image-to-text' } } },
  ],
}]))
let slowLoad = false
mockIPC(async (command, payload: any) => {
  switch (command) {
    case 'list_local_projects': return [...documents.values()].map((document) => ({ ...document, nodeCount: document.nodes.length }))
    case 'load_local_project':
      if (slowLoad && payload.id === 'project-a') await pause(140)
      return structuredClone(documents.get(payload.id))
    case 'save_local_project':
      await pause(25)
      documents.set(payload.document.id, structuredClone(payload.document))
      return structuredClone(payload.document)
    case 'list_project_tasks': return []
    case 'read_project_asset': return { base64Data: 'iVBORw0KGgo=' }
    case 'run_queued_image_task': throw '请恢复原连接后查询。'
    default: throw new Error(`Unexpected fixture command: ${command}`)
  }
})

function Fixture() {
  const [notice, setNotice] = useState('')
  const workspace = useProjectWorkspace({ onNotice: setNotice })
  const latest = useRef(workspace)
  latest.current = workspace
  const [results, setResults] = useState<string[]>([])
  const [busy, setBusy] = useState(false)
  const run = async () => {
    setBusy(true)
    setResults([])
    const check = (ok: boolean, label: string) => {
      if (!ok) throw new Error(label)
      setResults((current) => [...current, `通过：${label}`])
    }
    try {
      await latest.current.openProject('project-a'); await pause(0)
      flushSync(() => latest.current.updateTextNode('prompt', '  最新提示词\n'))
      await latest.current.saveCurrentProject('project-a')
      check(documents.get('project-a')?.nodes[0].data.body === '  最新提示词\n', '编辑后立即冻结前保存完整提示词')
      const oldVisionCompletion = latest.current.completeVisionTask
      const oldImageCompletion = latest.current.completeImageTask
      flushSync(() => latest.current.updateTextNode('prompt', '切换前未等待自动保存'))
      await latest.current.openProject('project-b'); await pause(0)
      check(documents.get('project-a')?.nodes[0].data.body === '切换前未等待自动保存', '切换项目前保存未落盘编辑')
      check(!oldVisionCompletion('task', '旧项目结果', 'old-task'), '迟到的图生文结果不会写入其他项目')
      check(!await oldImageCompletion('task', 'old-task', 'image/png'), '迟到的图片结果不会写入其他项目')
      slowLoad = true
      const olderOpen = latest.current.openProject('project-a')
      await pause(40)
      const newerOpen = latest.current.openProject('project-b')
      await Promise.all([olderOpen, newerOpen]); await pause(0)
      slowLoad = false
      check(latest.current.project?.id === 'project-b' && latest.current.nodes[0].data.body === '原始文本', '快速连续切换以最后选择的项目为准')
      flushSync(() => latest.current.completeVisionTask('task', '分析结果', 'result-1'))
      flushSync(() => latest.current.completeVisionTask('task', '分析结果', 'result-1'))
      check(latest.current.nodes.length === 2 && latest.current.nodes.find((node) => node.id === 'task')?.data.body === '分析结果', '图生文完成只写回任务所属节点，不生成结果节点或连线')
      try { await runQueuedImageTask('project-b', 'task'); throw new Error('missing error') }
      catch (error) { check(error instanceof Error && error.message === '请恢复原连接后查询。', '原生字符串错误显示具体原因') }
    } catch (error) { setResults((current) => [...current, `失败：${String(error)}`]) }
    finally { setBusy(false) }
  }
  return <main style={{ fontFamily: 'system-ui', maxWidth: 900, margin: '50px auto', lineHeight: 1.8 }}>
    <h1>项目与任务生命周期回归</h1><p>离线测试，所有本机命令均由内存模拟，不访问服务商或凭证。</p>
    <button disabled={busy || !workspace.project} onClick={() => void run()}>{busy ? '运行中…' : '运行回归测试'}</button>
    <p>当前项目：{workspace.project?.id} · {workspace.projectStatus}</p>
    <ul>{results.map((result) => <li key={result}>{result}</li>)}</ul><p role="status">{notice}</p>
  </main>
}
createRoot(document.getElementById('root')!).render(<Fixture />)
