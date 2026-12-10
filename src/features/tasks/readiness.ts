import type { Node } from '@xyflow/react'
import type { CanvasNodeData } from '../../CanvasNodes'
import type { Capability, ProviderConnection } from '../../domain'
import { canSubmitUnprobed, supportsExecution } from '../../providers/imageGeneration'

export type TaskTarget = { connectionId: string; modelId: string }

const capabilityIds: readonly Capability[] = [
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

export type TaskReadiness = {
  label: '已完成' | '已冻结' | '排队中' | '待配置' | '待验证' | '可提交' | '待适配' | '生成中' | '待查询' | '执行失败' | '待核对'
  tone: 'success' | 'pending' | 'neutral' | 'warning'
  capability: Capability | null
  reason: string
  connectionName?: string
  modelName?: string
  connectionId?: string
  modelId?: string
}

function readCapability(value: unknown): Capability | null {
  return typeof value === 'string' && capabilityIds.includes(value as Capability) ? value as Capability : null
}

/**
 * A task document never trusts the status captured when it was created.
 * It is re-evaluated against the current sanitized connection catalog before
 * showing a submission affordance.
 */
export function assessTaskReadiness(task: Node<CanvasNodeData>, connections: ProviderConnection[], target?: TaskTarget): TaskReadiness {
  const frozenConnection = connections.find((item) => item.id === task.data.metadata?.queuedConnectionId)
  const frozenContext = { connectionName: frozenConnection?.displayName, modelName: frozenConnection?.modelProfiles.find((model) => model.id === task.data.metadata?.queuedModelId)?.displayName }
  const remoteStatus = task.data.metadata?.executionStatus
  const queuedNextPollAt = task.data.metadata?.queuedNextPollAt
  const queuedCapacityPosition = task.data.metadata?.queuedCapacityPosition
  const queuedRateLimitedUntil = task.data.metadata?.queuedRateLimitedUntil
  if (task.data.status === 'ready' && (!remoteStatus || remoteStatus === 'completed')) return { ...frozenContext, label: '已完成', tone: 'success', capability: readCapability(task.data.metadata?.capability), reason: '该任务已有本地完成记录。' }
  if (remoteStatus === 'running' && !task.data.metadata?.remoteTaskId && task.data.status !== 'generating') return { ...frozenContext, label: '待核对', tone: 'warning', capability: readCapability(task.data.metadata?.capability), reason: '上次调用已开始但尚无远端任务 ID，请核对服务商记录；不会自动重复生成。' }
  if (remoteStatus === 'running' || remoteStatus === 'failed' || remoteStatus === 'completed') return {
    ...frozenContext,
    label: remoteStatus === 'failed' ? '执行失败' : remoteStatus === 'completed' ? '待查询' : '生成中',
    tone: remoteStatus === 'failed' ? 'warning' : 'pending',
    capability: readCapability(task.data.metadata?.capability),
    reason: typeof task.data.metadata?.executionError === 'string' ? task.data.metadata.executionError : remoteStatus === 'completed' ? '作品已保存，可取回并写回当前节点。' : remoteStatus === 'failed' ? '执行失败，请检查服务商任务记录。' : '任务已提交；继续查询会使用原任务 ID，不会再次生成。',
  }
  if (remoteStatus === 'queued' && typeof queuedNextPollAt === 'number') {
    const position = typeof queuedCapacityPosition === 'number' ? `当前第 ${queuedCapacityPosition} 位。` : ''
    const rateLimited = typeof queuedRateLimitedUntil === 'number' && queuedRateLimitedUntil > Date.now()
    return { ...frozenContext, label: '排队中', tone: 'pending', capability: readCapability(task.data.metadata?.capability), reason: rateLimited ? `服务商暂时限流，已降低该模型提交频率；${position}恢复后会自动重试。` : `当前模型正在执行其他任务；${position}空闲后会自动提交此任务。` }
  }
  if (task.data.status === 'queued') return { ...frozenContext, label: '已冻结', tone: 'pending', capability: readCapability(task.data.metadata?.capability), reason: '任务输入已冻结为本地待提交项，尚未发送素材。' }

  const capability = readCapability(task.data.metadata?.capability)
  if (!capability) return { label: '待配置', tone: 'neutral', capability: null, reason: '任务缺少能力声明，无法安全选择模型。' }

  const matchingProfiles = connections
    .filter((connection) => connection.enabled)
    .flatMap((connection) => connection.modelProfiles
      .filter((model) => model.enabled && model.capabilities.includes(capability))
      .map((model) => ({ connection, model })))
  // An enabled switch alone is not enough to make a model a candidate. Keep
  // unconfigured profiles only for an explanatory empty state; never let one
  // hide a later, configured profile during automatic matching.
  const matches = matchingProfiles.filter(({ connection }) => Boolean(connection.credentialRef))
  const match = target ? matches.find(({ connection, model }) => connection.id === target.connectionId && model.id === target.modelId)
    : matches.find(({ connection }) => supportsExecution(connection.protocol, capability) && (connection.lastVerifiedAt || canSubmitUnprobed(connection))) ?? matches.at(0)

  if (!match) {
    const selectedWithoutCredential = target && matchingProfiles.find(({ connection, model }) =>
      connection.id === target.connectionId && model.id === target.modelId && !connection.credentialRef,
    )
    const unconfigured = selectedWithoutCredential ?? (!target ? matchingProfiles.find(({ connection }) => !connection.credentialRef) : undefined)
    return unconfigured
      ? { label: '待配置', tone: 'neutral', capability, connectionName: unconfigured.connection.displayName, modelName: unconfigured.model.displayName, connectionId: unconfigured.connection.id, modelId: unconfigured.model.id, reason: `已匹配 ${unconfigured.connection.displayName} / ${unconfigured.model.displayName}；请先在设置中配置 API Key。` }
      : { label: '待配置', tone: 'neutral', capability, reason: `未找到已启用、已配置 API Key 且声明“${capability}”能力的模型。` }
  }
  if (!supportsExecution(match.connection.protocol, capability)) return { label: '待适配', tone: 'warning', capability, connectionId: match.connection.id, modelId: match.model.id, reason: '此协议尚无该能力的执行适配器，请选择其他连接。' }
  if (!match.connection.lastVerifiedAt && !canSubmitUnprobed(match.connection)) return {
    label: '待验证',
    tone: 'warning',
    capability,
    connectionName: match.connection.displayName,
    modelName: match.model.displayName,
    connectionId: match.connection.id,
    modelId: match.model.id,
    reason: `已匹配 ${match.connection.displayName} / ${match.model.displayName}；请先在设置中成功测试连接。`,
  }

  return {
    label: '可提交',
    tone: 'pending',
    capability,
    connectionName: match.connection.displayName,
    modelName: match.model.displayName,
    connectionId: match.connection.id,
    modelId: match.model.id,
    reason: canSubmitUnprobed(match.connection) ? `已选择 ${match.connection.displayName}；密钥和额度在首次执行时验证，生成按服务商计费。` : `已匹配并验证 ${match.connection.displayName} / ${match.model.displayName}；冻结任务不会发送素材。`,
  }
}
