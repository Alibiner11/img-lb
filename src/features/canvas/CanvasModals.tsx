import { useEffect, useRef, useState } from 'react'
import { IconPhoto, IconVideo, IconX } from '@tabler/icons-react'
import { loadProjectAssetPreview } from '../../bridge/projectAssetBridge'
import type { LocalMediaLibraryAsset } from '../../bridge/projectBridge'
import { buildInpaintPrompt, inpaintPromptProblem } from './drafts'

export type VisionMode = '画面描述' | '提取画中文字（OCR）' | '生成创作提示词'
export type VisionDraft = { mode: VisionMode; language: '简体中文' | 'English' }
export type MaskStroke = { x: number; y: number; size: number }
export type InpaintDraft = {
  instruction: string
  strokes: MaskStroke[]
  /** Exact source preview used to rasterize this mask; checked again before save. */
  sourcePreview: string
  /** Transparent pixels are editable; opaque pixels must be retained. */
  mask: File
  /** Original image with white brush marks for visual review. */
  compositePreview: File
}

export type RenderedImageRect = { left: number; top: number; width: number; height: number }
export type ImageSize = { width: number; height: number }

export type LocalMediaOperation =
  | { kind: 'crop'; left: number; top: number; width: number; height: number }
  | { kind: 'resize'; width: number; height: number }
  | { kind: 'split'; rows: number; columns: number }
  | { kind: 'video-frame'; timestamp: number }

// Project assets can be 100 MB videos. The library must not base64-load every
// catalog item merely to show thumbnails; the selected item is still loaded on
// demand when the user inserts it.
const MAX_MEDIA_LIBRARY_PREVIEWS = 24

export function mediaLibraryPreviewKey(assets: LocalMediaLibraryAsset[]): string {
  return assets
    .slice(0, MAX_MEDIA_LIBRARY_PREVIEWS)
    .map((asset) => `${asset.assetId}:${asset.mediaType}`)
    .join('|')
}

/** Project-scoped catalogue UI. Media remains in the native project's asset directory. */
export function ProjectMediaLibraryModal({
  projectId,
  assets,
  onClose,
  onInsert,
}: {
  projectId: string
  assets: LocalMediaLibraryAsset[]
  onClose: () => void
  onInsert: (assetId: string) => Promise<boolean>
}) {
  const [previews, setPreviews] = useState<Record<string, string>>({})
  const [unavailable, setUnavailable] = useState<Record<string, true>>({})
  const [loading, setLoading] = useState(true)
  const [inserting, setInserting] = useState<string | null>(null)
  const previewAssets = assets.slice(0, MAX_MEDIA_LIBRARY_PREVIEWS)
  // `mediaLibrary ?? []` on a legacy project can be a new empty array on each
  // parent render. Depend on the preview inputs instead of that array identity.
  const previewKey = mediaLibraryPreviewKey(assets)
  useEscapeClose(onClose, Boolean(inserting))
  useEffect(() => {
    let cancelled = false
    setLoading(true)
    setPreviews({})
    setUnavailable({})
    void Promise.all(previewAssets.map(async (asset) => {
      try { return { assetId: asset.assetId, preview: await loadProjectAssetPreview(projectId, asset.assetId, asset.mediaType), failed: false } }
      catch { return { assetId: asset.assetId, preview: '', failed: true } }
    })).then((entries) => {
      if (cancelled) return
      setPreviews(Object.fromEntries(entries.filter((entry) => entry.preview).map((entry) => [entry.assetId, entry.preview])))
      setUnavailable(Object.fromEntries(entries.filter((entry) => entry.failed).map((entry) => [entry.assetId, true])))
    }).finally(() => { if (!cancelled) setLoading(false) })
    return () => { cancelled = true }
  }, [previewKey, projectId])
  const insert = async (assetId: string) => {
    setInserting(assetId)
    try { if (await onInsert(assetId)) onClose() }
    finally { setInserting(null) }
  }
  return <div className="modal-scrim" role="dialog" aria-modal="true" aria-label="项目素材库"><div className="modal media-library-modal"><div className="modal-head"><div><span className="eyebrow">项目素材库</span><h2>可重复插入的本地素材</h2></div><button className="icon-button" onClick={onClose} title="关闭"><IconX size={18} /></button></div><p className="media-library-note">仅记录当前项目资产目录中的引用，不会重复复制媒体文件。</p>{assets.length === 0 ? <div className="media-library-empty"><IconPhoto size={28} /><strong>素材库还是空的</strong><p>选中已有图片或视频节点，点击上方的“保存到素材库”。</p></div> : <div className="media-library-grid" aria-busy={loading}>{assets.map((asset) => {
    const preview = previews[asset.assetId]
    const isVideo = asset.mediaType.startsWith('video/')
    const failed = unavailable[asset.assetId]
    return <article className="media-library-card" key={asset.assetId}><div className="media-library-preview">{preview ? isVideo ? <video src={preview} muted preload="metadata" /> : <img src={preview} alt="" /> : <span>{isVideo ? <IconVideo size={22} /> : <IconPhoto size={22} />}</span>}</div><div><strong title={asset.title}>{asset.title}</strong><small>{failed ? '素材文件不可用' : `${isVideo ? '视频' : '图片'} · 已保存`}</small></div><button className="secondary-button" disabled={Boolean(failed) || inserting === asset.assetId} onClick={() => void insert(asset.assetId)}>{inserting === asset.assetId ? '正在插入…' : failed ? '文件不可用' : '插入画布'}</button></article>
  })}</div>}</div></div>
}

function clampPercent(value: number): number {
  return Math.max(0, Math.min(100, value))
}

/**
 * The paint target is the uncropped rendered image rect. Keeping this mapping
 * separate makes preview dots and exported natural-pixel masks use one basis.
 */
export function pointerToImagePercent(point: { clientX: number; clientY: number }, rect: RenderedImageRect): { x: number; y: number } | undefined {
  if (!rect.width || !rect.height) return undefined
  return {
    x: clampPercent(((point.clientX - rect.left) / rect.width) * 100),
    y: clampPercent(((point.clientY - rect.top) / rect.height) * 100),
  }
}

export function brushToImageWidthPercent(brushPixels: number, rect: RenderedImageRect): number | undefined {
  if (!rect.width) return undefined
  return (brushPixels / rect.width) * 100
}

/** Converts the persisted percent basis to exactly the natural-pixel basis used by Canvas export. */
export function strokeToNaturalImageGeometry(stroke: MaskStroke, image: ImageSize): { x: number; y: number; radius: number } {
  return {
    x: (stroke.x / 100) * image.width,
    y: (stroke.y / 100) * image.height,
    radius: Math.max(1, (stroke.size / 100) * image.width / 2),
  }
}

function useEscapeClose(onClose: () => void, disabled = false) {
  useEffect(() => {
    const closeOnEscape = (event: KeyboardEvent) => {
      if (!disabled && event.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', closeOnEscape)
    return () => window.removeEventListener('keydown', closeOnEscape)
  }, [disabled, onClose])
}

/** A persisted node must already have been hydrated before it can be painted. */
export function isRenderableInpaintPreview(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0 && !value.startsWith('project-asset:')
}

/** A preview is safe to paint only when it belongs to a persisted source asset. */
export function hasRenderableInpaintSourceAsset(value: { image?: unknown; metadata?: Record<string, unknown> } | undefined): value is { image: string; metadata: Record<string, unknown> & { assetId: string } } {
  return isRenderableInpaintPreview(value?.image)
    && typeof value?.metadata?.assetId === 'string'
    && value.metadata.assetId.trim().length > 0
}

function loadImage(source: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const image = new Image()
    image.onload = () => resolve(image)
    image.onerror = () => reject(new Error('无法读取原图，不能生成局部重绘素材。'))
    image.src = source
  })
}

function canvasFile(canvas: HTMLCanvasElement, name: string): Promise<File> {
  return new Promise((resolve, reject) => canvas.toBlob((blob) => {
    if (blob) resolve(new File([blob], name, { type: 'image/png' }))
    else reject(new Error('浏览器无法编码 PNG 蒙版，请更换图片后重试。'))
  }, 'image/png'))
}

/** Apply crop, resize, grid, and frame operations locally. */
export async function createLocalMediaFiles(source: string, operation: LocalMediaOperation): Promise<File[]> {
  if (operation.kind === 'video-frame') {
    const video = document.createElement('video')
    video.preload = 'auto'
    video.muted = true
    video.src = source
    await new Promise<void>((resolve, reject) => {
      // Metadata alone does not guarantee a decoded frame.  Wait for the
      // first frame so drawImage never exports a blank PNG.
      video.onloadeddata = () => resolve()
      video.onerror = () => reject(new Error('无法读取视频元数据，不能抽取帧。'))
    })
    const timestamp = Math.max(0, Math.min(Number.isFinite(video.duration) ? Math.max(0, video.duration - 0.001) : 0, operation.timestamp))
    if (timestamp > 0) await new Promise<void>((resolve, reject) => {
      video.onseeked = () => resolve()
      video.onerror = () => reject(new Error('视频定位失败，不能抽取该帧。'))
      video.currentTime = timestamp
    })
    if (!video.videoWidth || !video.videoHeight) throw new Error('视频没有可用画面尺寸，不能抽取帧。')
    const canvas = document.createElement('canvas')
    canvas.width = video.videoWidth
    canvas.height = video.videoHeight
    const context = canvas.getContext('2d')
    if (!context) throw new Error('当前环境不支持 Canvas 2D，不能抽取视频帧。')
    context.drawImage(video, 0, 0, canvas.width, canvas.height)
    return [await canvasFile(canvas, `视频帧-${Math.round(timestamp * 1000)}ms.png`)]
  }

  const image = await loadImage(source)
  if (!image.naturalWidth || !image.naturalHeight) throw new Error('原图没有有效像素尺寸，不能处理。')
  const render = async (left: number, top: number, width: number, height: number, name: string) => {
    const canvas = document.createElement('canvas')
    canvas.width = Math.max(1, Math.round(width))
    canvas.height = Math.max(1, Math.round(height))
    const context = canvas.getContext('2d')
    if (!context) throw new Error('当前环境不支持 Canvas 2D，不能处理图片。')
    context.drawImage(image, left, top, width, height, 0, 0, canvas.width, canvas.height)
    return canvasFile(canvas, name)
  }

  if (operation.kind === 'crop') {
    const left = Math.round(Math.max(0, Math.min(100, operation.left)) / 100 * image.naturalWidth)
    const top = Math.round(Math.max(0, Math.min(100, operation.top)) / 100 * image.naturalHeight)
    const width = Math.round(Math.max(1, Math.min(100 - operation.left, operation.width)) / 100 * image.naturalWidth)
    const height = Math.round(Math.max(1, Math.min(100 - operation.top, operation.height)) / 100 * image.naturalHeight)
    return [await render(left, top, Math.min(width, image.naturalWidth - left), Math.min(height, image.naturalHeight - top), '裁剪图片.png')]
  }
  if (operation.kind === 'resize') {
    const canvas = document.createElement('canvas')
    canvas.width = Math.max(1, Math.round(operation.width))
    canvas.height = Math.max(1, Math.round(operation.height))
    const context = canvas.getContext('2d')
    if (!context) throw new Error('当前环境不支持 Canvas 2D，不能调整像素尺寸。')
    context.drawImage(image, 0, 0, canvas.width, canvas.height)
    return [await canvasFile(canvas, `${canvas.width}×${canvas.height}.png`)]
  }
  const rows = Math.max(1, Math.min(4, Math.round(operation.rows)))
  const columns = Math.max(1, Math.min(4, Math.round(operation.columns)))
  const files: File[] = []
  for (let row = 0; row < rows; row += 1) for (let column = 0; column < columns; column += 1) {
    const left = Math.floor(column * image.naturalWidth / columns)
    const right = Math.floor((column + 1) * image.naturalWidth / columns)
    const top = Math.floor(row * image.naturalHeight / rows)
    const bottom = Math.floor((row + 1) * image.naturalHeight / rows)
    files.push(await render(left, top, right - left, bottom - top, `切片-${row + 1}-${column + 1}.png`))
  }
  return files
}

/** Keep both the visual preview and the transparent PNG mask as project assets. Image edit adapters consume the mask. */
export async function buildInpaintFiles(imageSource: string, strokes: MaskStroke[]): Promise<Pick<InpaintDraft, 'mask' | 'compositePreview'>> {
  const image = await loadImage(imageSource)
  const width = image.naturalWidth
  const height = image.naturalHeight
  if (!width || !height) throw new Error('原图没有有效像素尺寸，不能生成局部重绘蒙版。')

  const composite = document.createElement('canvas')
  composite.width = width
  composite.height = height
  const compositeContext = composite.getContext('2d')
  const mask = document.createElement('canvas')
  mask.width = width
  mask.height = height
  const maskContext = mask.getContext('2d')
  if (!compositeContext || !maskContext) throw new Error('当前浏览器不支持 Canvas 2D，不能生成局部重绘蒙版。')

  compositeContext.drawImage(image, 0, 0, width, height)
  // For OpenAI-compatible edit APIs, opaque areas are preserved and the
  // transparent brush areas are eligible for replacement.
  maskContext.fillStyle = '#000'
  maskContext.fillRect(0, 0, width, height)
  for (const stroke of strokes) {
    const { x, y, radius } = strokeToNaturalImageGeometry(stroke, { width, height })
    compositeContext.save()
    compositeContext.globalAlpha = 0.6
    compositeContext.fillStyle = '#fff'
    compositeContext.beginPath()
    compositeContext.arc(x, y, radius, 0, Math.PI * 2)
    compositeContext.fill()
    compositeContext.restore()
    maskContext.save()
    maskContext.globalCompositeOperation = 'destination-out'
    maskContext.beginPath()
    maskContext.arc(x, y, radius, 0, Math.PI * 2)
    maskContext.fill()
    maskContext.restore()
  }
  const [maskFile, compositeFile] = await Promise.all([
    canvasFile(mask, 'inpaint-mask.png'),
    canvasFile(composite, 'combined.png'),
  ])
  return { mask: maskFile, compositePreview: compositeFile }
}

export function VisionModal({ image, onClose, onCreate }: { image: string; onClose: () => void; onCreate: (draft: VisionDraft) => void }) {
  const [mode, setMode] = useState<VisionMode>('画面描述')
  const [language, setLanguage] = useState<VisionDraft['language']>('简体中文')
  useEscapeClose(onClose)
  return <div className="modal-scrim" role="dialog" aria-modal="true" aria-label="创建图生文任务"><div className="modal"><div className="modal-head"><div><span className="eyebrow">图生文</span><h2>先审阅，再发送图片</h2></div><button className="icon-button" onClick={onClose} title="关闭"><IconX size={18} /></button></div><div className="vision-grid"><img src={image} alt="待分析图片" /><div><label>分析方式</label><div className="mode-buttons">{(['画面描述', '提取画中文字（OCR）', '生成创作提示词'] as VisionMode[]).map((item) => <button key={item} className={mode === item ? 'active' : ''} onClick={() => setMode(item)}>{item}</button>)}</div><label>输出语言<select value={language} onChange={(event) => setLanguage(event.target.value as VisionDraft['language'])}><option>简体中文</option><option>English</option></select></label><div className="callout">{mode === '生成创作提示词' ? '输出是模型推断的可编辑草案，不是对原始提示词或版权信息的还原。' : '创建草稿不会发送图片；提交前仍需选择已验证视觉能力的模型。'}</div></div></div><div className="modal-footer"><button className="secondary-button" onClick={onClose}>取消</button><button className="primary-button" onClick={() => onCreate({ mode, language })}>创建分析草稿</button></div></div></div>
}

export function LocalMediaOperationModal({
  image,
  mediaKind,
  action,
  onClose,
  onSubmit,
}: {
  image: string
  mediaKind: 'image' | 'video'
  action: 'crop' | 'resize' | 'split' | 'video-frame'
  onClose: () => void
  onSubmit: (operation: LocalMediaOperation) => Promise<void>
}) {
  const [imageSize, setImageSize] = useState<ImageSize | null>(null)
  const [left, setLeft] = useState(0)
  const [top, setTop] = useState(0)
  const [width, setWidth] = useState(100)
  const [height, setHeight] = useState(100)
  const [targetWidth, setTargetWidth] = useState(0)
  const [targetHeight, setTargetHeight] = useState(0)
  const [rows, setRows] = useState(2)
  const [columns, setColumns] = useState(2)
  const [duration, setDuration] = useState(0)
  const [timestamp, setTimestamp] = useState(0)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  useEscapeClose(onClose, saving)
  useEffect(() => {
    let cancelled = false
    if (mediaKind === 'video') {
      const video = document.createElement('video')
      video.preload = 'metadata'
      video.onloadedmetadata = () => {
        if (!cancelled) {
          const next = Number.isFinite(video.duration) ? Math.max(0, video.duration) : 0
          setDuration(next)
          setTimestamp(next / 2)
        }
      }
      video.onerror = () => { if (!cancelled) setError('无法读取视频时长。') }
      video.src = image
      return () => { cancelled = true; video.src = '' }
    }
    const source = new Image()
    source.onload = () => {
      if (!cancelled && source.naturalWidth && source.naturalHeight) {
        setImageSize({ width: source.naturalWidth, height: source.naturalHeight })
        setTargetWidth(source.naturalWidth)
        setTargetHeight(source.naturalHeight)
      }
    }
    source.onerror = () => { if (!cancelled) setError('无法读取图片尺寸。') }
    source.src = image
    return () => { cancelled = true }
  }, [image, mediaKind])
  const submit = async () => {
    let operation: LocalMediaOperation
    if (action === 'crop') operation = { kind: 'crop', left, top, width, height }
    else if (action === 'resize') operation = { kind: 'resize', width: targetWidth, height: targetHeight }
    else if (action === 'split') operation = { kind: 'split', rows, columns }
    else operation = { kind: 'video-frame', timestamp }
    setSaving(true)
    setError('')
    try { await onSubmit(operation); onClose() }
    catch (reason) { setError(reason instanceof Error ? reason.message : '无法创建派生素材。') }
    finally { setSaving(false) }
  }
  const title = action === 'crop' ? '裁剪图片' : action === 'resize' ? '调整像素尺寸' : action === 'split' ? '快速分割' : '抽取视频帧'
  const disabled = saving || Boolean(error && !imageSize && action !== 'video-frame') || (action === 'resize' && (!targetWidth || !targetHeight))
  return <div className="modal-scrim" role="dialog" aria-modal="true" aria-label={title}><div className="modal local-media-modal"><div className="modal-head"><div><span className="eyebrow">本地媒体工具</span><h2>{title}</h2></div><button className="icon-button" onClick={onClose} title="关闭"><IconX size={18} /></button></div><div className="vision-grid"><div className="local-media-preview"><img src={image} alt={title} /></div><div className="local-media-controls">
    {action === 'crop' && <><p className="callout">以原图百分比裁剪；输出会成为一个新图片节点并保留来源连线。</p><label>左侧 <output>{left}%</output><input type="range" min="0" max="99" value={left} onChange={(event) => { const next = Number(event.target.value); setLeft(next); setWidth((value) => Math.min(value, 100 - next)) }} /></label><label>顶部 <output>{top}%</output><input type="range" min="0" max="99" value={top} onChange={(event) => { const next = Number(event.target.value); setTop(next); setHeight((value) => Math.min(value, 100 - next)) }} /></label><label>宽度 <output>{width}%</output><input type="range" min="1" max={100 - left} value={width} onChange={(event) => setWidth(Number(event.target.value))} /></label><label>高度 <output>{height}%</output><input type="range" min="1" max={100 - top} value={height} onChange={(event) => setHeight(Number(event.target.value))} /></label></>}
    {action === 'resize' && <><p className="callout">使用 Canvas 本地重采样，不会调用模型服务；横纵比由你明确设置。</p><label>宽度（px）<input type="number" min="1" max="8192" value={targetWidth || ''} onChange={(event) => setTargetWidth(Number(event.target.value))} /></label><label>高度（px）<input type="number" min="1" max="8192" value={targetHeight || ''} onChange={(event) => setTargetHeight(Number(event.target.value))} /></label>{imageSize && <p className="form-note">原图：{imageSize.width}×{imageSize.height}px</p>}</>}
    {action === 'split' && <><p className="callout">按均匀网格切成独立 PNG；每张切片都会成为来源图片的下游节点。</p><label>行数 <select value={rows} onChange={(event) => setRows(Number(event.target.value))}>{[2, 3, 4].map((value) => <option key={value} value={value}>{value}</option>)}</select></label><label>列数 <select value={columns} onChange={(event) => setColumns(Number(event.target.value))}>{[2, 3, 4].map((value) => <option key={value} value={value}>{value}</option>)}</select></label><p className="form-note">将生成 {rows * columns} 张图片。</p></>}
    {action === 'video-frame' && <><p className="callout">从指定时间定位并导出 PNG 帧；输出成为来源视频的下游图片节点。</p><label>时间点 <output>{timestamp.toFixed(2)}s</output><input type="range" min="0" max={Math.max(0, duration)} step="0.01" value={timestamp} onChange={(event) => setTimestamp(Number(event.target.value))} /></label><p className="form-note">视频时长：{duration.toFixed(2)}s</p></>}
    {error && <p className="form-note" role="alert">{error}</p>}
  </div></div><div className="modal-footer"><button className="secondary-button" onClick={onClose}>取消</button><button className="primary-button" disabled={disabled} onClick={() => void submit()}>{saving ? '正在处理…' : '生成派生素材'}</button></div></div></div>
}

export function InpaintModal({ image, onClose, onSubmit, initialInstruction = '' }: { image: string; onClose: () => void; onSubmit: (draft: InpaintDraft) => Promise<void>; initialInstruction?: string }) {
  const [brush, setBrush] = useState(36)
  const [strokes, setStrokes] = useState<MaskStroke[]>([])
  const [painting, setPainting] = useState(false)
  const [instruction, setInstruction] = useState(initialInstruction)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const [imageSize, setImageSize] = useState<ImageSize | null>(null)
  const paintingRef = useRef(false)
  useEscapeClose(onClose, saving)
  useEffect(() => {
    let cancelled = false
    const source = new Image()
    source.onload = () => {
      if (!cancelled && source.naturalWidth && source.naturalHeight) setImageSize({ width: source.naturalWidth, height: source.naturalHeight })
    }
    source.onerror = () => { if (!cancelled) setError('无法读取原图尺寸，不能绘制精确的局部重绘蒙版。') }
    source.src = image
    return () => { cancelled = true }
  }, [image])
  useEffect(() => setInstruction(initialInstruction), [image, initialInstruction])
  const addStroke = (event: React.PointerEvent<HTMLDivElement>) => {
    const box = event.currentTarget.getBoundingClientRect()
    const point = pointerToImagePercent(event, box)
    const size = brushToImageWidthPercent(brush, box)
    if (!point || size === undefined) return
    setStrokes((current) => [...current, {
      ...point,
      size,
    }])
  }
  const finish = () => { paintingRef.current = false; setPainting(false) }
  const submit = async () => {
    if (!instruction.trim() || strokes.length === 0) return
    const promptProblem = inpaintPromptProblem(instruction)
    if (promptProblem) { setError(promptProblem); return }
    setSaving(true)
    setError('')
    try {
      // Validate before rasterizing or importing either generated project asset.
      buildInpaintPrompt(instruction)
      const files = await buildInpaintFiles(image, strokes)
      await onSubmit({ instruction: instruction.trim(), strokes, sourcePreview: image, ...files })
      onClose()
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '无法创建局部重绘素材。')
    } finally {
      setSaving(false)
    }
  }
  const promptProblem = instruction.trim() ? inpaintPromptProblem(instruction) : undefined
  const previewHeightPercent = (stroke: MaskStroke) => imageSize ? stroke.size * imageSize.width / imageSize.height : stroke.size
  const paintReady = Boolean(imageSize)
  return <div className="modal-scrim" role="dialog" aria-modal="true" aria-label="局部重绘蒙版"><div className="modal inpaint-modal"><div className="modal-head"><div><span className="eyebrow">局部重绘</span><h2>绘制受影响区域</h2></div><button className="icon-button" onClick={onClose} title="关闭"><IconX size={18} /></button></div><div className="inpaint-body"><div className="mask-stage" style={{ minHeight: 0 }}><div aria-busy={!paintReady} style={{ position: 'relative', width: '100%', aspectRatio: imageSize ? `${imageSize.width} / ${imageSize.height}` : '1 / 1', touchAction: 'none', userSelect: 'none', cursor: paintReady ? 'crosshair' : 'wait' }} onPointerDown={paintReady ? (event) => { if (event.button !== 0) return; event.currentTarget.setPointerCapture(event.pointerId); paintingRef.current = true; setPainting(true); addStroke(event) } : undefined} onPointerMove={paintReady ? (event) => { if (paintingRef.current) addStroke(event) } : undefined} onPointerUp={finish} onPointerCancel={finish}><img src={image} alt="用于局部重绘的原图" style={{ width: '100%', height: '100%', objectFit: 'fill', pointerEvents: 'none' }} />{strokes.map((stroke, index) => <span key={index} className="mask-dot" style={{ left: `${stroke.x}%`, top: `${stroke.y}%`, width: `${stroke.size}%`, height: `${previewHeightPercent(stroke)}%`, background: 'rgb(255 255 255 / 60%)', borderColor: 'rgb(255 255 255 / 85%)' }} />)}</div></div><div className="mask-controls"><div className="callout">原图以完整比例显示，不会裁切。白色半透明涂鸦会作为可核查预览保存；透明 PNG 蒙版供实际局部编辑调用。智能元素识别需要另行配置 Segmentation Provider。</div><label>笔刷大小 <output>{brush}px</output><input type="range" min="12" max="100" value={brush} onChange={(event) => setBrush(Number(event.target.value))} /></label><label>编辑指令<textarea value={instruction} onChange={(event) => setInstruction(event.target.value)} placeholder="例如：将杯子改为磨砂钴蓝陶瓷" rows={4} aria-describedby="inpaint-prompt-limit" /></label><p id="inpaint-prompt-limit" className="form-note">固定保留约束也会计入上限；完整提示词最多 10,000 个字符。{promptProblem && <span role="alert">{promptProblem}</span>}</p><button className="secondary-button" onClick={() => setStrokes([])}>清除蒙版</button>{error && <p className="form-note" role="alert">{error}</p>}<p className="form-note">提交前会列出原图、透明蒙版、涂鸦预览、指令和模型参数；创建草稿本身不会发送图片。</p></div></div><div className="modal-footer"><button className="secondary-button" onClick={onClose}>取消</button><button className="primary-button" disabled={saving || !paintReady || Boolean(promptProblem) || !instruction.trim() || strokes.length === 0} onClick={() => void submit()}>{saving ? '正在创建私有素材…' : painting ? '继续绘制后提交' : '保留为任务草稿'}</button></div></div></div>
}
