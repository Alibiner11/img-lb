import { useCallback, useEffect, useRef, useState } from 'react'
import { listProjectTasks, runQueuedVideoTask } from '../../bridge/taskBridge'
import type { TaskSnapshot } from '../../domain'

/** Polls only the frozen video task ID. It never re-submits a paid request. */
export function useVideoTaskExecution({ projectId, onSnapshot, onComplete, onNotice }: {
  projectId?: string
  onSnapshot: (snapshot: TaskSnapshot) => void
  onComplete: (taskNodeId: string, assetId: string, mediaType: string) => Promise<boolean>
  onNotice: (message: string) => void
}) {
  const activeProject = useRef(projectId)
  activeProject.current = projectId
  const alive = useRef(true)
  const locks = useRef(new Set<string>())
  const [busy, setBusy] = useState<Set<string>>(new Set())
  useEffect(() => { alive.current = true; return () => { alive.current = false } }, [])
  const run = useCallback(async (taskNodeId: string, taskId: string) => {
    if (!projectId || locks.current.has(taskId)) return
    locks.current.add(taskId); setBusy(new Set(locks.current))
    const active = () => alive.current && activeProject.current === projectId
    let queueNoticeShown = false
    let activePollAttempts = 0
    try {
      while (active()) {
        const result = await runQueuedVideoTask(projectId, taskId)
        if (!active()) return
        onSnapshot(result.snapshot)
        if (result.snapshot.status === 'completed') {
          if (!result.assetId || !result.mediaType) throw new Error('视频任务缺少输出素材记录。')
          if (!await onComplete(taskNodeId, result.assetId, result.mediaType)) throw new Error('视频已保存，请重新打开原项目取回结果。')
          onNotice('视频生成完成，作品已写入当前节点。')
          return
        }
        if (result.snapshot.status !== 'running' && result.snapshot.status !== 'queued') throw new Error('视频任务已停止，请检查任务状态。')
        if (result.snapshot.status === 'queued' && !queueNoticeShown) {
          queueNoticeShown = true
          onNotice('当前模型正在执行其他任务；此任务已排队，空闲后会自动提交。')
        }
        if (result.snapshot.status === 'running') {
          activePollAttempts += 1
          if (activePollAttempts >= 120) {
            onNotice('本次视频等待已结束，任务 ID 已保存，可继续查询原任务。')
            return
          }
        }
        const delay = Math.max(6_000, (result.snapshot.nextPollAt ?? Date.now()) - Date.now())
        if (delay > 60_000 && result.snapshot.status !== 'queued') { onNotice('服务商要求稍后查询；视频任务 ID 已保存，可稍后继续查询。'); return }
        await new Promise((resolve) => window.setTimeout(resolve, delay))
      }
    } catch (reason) {
      if (!active()) return
      try {
        const snapshot = (await listProjectTasks(projectId)).find((item) => item.id === taskId)
        if (snapshot && active()) {
          onSnapshot(snapshot)
          if (snapshot.status === 'cancelled') return
        }
      } catch { /* Keep the first actionable error. */ }
      if (active()) onNotice(reason instanceof Error ? reason.message : '视频任务执行失败。')
    } finally {
      locks.current.delete(taskId)
      if (alive.current) setBusy(new Set(locks.current))
    }
  }, [projectId, onSnapshot, onComplete, onNotice])
  return { run, busy }
}
