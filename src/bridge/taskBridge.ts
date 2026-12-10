import { invoke as nativeInvoke, isTauri } from '@tauri-apps/api/core'
import type { TaskSnapshot } from '../domain'

async function invoke<T>(command: string, args: Record<string, unknown>): Promise<T> {
  try { return await nativeInvoke<T>(command, args) }
  catch (reason) { throw reason instanceof Error ? reason : new Error(typeof reason === 'string' ? reason : '本地任务操作失败。') }
}

/** Queue persistence is native-only so browser previews cannot create durable work. */
export async function queueTaskSnapshot(snapshot: TaskSnapshot): Promise<TaskSnapshot> {
  if (!isTauri()) throw new Error('浏览器预览不会创建可执行任务队列。请从桌面应用提交。')
  return invoke<TaskSnapshot>('queue_task_snapshot', { snapshot })
}

export async function cancelQueuedTask(projectId: string, taskId: string): Promise<TaskSnapshot> {
  if (!isTauri()) throw new Error('浏览器预览没有持久任务队列。')
  return invoke<TaskSnapshot>('cancel_queued_task', { projectId, taskId })
}

export async function listProjectTasks(projectId: string): Promise<TaskSnapshot[]> {
  if (!isTauri()) return []
  return invoke<TaskSnapshot[]>('list_project_tasks', { projectId })
}

export async function runQueuedVisionTask(projectId: string, taskId: string): Promise<{ snapshot: TaskSnapshot; content: string }> {
  if (!isTauri()) throw new Error('浏览器预览不会调用视觉服务。')
  return invoke('run_queued_vision_task', { projectId, taskId })
}

export async function runQueuedTextTask(projectId: string, taskId: string): Promise<{ snapshot: TaskSnapshot; content: string }> {
  if (!isTauri()) throw new Error('浏览器预览不会调用文案服务。')
  return invoke('run_queued_text_task', { projectId, taskId })
}

export async function runQueuedImageTask(projectId: string, taskId: string): Promise<{ snapshot: TaskSnapshot; assetId?: string; mediaType?: 'image/jpeg' | 'image/png' | 'image/webp' | 'image/gif' }> {
  if (!isTauri()) throw new Error('浏览器预览不会调用图片生成服务。')
  return invoke('run_queued_image_task', { projectId, taskId })
}

export async function runQueuedVideoTask(projectId: string, taskId: string): Promise<{ snapshot: TaskSnapshot; assetId?: string; mediaType?: 'video/mp4' | 'video/quicktime' }> {
  if (!isTauri()) throw new Error('浏览器预览不会调用视频生成服务。')
  return invoke('run_queued_video_task', { projectId, taskId })
}
