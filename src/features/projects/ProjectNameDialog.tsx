import { useEffect, useState } from 'react'
import { IconX } from '@tabler/icons-react'
import './ProjectNameDialog.css'

export function ProjectNameDialog({ initialName, onClose, onSave }: { initialName: string; onClose: () => void; onSave: (name: string) => boolean | Promise<boolean> }) {
  const [name, setName] = useState(initialName)
  const [error, setError] = useState('')
  const [saving, setSaving] = useState(false)
  useEffect(() => setName(initialName), [initialName])
  const save = async () => {
    setSaving(true)
    try {
      if (!await onSave(name)) { setError('项目名称不能为空，且不能超过 120 个字符。'); return }
      onClose()
    } finally { setSaving(false) }
  }
  return <div className="modal-scrim" role="dialog" aria-modal="true" aria-label="重命名项目"><div className="modal project-name-dialog"><div className="modal-head"><div><span className="eyebrow">项目管理</span><h2>重命名项目</h2></div><button className="icon-button" disabled={saving} onClick={onClose} title="关闭"><IconX size={18} /></button></div><div className="project-name-form"><label>项目名称<input autoFocus disabled={saving} value={name} maxLength={120} onChange={(event) => setName(event.target.value)} onKeyDown={(event) => { if (event.key === 'Enter') void save() }} /></label>{error && <p className="form-error" role="alert">{error}</p>}<p className="form-note">名称会随项目清单保存；不会影响任务、素材或 Provider 连接。</p></div><div className="modal-footer"><button className="secondary-button" disabled={saving} onClick={onClose}>取消</button><button className="primary-button" disabled={saving} onClick={() => void save()}>{saving ? '保存中…' : '保存名称'}</button></div></div></div>
}
