import assert from 'node:assert/strict'
import test from 'node:test'
import { selectWorkspaceProjects } from '../src/features/library/projectWorkspace'
import { saveMediaLibraryAsset } from '../src/features/projects/mediaLibrary'
import { mediaLibraryPreviewKey } from '../src/features/canvas/CanvasModals'

const projects = [
  { id: 'ceramic', name: '海边陶瓷系列', createdAt: '100', updatedAt: '500', nodeCount: 7 },
  { id: 'draft', name: '未命名画布', createdAt: '300', updatedAt: '400', nodeCount: 4 },
  { id: 'early', name: '早期草稿', createdAt: '200', updatedAt: '100', nodeCount: 1 },
]

test('workspace query, filter, field, and order are all applied by the rendered project selector', () => {
  assert.deepEqual(selectWorkspaceProjects(projects, { query: '陶瓷', filter: 'all', sort: 'updated', order: 'newest' }).map((project) => project.id), ['ceramic'])
  assert.deepEqual(selectWorkspaceProjects(projects, { query: '', filter: 'projects', sort: 'created', order: 'oldest' }).map((project) => project.id), ['ceramic', 'early', 'draft'])
  assert.deepEqual(selectWorkspaceProjects(projects, { query: '', filter: 'collections', sort: 'updated', order: 'newest' }), [])
})

test('saving a project asset to the media library creates one durable reference, not duplicates', () => {
  const first = saveMediaLibraryAsset([], { assetId: 'asset_1', mediaType: 'image/png', title: '海边杯子', sourceNodeId: 'node_1' }, '100')
  assert.equal(first.added, true)
  assert.deepEqual(first.assets, [{ assetId: 'asset_1', mediaType: 'image/png', title: '海边杯子', sourceNodeId: 'node_1', savedAt: '100' }])
  const repeated = saveMediaLibraryAsset(first.assets, { assetId: 'asset_1', mediaType: 'image/png', title: '改名也不复制', sourceNodeId: 'node_2' }, '200')
  assert.equal(repeated.added, false)
  assert.strictEqual(repeated.assets, first.assets, 'saving one asset twice must preserve a single manifest entry')
})

test('legacy empty media-library values do not retrigger preview hydration by array identity', () => {
  assert.equal(mediaLibraryPreviewKey([]), mediaLibraryPreviewKey([]))
  const assets = Array.from({ length: 25 }, (_, index) => ({ assetId: `asset_${index}`, mediaType: 'image/png', title: `图片 ${index}`, sourceNodeId: `node_${index}`, savedAt: String(index) }))
  assert.equal(mediaLibraryPreviewKey(assets).split('|').length, 24, 'the modal must load at most 24 previews at a time')
})
