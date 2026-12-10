import { useEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent } from 'react'
import { IconArrowRight, IconCheck, IconChevronDown, IconDots, IconFolder, IconGrid3x3, IconLayoutList, IconPencil, IconPlus, IconSearch, IconSettings, IconTrash, IconX } from '@tabler/icons-react'
import { isTauri } from '@tauri-apps/api/core'
import mockImage from '../../assets/demo-cobalt-cup.png'
import type { LocalProjectSummary } from '../../bridge/projectBridge'
import { selectWorkspaceProjects, type ProjectFilter, type ProjectOrder, type ProjectSort } from './projectWorkspace'

type LibraryPageProps = {
  projects: LocalProjectSummary[]; onOpen: (id: string) => void; onNew: () => void; onCreateWithPrompt?: (prompt: string) => void; onCanvas: () => void; onSettings: () => void
  onRenameProject?: (project: LocalProjectSummary) => void
  onDeleteProject?: (project: LocalProjectSummary) => Promise<boolean>
}
type ViewMode = 'grid' | 'list'

/** Render the project workspace from local Canvas Lab data. */
export function LibraryPage({ projects, onOpen, onNew, onCanvas, onSettings, onRenameProject, onDeleteProject }: LibraryPageProps) {
  const [query, setQuery] = useState('')
  const [view, setView] = useState<ViewMode>('grid')
  const [sort, setSort] = useState<ProjectSort>('updated')
  const [order, setOrder] = useState<ProjectOrder>('newest')
  const [filter, setFilter] = useState<ProjectFilter>('all')
  const [filterOpen, setFilterOpen] = useState(false)
  const [teamView, setTeamView] = useState(false)
  const [manageProjectId, setManageProjectId] = useState<string | null>(null)
  const [deleteCandidate, setDeleteCandidate] = useState<LocalProjectSummary | null>(null)
  const [deleting, setDeleting] = useState(false)
  const filterRef = useRef<HTMLDivElement>(null)
  const storage = isTauri() ? '本机项目' : '浏览器预览'
  const visibleProjects = useMemo(() => selectWorkspaceProjects(projects, { query, filter, sort, order }), [filter, order, projects, query, sort])
  const filterLabel: Record<ProjectFilter, string> = { all: '全部', collections: '集合', projects: '项目' }
  const choose = <T,>(setter: (value: T) => void, value: T) => { setter(value); setFilterOpen(false) }
  const openManage = (event: ReactMouseEvent, id: string) => { event.preventDefault(); event.stopPropagation(); setManageProjectId((current) => current === id ? null : id) }
  const requestRename = (event: ReactMouseEvent, project: LocalProjectSummary) => { event.preventDefault(); event.stopPropagation(); setManageProjectId(null); onRenameProject?.(project) }
  const requestDelete = (event: ReactMouseEvent, project: LocalProjectSummary) => { event.preventDefault(); event.stopPropagation(); setManageProjectId(null); setDeleteCandidate(project) }
  const confirmDelete = async () => {
    if (!deleteCandidate || !onDeleteProject) return
    setDeleting(true)
    try { if (await onDeleteProject(deleteCandidate)) setDeleteCandidate(null) }
    finally { setDeleting(false) }
  }
  useEffect(() => {
    if (!filterOpen) return
    const closeOnOutsidePointer = (event: MouseEvent) => {
      if (filterRef.current && !filterRef.current.contains(event.target as Node)) setFilterOpen(false)
    }
    const closeOnEscape = (event: KeyboardEvent) => { if (event.key === 'Escape') setFilterOpen(false) }
    window.addEventListener('mousedown', closeOnOutsidePointer)
    window.addEventListener('keydown', closeOnEscape)
    return () => {
      window.removeEventListener('mousedown', closeOnOutsidePointer)
      window.removeEventListener('keydown', closeOnEscape)
    }
  }, [filterOpen])

  return <section className="workspace-home">
    <header className="workspace-home-bar">
      <button className="workspace-brand" onClick={() => window.scrollTo({ top: 0, behavior: 'smooth' })} aria-label="Canvas Lab 首页"><span>◒</span>Canvas Lab</button>
      <div className="workspace-bar-actions"><button title="画布" onClick={onCanvas}><IconFolder size={18} /></button><button title="设置" onClick={onSettings}><IconSettings size={18} /></button></div>
    </header>
    <main className="project-workspace">
      <div className="workspace-toolbar">
        <div className="workspace-scopes" role="tablist" aria-label="项目范围"><button role="tab" aria-selected={!teamView} className={!teamView ? 'is-active' : ''} onClick={() => setTeamView(false)}>私有项目</button><button role="tab" aria-selected={teamView} className={teamView ? 'is-active' : ''} onClick={() => setTeamView(true)}>团队项目</button></div>
        <div className="workspace-controls">
          <label className="workspace-search"><IconSearch size={17} /><input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="搜索" aria-label="搜索项目" /></label>
          <div ref={filterRef} className="workspace-filter">
            <button className="workspace-filter-control" aria-haspopup="menu" aria-expanded={filterOpen} onClick={() => setFilterOpen((open) => !open)}>{filterLabel[filter]}<IconChevronDown size={16} /></button>
            {filterOpen && <div className="workspace-filter-menu" role="menu">
              <span>筛选</span>
              {(['all', 'collections', 'projects'] as const).map((value) => <button key={value} role="menuitem" onClick={() => choose(setFilter, value)}>{filterLabel[value]}{filter === value && <IconCheck size={16} />}</button>)}
              <i />
              <span>排序方式</span>
              <button role="menuitem" onClick={() => choose(setSort, 'updated')}>最后修改{sort === 'updated' && <IconCheck size={16} />}</button>
              <button role="menuitem" onClick={() => choose(setSort, 'created')}>创建日期{sort === 'created' && <IconCheck size={16} />}</button>
              <i />
              <span>顺序</span>
              <button role="menuitem" onClick={() => choose(setOrder, 'newest')}>最新优先{order === 'newest' && <IconCheck size={16} />}</button>
              <button role="menuitem" onClick={() => choose(setOrder, 'oldest')}>最早优先{order === 'oldest' && <IconCheck size={16} />}</button>
            </div>}
          </div>
          <div className="workspace-view-switch" aria-label="项目视图"><button className={view === 'grid' ? 'is-active' : ''} onClick={() => setView('grid')} title="网格视图"><IconGrid3x3 size={18} /></button><button className={view === 'list' ? 'is-active' : ''} onClick={() => setView('list')} title="列表视图"><IconLayoutList size={18} /></button></div>
          <span className="workspace-rule" />
          <button className="workspace-new" onClick={onNew}><IconPlus size={19} />新建项目</button>
        </div>
      </div>
      {teamView ? <section className="workspace-empty" aria-live="polite"><IconFolder size={29} /><strong>还没有团队项目</strong><p>团队项目会显示在这里。</p></section> : filter === 'collections' ? <section className="workspace-empty" aria-live="polite"><IconFolder size={29} /><strong>还没有项目集合</strong><p>项目集合会显示在这里。</p></section> : view === 'grid' ? <ul className="workspace-grid" aria-label="项目网格"><li><button className="workspace-create-card" onClick={onNew}><span className="workspace-create-height-sizer" aria-hidden="true"><span className="workspace-create-preview-sizer" /><span className="workspace-create-copy-sizer"><strong>项目</strong><small>最近更新</small></span></span><span className="workspace-create-content"><span><IconPlus size={22} /></span><strong>新建项目</strong></span></button></li>{visibleProjects.map((project, index) => <li className="workspace-project-item" key={project.id}><button className="workspace-project-card" onClick={() => onOpen(project.id)}><div className={`workspace-project-preview preview-${index % 4}`}><img src={mockImage} alt="" /></div><div className="workspace-project-copy"><strong>{project.name}</strong><small>{project.nodeCount} 个节点 · {storage}</small></div><span className="workspace-card-open"><IconArrowRight size={16} /></span></button><button className="workspace-card-more" title="管理项目" aria-label={`管理 ${project.name}`} onClick={(event) => openManage(event, project.id)}><IconDots size={18} /></button>{manageProjectId === project.id && <div className="workspace-project-actions" role="menu"><button role="menuitem" onClick={(event) => requestRename(event, project)}><IconPencil size={15} />重命名</button><button className="is-danger" role="menuitem" onClick={(event) => requestDelete(event, project)}><IconTrash size={15} />删除项目</button></div>}</li>)}</ul> : <ul className="workspace-list" aria-label="项目列表">{visibleProjects.map((project, index) => <li className="workspace-project-item" key={project.id}><button onClick={() => onOpen(project.id)}><span className={`workspace-list-preview preview-${index % 4}`}><img src={mockImage} alt="" /></span><strong>{project.name}</strong><span>项目</span><span>{project.nodeCount} 个节点</span><small>{storage}</small><IconArrowRight size={16} /></button><button className="workspace-card-more" title="管理项目" aria-label={`管理 ${project.name}`} onClick={(event) => openManage(event, project.id)}><IconDots size={18} /></button>{manageProjectId === project.id && <div className="workspace-project-actions" role="menu"><button role="menuitem" onClick={(event) => requestRename(event, project)}><IconPencil size={15} />重命名</button><button className="is-danger" role="menuitem" onClick={(event) => requestDelete(event, project)}><IconTrash size={15} />删除项目</button></div>}</li>)}{visibleProjects.length === 0 && <li className="workspace-no-results">没有匹配的项目</li>}</ul>}
    </main>
    {deleteCandidate && <div className="modal-scrim" role="dialog" aria-modal="true" aria-label="删除项目确认"><div className="modal project-delete-dialog"><div className="modal-head"><div><span className="eyebrow">项目管理</span><h2>删除“{deleteCandidate.name}”</h2></div><button className="icon-button" disabled={deleting} onClick={() => setDeleteCandidate(null)} title="关闭"><IconX size={18} /></button></div><p className="callout">此操作会删除该项目的画布清单、私有素材和本地任务记录，无法撤销；其他项目不受影响。仍有排队或执行中的任务时将拒绝删除。</p><div className="modal-footer"><button className="secondary-button" disabled={deleting} onClick={() => setDeleteCandidate(null)}>取消</button><button className="danger-button" disabled={deleting} onClick={() => void confirmDelete()}>{deleting ? '正在删除…' : '删除项目'}</button></div></div></div>}
  </section>
}
