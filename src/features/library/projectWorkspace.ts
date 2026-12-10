import type { LocalProjectSummary } from '../../bridge/projectBridge'

export type ProjectFilter = 'all' | 'collections' | 'projects'
export type ProjectSort = 'updated' | 'created'
export type ProjectOrder = 'newest' | 'oldest'

export function selectWorkspaceProjects(
  projects: LocalProjectSummary[],
  { query, filter, sort, order }: { query: string; filter: ProjectFilter; sort: ProjectSort; order: ProjectOrder },
) {
  if (filter === 'collections') return []
  const normalized = query.trim().toLocaleLowerCase()
  const matching = normalized ? projects.filter((project) => project.name.toLocaleLowerCase().includes(normalized)) : projects
  const field = sort === 'updated' ? 'updatedAt' : 'createdAt'
  return [...matching].sort((left, right) => order === 'newest' ? Number(right[field]) - Number(left[field]) : Number(left[field]) - Number(right[field]))
}
