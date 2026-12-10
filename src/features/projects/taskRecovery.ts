import type { Node } from '@xyflow/react'
import type { CanvasNodeData } from '../../CanvasNodes'
import type { TaskSnapshot } from '../../domain'
import { isExecutableCanvasNode } from '../tasks/taskNodes'

export function reconcileFrozenTaskNodes(nodes: Node<CanvasNodeData>[], snapshots: TaskSnapshot[]): Node<CanvasNodeData>[] {
  // Creation order identifies the latest attempt. Updating an older record
  // (for example cancelling it) must not replace a newer attempt.
  const latest = new Map<string, TaskSnapshot>()
  for (const snapshot of snapshots) {
    const previous = latest.get(snapshot.taskNodeId)
    if (!previous || Number(snapshot.createdAt) > Number(previous.createdAt)) latest.set(snapshot.taskNodeId, snapshot)
  }
  return nodes.map((node) => {
    if (!isExecutableCanvasNode(node)) return node
    const snapshot = latest.get(node.id)
    if (!snapshot) return node
    if (Number(node.data.metadata?.queuedCreatedAt) > Number(snapshot.createdAt)) return node
    const { queuedTaskId, queuedCreatedAt: _created, queuedProjectId: _project, queuedConnectionId: _connection, queuedModelId: _model, queuedNextPollAt: _nextPoll, queuedCapacityPosition: _queuePosition, queuedRateLimitedUntil: _rateLimitedUntil, executionStatus: _status, executionError: _error, remoteTaskId: _remote, taskInfo: _taskInfo, ...metadata } = node.data.metadata ?? {}
    if (snapshot.status === 'cancelled') return { ...node, data: { ...node.data, status: 'needs-setup', metadata } }
    const completedMedia = snapshot.status === 'completed' ? snapshot.output : undefined
    const completedOnCanvas = queuedTaskId === snapshot.id && snapshot.status === 'completed' && node.data.status === 'ready'
    const taskInfo = (snapshot.status === 'queued' || snapshot.status === 'running' || snapshot.status === 'completed' || snapshot.status === 'failed')
      ? snapshot.status === 'queued' || snapshot.status === 'running'
        ? { status: 'pending', taskId: snapshot.remoteTaskId ?? '', injectType: 'text' }
        : snapshot.status === 'completed'
          ? {
              status: 'completed',
              taskId: snapshot.remoteTaskId ?? snapshot.id,
              injectType: completedMedia ? 'src' : 'text',
            }
          : { status: 'failed', taskId: snapshot.remoteTaskId ?? snapshot.id, injectType: 'text', error: snapshot.error }
      : undefined
    const textCompleted = Boolean(snapshot.textOutput) && snapshot.status === 'completed'
    const resultCompleted = textCompleted || Boolean(completedMedia)
    return {
      ...node,
      data: {
        ...node.data,
        ...(textCompleted ? { body: snapshot.textOutput, subtitle: '生成完成 · 结果已写入当前节点' } : {}),
        ...(completedMedia ? {
          image: `project-asset:${completedMedia.assetId}`,
          subtitle: '生成完成 · 结果已写入当前节点',
        } : {}),
        status: completedOnCanvas || resultCompleted ? 'ready' : 'queued',
        metadata: {
          ...metadata,
          ...(completedMedia ? { assetId: completedMedia.assetId, mediaType: completedMedia.mediaType } : {}),
          queuedTaskId: snapshot.id,
          queuedCreatedAt: snapshot.createdAt,
          queuedProjectId: snapshot.projectId,
          queuedConnectionId: snapshot.connectionId,
          queuedModelId: snapshot.modelId,
          queuedNextPollAt: snapshot.nextPollAt,
          queuedCapacityPosition: snapshot.capacityQueuePosition,
          queuedRateLimitedUntil: snapshot.rateLimitedUntil,
          executionStatus: snapshot.status,
          executionError: snapshot.error,
          remoteTaskId: snapshot.remoteTaskId,
          ...(taskInfo ? { taskInfo } : {}),
        },
      },
    }
  })
}
