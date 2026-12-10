import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type PointerEvent, type ReactNode } from 'react'
import { Handle, Position, useReactFlow, useUpdateNodeInternals, useViewport, type NodeProps } from '@xyflow/react'
import { IconArrowsMaximize, IconCrop, IconDownload, IconEraser, IconFocus2, IconPhoto, IconPlus, IconRefresh, IconScissors, IconSparkles, IconTextCaption, IconUpload, IconVideo, IconWand, IconX, IconZoomIn } from '@tabler/icons-react'
import type { FocusMark } from './features/canvas/focusEdit'

export type CanvasNodeData = {
  title: string
  subtitle?: string
  image?: string
  body?: string
  status?: 'ready' | 'queued' | 'needs-setup' | 'generating'
  metadata?: Record<string, unknown>
}

export type FocusEditCanvasState = {
  sourceNodeId: string | null
  marks: FocusMark[]
  onTargetClick: (targetNodeId: string, position: { x: number; y: number }) => void
  onRemoveMark: (markId: string) => void
  onSelectCandidate: (markId: string, candidateIndex: number) => void
}

export type ImageEditAction = 'redraw' | 'erase' | 'multi-angle' | 'relight' | 'enhance' | 'outpaint' | 'cutout'

const FocusEditContext = createContext<FocusEditCanvasState | null>(null)

export type CanvasMediaActionState = {
  selectedNodeId: string | null
  onMediaDimensions: (nodeId: string, width: number, height: number) => void
  canUploadEmptyNode: (nodeId: string) => boolean
  onUploadToNode: (nodeId: string) => void
  onDownload: (nodeId: string) => void
  onFullscreen: (nodeId: string) => void
  onLocalMediaOperation: (nodeId: string, action: 'crop' | 'resize' | 'split' | 'video-frame') => void
  onSaveToMediaLibrary: (nodeId: string) => void
  onOpenImageEditor: (nodeId: string, action: ImageEditAction) => void
  onToggleFocusEdit: (nodeId: string) => void
  onUnavailable: (label: string) => void
}

const CanvasMediaActionContext = createContext<CanvasMediaActionState | null>(null)

export function CanvasMediaActionProvider({ value, children }: { value: CanvasMediaActionState; children: ReactNode }) {
  return <CanvasMediaActionContext.Provider value={value}>{children}</CanvasMediaActionContext.Provider>
}

function useCanvasMediaActions() {
  return useContext(CanvasMediaActionContext)
}

export function FocusEditCanvasProvider({ value, children }: { value: FocusEditCanvasState | null; children: ReactNode }) {
  return <FocusEditContext.Provider value={value}>{children}</FocusEditContext.Provider>
}

function useFocusEditCanvas() {
  return useContext(FocusEditContext)
}

/**
 * A media node must use the source frame, not a generic card ratio.  Keep the
 * accepted range deliberately broad: portrait, square, widescreen and common
 * panorama outputs are all valid canvas results, while malformed browser
 * metadata cannot collapse a node to zero size.
 */
export function resolveMediaAspectRatio(width: unknown, height: unknown): number | undefined {
  if (typeof width !== 'number' || typeof height !== 'number' || width <= 0 || height <= 0) return undefined
  const ratio = width / height
  return Number.isFinite(ratio) && ratio >= 1 / 32 && ratio <= 32 ? ratio : undefined
}

/**
 * Canvas nodes are previews, not 1:1 render targets.  Every media result is
 * scaled into this common envelope according to its ratio: it fills either
 * the usable width or height without ever importing source-pixel dimensions
 * into canvas layout.
 */
export const MEDIA_NODE_PREVIEW_BOUNDS = { width: 360, height: 300 } as const

export function getMediaPreviewFrame(aspectRatio: number | undefined): { width: number; height: number } | undefined {
  // Keep this guard here as well as in `resolveMediaAspectRatio`: this helper
  // is exported and a malformed future caller must not round a tiny or huge
  // ratio into a zero-pixel preview dimension.
  if (!aspectRatio || !Number.isFinite(aspectRatio) || aspectRatio < 1 / 32 || aspectRatio > 32) return undefined
  const { width: maxWidth, height: maxHeight } = MEDIA_NODE_PREVIEW_BOUNDS
  const maxAspectRatio = maxWidth / maxHeight
  const width = aspectRatio >= maxAspectRatio ? maxWidth : maxHeight * aspectRatio
  const height = aspectRatio >= maxAspectRatio ? maxWidth / aspectRatio : maxHeight
  return { width: Math.round(width), height: Math.round(height) }
}

function storedMediaAspectRatio(node: CanvasNodeData): number | undefined {
  return resolveMediaAspectRatio(node.metadata?.mediaWidth, node.metadata?.mediaHeight)
}

function useMediaAspectRatio(node: CanvasNodeData, nodeId: string, onMediaDimensions?: (nodeId: string, width: number, height: number) => void) {
  const storedRatio = storedMediaAspectRatio(node)
  const [measured, setMeasured] = useState<{ src: string; ratio: number } | null>(null)
  const setDimensions = useCallback((width: number, height: number) => {
    const next = resolveMediaAspectRatio(width, height)
    const src = node.image
    if (!next || !src) return
    setMeasured((current) => current && current.src === src && Math.abs(current.ratio - next) < 0.0001
      ? current
      : { src, ratio: next })
    onMediaDimensions?.(nodeId, width, height)
  }, [node.image, nodeId, onMediaDimensions])
  const onImageRef = useCallback((element: HTMLImageElement | null) => {
    // A project-asset preview can already be cached before React attaches the
    // load listener. Read its dimensions directly as well as from onLoad.
    if (element?.complete && element.naturalWidth > 0 && element.naturalHeight > 0)
      setDimensions(element.naturalWidth, element.naturalHeight)
  }, [setDimensions])
  const onVideoRef = useCallback((element: HTMLVideoElement | null) => {
    // Match the cached-image path above: loadedmetadata may have fired before
    // React reconnects a restored project preview.
    if (element && element.readyState >= HTMLMediaElement.HAVE_METADATA && element.videoWidth > 0 && element.videoHeight > 0)
      setDimensions(element.videoWidth, element.videoHeight)
  }, [setDimensions])
  const measuredRatio = measured && measured.src === node.image ? measured.ratio : undefined
  return {
    aspectRatio: storedRatio ?? measuredRatio,
    onImageRef,
    onVideoRef,
    onImageLoad: (event: React.SyntheticEvent<HTMLImageElement>) =>
      setDimensions(event.currentTarget.naturalWidth, event.currentTarget.naturalHeight),
    onVideoMetadata: (event: React.SyntheticEvent<HTMLVideoElement>) =>
      setDimensions(event.currentTarget.videoWidth, event.currentTarget.videoHeight),
  }
}

export type CanvasHandleSide = 'left' | 'right'

/** Handle travel bounds are expressed in canvas coordinates after dividing the pointer delta by zoom. */
export const HANDLE_TRAVEL_BOUNDS = {
  right: { left: 24, right: 40, top: 40, bottom: 40 },
  left: { left: 40, right: 24, top: 40, bottom: 40 },
} as const

export function resolveHandleOffset(
  side: CanvasHandleSide,
  clientDelta: { x: number; y: number },
  zoom: number,
): { x: number; y: number } | null {
  const bounds = HANDLE_TRAVEL_BOUNDS[side]
  const x = clientDelta.x / zoom
  const y = clientDelta.y / zoom
  if (x < -bounds.left || x > bounds.right || y < -bounds.top || y > bounds.bottom) return null
  return { x, y }
}

const HANDLE_RESET_TRANSITION = 'transform 0.4s cubic-bezier(0.34, 1.56, 0.64, 1)'
const HANDLE_ENTRY_TRANSITION = 'transform 0.25s cubic-bezier(0.34, 1.8, 0.64, 1)'
// The two side controls share one horizontal centreline. The 50% Y
// translation establishes that line and must survive every hover update;
// the pointer is allowed to affect the X axis only.
export const resolveHandleTransform = (x = 0) => `translate(${x}px, -50%)`

function CanvasHandleFollower({ side, children }: { side: CanvasHandleSide; children: React.ReactNode }) {
  const followerRef = useRef<HTMLDivElement>(null)
  const originRef = useRef<{ x: number; y: number } | null>(null)
  const firstMoveRef = useRef(true)
  const trackingRef = useRef(false)
  const transitionTimerRef = useRef<number | null>(null)
  const { getViewport } = useReactFlow()

  const reset = useCallback((transition: string) => {
    const element = followerRef.current
    if (!element) return
    element.style.transition = transition
    element.style.transform = resolveHandleTransform()
  }, [])

  const onWindowMouseMove = useCallback((event: MouseEvent) => {
    const element = followerRef.current
    const origin = originRef.current
    if (!element || !origin || !trackingRef.current) return

    const offset = resolveHandleOffset(
      side,
      { x: event.clientX - origin.x, y: event.clientY - origin.y },
      getViewport().zoom,
    )
    if (!offset) {
      reset(HANDLE_RESET_TRANSITION)
      return
    }
    if (firstMoveRef.current) {
      element.style.transition = HANDLE_ENTRY_TRANSITION
      firstMoveRef.current = false
      transitionTimerRef.current = window.setTimeout(() => {
        if (followerRef.current) followerRef.current.style.transition = 'none'
      }, 250)
    }
    // The canvas keeps its two connector affordances on the node centreline.
    // Pointer response is therefore horizontal only; a vertical translation
    // would visibly break the two-sided alignment.
    element.style.transform = resolveHandleTransform(offset.x)
  }, [getViewport, reset, side])

  const onMouseEnter = useCallback(() => {
    const element = followerRef.current
    if (!element) return
    element.style.transition = 'none'
    element.style.transform = resolveHandleTransform()
    const rect = element.getBoundingClientRect()
    originRef.current = { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 }
    firstMoveRef.current = true
    trackingRef.current = true
    window.removeEventListener('mousemove', onWindowMouseMove)
    window.addEventListener('mousemove', onWindowMouseMove)
  }, [onWindowMouseMove])

  const onMouseLeave = useCallback(() => {
    reset(HANDLE_RESET_TRANSITION)
    originRef.current = null
    trackingRef.current = false
    window.removeEventListener('mousemove', onWindowMouseMove)
  }, [onWindowMouseMove, reset])

  useEffect(() => () => {
    window.removeEventListener('mousemove', onWindowMouseMove)
    if (transitionTimerRef.current) window.clearTimeout(transitionTimerRef.current)
  }, [onWindowMouseMove])

  return <div
    ref={followerRef}
    className={`canvas-lab-handle-zone canvas-lab-handle-zone-${side}`}
    onMouseEnter={onMouseEnter}
    onMouseLeave={onMouseLeave}
  >
    {children}
  </div>
}

function NodePorts({ selected, isDragging = false, isConnectable = true }: { selected: boolean; isDragging?: boolean; isConnectable?: boolean }) {
  const mobileWideTouch = typeof window !== 'undefined'
    && 'ontouchend' in document
    && Math.max(window.screen.width, window.screen.height) >= 768
    && Math.max(window.screen.width, window.screen.height) <= 1366
  const port = (side: CanvasHandleSide, type: 'source' | 'target') => {
    // Zoom changes the canvas viewport only. It must never change whether a
    // node exposes its connection affordances: at every zoom level, hovering
    // the node (the CSS hover state) and selecting it can reveal both ports.
    const visible = (selected || mobileWideTouch) && isConnectable
    const forceHidden = isDragging || !isConnectable
    return <Handle
      key={side}
      id={side}
      type={type}
      position={side === 'left' ? Position.Left : Position.Right}
      style={{ background: 'transparent', border: 'none', borderRadius: 0 }}
      className="canvas-lab-node-handle"
      isConnectable={isConnectable}
    >
      <CanvasHandleFollower side={side}>
        <div className={`node-handle-plus node-handle-plus-${side} ${visible ? 'node-handle-plus-visible' : ''} ${forceHidden ? 'node-handle-plus-force-hidden' : ''}`}>
          <IconPlus size={24} className="canvas-lab-node-handle-plus-icon" />
        </div>
      </CanvasHandleFollower>
    </Handle>
  }

  return <>{port('left', 'target')}{port('right', 'source')}</>
}

function NodeShell({
  children,
  selected,
  status,
  tone = 'default',
  dragging,
  isConnectable,
  mediaSrc,
  mediaAspectRatio,
  nodeId,
  mediaKind,
  canReplaceMedia = true,
}: {
  children: React.ReactNode
  selected: boolean
  status?: CanvasNodeData['status']
  tone?: string
  dragging?: boolean
  isConnectable?: boolean
  mediaSrc?: string
  mediaAspectRatio?: number
  nodeId: string
  mediaKind?: 'image' | 'video'
  canReplaceMedia?: boolean
}) {
  const focusEdit = useFocusEditCanvas()
  const mediaActions = useCanvasMediaActions()
  // React Flow owns marquee selection while the workspace also keeps a
  // controlled selectedId for the composer. Both must expose the same node
  // affordances; otherwise a normal click opens the composer but hides the
  // media toolbar above its node.
  const isSelected = selected || mediaActions?.selectedNodeId === nodeId
  const updateNodeInternals = useUpdateNodeInternals()
  const generating = status === 'generating'
  const mediaFrame = getMediaPreviewFrame(mediaAspectRatio)
  const mediaStyle = mediaFrame && mediaAspectRatio
    ? {
        width: `${mediaFrame.width}px`,
        '--media-aspect-ratio': String(mediaAspectRatio),
      } as CSSProperties
    : undefined
  const focusSource = focusEdit?.sourceNodeId === nodeId
  const focusTarget = Boolean(focusEdit?.sourceNodeId && focusEdit.sourceNodeId !== nodeId && mediaSrc)
  useLayoutEffect(() => {
    if (!mediaFrame) return
    const frame = requestAnimationFrame(() => updateNodeInternals(nodeId))
    return () => cancelAnimationFrame(frame)
  }, [mediaFrame?.height, mediaFrame?.width, nodeId, updateNodeInternals])
  return <div className={`canvas-node canvas-lab-node-group ${tone} ${isSelected ? 'selected' : ''} ${mediaFrame ? 'has-media-aspect' : ''} ${focusSource ? 'focus-edit-source' : ''} ${focusTarget ? 'focus-edit-target' : ''}`} style={mediaStyle} data-status={status ?? 'needs-setup'} data-focus-source={focusSource || undefined}>
    <NodePorts selected={isSelected} isDragging={dragging} isConnectable={isConnectable} />
    {isSelected && mediaKind && !mediaSrc && <EmptyMediaUploadButton nodeId={nodeId} />}
    {isSelected && mediaKind && mediaSrc && <MediaNodeToolbar nodeId={nodeId} kind={mediaKind} allowUploadReplacement={canReplaceMedia} />}
    {canReplaceMedia && mediaKind && mediaSrc && <ReplaceMediaButton nodeId={nodeId} kind={mediaKind} />}
    {children}
    {generating && <GenerationInProgressOverlay mediaSrc={mediaSrc} />}
  </div>
}

/** The upload button above a selected empty node writes to that node. */
function EmptyMediaUploadButton({ nodeId }: { nodeId: string }) {
  const actions = useCanvasMediaActions()
  if (!actions || !actions.canUploadEmptyNode(nodeId)) return null
  return <button type="button" className="node-float-upload nodrag nopan" onPointerDown={(event) => event.stopPropagation()} onClick={(event) => { event.stopPropagation(); actions.onUploadToNode(nodeId) }}><IconUpload size={16} /><span>上传</span></button>
}

/** Uploaded media can be replaced through the hover control inside the node. */
function ReplaceMediaButton({ nodeId, kind }: { nodeId: string; kind: 'image' | 'video' }) {
  const actions = useCanvasMediaActions()
  if (!actions) return null
  return <button type="button" className="node-replace-media nodrag nopan" title={`替换${kind === 'video' ? '视频' : '图片'}`} aria-label={`替换${kind === 'video' ? '视频' : '图片'}`} onPointerDown={(event) => event.stopPropagation()} onClick={(event) => { event.stopPropagation(); actions.onUploadToNode(nodeId) }}><IconUpload size={16} /></button>
}

function ToolbarButton({ label, children, onClick, beta = false }: { label: string; children: ReactNode; onClick: () => void; beta?: boolean }) {
  return <button type="button" className="node-toolbar-button nodrag nopan" title={label} aria-label={label} onPointerDown={(event) => event.stopPropagation()} onClick={(event) => { event.stopPropagation(); onClick() }}>{children}{beta && <span className="node-toolbar-beta">beta</span>}</button>
}

/** Image and video toolbars have distinct action groups. */
function MediaNodeToolbar({ nodeId, kind, allowUploadReplacement }: { nodeId: string; kind: 'image' | 'video'; allowUploadReplacement: boolean }) {
  const actions = useCanvasMediaActions()
  const { zoom } = useViewport()
  const [moreOpen, setMoreOpen] = useState(false)
  const [frameMenuOpen, setFrameMenuOpen] = useState(false)
  if (!actions) return null
  const unavailable = (label: string) => () => { setMoreOpen(false); actions.onUnavailable(label) }
  const imageMore = [['扩图', '扩展图像边界'], ['擦除', '局部擦除'], ['标注', '图片标注'], ['增强', '图像增强'], ['像素尺寸', '调整像素尺寸'], ['抠图', '移除图片背景'], ['快速分割', '分割成网格图片']] as const
  const videoMore = [['影片分析', '生成场景分镜'], ['真实性检查', '检查视频真实性']] as const
  const videoFrame = [['当前帧', '从当前时间导出图片'], ['第一帧', '导出首帧'], ['最后一帧', '导出末帧']] as const
  // Keep the visible toolbar gap near 48 pixels, capped at 60 canvas pixels.
  const toolbarOffset = Math.min(48 / Math.max(zoom, 0.01), 60)
  const enterOffset = -10 / Math.max(zoom, 0.01)
  return <div className="node-media-toolbar nodrag nopan" style={{ '--canvas-lab-toolbar-gap': `${toolbarOffset}px`, '--canvas-lab-float-enter-y': `${enterOffset}px` } as CSSProperties} onPointerDown={(event) => event.stopPropagation()} onClick={(event) => event.stopPropagation()}>
    {kind === 'image' ? <>
      <div className="node-toolbar-group">
        <ToolbarButton label="裁剪" onClick={() => actions.onLocalMediaOperation(nodeId, 'crop')}><IconCrop size={20} /></ToolbarButton>
        <ToolbarButton label="多角度" onClick={() => actions.onOpenImageEditor(nodeId, 'multi-angle')}><IconFocus2 size={20} /></ToolbarButton>
        <ToolbarButton label="重绘" onClick={() => actions.onOpenImageEditor(nodeId, 'redraw')}><IconRefresh size={20} /></ToolbarButton>
        <ToolbarButton label="重打光" onClick={() => actions.onOpenImageEditor(nodeId, 'relight')}><IconWand size={20} /></ToolbarButton>
        <ToolbarButton label="更多图片编辑" onClick={() => setMoreOpen((open) => !open)}><IconPlus size={20} /></ToolbarButton>
      </div>
      {moreOpen && <ToolbarMenu items={imageMore} onChoose={(item) => item === '扩图' ? actions.onOpenImageEditor(nodeId, 'outpaint') : item === '擦除' ? actions.onOpenImageEditor(nodeId, 'erase') : item === '标注' ? actions.onToggleFocusEdit(nodeId) : item === '增强' ? actions.onOpenImageEditor(nodeId, 'enhance') : item === '像素尺寸' ? actions.onLocalMediaOperation(nodeId, 'resize') : item === '抠图' ? actions.onOpenImageEditor(nodeId, 'cutout') : item === '快速分割' ? actions.onLocalMediaOperation(nodeId, 'split') : unavailable(item)()} />}
    </> : <>
      <div className="node-toolbar-group">
        <ToolbarButton label="剪辑片段" onClick={unavailable('视频剪辑将接入已配置的视频编辑服务。')}><IconScissors size={20} /></ToolbarButton>
        <ToolbarButton label="高清放大" onClick={unavailable('视频高清放大将接入已配置的视频生成服务。')}><IconZoomIn size={20} /></ToolbarButton>
        <ToolbarButton label="替换视频" onClick={allowUploadReplacement ? () => actions.onUploadToNode(nodeId) : unavailable('视频替换将接入已配置的视频编辑服务。')}><IconRefresh size={20} /></ToolbarButton>
        <ToolbarButton label="移除视频元素" onClick={unavailable('移除视频元素将接入已配置的视频编辑服务。')}><IconEraser size={20} /></ToolbarButton>
        <ToolbarButton label="续写视频" beta onClick={unavailable('视频续写将接入已配置的视频生成服务。')}><IconWand size={20} /></ToolbarButton>
        <ToolbarButton label="多视角" beta onClick={unavailable('视频多视角将接入已配置的视频生成服务。')}><IconFocus2 size={20} /></ToolbarButton>
        <ToolbarButton label="抽取帧" onClick={() => { setMoreOpen(false); setFrameMenuOpen((open) => !open) }}><IconPhoto size={20} /></ToolbarButton>
        <ToolbarButton label="更多视频工具" onClick={() => { setFrameMenuOpen(false); setMoreOpen((open) => !open) }}><IconPlus size={20} /></ToolbarButton>
      </div>
      {frameMenuOpen && <ToolbarMenu items={videoFrame} onChoose={() => actions.onLocalMediaOperation(nodeId, 'video-frame')} />}
      {moreOpen && <ToolbarMenu items={videoMore} onChoose={unavailable} />}
    </>}
    <span className="node-toolbar-separator" />
    <div className="node-toolbar-group">
      <ToolbarButton label="保存到素材库" onClick={() => actions.onSaveToMediaLibrary(nodeId)}><IconPhoto size={20} /></ToolbarButton>
      <ToolbarButton label="下载" onClick={() => actions.onDownload(nodeId)}><IconDownload size={20} /></ToolbarButton>
      <ToolbarButton label="全屏预览" onClick={() => actions.onFullscreen(nodeId)}><IconArrowsMaximize size={20} /></ToolbarButton>
    </div>
  </div>
}

function ToolbarMenu({ items, onChoose }: { items: readonly (readonly [string, string])[]; onChoose: (label: string) => void }) {
  return <div className="node-toolbar-menu nodrag nowheel" role="menu">{items.map(([label, description]) => <button type="button" key={label} title={description} onClick={() => onChoose(label)}><span>{label}</span><small>{description}</small></button>)}</div>
}

function FocusSelectionOverlay({ nodeId }: { nodeId: string }) {
  const focusEdit = useFocusEditCanvas()
  if (!focusEdit || focusEdit.sourceNodeId === nodeId) return null
  const marks = focusEdit.marks.filter((mark) => mark.targetNodeId === nodeId)
  const selectPoint = (event: PointerEvent<HTMLDivElement>) => {
    event.preventDefault()
    event.stopPropagation()
    const rect = event.currentTarget.getBoundingClientRect()
    if (!rect.width || !rect.height) return
    focusEdit.onTargetClick(nodeId, {
      x: Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width)),
      y: Math.max(0, Math.min(1, (event.clientY - rect.top) / rect.height)),
    })
  }
  return <div className="focus-edit-overlay nodrag nowheel" aria-label="焦点编辑目标" onPointerDown={(event) => event.stopPropagation()}>
    <div className="focus-edit-hit-area" title="点击识别图片中的元素" onClick={selectPoint} />
    {marks.map((mark) => mark.isLoading
      ? <span key={mark.id} className="focus-edit-recognizing" style={{ left: `${mark.clickPosition.x * 100}%`, top: `${mark.clickPosition.y * 100}%` }}><span aria-hidden>⌛</span>识别中…</span>
      : <span key={mark.id} className="focus-edit-mark" style={{ left: `${mark.box2d[1] * 100}%`, top: `${mark.box2d[0] * 100}%`, width: `${(mark.box2d[3] - mark.box2d[1]) * 100}%`, height: `${(mark.box2d[2] - mark.box2d[0]) * 100}%` }}>
          <span className="focus-edit-label">
            {mark.candidates.length > 1
              ? <select aria-label="选择识别对象" value={mark.selectedIndex} onChange={(event) => focusEdit.onSelectCandidate(mark.id, Number(event.target.value))}>{mark.candidates.map((candidate, index) => <option key={`${candidate.labelName}-${index}`} value={index}>{candidate.labelName}</option>)}</select>
              : mark.labelName}
            <button type="button" aria-label={`移除 ${mark.labelName} 焦点选择`} onClick={() => focusEdit.onRemoveMark(mark.id)}><IconX size={12} /></button>
          </span>
        </span>)}
  </div>
}

/** The loading overlay blocks interaction while generation is in progress. */
function GenerationInProgressOverlay({ mediaSrc }: { mediaSrc?: string }) {
  return <div className="canvas-lab-node-loading" aria-label="正在生成" role="status">
    {mediaSrc ? <img src={mediaSrc} className="canvas-lab-node-loading-media" alt="" /> : <div className="canvas-lab-node-loading-empty" />}
    <div className={`canvas-lab-node-loading-shadow ${mediaSrc ? '' : 'canvas-lab-node-loading-shadow-empty'}`} />
    <div className="canvas-lab-node-loading-motion">
      <div className="canvas-lab-node-loading-stars" />
      <div className="canvas-lab-node-loading-sweep" />
      <div className="canvas-lab-node-loading-glow" />
      <div className="canvas-lab-node-loading-burst" />
      <div className="canvas-lab-node-loading-dither" />
    </div>
  </div>
}

export function resolveNodeStatus(node: CanvasNodeData) {
  const taskInfo = node.metadata?.taskInfo
  const pending = typeof taskInfo === 'object' && taskInfo !== null && !Array.isArray(taskInfo) && (taskInfo as Record<string, unknown>).status === 'pending'
  return node.status === 'generating' || node.metadata?.executionStatus === 'running' || pending ? 'generating' : node.status
}

export function ImageNode({ id, data, selected, dragging, isConnectable }: NodeProps) {
  const node = data as CanvasNodeData
  const mediaActions = useCanvasMediaActions()
  const media = useMediaAspectRatio(node, id, mediaActions?.onMediaDimensions)
  return (
    <NodeShell nodeId={id} selected={selected} status={resolveNodeStatus(node)} tone="image" dragging={dragging} isConnectable={isConnectable} mediaSrc={node.image} mediaAspectRatio={media.aspectRatio} mediaKind="image">
      <div className="node-label"><IconPhoto size={15} /> <span>{node.title}</span></div>
      <div className="node-media-frame">
        {node.image ? <><img ref={media.onImageRef} className="node-image" src={node.image} alt="画布图片素材预览" onLoad={media.onImageLoad} /><FocusSelectionOverlay nodeId={id} /></> : <div className="image-empty"><IconPhoto size={34} /></div>}
      </div>
    </NodeShell>
  )
}

export function TextNode({ id, data, selected, dragging, isConnectable }: NodeProps) {
  const node = data as CanvasNodeData
  return (
    <NodeShell nodeId={id} selected={selected} status={resolveNodeStatus(node)} tone="text" dragging={dragging} isConnectable={isConnectable}>
      <div className="node-label"><IconTextCaption size={15} /> <span>{node.title}</span><span className="node-state">提示词</span></div>
      <p className="node-prompt-preview">{node.body || '点击节点，编写生成提示词'}</p>
    </NodeShell>
  )
}

export function TaskNode({ id, data, selected, dragging, isConnectable }: NodeProps) {
  const node = data as CanvasNodeData
  const mediaActions = useCanvasMediaActions()
  const media = useMediaAspectRatio(node, id, mediaActions?.onMediaDimensions)
  const isVideo = node.metadata?.capability === 'text-to-video' || node.metadata?.capability === 'image-to-video'
  const isText = node.metadata?.capability === 'text-to-text'
  const mediaType = typeof node.metadata?.mediaType === 'string' ? node.metadata.mediaType : undefined
  const hasVideoResult = mediaType?.startsWith('video/') && Boolean(node.image)
  const hasImageResult = mediaType?.startsWith('image/') && Boolean(node.image)
  return (
    <NodeShell nodeId={id} selected={selected} status={resolveNodeStatus(node)} tone="task" dragging={dragging} isConnectable={isConnectable} mediaSrc={node.image} mediaAspectRatio={hasVideoResult || hasImageResult ? media.aspectRatio : undefined} mediaKind={hasVideoResult ? "video" : hasImageResult ? "image" : undefined} canReplaceMedia={false}>
      <div className="node-label">{isVideo ? <IconVideo size={15} /> : isText ? <IconTextCaption size={15} /> : <IconSparkles size={15} />} <span>{node.title}</span><span className="node-state">{isVideo ? '视频' : isText ? '文案' : undefined}</span></div>
      {hasVideoResult
        ? <div className="node-media-frame"><video ref={media.onVideoRef} className="video-still" src={node.image} controls preload="metadata" aria-label="生成视频预览" onLoadedMetadata={media.onVideoMetadata} onResize={media.onVideoMetadata} /></div>
        : hasImageResult
          ? <div className="node-media-frame"><img ref={media.onImageRef} className="node-image" src={node.image} alt="生成图片预览" onLoad={media.onImageLoad} /><FocusSelectionOverlay nodeId={id} /></div>
          : node.status === 'ready' && node.body
            ? <p className="node-prompt-preview">{node.body}</p>
            : <div className="node-media-frame"><div className="generation-placeholder">{isVideo ? <IconVideo size={30} /> : isText ? <IconTextCaption size={30} /> : <IconSparkles size={30} />}<span>{node.status === 'ready' ? '生成已完成' : isVideo ? '点击配置视频生成' : isText ? '点击审阅文案生成' : '点击配置生成'}</span></div></div>}
    </NodeShell>
  )
}

export function VideoNode({ id, data, selected, dragging, isConnectable }: NodeProps) {
  const node = data as CanvasNodeData
  const mediaActions = useCanvasMediaActions()
  const media = useMediaAspectRatio(node, id, mediaActions?.onMediaDimensions)
  return (
    <NodeShell nodeId={id} selected={selected} status={resolveNodeStatus(node)} tone="video" dragging={dragging} isConnectable={isConnectable} mediaSrc={node.image} mediaAspectRatio={media.aspectRatio} mediaKind="video">
      <div className="node-label"><IconVideo size={15} /> <span>{node.title}</span><span className="node-state">视频</span></div>
      <div className="node-media-frame">{node.image
        ? <video ref={media.onVideoRef} className="video-still" src={node.image} controls preload="metadata" aria-label="画布视频素材预览" onLoadedMetadata={media.onVideoMetadata} onResize={media.onVideoMetadata} />
        : <div className="video-still"><IconVideo size={34} /><span>点击配置视频生成</span></div>}</div>
    </NodeShell>
  )
}
