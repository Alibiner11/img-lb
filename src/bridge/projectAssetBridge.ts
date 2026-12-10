import { invoke, isTauri } from '@tauri-apps/api/core'

const MAX_ASSET_BYTES = 30 * 1024 * 1024
const MAX_VIDEO_ASSET_BYTES = 100 * 1024 * 1024
const acceptedMediaTypes = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'video/mp4', 'video/quicktime'])

export type ImportedAsset = {
  assetId: string
  mediaType: string
  previewUrl: string
  persisted: boolean
}

type AssetInput = {
  projectId: string
  assetId: string
  mediaType: string
  base64Data: string
}

function assertSupported(file: File) {
  if (!acceptedMediaTypes.has(file.type)) throw new Error('当前仅允许导入 JPEG、PNG、WebP、GIF、MP4 或 MOV 素材。')
  const limit = file.type.startsWith('video/') ? MAX_VIDEO_ASSET_BYTES : MAX_ASSET_BYTES
  if (file.size === 0 || file.size > limit) throw new Error(`素材为空或超过 ${limit / 1024 / 1024} MB 导入上限。`)
}

function toBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onerror = () => reject(new Error('无法读取所选素材。'))
    reader.onload = () => {
      const dataUrl = typeof reader.result === 'string' ? reader.result : ''
      const marker = dataUrl.indexOf(',')
      if (marker < 0) reject(new Error('素材编码失败。'))
      else resolve(dataUrl.slice(marker + 1))
    }
    reader.readAsDataURL(file)
  })
}

export async function importProjectAsset(projectId: string, assetId: string, file: File): Promise<ImportedAsset> {
  assertSupported(file)
  if (!isTauri()) return { assetId, mediaType: file.type, previewUrl: URL.createObjectURL(file), persisted: false }

  const base64Data = await toBase64(file)
  const input: AssetInput = { projectId, assetId, mediaType: file.type, base64Data }
  await invoke('import_project_asset', { input })
  return { assetId, mediaType: file.type, previewUrl: `data:${file.type};base64,${base64Data}`, persisted: true }
}

export async function loadProjectAssetPreview(projectId: string, assetId: string, mediaType: string): Promise<string> {
  if (!isTauri()) throw new Error('浏览器预览不保留项目素材。')
  const result = await invoke<{ base64Data: string }>('read_project_asset', { input: { projectId, assetId, mediaType } })
  return `data:${mediaType};base64,${result.base64Data}`
}
