import { useCallback, useEffect, useState } from 'react'
import { listProviderConnections, removeProviderConnection, saveProviderConnection, testProviderConnection } from '../../bridge/providerConnectionBridge'
import type { ProviderConnection } from '../../domain'

type UseProviderConnectionsOptions = {
  onNotice: (message: string) => void
}

/**
 * Owns the renderer-side lifecycle of sanitized connection metadata.
 * Credentials cross into the host only during save and are never retained here.
 */
export function useProviderConnections({ onNotice }: UseProviderConnectionsOptions) {
  const [connections, setConnections] = useState<ProviderConnection[]>([])

  useEffect(() => {
    void listProviderConnections()
      .then(setConnections)
      // Connection metadata is auxiliary to opening a canvas. Do not cover the
      // workspace with a startup-only error; explicit connection actions still
      // surface their own result through onNotice below.
      .catch(() => setConnections([]))
  }, [onNotice])

  const createConnection = useCallback(async (connection: ProviderConnection, apiKey?: string) => {
    const saved = await saveProviderConnection(connection, apiKey)
    setConnections((current) => [...current.filter((item) => item.id !== saved.id), saved])
    onNotice('连接已保存。API Key 仅保存在 Canvas Lab 的本机私有凭据库中，不会写入项目 JSON。')
  }, [onNotice])

  const testConnection = useCallback(async (id: string): Promise<{ ok: boolean; message: string; verifiedAt?: string }> => {
    setConnections((current) => current.map((connection) => connection.id === id ? { ...connection, lastVerifiedAt: undefined } : connection))
    try {
      const result = await testProviderConnection(id)
      if (result.ok && result.verifiedAt) setConnections((current) => current.map((connection) => connection.id === id ? { ...connection, lastVerifiedAt: result.verifiedAt } : connection))
      onNotice(result.message)
      return result
    } catch (reason) {
      const result = { ok: false, message: reason instanceof Error ? reason.message : '无法测试连接。' }
      onNotice(result.message)
      return result
    }
  }, [onNotice])

  const toggleConnection = useCallback(async (connection: ProviderConnection) => {
    try {
      const previous = connections.find((item) => item.id === connection.id)
      const saved = await saveProviderConnection(connection)
      setConnections((current) => current.map((item) => item.id === saved.id ? saved : item))
      const changedModel = saved.modelProfiles.find((profile) => previous?.modelProfiles.find((item) => item.id === profile.id)?.enabled !== profile.enabled)
      onNotice(changedModel ? `${changedModel.displayName}已${changedModel.enabled ? '启用' : '停用'}。` : saved.enabled ? '连接已启用。' : '连接已停用；历史任务不会被改写。')
    } catch (reason) {
      onNotice(reason instanceof Error ? reason.message : '无法更新连接状态。')
    }
  }, [connections, onNotice])

  const deleteConnection = useCallback(async (connection: ProviderConnection) => {
    try {
      await removeProviderConnection(connection.id)
      setConnections((current) => current.filter((item) => item.id !== connection.id))
      onNotice('连接与本机保存的 API Key 已删除。')
    } catch (reason) {
      onNotice(reason instanceof Error ? reason.message : '无法删除连接。')
    }
  }, [onNotice])

  return { connections, createConnection, testConnection, toggleConnection, deleteConnection }
}
