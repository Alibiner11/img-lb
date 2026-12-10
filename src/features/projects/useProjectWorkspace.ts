import { useCallback, useEffect, useRef, useState } from 'react'
import { type Connection, type Node, type OnConnect, type OnEdgesChange, type OnNodesChange, type Viewport, type XYPosition, useEdgesState, useNodesState } from '@xyflow/react'
import { isTauri } from '@tauri-apps/api/core'
import { importProjectAsset, loadProjectAssetPreview } from '../../bridge/projectAssetBridge'
import { deleteLocalProject, type LocalProjectDocument, type LocalProjectSummary, listLocalProjects, loadLocalProject, saveLocalProject } from '../../bridge/projectBridge'
import { listProjectTasks } from '../../bridge/taskBridge'
import type { CanvasNodeData } from '../../CanvasNodes'
import type { TaskSnapshot } from '../../domain'
import { newId } from '../../shared/id'
import { initialEdges, initialNodes, createProjectDocument } from './projectSeed'
import { useCanvasHistory } from './useCanvasHistory'
import { reconcileFrozenTaskNodes } from './taskRecovery'
import { serialSaver } from './projectPersistence'
import { appendCanvasConnection } from '../canvas/canvasConnection'
import { isValidCanvasConnection } from '../canvas/nodeGraph'
import { injectTaskResult, isExecutableCanvasNode } from '../tasks/taskNodes'
import { saveMediaLibraryAsset } from './mediaLibrary'

const localSaveLabel = isTauri() ? '已保存到本机' : '浏览器预览（未落盘）'

function assetReference(data: CanvasNodeData): { assetId: string; mediaType: string } | null {
  const metadata = data.metadata
  if (typeof metadata?.assetId !== 'string' || typeof metadata.mediaType !== 'string') return null
  return { assetId: metadata.assetId, mediaType: metadata.mediaType }
}

function nodesForPersistence(nodes: Node<CanvasNodeData>[]): Node<CanvasNodeData>[] {
  return nodes.map((node) => {
    const asset = assetReference(node.data)
    if (!asset) return node
    return { ...node, data: { ...node.data, image: `project-asset:${asset.assetId}` } }
  })
}

async function hydrateAssetPreviews(projectId: string, nodes: Node<CanvasNodeData>[]): Promise<Node<CanvasNodeData>[]> {
  if (!isTauri()) return nodes
  return Promise.all(nodes.map(async (node) => {
    const asset = assetReference(node.data)
    if (!asset) return node
    try {
      return { ...node, data: { ...node.data, image: await loadProjectAssetPreview(projectId, asset.assetId, asset.mediaType) } }
    } catch {
      return { ...node, data: { ...node.data, image: undefined, subtitle: '项目素材不可用 · 请重新导入' } }
    }
  }))
}

export function useProjectWorkspace({ onNotice }: { onNotice: (message: string) => void }) {
  const [nodes, setNodes, applyNodesChange] = useNodesState(initialNodes)
  const [edges, setEdges, applyEdgesChange] = useEdgesState(initialEdges)
  const [project, setProject] = useState<LocalProjectDocument | null>(null)
  const [projects, setProjects] = useState<LocalProjectSummary[]>([])
  const [viewport, setViewport] = useState<Viewport>({ x: 0, y: 0, zoom: 1 })
  const [projectStatus, setProjectStatus] = useState('正在载入项目…')
  const [projectReady, setProjectReady] = useState(false)
  const bootstrapped = useRef(false)
  const activeProjectId = useRef<string | null>(null)
  const navigation = useRef(0)
  const saveTimer = useRef<number | undefined>(undefined)
  const persist = useRef(serialSaver(saveLocalProject))
  const currentDocument = useRef({ project, nodes, edges, viewport, projectReady })
  currentDocument.current = { project, nodes, edges, viewport, projectReady }
  const currentNodes = useRef(nodes)
  currentNodes.current = nodes
  const { undo, redo, canUndo, canRedo, resetHistory, ignoreNextChange } = useCanvasHistory(nodes, edges, setNodes, setEdges)

  const onNodesChange: OnNodesChange<Node<CanvasNodeData>> = useCallback((changes) => {
    if (changes.length > 0 && changes.every((change) => change.type === 'select')) ignoreNextChange()
    applyNodesChange(changes)
  }, [applyNodesChange, ignoreNextChange])

  const onEdgesChange: OnEdgesChange = useCallback((changes) => {
    if (changes.length > 0 && changes.every((change) => change.type === 'select')) ignoreNextChange()
    applyEdgesChange(changes)
  }, [applyEdgesChange, ignoreNextChange])

  const activateProject = useCallback(async (document: LocalProjectDocument, requestId: number) => {
    if (navigation.current !== requestId) return false
    activeProjectId.current = null
    setProjectReady(false)
    // A damaged queue record must not prevent the project canvas from opening.
    const snapshots = await listProjectTasks(document.id).catch(() => [])
    // First merge completed task metadata into its original owner, then hydrate
    // the owner asset. This makes image/video recovery follow the same
    // node-injection path as a live completion.
    const reconciledNodes = reconcileFrozenTaskNodes(document.nodes, snapshots)
    const hydratedNodes = await hydrateAssetPreviews(document.id, reconciledNodes)
    if (navigation.current !== requestId) return false
    activeProjectId.current = document.id
    setProject(document)
    resetHistory(hydratedNodes, document.edges)
    setNodes(hydratedNodes)
    setEdges(document.edges)
    setViewport(document.viewport)
    setProjectStatus(localSaveLabel)
    setProjectReady(true)
    return true
  }, [resetHistory, setEdges, setNodes])

  const refreshProjects = useCallback(async () => {
    const summaries = await listLocalProjects()
    setProjects(summaries)
    return summaries
  }, [])

  useEffect(() => {
    if (bootstrapped.current) return
    bootstrapped.current = true
    const requestId = ++navigation.current
    void (async () => {
      try {
        const summaries = await refreshProjects()
        const document = summaries[0] ? await loadLocalProject(summaries[0].id) : await saveLocalProject(createProjectDocument('海边陶瓷系列', initialNodes, initialEdges))
        await activateProject(document, requestId)
        await refreshProjects()
      } catch (reason) {
        if (navigation.current !== requestId) return
        setProjectStatus('项目加载失败')
        onNotice(reason instanceof Error ? reason.message : '无法读取本地项目。')
      }
    })()
  }, [activateProject, onNotice, refreshProjects])

  const saveCurrentProject = useCallback(async (expectedProjectId?: string) => {
    window.clearTimeout(saveTimer.current)
    const state = currentDocument.current
    if (!state.projectReady || !state.project || activeProjectId.current !== state.project.id || (expectedProjectId && expectedProjectId !== state.project.id)) {
      if (expectedProjectId) throw new Error('项目已切换或尚未载入，请重新打开任务审阅。')
      await persist.current.flush()
      return
    }
    const saved = await persist.current({ ...state.project, nodes: nodesForPersistence(state.nodes), edges: state.edges, viewport: state.viewport })
    setProjects((current) => [{ id: saved.id, name: saved.name, createdAt: saved.createdAt, updatedAt: saved.updatedAt, nodeCount: saved.nodes.length }, ...current.filter((item) => item.id !== saved.id)])
    if (activeProjectId.current !== saved.id) return
    // Saving must not undo a rename made while IPC was in flight.
    setProject((current) => current?.id === saved.id ? { ...current, updatedAt: saved.updatedAt } : current)
    setProjectStatus(localSaveLabel)
  }, [])

  useEffect(() => {
    if (!projectReady || !project) return
    setProjectStatus('保存中…')
    const savingProjectId = project.id
    saveTimer.current = window.setTimeout(() => {
      void saveCurrentProject(savingProjectId).catch((reason) => {
        if (activeProjectId.current !== savingProjectId) return
        setProjectStatus('保存失败')
        onNotice(reason instanceof Error ? reason.message : '本地项目保存失败。')
      })
    }, 550)
    return () => window.clearTimeout(saveTimer.current)
  }, [edges, nodes, onNotice, project?.createdAt, project?.id, project?.name, projectReady, viewport, saveCurrentProject])

  const onConnect: OnConnect = useCallback((connection: Connection) => {
    if (!isValidCanvasConnection(currentNodes.current, currentDocument.current.edges, connection)) {
      onNotice('该连线缺少可消费的来源、目标，或与现有输入重复。')
      return
    }
    setEdges((current) => appendCanvasConnection(current, connection))
  }, [onNotice, setEdges])

  const renameProject = useCallback((name: string) => {
    const normalized = name.trim()
    if (!normalized || normalized.length > 120) return false
    setProject((current) => current ? { ...current, name: normalized } : current)
    return true
  }, [])

  /** Rename any project from the project library without opening it on canvas. */
  const renameStoredProject = useCallback(async (id: string, name: string) => {
    const normalized = name.trim()
    if (!normalized || normalized.length > 120) return false
    try {
      const active = currentDocument.current.project
      if (active?.id === id) await saveCurrentProject(id)
      const document = active?.id === id ? currentDocument.current.project : await loadLocalProject(id)
      if (!document) return false
      const saved = await persist.current({ ...document, name: normalized })
      setProjects((current) => [{ id: saved.id, name: saved.name, createdAt: saved.createdAt, updatedAt: saved.updatedAt, nodeCount: saved.nodes.length }, ...current.filter((item) => item.id !== saved.id)])
      setProject((current) => current?.id === saved.id ? { ...current, name: saved.name, updatedAt: saved.updatedAt } : current)
      onNotice('项目名称已更新。')
      return true
    } catch (reason) {
      onNotice(reason instanceof Error ? reason.message : '重命名项目失败。')
      return false
    }
  }, [onNotice, saveCurrentProject])

  const deleteStoredProject = useCallback(async (id: string) => {
    try {
      const wasActive = currentDocument.current.project?.id === id
      // `persist` serializes saves, but an earlier autosave can still be in
      // flight when the user confirms deletion.  Drain it before deleting so
      // that an older write cannot recreate the project directory afterward.
      window.clearTimeout(saveTimer.current)
      await persist.current.flush()
      if (wasActive) {
        activeProjectId.current = null
        setProjectReady(false)
      }
      await deleteLocalProject(id)
      setProjects((current) => current.filter((item) => item.id !== id))
      if (wasActive) {
        setProject(null)
        setNodes([])
        setEdges([])
        setProjectStatus('项目已删除')
      }
      onNotice('项目已删除；项目清单、私有素材和本地任务记录已移除。')
      return true
    } catch (reason) {
      activeProjectId.current = currentDocument.current.project?.id ?? null
      if (currentDocument.current.project?.id === id) setProjectReady(true)
      onNotice(reason instanceof Error ? reason.message : '删除项目失败。')
      return false
    }
  }, [onNotice, setEdges, setNodes])

  const openProject = useCallback(async (id: string) => {
    const requestId = ++navigation.current
    const saving = saveCurrentProject()
    activeProjectId.current = null
    setProjectReady(false)
    try {
      await saving
      if (navigation.current !== requestId) return false
      return await activateProject(await loadLocalProject(id), requestId)
    } catch (reason) {
      if (navigation.current !== requestId) return false
      activeProjectId.current = currentDocument.current.project?.id ?? null
      setProjectReady(true)
      onNotice(reason instanceof Error ? reason.message : '无法打开本地项目。')
      return false
    }
  }, [activateProject, onNotice, saveCurrentProject])

  const createProject = useCallback(async () => {
    const requestId = ++navigation.current
    const saving = saveCurrentProject()
    activeProjectId.current = null
    setProjectReady(false)
    try {
      await saving
      if (navigation.current !== requestId) return false
      const document = await saveLocalProject(createProjectDocument('未命名画布'))
      if (!await activateProject(document, requestId)) return false
      await refreshProjects()
      if (navigation.current !== requestId) return false
      onNotice(isTauri() ? '已创建空白本地项目。' : '已创建空白预览项目。')
      return true
    } catch (reason) {
      if (navigation.current !== requestId) return false
      activeProjectId.current = currentDocument.current.project?.id ?? null
      setProjectReady(true)
      onNotice(reason instanceof Error ? reason.message : '无法创建本地项目。')
      return false
    }
  }, [activateProject, onNotice, refreshProjects, saveCurrentProject])

  const addImageAsset = useCallback(async (file: File, position?: XYPosition) => {
    if (!project) {
      onNotice('项目尚未载入完成，暂时不能导入素材。')
      return
    }
    const isVideo = file.type === 'video/mp4' || file.type === 'video/quicktime'
    if (!file.type.startsWith('image/') && !isVideo) {
      onNotice('仅支持导入 JPEG、PNG、WebP、GIF、MP4 或 MOV 素材。')
      return
    }
    try {
      const targetProjectId = project.id
      const asset = await importProjectAsset(targetProjectId, newId('asset'), file)
      if (activeProjectId.current !== targetProjectId) {
        onNotice('项目已切换，素材没有加入当前画布；请在原项目中重新导入。')
        return
      }
      setNodes((current) => [...current, {
        id: newId(isVideo ? 'video' : 'image'),
        type: isVideo ? 'video' : 'image',
        // CanvasWorkspace resolves this to a visible flow-space coordinate
        // before the native file picker opens. Keep a deterministic fallback
        // only for callers outside the canvas surface.
        position: position ?? { x: 200 + current.length * 26, y: 560 },
        data: {
          title: file.name,
          image: asset.previewUrl,
          subtitle: asset.persisted ? '已复制到项目资产目录' : '浏览器预览 · 未落盘',
          status: 'ready',
          metadata: asset.persisted ? { assetId: asset.assetId, mediaType: asset.mediaType } : undefined,
        },
      }])
      onNotice(asset.persisted ? '素材已复制进项目资产目录，并以引用方式写入画布。' : '已作为浏览器预览素材导入；关闭预览后不会保留。')
    } catch (reason) {
      onNotice(reason instanceof Error ? reason.message : '无法导入所选素材。')
    }
  }, [onNotice, project, setNodes])

  // Replace only the media source. Keep the node identity, edges, and prompt.
  const replaceMediaAsset = useCallback(async (file: File, nodeId: string) => {
    if (!project) {
      onNotice('项目尚未载入完成，暂时不能导入素材。')
      return
    }
    const target = nodes.find((node) => node.id === nodeId)
    if (!target || (target.type !== 'image' && target.type !== 'video')) {
      onNotice('要替换的媒体节点已不存在。')
      return
    }
    const isVideo = file.type === 'video/mp4' || file.type === 'video/quicktime'
    if (!file.type.startsWith('image/') && !isVideo) {
      onNotice('仅支持导入 JPEG、PNG、WebP、GIF、MP4 或 MOV 素材。')
      return
    }
    if ((target.type === 'video') !== isVideo) {
      onNotice(target.type === 'video' ? '视频节点只能替换为 MP4 或 MOV。' : '图片节点只能替换为图片素材。')
      return
    }
    try {
      const targetProjectId = project.id
      const asset = await importProjectAsset(targetProjectId, newId('asset'), file)
      if (activeProjectId.current !== targetProjectId) {
        onNotice('项目已切换，素材没有替换当前节点；请在原项目中重试。')
        return
      }
      const replacementMetadata = { ...target.data.metadata }
      if (asset.persisted) {
        replacementMetadata.assetId = asset.assetId
        replacementMetadata.mediaType = asset.mediaType
      } else {
        // A browser-only preview has no stable local source. Retaining the
        // previous asset reference would make a later image-edit request use
        // pixels from the old file while the canvas shows the new one.
        delete replacementMetadata.assetId
        delete replacementMetadata.mediaType
      }
      setNodes((current) => current.map((node) => node.id !== nodeId ? node : {
        ...node,
        data: {
          ...node.data,
          title: file.name,
          image: asset.previewUrl,
          subtitle: asset.persisted ? '已替换为项目资产' : '浏览器预览 · 未落盘',
          status: 'ready',
          metadata: replacementMetadata,
        },
      }))
      onNotice(asset.persisted ? '已替换节点素材，连接与提示词保持不变。' : '已替换为浏览器预览素材；关闭预览后不会保留。')
    } catch (reason) {
      onNotice(reason instanceof Error ? reason.message : '无法替换所选素材。')
    }
  }, [nodes, onNotice, project, setNodes])

  /** Local media tools create a connected result node and preserve the source pixels. */
  const addDerivedImageAssets = useCallback(async (sourceNodeId: string, files: File[], operation: string) => {
    if (!project) throw new Error('项目尚未载入完成，暂时不能创建派生素材。')
    const source = currentNodes.current.find((node) => node.id === sourceNodeId)
    if (!source?.data.image || (source.type !== 'image' && source.type !== 'video')) throw new Error('来源媒体节点已不存在或没有可用内容。')
    if (!files.length || files.some((file) => !file.type.startsWith('image/'))) throw new Error('派生操作没有产生有效的图片素材。')
    const targetProjectId = project.id
    const imported = await Promise.all(files.map((file) => importProjectAsset(targetProjectId, newId('asset'), file)))
    if (activeProjectId.current !== targetProjectId) throw new Error('项目已切换，派生素材没有加入当前画布；请重试。')
    const spacing = 80
    const nodeWidth = 260
    const columns = Math.max(1, Math.ceil(Math.sqrt(imported.length)))
    const derived = imported.map((asset, index) => ({
      id: newId('image'),
      type: 'image' as const,
      position: {
        x: source.position.x + 420 + (index % columns) * (nodeWidth + spacing),
        y: source.position.y + Math.floor(index / columns) * (nodeWidth + spacing),
      },
      selected: index === 0,
      data: {
        title: imported.length === 1 ? `${source.data.title} · ${operation}` : `${source.data.title} · ${operation} ${index + 1}`,
        image: asset.previewUrl,
        subtitle: asset.persisted ? `${operation} · 已写入项目资产` : `${operation} · 浏览器预览未落盘`,
        status: 'ready' as const,
        metadata: asset.persisted ? { assetId: asset.assetId, mediaType: asset.mediaType, sourceNodeId, derivedOperation: operation } : { sourceNodeId, derivedOperation: operation },
      },
    }))
    setNodes((current) => [...current.map((node) => node.selected ? { ...node, selected: false } : node), ...derived])
    setEdges((current) => [...current, ...derived.map((node, index) => ({
      id: newId('edge'), source: sourceNodeId, target: node.id, label: operation, type: 'default' as const,
      data: { order: index },
    }))])
    onNotice(imported.every((asset) => asset.persisted) ? `${operation}已完成，结果已作为来源节点的下游素材保存。` : `${operation}已完成，但浏览器预览不会把结果写入磁盘。`)
  }, [onNotice, project, setEdges, setNodes])

  /**
   * Save a durable *reference* to the node's project asset. The asset itself
   * was already copied into the private project folder when it was imported or
   * generated; saving it to the library must not copy its bytes again.
   */
  const saveNodeToMediaLibrary = useCallback(async (nodeId: string) => {
    const state = currentDocument.current
    if (!state.projectReady || !state.project || activeProjectId.current !== state.project.id) {
      onNotice('项目尚未载入完成，暂时不能保存到素材库。')
      return false
    }
    const node = currentNodes.current.find((candidate) => candidate.id === nodeId && (candidate.type === 'image' || candidate.type === 'video'))
    const asset = node ? assetReference(node.data) : null
    if (!node || !asset) {
      onNotice('该节点没有可持久化的项目素材；浏览器预览素材不能加入素材库。')
      return false
    }
    const nextLibrary = saveMediaLibraryAsset(state.project.mediaLibrary, {
      assetId: asset.assetId,
      mediaType: asset.mediaType,
      title: node.data.title.trim() || (node.type === 'video' ? '未命名视频' : '未命名图片'),
      sourceNodeId: node.id,
    })
    if (!nextLibrary.added) {
      onNotice('该素材已在当前项目素材库中。')
      return true
    }
    const nextProject = { ...state.project, mediaLibrary: nextLibrary.assets }
    try {
      const saved = await persist.current({ ...nextProject, nodes: nodesForPersistence(state.nodes), edges: state.edges, viewport: state.viewport })
      if (activeProjectId.current !== saved.id) return false
      setProject((current) => current?.id === saved.id ? { ...current, mediaLibrary: saved.mediaLibrary ?? nextLibrary.assets, updatedAt: saved.updatedAt } : current)
      setProjects((current) => [{ id: saved.id, name: saved.name, createdAt: saved.createdAt, updatedAt: saved.updatedAt, nodeCount: saved.nodes.length }, ...current.filter((item) => item.id !== saved.id)])
      setProjectStatus(localSaveLabel)
      onNotice('已保存到当前项目素材库。')
      return true
    } catch (reason) {
      onNotice(reason instanceof Error ? reason.message : '保存到素材库失败。')
      return false
    }
  }, [onNotice])

  /** Reuse the saved asset by reference and make an independent, selectable canvas node. */
  const addMediaLibraryAssetToCanvas = useCallback(async (assetId: string) => {
    const state = currentDocument.current
    const projectId = state.project?.id
    const libraryAsset = state.project?.mediaLibrary?.find((asset) => asset.assetId === assetId)
    if (!projectId || activeProjectId.current !== projectId || !libraryAsset) {
      onNotice('该素材库条目已不可用；请重新打开当前项目。')
      return false
    }
    try {
      const preview = await loadProjectAssetPreview(projectId, libraryAsset.assetId, libraryAsset.mediaType)
      if (activeProjectId.current !== projectId) return false
      const isVideo = libraryAsset.mediaType.startsWith('video/')
      setNodes((current) => [...current.map((node) => node.selected ? { ...node, selected: false } : node), {
        id: newId(isVideo ? 'video' : 'image'),
        type: isVideo ? 'video' : 'image',
        position: { x: 220 + current.length * 28, y: 500 + (current.length % 4) * 24 },
        selected: true,
        data: {
          title: libraryAsset.title,
          image: preview,
          subtitle: '来自项目素材库',
          status: 'ready',
          metadata: { assetId: libraryAsset.assetId, mediaType: libraryAsset.mediaType, sourceLibraryNodeId: libraryAsset.sourceNodeId },
        },
      }])
      onNotice('已从项目素材库插入画布。')
      return true
    } catch (reason) {
      onNotice(reason instanceof Error ? reason.message : '无法读取素材库文件。')
      return false
    }
  }, [onNotice, setNodes])

  const addTextNode = useCallback((position: XYPosition) => {
    setNodes((current) => [...current, {
      id: newId('note'),
      type: 'text',
      position,
      data: { title: '文本笔记', body: '在这里写下灵感、约束或生成提示词。', subtitle: '本地画布笔记' },
    }])
  }, [setNodes])

  const updateTextNode = useCallback((id: string, body: string) => {
    if (body.length > 10_000) {
      onNotice('单个文本节点最多可输入 10,000 个字符。')
      return
    }
    setNodes((current) => current.map((node) => node.id === id && node.type === 'text'
      ? { ...node, data: { ...node.data, body } }
      : node))
  }, [onNotice, setNodes])

  const updateNodeData = useCallback((id: string, patch: Partial<CanvasNodeData>) => {
    if (typeof patch.body === 'string' && patch.body.length > 10_000) {
      onNotice('单个节点的提示词最多可输入 10,000 个字符。')
      return
    }
    setNodes((current) => current.map((node) => node.id === id
      ? { ...node, data: { ...node.data, ...patch, metadata: patch.metadata ?? node.data.metadata } }
      : node))
  }, [onNotice, setNodes])

  const markTaskQueued = useCallback((id: string, queuedTaskId: string) => {
    setNodes((current) => current.map((node) => node.id === id && isExecutableCanvasNode(node)
      ? { ...node, data: { ...node.data, status: 'queued', metadata: { ...node.data.metadata, queuedTaskId, queuedProjectId: activeProjectId.current } } }
      : node))
  }, [setNodes])

  // Mark the node as pending just before invoking the adapter. Queued snapshots have not started a provider request.
  const markTaskRunning = useCallback((id: string, queuedTaskId: string) => {
    setNodes((current) => current.map((node) => {
      const isTextTask = node.data.metadata?.capability === 'text-to-text'
      if (node.id !== id || !isExecutableCanvasNode(node)) return node
      return {
        ...node,
        data: {
          ...node.data,
          status: 'generating' as const,
          metadata: {
            ...node.data.metadata,
            queuedTaskId,
            executionStatus: 'running',
            executionError: undefined,
            ...(isTextTask ? { taskInfo: { status: 'pending', taskId: '', injectType: 'text' } } : {}),
          },
        },
      }
    }))
  }, [setNodes])

  const markTaskUnqueued = useCallback((id: string) => {
    setNodes((current) => current.map((node) => {
      if (node.id !== id || !isExecutableCanvasNode(node)) return node
      const { queuedTaskId: _queuedTaskId, ...metadata } = node.data.metadata ?? {}
      return { ...node, data: { ...node.data, status: 'needs-setup', metadata } }
    }))
  }, [setNodes])

  const completeVisionTask = useCallback((taskId: string, content: string, snapshotId: string) => {
    if (!project?.id || activeProjectId.current !== project.id) return false
    const task = currentNodes.current.find((node) => node.id === taskId && isExecutableCanvasNode(node))
    if (!task) return false
    // Persist vision task state and output on the node that owns the task, preserving its edges.
    setNodes((current) => injectTaskResult(current, taskId, { kind: 'text', content, taskId: snapshotId, subtitle: '分析完成 · 结果已写入当前节点' }))
    return true
  }, [project?.id, setNodes])

  const completeTextTask = useCallback((taskId: string, content: string, snapshotId: string) => {
    if (!project?.id || activeProjectId.current !== project.id) return false
    const task = currentNodes.current.find((node) => (
      node.id === taskId
      && isExecutableCanvasNode(node)
      && node.data.metadata?.capability === 'text-to-text'
    ))
    if (!task) return false
    // Write text back to the submitting node and retain the snapshot ID as its task ID.
    setNodes((current) => injectTaskResult(current, taskId, {
      kind: 'text',
      content,
      taskId: snapshotId,
      subtitle: '文案生成完成 · 可编辑',
    }))
    return true
  }, [project?.id, setNodes])

  const applyTaskSnapshot = useCallback((snapshot: TaskSnapshot) => {
    if (activeProjectId.current !== snapshot.projectId) return
    setNodes((current) => reconcileFrozenTaskNodes(current, [snapshot]))
  }, [setNodes])

  const completeImageTask = useCallback(async (taskId: string, assetId: string, mediaType: string) => {
    const projectId = project?.id
    if (!projectId) return false
    if (activeProjectId.current !== projectId) return false
    const preview = await loadProjectAssetPreview(projectId, assetId, mediaType)
    if (activeProjectId.current !== projectId) return false
    const task = currentNodes.current.find((node) => node.id === taskId && isExecutableCanvasNode(node))
    if (!task) return false
    setNodes((current) => injectTaskResult(current, taskId, { kind: 'media', preview, assetId, mediaType, subtitle: '生成完成 · 结果已写入当前节点' }))
    return true
  }, [project?.id, setNodes])

  const completeVideoTask = useCallback(async (taskId: string, assetId: string, mediaType: string) => {
    const projectId = project?.id
    if (!projectId || activeProjectId.current !== projectId) return false
    const preview = await loadProjectAssetPreview(projectId, assetId, mediaType)
    if (activeProjectId.current !== projectId) return false
    const task = currentNodes.current.find((node) => node.id === taskId && isExecutableCanvasNode(node))
    if (!task) return false
    setNodes((current) => injectTaskResult(current, taskId, { kind: 'media', preview, assetId, mediaType, subtitle: '视频生成完成 · 结果已写入当前节点' }))
    return true
  }, [project?.id, setNodes])

  return { nodes, setNodes, onNodesChange, edges, setEdges, onEdgesChange, project, projects, viewport, setViewport, projectStatus, saveCurrentProject, onConnect, renameProject, renameStoredProject, deleteStoredProject, openProject, createProject, addImageAsset, replaceMediaAsset, addDerivedImageAssets, saveNodeToMediaLibrary, addMediaLibraryAssetToCanvas, addTextNode, updateTextNode, updateNodeData, markTaskQueued, markTaskRunning, markTaskUnqueued, completeVisionTask, completeTextTask, completeImageTask, completeVideoTask, applyTaskSnapshot, undo, redo, canUndo, canRedo }
}
