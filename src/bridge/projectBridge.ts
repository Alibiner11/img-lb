import { invoke, isTauri } from '@tauri-apps/api/core'
import type { Edge, Node, Viewport } from '@xyflow/react'
import type { CanvasNodeData } from '../CanvasNodes'

export const PROJECT_SCHEMA_VERSION = 1

/** A durable reference to media already stored in this project's asset folder. */
export type LocalMediaLibraryAsset = {
  assetId: string
  mediaType: string
  title: string
  sourceNodeId: string
  savedAt: string
}

export type LocalProjectDocument = {
  schemaVersion: number
  id: string
  name: string
  createdAt: string
  updatedAt: string
  nodes: Node<CanvasNodeData>[]
  edges: Edge[]
  viewport: Viewport
  /** Optional for backward compatibility with projects written before the library existed. */
  mediaLibrary?: LocalMediaLibraryAsset[]
}

export type LocalProjectSummary = Pick<LocalProjectDocument, 'id' | 'name' | 'createdAt' | 'updatedAt'> & {
  nodeCount: number
}

// Browser previews are intentionally transient. Desktop persistence always
// crosses the host IPC boundary and never uses Web Storage as a project store.
let previewDocuments: LocalProjectDocument[] = []

export async function listLocalProjects(): Promise<LocalProjectSummary[]> {
  if (!isTauri()) return previewDocuments.map(toSummary).sort(byUpdated)
  return invoke<LocalProjectSummary[]>('list_local_projects')
}

export async function loadLocalProject(id: string): Promise<LocalProjectDocument> {
  if (!isTauri()) {
    const document = previewDocuments.find((item) => item.id === id)
    if (!document) throw new Error('浏览器预览中未找到该项目。')
    return document
  }
  return invoke<LocalProjectDocument>('load_local_project', { id })
}

export async function saveLocalProject(document: LocalProjectDocument): Promise<LocalProjectDocument> {
  if (!isTauri()) {
    const saved = { ...document, updatedAt: String(Date.now()), createdAt: document.createdAt || String(Date.now()) }
    previewDocuments = [...previewDocuments.filter((item) => item.id !== saved.id), saved]
    return saved
  }
  return invoke<LocalProjectDocument>('save_local_project', { document })
}

/** Deletes only the selected project document and its private asset directory. */
export async function deleteLocalProject(id: string): Promise<void> {
  if (!isTauri()) {
    const before = previewDocuments.length
    previewDocuments = previewDocuments.filter((document) => document.id !== id)
    if (before === previewDocuments.length) throw new Error('未找到要删除的项目。')
    return
  }
  await invoke('delete_local_project', { id })
}

function toSummary(document: LocalProjectDocument): LocalProjectSummary {
  return { id: document.id, name: document.name, createdAt: document.createdAt, updatedAt: document.updatedAt, nodeCount: document.nodes.length }
}

function byUpdated(left: LocalProjectSummary, right: LocalProjectSummary) {
  return right.updatedAt.localeCompare(left.updatedAt)
}
