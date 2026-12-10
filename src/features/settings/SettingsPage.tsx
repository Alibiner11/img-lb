import { useMemo, useState } from 'react'
import {
  IconAdjustments, IconApi, IconArrowLeft, IconChevronRight,
  IconCircleCheck, IconEdit, IconKey, IconLoader2, IconPlus, IconRefresh,
  IconSettings, IconTrash, IconX,
} from '@tabler/icons-react'
import type { Capability, ModelProfile, ProviderConnection, ProviderProtocol } from '../../domain'
import { PROVIDER_PRESETS } from '../../providers/imageGeneration'
import { protocolMeta } from '../../providers/contracts'

type SettingsSection = 'connections' | 'models'
type SetupStage = 'choose' | 'details'
type TestResult = { ok: boolean; message: string; verifiedAt?: string }
type FormTarget = { connection: ProviderConnection; model?: ModelProfile }
type ConnectionForm = {
  connectionName: string
  modelName: string
  baseUrl: string
  modelId: string
  apiKey: string
  protocol: ProviderProtocol
  capabilities: Capability[]
  timeoutMs: string
  maxConcurrentTasks: string
}

const capabilityLabels: Record<Capability, string> = {
  'text-to-text': '文案生成',
  'text-to-image': '文生图',
  'text-to-video': '文生视频',
  'image-to-video': '图生视频',
  'image-to-text': '图生文',
  ocr: 'OCR',
  'prompt-extraction': '提示词提取',
  'image-inpaint': '局部重绘',
  segmentation: '智能选区',
}
const manualChoices: Array<{ title: string; protocol: ProviderProtocol; capabilities: Capability[]; hint: string }> = [
  { title: 'OpenAI 兼容图片接口', protocol: 'openai-compatible-images', capabilities: ['text-to-image'], hint: '标准 images/generations 文生图接口' },
  { title: 'OpenAI 兼容图片编辑接口', protocol: 'openai-compatible-images', capabilities: ['text-to-image', 'image-inpaint'], hint: '仅用于同时支持 images/generations 与 images/edits 的端点' },
  { title: 'OpenAI 兼容视觉接口', protocol: 'openai-compatible-vision', capabilities: ['image-to-text'], hint: '视觉分析接口；OCR 与提示词提取由任务模式选择' },
  { title: '无音科技 Wan 3.0 视频接口', protocol: 'wuyin-async-video', capabilities: ['text-to-video'], hint: '官方异步文生视频；图生视频仅支持服务商可访问的公开 URL' },
  { title: 'ToAPIs 视频接口', protocol: 'toapis-async-video', capabilities: ['text-to-video', 'image-to-video'], hint: '统一异步视频接口；图生视频会先上传画布私有图片，再传给 ToAPIs' },
  { title: '通用异步视频服务', protocol: 'async-video-task', capabilities: ['text-to-video', 'image-to-video'], hint: '仅用于已安装并注册的异步视频 Adapter' },
]

const emptyForm = (): ConnectionForm => ({
  connectionName: '', modelName: '', baseUrl: '', modelId: '', apiKey: '',
  protocol: 'openai-compatible-images', capabilities: ['text-to-image'], timeoutMs: '15000', maxConcurrentTasks: '1',
})

function formFromPreset(preset: (typeof PROVIDER_PRESETS)[number]): ConnectionForm {
  return { connectionName: preset.name, modelName: preset.model, baseUrl: preset.baseUrl, modelId: preset.model, apiKey: '', protocol: preset.protocol, capabilities: preset.capabilities, timeoutMs: '15000', maxConcurrentTasks: '1' }
}

function formFromManual(choice: (typeof manualChoices)[number]): ConnectionForm {
  return { connectionName: choice.title, modelName: '', baseUrl: '', modelId: '', apiKey: '', protocol: choice.protocol, capabilities: choice.capabilities, timeoutMs: '15000', maxConcurrentTasks: '1' }
}

function formFromExisting(connection: ProviderConnection, model?: ModelProfile): ConnectionForm {
  const selected = model ?? connection.modelProfiles[0]
  return { connectionName: connection.displayName, modelName: selected?.displayName ?? '', baseUrl: connection.baseUrl, modelId: selected?.id ?? '', apiKey: '', protocol: connection.protocol, capabilities: selected?.capabilities ?? [], timeoutMs: String(connection.timeoutMs ?? 15000), maxConcurrentTasks: String(selected?.maxConcurrentTasks ?? connection.maxConcurrentTasks ?? 1) }
}

export function configurableCapabilities(protocol: ProviderProtocol): Capability[] {
  const capabilities = protocolMeta(protocol).capabilities
  return capabilities === 'any' ? [] : capabilities
}

export function initialCapabilitiesForNewModel(protocol: ProviderProtocol): Capability[] {
  const capabilities = configurableCapabilities(protocol)
  if (capabilities.length === 1) return capabilities
  // The ToAPIs catalogue proves that a model is available to this key, but it
  // does not say that it supports the optional mask-edit contract. Do not copy
  // an unrelated existing inpaint profile into a newly added image model.
  if (protocol === 'toapis-async-images') return ['text-to-image']
  // ToAPIs' public model catalogue proves an ID is available, but does not
  // consistently describe every video reference/extension mode. A newly
  // added video model therefore starts with the universally documented,
  // lowest-assumption capability rather than inheriting image-to-video from
  // another profile on the same connection.
  if (protocol === 'toapis-async-video') return ['text-to-video']
  return []
}

function statusText(connection: ProviderConnection) {
  if (connection.lastVerifiedAt) return '已验证'
  if (connection.credentialRef) return '已保存凭证'
  return '需要凭证'
}

function CapabilityTags({ capabilities }: { capabilities: Capability[] }) {
  return <span className="capability-tags">{capabilities.map((capability) => <span key={capability}>{capabilityLabels[capability]}</span>)}</span>
}

export function SettingsPage({ connections, onAdd, onTest, onToggle, onRemove, onBack, createId }: {
  connections: ProviderConnection[]
  onAdd: (connection: ProviderConnection, apiKey?: string) => Promise<void>
  onTest: (id: string) => Promise<TestResult>
  onToggle: (connection: ProviderConnection) => Promise<void>
  onRemove: (connection: ProviderConnection) => Promise<void>
  onBack: () => void
  createId: () => string
}) {
  const [section, setSection] = useState<SettingsSection>('connections')
  const [stage, setStage] = useState<SetupStage | null>(null)
  const [formTarget, setFormTarget] = useState<FormTarget | null>(null)
  const [form, setForm] = useState<ConnectionForm>(emptyForm)
  const [testResult, setTestResult] = useState<TestResult | null>(null)
  const [error, setError] = useState('')
  const [saving, setSaving] = useState(false)
  const [testing, setTesting] = useState(false)
  const [pendingRemoval, setPendingRemoval] = useState<string | null>(null)

  const configuredModels = useMemo(() => connections.flatMap((connection) => connection.modelProfiles.map((profile) => ({ connection, profile }))), [connections])
  const stats = useMemo(() => ({
    services: connections.length,
    models: configuredModels.length,
    enabled: configuredModels.filter(({ connection, profile }) => connection.enabled && profile.enabled && Boolean(connection.credentialRef)).length,
    verified: connections.filter((connection) => Boolean(connection.lastVerifiedAt)).length,
  }), [configuredModels, connections])
  const selectedLabel = form.connectionName || '新服务'
  const isNewConnection = formTarget === null
  const availableCapabilities = configurableCapabilities(form.protocol)
  const inlineStatus = error
    ? <p className="field-status failure" role="alert">{error}</p>
    : testResult
      ? testResult.ok
        ? <div className="field-status success" role="status"><IconCircleCheck size={16} /><p>{testResult.message}</p></div>
        : <p className="field-status failure" role="status">{testResult.message}</p>
      : null

  const resetDialog = () => { setStage(null); setFormTarget(null); setForm(emptyForm()); setTestResult(null); setError('') }
  const openProviderChooser = () => { setFormTarget(null); setForm(emptyForm()); setTestResult(null); setError(''); setStage('choose') }
  const choosePreset = (preset: (typeof PROVIDER_PRESETS)[number]) => { setForm(formFromPreset(preset)); setTestResult(null); setError(''); setStage('details') }
  const chooseManual = (choice: (typeof manualChoices)[number]) => { setForm(formFromManual(choice)); setTestResult(null); setError(''); setStage('details') }
  const editModel = (connection: ProviderConnection, model: ModelProfile) => { setFormTarget({ connection, model }); setForm(formFromExisting(connection, model)); setTestResult(null); setError(''); setStage('details') }
  const addModel = (connection: ProviderConnection) => { const next = formFromExisting(connection); setFormTarget({ connection }); setForm({ ...next, modelName: '', modelId: '', capabilities: initialCapabilitiesForNewModel(connection.protocol) }); setTestResult(null); setError(''); setStage('details') }
  const toggleConnection = (connection: ProviderConnection) => { void onToggle({ ...connection, enabled: !connection.enabled }) }
  const toggleModel = (connection: ProviderConnection, modelId: string) => { void onToggle({ ...connection, enabled: true, modelProfiles: connection.modelProfiles.map((profile) => profile.id === modelId ? { ...profile, enabled: !profile.enabled } : profile) }) }
  const toggleFormCapability = (capability: Capability) => setForm((current) => ({
    ...current,
    capabilities: current.capabilities.includes(capability)
      ? current.capabilities.filter((item) => item !== capability)
      : [...current.capabilities, capability],
  }))

  const saveDetails = async () => {
    const timeoutMs = Number(form.timeoutMs)
    const maxConcurrentTasks = Number(form.maxConcurrentTasks)
    if (!form.connectionName.trim() || !form.baseUrl.trim() || !form.modelId.trim()) { setError('请完成服务地址和模型 ID。'); return }
    if (form.capabilities.length === 0) { setError('请至少选择一项此模型可执行的能力。'); return }
    if (isNewConnection && !form.apiKey.trim()) { setError('首次添加服务需要 API Key。'); return }
    if (!Number.isInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 30000) { setError('超时需为 1,000 至 30,000 毫秒。'); return }
    if (!Number.isInteger(maxConcurrentTasks) || maxConcurrentTasks < 1 || maxConcurrentTasks > 16) { setError('并发任务数需为 1 至 16。'); return }
    const model: ModelProfile = { id: form.modelId.trim(), displayName: form.modelId.trim(), capabilities: form.capabilities, enabled: formTarget?.model?.enabled ?? true, parameterSchema: {}, limits: {}, maxConcurrentTasks }
    const currentConnection = formTarget?.connection
    const connection: ProviderConnection = currentConnection ? {
      ...currentConnection,
      displayName: form.connectionName.trim(),
      baseUrl: form.baseUrl.trim(),
      timeoutMs,
      modelProfiles: formTarget?.model ? currentConnection.modelProfiles.map((profile) => profile.id === formTarget.model!.id ? model : profile) : [...currentConnection.modelProfiles, model],
    } : {
      id: createId(), displayName: form.connectionName.trim(), protocol: form.protocol, baseUrl: form.baseUrl.trim(), enabled: true, timeoutMs, maxConcurrentTasks, modelProfiles: [model],
    }
    try {
      setSaving(true); setError('')
      await onAdd(connection, form.apiKey.trim() || undefined)
      setSaving(false); setTesting(true)
      setTestResult(await onTest(connection.id))
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '无法保存连接。')
    } finally {
      setSaving(false); setTesting(false)
    }
  }

  return <section className="settings-page settings-redesign">
    <div className="settings-workspace">
      <aside className="settings-sidebar" aria-label="设置分区">
        <div className="settings-sidebar-head"><button className="back-button" onClick={onBack} title="返回画布"><IconArrowLeft size={17} /></button><h1>设置</h1></div>
        <nav className="settings-nav">
          <span className="settings-nav-label">模型与服务</span>
          <button className={section === 'connections' ? 'active' : ''} onClick={() => setSection('connections')}><span className="settings-nav-item-content"><IconApi size={17} />服务 API</span></button>
          <button className={section === 'models' ? 'active' : ''} onClick={() => setSection('models')}><span className="settings-nav-item-content"><IconSettings size={17} />模型配置</span></button>
        </nav>
        <p className="settings-sidebar-note"><IconKey size={14} />API Key 仅保存在 Canvas Lab 的本机私有凭据库，不会写入项目或任务记录。</p>
      </aside>
      <main className="settings-main"><div className="settings-content">
        {stage !== 'choose' && (section === 'connections' ? <>
          <div className="settings-section-head"><div><h2>服务 API</h2><span>管理服务端点、凭证、连接状态与执行策略。</span></div><button className="primary-button" onClick={openProviderChooser}><IconPlus size={17} />添加服务</button></div>
          <section className="settings-stats" aria-label="服务配置概览"><div><span>已连接服务</span><strong>{stats.services}</strong></div><div><span>已配置模型</span><strong>{stats.models}</strong></div><div><span>可供画布选择</span><strong>{stats.enabled}</strong></div><div><span>已验证连接</span><strong>{stats.verified}</strong></div></section>
          {connections.length === 0 ? <div className="connection-empty refined-empty"><span className="empty-icon"><IconKey size={21} /></span><h3>还没有服务连接</h3><p>先添加一个 API 服务，再选择能在画布中使用的模型能力。</p><button className="secondary-button" onClick={openProviderChooser}>添加第一个服务</button></div> :
            <div className="service-connection-list">{connections.map((connection) => <article className="service-connection" key={connection.id}>
              <div className="service-connection-main"><div className="service-connection-title"><strong>{connection.displayName}</strong><span className={connection.lastVerifiedAt ? 'connection-status verified' : 'connection-status'}>{statusText(connection)}</span></div><p className="service-connection-protocol">{protocolMeta(connection.protocol).label}</p><code>{connection.baseUrl}</code><div className="service-connection-models">{connection.modelProfiles.map((profile) => <span key={profile.id}><b>{profile.displayName}</b><CapabilityTags capabilities={profile.capabilities} /></span>)}</div></div>
              <div className="service-connection-actions"><label className="switch-control" title={connection.enabled ? '停用连接' : '启用连接'}><input type="checkbox" aria-label={`${connection.displayName}${connection.enabled ? '已启用' : '已停用'}`} checked={connection.enabled} onChange={() => toggleConnection(connection)} /><span /></label><button className="text-button" onClick={() => void onTest(connection.id)}><IconRefresh size={15} />测试</button><button className="text-button" onClick={() => addModel(connection)}><IconPlus size={15} />添加模型</button><button className="icon-button remove-button" onClick={() => setPendingRemoval(connection.id)} title="删除连接"><IconTrash size={15} /></button></div>
              {pendingRemoval === connection.id && <div className="connection-delete-confirmation"><span>删除会同时移除本机保存的 API Key，历史任务不会被改写。</span><button className="text-button danger-button" onClick={() => { void onRemove(connection); setPendingRemoval(null) }}>确认删除</button><button className="text-button" onClick={() => setPendingRemoval(null)}>取消</button></div>}
            </article>)}</div>}
        </> : <>
          <div className="settings-section-head"><div><h2>模型配置</h2><span>为已连接服务管理模型 ID、可用能力和任务启停。</span></div></div>
          {connections.length === 0 ? <div className="connection-empty refined-empty"><span className="empty-icon"><IconAdjustments size={21} /></span><h3>尚未连接服务 API</h3><p>模型配置依附于服务连接。请先添加服务 API，再为它添加模型。</p><button className="secondary-button" onClick={() => setSection('connections')}>前往服务 API</button></div> :
            <div className="model-service-list">{connections.map((connection) => <section className="model-service-group" key={connection.id}><header className="model-service-header"><div><strong>{connection.displayName}</strong><span>{protocolMeta(connection.protocol).label}</span></div><button className="text-button" onClick={() => addModel(connection)}><IconPlus size={15} />添加模型</button></header><div className="model-capability-list">{connection.modelProfiles.map((profile) => {
              const enabled = connection.enabled && profile.enabled
              const selectable = enabled && Boolean(connection.credentialRef)
              const stateLabel = !enabled ? '已停用' : selectable ? '可用于任务' : '待配置 API'
              return <article className="model-capability-card" key={profile.id}><div className="model-capability-copy"><div><strong>{profile.displayName}</strong><span className={selectable ? 'model-state enabled' : 'model-state'}>{stateLabel}</span></div><CapabilityTags capabilities={profile.capabilities} /></div><div className="model-capability-actions"><label className="switch-control" title={enabled ? '停用模型' : '启用模型'}><input type="checkbox" aria-label={`${profile.displayName}${enabled ? '已启用' : '已停用'}`} checked={enabled} onChange={() => toggleModel(connection, profile.id)} /><span /></label><button className="text-button" onClick={() => editModel(connection, profile)}><IconEdit size={15} />配置</button></div></article>
            })}</div></section>)}</div>}
        </>)}

        {stage === 'choose' && <section className="provider-browser" aria-label="选择服务">
          <div className="settings-section-head"><div><h2>添加服务 API</h2><span>选择已实现且可验证的服务或协议。</span></div><button className="text-button" onClick={resetDialog}><IconArrowLeft size={15} />返回服务 API</button></div>
          <div className="provider-choices">{([
            ['文本创作', (preset: (typeof PROVIDER_PRESETS)[number]) => preset.capabilities.includes('text-to-text')],
            ['图像生成', (preset: (typeof PROVIDER_PRESETS)[number]) => preset.capabilities.includes('text-to-image')],
            ['视频生成', (preset: (typeof PROVIDER_PRESETS)[number]) => preset.capabilities.includes('text-to-video') || preset.capabilities.includes('image-to-video')],
            ['视觉理解', (preset: (typeof PROVIDER_PRESETS)[number]) => preset.capabilities.includes('image-to-text')],
          ] as const).map(([title, matches]) => {
            const presets = PROVIDER_PRESETS.filter(matches)
            return presets.length > 0 && <div className="choice-group" key={title}><span>{title}</span><div className="choice-grid">{presets.map((preset) => <button className="provider-choice" key={`${preset.name}:${preset.model}`} onClick={() => choosePreset(preset)}><span><strong>{preset.name}</strong><CapabilityTags capabilities={preset.capabilities} /></span><IconChevronRight size={16} /></button>)}</div></div>
          })}<div className="choice-group"><span>自定义与高级协议</span><div className="choice-grid">{manualChoices.map((choice) => <button className="provider-choice" key={choice.title} onClick={() => chooseManual(choice)}><span><strong>{choice.title}</strong><small>{choice.hint}</small></span><IconChevronRight size={16} /></button>)}</div></div></div>
        </section>}

        {stage === 'details' && <div className="setup-overlay" role="presentation"><section className="setup-dialog" role="dialog" aria-modal="true" aria-labelledby="connection-dialog-title">
          <header className="setup-dialog-head"><h2 id="connection-dialog-title">{selectedLabel}</h2><button className="icon-button dialog-close" onClick={resetDialog} title="关闭配置" aria-label="关闭配置"><IconX size={18} /></button></header>
          <div className="setup-dialog-body"><div className="setup-form">
            {isNewConnection ? <><section className="form-section"><div className="form-section-heading"><h3>服务端点</h3></div><div className={`form-grid form-grid-endpoint${inlineStatus ? ' has-inline-status' : ''}`}><label>Base URL<input value={form.baseUrl} onChange={(event) => setForm({ ...form, baseUrl: event.target.value })} autoFocus placeholder="https://api.example.com/v1" /></label><label>模型 ID<input value={form.modelId} onChange={(event) => setForm({ ...form, modelId: event.target.value })} placeholder="model-id" /></label>{inlineStatus}</div></section></> : <section className="form-section"><div className={`form-grid form-grid-model${inlineStatus ? ' has-inline-status' : ''}`}><label>模型 ID<input value={form.modelId} onChange={(event) => setForm({ ...form, modelId: event.target.value })} autoFocus placeholder="model-id" /></label>{inlineStatus}</div></section>}
            {availableCapabilities.length > 0 && <section className="form-section"><div className="form-section-heading"><h3>模型能力</h3></div><div className="model-capability-options" role="group" aria-label="模型能力">{availableCapabilities.map((capability) => <label key={capability} className="model-capability-option"><input type="checkbox" checked={form.capabilities.includes(capability)} onChange={() => toggleFormCapability(capability)} />{capabilityLabels[capability]}</label>)}</div></section>}
            <section className="form-section"><div className="form-section-heading"><div><h3>执行策略</h3><p>并发额度按当前模型独立计数；轮询和重试继续由 Adapter 管理。</p></div></div><div className="form-grid execution-settings"><label>测试超时（毫秒）<input type="number" min="1000" max="30000" step="1000" value={form.timeoutMs} onChange={(event) => setForm({ ...form, timeoutMs: event.target.value })} /></label><label>当前模型最大并发任务数<input type="number" min="1" max="16" step="1" value={form.maxConcurrentTasks} onChange={(event) => setForm({ ...form, maxConcurrentTasks: event.target.value })} /></label></div></section>
            <section className="form-section"><div className="form-section-heading"><div><h3>凭证</h3><p>密钥仅发送给桌面宿主，保存在 Canvas Lab 的本机私有凭据库中，不会访问系统钥匙串。</p></div></div><label className="credential-field">API Key<input type="password" value={form.apiKey} onChange={(event) => setForm({ ...form, apiKey: event.target.value })} autoComplete="new-password" placeholder={formTarget?.connection.credentialRef ? '留空则保持当前 API Key' : '输入 API Key'} /></label></section>
          </div></div>
          <footer className="setup-dialog-footer">{testResult ? <button className="primary-button" onClick={resetDialog}>完成</button> : <><button className="secondary-button" onClick={resetDialog}>取消</button><button className="primary-button" disabled={saving || testing} onClick={() => void saveDetails()}>{saving || testing ? <IconLoader2 className="spin" size={16} /> : null}{saving ? '正在保存' : testing ? '正在测试' : '保存并测试'}</button></>}</footer>
        </section></div>}
      </div></main>
    </div>
  </section>
}
