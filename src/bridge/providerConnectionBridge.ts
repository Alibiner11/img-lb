import { invoke, isTauri } from '@tauri-apps/api/core'
import type { ProviderConnection } from '../domain'

/** The renderer may pass a key to the host once, but never retains or receives it. */
export async function listProviderConnections(): Promise<ProviderConnection[]> {
  if (!isTauri()) return []
  return invoke<ProviderConnection[]>('list_provider_connections')
}

export async function saveProviderConnection(
  connection: ProviderConnection,
  apiKey?: string,
): Promise<ProviderConnection> {
  if (!isTauri()) throw new Error('浏览器预览不保存 API Key。请从桌面应用添加连接。')
  return invoke<ProviderConnection>('save_provider_connection', { input: { ...connection, apiKey } })
}

export async function removeProviderConnection(id: string): Promise<void> {
  if (!isTauri()) throw new Error('浏览器预览没有已保存的连接。')
  await invoke('delete_provider_connection', { id })
}

export async function testProviderConnection(id: string): Promise<{ ok: boolean; message: string; verifiedAt?: string }> {
  if (!isTauri()) return { ok: false, message: '浏览器预览不会发送网络请求。' }
  return invoke('test_provider_connection', { id })
}
