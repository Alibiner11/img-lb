import { useEffect, useState } from 'react'
import { hasSynchronousImageBillingRisk, hasSynchronousVideoBillingRisk, imageGenerationReviewFields } from '../../providers/imageGeneration'
import { listProjectTasks } from '../../bridge/taskBridge'
import type { Capability, TaskSnapshot, ImageGenerationOptions } from '../../domain'
import { IconAlertTriangle, IconArrowRight, IconKey, IconX } from '@tabler/icons-react'
import type { Edge, Node } from '@xyflow/react'
import type { CanvasNodeData } from '../../CanvasNodes'
import type { ProviderConnection } from '../../domain'
import { buildTaskReview, type TaskSelection } from './taskReview'
import { supportsExecution } from '../../providers/imageGeneration'
import { isExecutableCanvasNode } from './taskNodes'

export function TaskReviewDialog({ taskId, nodes, edges, connections, onClose, onOpenSettings, onQueue }: {
  taskId: string
  nodes: Node<CanvasNodeData>[]
  edges: Edge[]
  connections: ProviderConnection[]
  onClose: () => void
  onOpenSettings: () => void
  onQueue: (taskId: string, selection?: TaskSelection) => Promise<TaskSnapshot | null>
}) {
  const [targetKey, setTargetKey] = useState('')
  const [options, setOptions] = useState<ImageGenerationOptions>({})
  const [saving, setSaving] = useState(false)
  const [frozen, setFrozen] = useState<TaskSnapshot | null>(null)
  const task = nodes.find((node) => node.id === taskId && isExecutableCanvasNode(node))
  const queuedTaskId = task?.data.metadata?.queuedTaskId
  const frozenTaskIsActive = typeof queuedTaskId === 'string'
    && (task?.data.metadata?.executionStatus === 'queued' || task?.data.metadata?.executionStatus === 'uploading' || task?.data.metadata?.executionStatus === 'running')
  useEffect(() => {
    if (!frozenTaskIsActive || typeof queuedTaskId !== 'string') { setFrozen(null); return }
    setFrozen(null)
    let cancelled = false
    const projectId = task?.data.metadata?.queuedProjectId
    if (typeof projectId === 'string') void listProjectTasks(projectId).then((snapshots) => {
      if (!cancelled) setFrozen(snapshots.find((snapshot) => snapshot.id === queuedTaskId) ?? null)
    }).catch(() => { if (!cancelled) setFrozen(null) })
    return () => { cancelled = true }
  }, [frozenTaskIsActive, queuedTaskId, task?.data.metadata?.queuedProjectId])
  useEffect(() => {
    const closeOnEscape = (event: KeyboardEvent) => {
      if (!saving && event.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', closeOnEscape)
    return () => window.removeEventListener('keydown', closeOnEscape)
  }, [onClose, saving])
  if (!task) return null
  const targets = connections.filter((connection) => connection.enabled && Boolean(connection.credentialRef) && supportsExecution(connection.protocol, task.data.metadata?.capability as Capability)).flatMap((connection) => connection.modelProfiles.filter((model) => model.enabled && model.capabilities.includes(task.data.metadata?.capability as Capability)).map((model) => ({ connection, model, key: JSON.stringify([connection.id, model.id]) })))
  const defaultReview = buildTaskReview(task, nodes, edges, connections)
  const selected = targetKey ? targets.find((item) => item.key === targetKey) : targets.find((item) => item.connection.id === defaultReview.readiness.connectionId && item.model.id === defaultReview.readiness.modelId)
  const missingTarget = targetKey ? JSON.parse(targetKey) as [string, string] : null
  const selection = selected ? { connectionId: selected.connection.id, modelId: selected.model.id, options } : missingTarget ? { connectionId: missingTarget[0], modelId: missingTarget[1], options } : undefined
  const review = buildTaskReview(task, nodes, edges, connections, selection)
  const isTextToImage = review.request?.kind === 'image-generation'
  const optionFields = isTextToImage ? imageGenerationReviewFields(selected?.connection.protocol, selected?.model.id) : []
  const wuyin = selected?.connection.protocol === 'wuyin-async-images'
  const wuyinSupportsMask = wuyin && selected?.model.id !== 'gpt-image-2.5'
  const inpaintRequest = review.request?.kind === 'image-inpaint' ? review.request : undefined
  const videoRequest = review.request?.kind === 'video-generation' ? review.request : undefined
  const setOption = (name: 'size' | 'resolution' | 'quality', value: string) => setOptions((current) => ({ ...current, [name]: value.trim() || undefined }))
  const queue = async () => { setSaving(true); try { await onQueue(task.id, selection) } finally { setSaving(false) } }

  return <div className="modal-scrim" role="dialog" aria-modal="true" aria-label="任务提交审阅">
    <div className="modal task-review-dialog">
      <div className="modal-head"><div><span className="eyebrow">提交审阅</span><h2>{review.taskTitle}</h2></div><button className="icon-button" onClick={onClose} title="关闭"><IconX size={18} /></button></div>
      <div className="task-review-body">
        {!frozenTaskIsActive && <section className="generation-options"><label>本次使用的服务商与模型<select value={selected?.key ?? ''} onChange={(event) => { setTargetKey(event.target.value); setOptions({}) }} disabled={frozenTaskIsActive}><option value="" disabled>请选择已配置的连接</option>{targets.map((item) => <option key={item.key} value={item.key}>{item.connection.displayName} / {item.model.displayName}</option>)}</select></label>
          {optionFields.includes('size') && <label>{wuyin ? '像素尺寸' : '尺寸 / 比例'}<input value={options.size ?? ''} placeholder={wuyin ? '默认 1024*1024；例如 1280*720' : '模型默认；例如 1024x1024、1536x1024'} onChange={(event) => setOption('size', event.target.value)} /></label>}
          {optionFields.includes('resolution') && <label>分辨率<input value={options.resolution ?? ''} placeholder="模型默认；例如 1k、2k、4k" onChange={(event) => setOption('resolution', event.target.value)} /></label>}
          {optionFields.includes('quality') && <label>质量<input value={options.quality ?? ''} placeholder={selected?.model.id === 'gpt-image-2.5-sunburst' ? '默认 medium；low、medium、high、xhigh、max' : wuyin ? '默认 medium；low、medium、high' : '模型默认；按模型文档填写'} onChange={(event) => setOption('quality', event.target.value)} /></label>}
          {optionFields.includes('background') && <label>背景<select value={options.background ?? ''} onChange={(event) => setOptions((current) => ({ ...current, background: event.target.value || undefined }))}><option value="">默认背景</option><option value="transparent">透明背景</option></select></label>}
          {optionFields.includes('referenceUrls') && <label>参考图 HTTPS 地址（每行一张，最多 6 张）<textarea value={(options.referenceUrls ?? []).join('\n')} onChange={(event) => setOptions((current) => ({ ...current, referenceUrls: event.target.value.split('\n') }))} onBlur={() => setOptions((current) => ({ ...current, referenceUrls: current.referenceUrls?.map((url) => url.trim()).filter(Boolean) }))} placeholder="https://example.com/reference.png" /></label>}
          {optionFields.includes('maskUrl') && <label>蒙版 HTTPS 地址（可选）<input value={options.maskUrl ?? ''} placeholder="https://example.com/mask.png" onChange={(event) => setOptions((current) => ({ ...current, maskUrl: event.target.value.trim() || undefined }))} /></label>}
          {isTextToImage && optionFields.length > 0 && <p className="task-review-note">{wuyin ? `支持公开图片 URL 作为图生图参考${wuyinSupportsMask ? '，并支持公开蒙版 URL' : ''}；画布私有图片不能上传到无音。` : selected?.connection.protocol === 'openai-compatible-images' ? '此连接只会冻结尺寸、质量与背景；不支持 resolution 或参考图。' : '连接到任务的本地图片会在执行时上传到 ToAPIs，再作为参考图使用（每张不超过 10 MB）。参数需符合所选模型文档。'} 每次生成 1 张图片。</p>}
          {hasSynchronousImageBillingRisk(selected?.connection.protocol) && (isTextToImage || inpaintRequest) && <div className="task-review-block"><IconAlertTriangle size={17} /><p>这是同步图片请求。若请求中断，服务商可能已计费且本应用无法自动查询；请先核对服务商记录，不要盲目重复提交。</p></div>}
          {hasSynchronousVideoBillingRisk(selected?.connection.protocol) && videoRequest && <div className="task-review-block"><IconAlertTriangle size={17} /><p>Google Omni Flash 在首次 Interactions 请求后才返回可恢复的 Files URI。若该首次请求中断，服务商可能已计费；请先在 Google AI Studio 核对，再决定是否重试。</p></div>}
        </section>}
        {frozenTaskIsActive && typeof queuedTaskId === 'string' && <section><h3>已冻结的请求</h3>{frozen?.id === queuedTaskId ? <><p>{connections.find((connection) => connection.id === frozen.connectionId)?.displayName ?? frozen.connectionId} / {frozen.modelId}</p><p>{frozen.request?.kind === 'text-generation' ? `文案${frozen.request.mode}` : frozen.request?.kind === 'image-generation' ? `尺寸：${frozen.request.options?.size ?? '模型默认'} · 分辨率：${frozen.request.options?.resolution ?? '模型默认'} · 质量：${frozen.request.options?.quality ?? '模型默认'} · 背景：${frozen.request.options?.background === 'transparent' ? '透明' : '默认'}` : frozen.request?.kind === 'video-generation' ? `${frozen.request.mode === 'image-to-video' ? '图生视频' : '文生视频'} · ${frozen.request.options?.aspectRatio ?? '模型默认比例'} · ${frozen.request.options?.durationSeconds ? `${frozen.request.options.durationSeconds} 秒` : '模型默认时长'} · ${frozen.request.options?.cameraMotion ?? '固定镜头'}${frozen.request.options?.generateAudio ? ' · 生成音频' : ''}` : frozen.request?.kind === 'vision-analysis' ? `${frozen.request.mode} · ${frozen.request.language}` : frozen.request?.kind === 'image-inpaint' ? '局部重绘：一张原图、透明选区 PNG 与固定保留约束已冻结。' : '旧任务未记录参数'}</p>{frozen.request?.kind === 'image-generation' && frozen.request.options?.referenceUrls?.map((url) => <p key={url} style={{ overflowWrap: 'anywhere' }}>{url}</p>)}{frozen.request?.kind === 'image-inpaint' && <><p>蒙版素材：<code>{frozen.request.maskAssetId}</code></p>{frozen.request.compositePreviewAssetId && <p>涂鸦预览：<code>{frozen.request.compositePreviewAssetId}</code></p>}<pre className="task-review-prompt">{'prompt' in frozen.request ? frozen.request.prompt : ''}</pre></>}{frozen.inputs.map((input) => <p key={input.nodeId}>{input.kind === 'text' ? input.text : `${input.kind === 'video' ? '视频' : '图片'}素材：${input.assetId}`}</p>)}</> : <p>正在读取本地任务快照；请求参数以已保存的任务记录为准。</p>}</section>}
        <section className="task-review-summary"><span>所需能力</span><strong>{review.capability ?? '未声明'}</strong><p>{review.readiness.reason}</p></section>
        {!frozenTaskIsActive && <section><h3>冻结前的输入</h3><p className="task-review-note">审阅只读取项目清单中的文本与资产引用；不会上传图片、执行网络请求或读取密钥。</p>{review.inputs.length ? <div className="task-review-inputs">{review.inputs.map((input) => <article key={input.id}><div><span>{input.kind}</span><strong>{input.title}</strong></div><p>{input.detail}</p><code>{input.id}</code></article>)}</div> : <div className="task-review-empty">没有可用于任务快照的输入。</div>}</section>}
        {inpaintRequest && <section><h3>局部重绘请求</h3><p className="task-review-note">原图保持为唯一输入。透明 PNG 蒙版交给编辑 Adapter；白色涂鸦预览仅作为可核查记录，不会替代原图。</p><p>蒙版素材：<code>{inpaintRequest.maskAssetId}</code></p>{inpaintRequest.compositePreviewAssetId && <p>涂鸦预览：<code>{inpaintRequest.compositePreviewAssetId}</code></p>}<pre className="task-review-prompt">{inpaintRequest.prompt}</pre></section>}
        {videoRequest && <section><h3>视频生成请求</h3><p className="task-review-note">{videoRequest.mode === 'image-to-video' ? '图生视频将把唯一的项目图片作为冻结输入；' : '文生视频不携带图片输入；'}实际支持的比例、时长、音频和镜头参数由所选异步视频服务决定。</p><p>比例：{videoRequest.options?.aspectRatio ?? '模型默认'} · 分辨率：{videoRequest.options?.resolution ?? '模型默认'} · 时长：{videoRequest.options?.durationSeconds ? `${videoRequest.options.durationSeconds} 秒` : '模型默认'} · 镜头：{videoRequest.options?.cameraMotion ?? '固定'} · 音频：{videoRequest.options?.generateAudio ? '生成' : '不生成'}</p><pre className="task-review-prompt">{videoRequest.prompt}</pre></section>}
        <section><h3>输入谱系</h3>{review.lineage.length ? <div className="task-review-lineage">{review.lineage.map((edge) => <span key={`${edge.sourceId}-${edge.label}`}><code>{edge.sourceId}</code><IconArrowRight size={14} />{edge.label}</span>)}</div> : <p className="task-review-note">没有显式连线；仅使用任务中记录的输入引用。</p>}</section>
        {review.blockingReason && <div className="task-review-block"><IconAlertTriangle size={17} /><p>{review.blockingReason}</p></div>}
      </div>
      <div className="modal-footer">{frozenTaskIsActive ? <button className="primary-button" onClick={onClose}>关闭只读审阅</button> : <><button className="secondary-button" onClick={onOpenSettings}><IconKey size={15} />配置连接</button><button className="primary-button" disabled={saving || Boolean(review.blockingReason)} title={review.blockingReason} onClick={() => void queue()}>{saving ? '正在冻结…' : '确认提交并生成'}</button></>}</div>
    </div>
  </div>
}
