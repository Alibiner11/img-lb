import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { Node } from '@xyflow/react'
import type { CanvasNodeData } from '../src/CanvasNodes'
import type { ProviderConnection, TaskSnapshot } from '../src/domain'
import { assessTaskReadiness } from '../src/features/tasks/readiness'
import { buildTaskReview, buildTaskSnapshot } from '../src/features/tasks/taskReview'
import { buildInpaintPrompt, createTextToImageDraft, inpaintPromptProblem, inpaintPromptTextProblem, MAX_INPAINT_PROMPT_CHARS } from '../src/features/canvas/drafts'
import { brushToImageWidthPercent, hasRenderableInpaintSourceAsset, isRenderableInpaintPreview, pointerToImagePercent, strokeToNaturalImageGeometry } from '../src/features/canvas/CanvasModals'
import { hasSynchronousImageBillingRisk, imageGenerationReviewFields, PROVIDER_PRESETS } from '../src/providers/imageGeneration'
import { reconcileFrozenTaskNodes } from '../src/features/projects/taskRecovery'
import { serialSaver } from '../src/features/projects/projectPersistence'
import { injectTaskResult } from '../src/features/tasks/taskNodes'

// Test the concrete protocols, not their incidental position in the visible
// preset list: additional providers must not change these fixtures.
const imagePresets = ['wuyin-async-images', 'toapis-async-images'].map((protocol) => {
  const preset = PROVIDER_PRESETS.find((item) => item.protocol === protocol)
  if (!preset) throw new Error(`Missing provider preset: ${protocol}`)
  return preset
})
const connections: ProviderConnection[] = imagePresets.map((preset, index) => ({
  id: `provider-${index}`, displayName: preset.name, protocol: preset.protocol, baseUrl: preset.baseUrl,
  enabled: true, credentialRef: 'test-reference', lastVerifiedAt: index === 1 ? '1' : undefined,
  modelProfiles: [{ id: preset.model, displayName: preset.model, enabled: true, capabilities: preset.capabilities, parameterSchema: {}, limits: {} }],
}))
const task: Node<CanvasNodeData> = { id: 'task-node', type: 'task', position: { x: 0, y: 0 }, data: { title: '图片任务', status: 'needs-setup', metadata: { capability: 'text-to-image', promptNodeId: 'prompt' } } }
const prompt: Node<CanvasNodeData> = { id: 'prompt', type: 'text', position: { x: 0, y: 0 }, data: { title: '提示词', body: '生成蓝色陶瓷杯' } }
const image: Node<CanvasNodeData> = { id: 'image', type: 'image', position: { x: 0, y: 0 }, data: { title: '参考图', metadata: { assetId: 'asset-1', mediaType: 'image/png' } } }

test('explicit provider selection survives review and frozen parameters', () => {
  const options = { size: '16:9', resolution: '2k', background: 'transparent', referenceUrls: ['https://example.com/ref.png'] }
  const review = buildTaskReview(task, [task, prompt], [], connections, { connectionId: 'provider-1', modelId: 'gpt-image-2', options })
  const { snapshot, reason } = buildTaskSnapshot(review, 'project-1', () => 'task-1')
  assert.equal(reason, undefined)
  assert.equal(snapshot?.connectionId, 'provider-1')
  assert.equal(snapshot?.modelId, 'gpt-image-2')
  assert.deepEqual(snapshot?.request, { kind: 'image-generation', prompt: prompt.data.body, options })
  assert.equal(JSON.stringify(snapshot).includes('test-reference'), false)
})

test('a node-level model choice is used for review and freezing, without a silent fallback', () => {
  const configured = {
    ...task,
    data: {
      ...task.data,
      metadata: {
        ...task.data.metadata,
        generationSettings: { connectionId: 'provider-1', modelId: 'gpt-image-2' },
      },
    },
  }
  const review = buildTaskReview(configured, [configured, prompt], [], connections)
  assert.equal(review.readiness.connectionId, 'provider-1')
  assert.equal(review.readiness.modelId, 'gpt-image-2')
  assert.equal(buildTaskSnapshot(review, 'project-1', () => 'configured-target').snapshot?.modelId, 'gpt-image-2')

  const removed = {
    ...configured,
    data: {
      ...configured.data,
      metadata: {
        ...configured.data.metadata,
        generationSettings: { connectionId: 'missing-provider', modelId: 'missing-model' },
      },
    },
  }
  assert.equal(buildTaskReview(removed, [removed, prompt], [], connections).readiness.label, '待配置')
})

test('image-node drafts preserve their chosen target for the review and frozen task', () => {
  let sequence = 0
  const draft = createTextToImageDraft({
    prompt: '生成蓝色陶瓷杯',
    createId: (prefix) => `${prefix}-${++sequence}`,
    hasCapability: (capability) => capability === 'text-to-image',
    preferredTarget: { connectionId: 'provider-0', modelId: 'gpt-image-2.5-flare' },
  })
  const draftedTask = draft.nodes.find((node) => node.id === draft.taskId)
  assert.ok(draftedTask)
  const review = buildTaskReview(draftedTask, draft.nodes, draft.edges, connections)
  assert.equal(review.readiness.connectionId, 'provider-0')
  assert.equal(review.readiness.modelId, 'gpt-image-2.5-flare')
  assert.equal(buildTaskSnapshot(review, 'project-1', () => 'image-draft-snapshot').snapshot?.modelId, 'gpt-image-2.5-flare')
})

test('an image-node draft is the only task owner and does not synthesize helper nodes or edges', () => {
  const draft = createTextToImageDraft({
    prompt: '生成蓝色陶瓷杯',
    createId: (prefix) => `${prefix}-result-target`,
    hasCapability: (capability) => capability === 'text-to-image',
    targetNodeId: 'blank-image-node',
  })
  assert.equal(draft.nodes.length, 1)
  assert.equal(draft.edges.length, 0)
  assert.equal(draft.taskId, 'blank-image-node')
  assert.equal(draft.nodes[0]?.type, 'image')
  assert.equal(draft.nodes[0]?.data.metadata?.taskOwner, 'node')
})

test('direct image nodes freeze their own resolved prompt while preserving all user-authored input edges', () => {
  const directImage: Node<CanvasNodeData> = {
    id: 'direct-image', type: 'image', position: { x: 320, y: 0 },
    data: { title: '图片生成', body: '柔和晨光，产品居中', metadata: { capability: 'text-to-image', taskOwner: 'node' } },
  }
  const sourceOne: Node<CanvasNodeData> = { id: 'source-one', type: 'text', position: { x: 0, y: 0 }, data: { title: '风格', body: '极简商业摄影' } }
  const sourceTwo: Node<CanvasNodeData> = { id: 'source-two', type: 'text', position: { x: 0, y: 180 }, data: { title: '主体', body: '钴蓝陶瓷杯' } }
  const edges = [
    { id: 'style', source: sourceOne.id, target: directImage.id },
    { id: 'subject', source: sourceTwo.id, target: directImage.id },
  ]
  const review = buildTaskReview(directImage, [sourceOne, sourceTwo, directImage], edges, connections)
  assert.equal(review.blockingReason, undefined)
  assert.equal(review.request?.kind, 'image-generation')
  assert.equal(review.request?.prompt, '极简商业摄影\n钴蓝陶瓷杯\n柔和晨光，产品居中')
  const snapshot = buildTaskSnapshot(review, 'project-1', () => 'direct-image-snapshot').snapshot
  assert.deepEqual(snapshot?.inputs, [{ nodeId: directImage.id, kind: 'text', text: '极简商业摄影\n钴蓝陶瓷杯\n柔和晨光，产品居中' }])
  assert.equal(edges.length, 2, 'freezing must not mutate the user graph')
})

test('a linked text-to-image node freezes its resolved upstream prompt, not an empty local field', () => {
  const source: Node<CanvasNodeData> = {
    id: 'linked-prompt', type: 'text', position: { x: 0, y: 0 },
    data: { title: '创作提示词', body: '银色登山车，柔和晨雾' },
  }
  const imageTarget: Node<CanvasNodeData> = {
    id: 'linked-image', type: 'image', position: { x: 320, y: 0 },
    data: { title: '图片生成', body: '', metadata: { capability: 'text-to-image', taskOwner: 'node', sourceNodeId: source.id } },
  }
  const review = buildTaskReview(imageTarget, [source, imageTarget], [{ id: 'prompt-edge', source: source.id, target: imageTarget.id, data: { order: 0 } }], connections)
  assert.equal(review.request?.kind, 'image-generation')
  assert.equal(review.request?.prompt, source.data.body)
  assert.deepEqual(buildTaskSnapshot(review, 'project-1', () => 'linked-image-snapshot').snapshot?.inputs, [{ nodeId: imageTarget.id, kind: 'text', text: source.data.body }])
})

test('text results from non-text owners become valid downstream prompt input', () => {
  const vision: Node<CanvasNodeData> = {
    id: 'vision-result', type: 'task', position: { x: 0, y: 0 },
    data: { title: '图生文', body: '用于海报的未来主义花卉摄影提示词', status: 'ready', metadata: { capability: 'image-to-text', taskInfo: { status: 'completed', taskId: 'vision-task' } } },
  }
  const imageTarget: Node<CanvasNodeData> = {
    id: 'image-result-target', type: 'image', position: { x: 320, y: 0 },
    data: { title: '图片生成', body: '高对比度', metadata: { capability: 'text-to-image', taskOwner: 'node' } },
  }
  const review = buildTaskReview(imageTarget, [vision, imageTarget], [{ id: 'vision-text', source: vision.id, target: imageTarget.id, data: { order: 0 } }], connections)
  assert.equal(review.blockingReason, undefined)
  assert.equal(review.request?.kind, 'image-generation')
  assert.equal(review.request?.prompt, '用于海报的未来主义花卉摄影提示词\n高对比度')
})

test('media results from task owners become valid downstream asset input', () => {
  const videoConnection: ProviderConnection = {
    id: 'video-provider', displayName: 'Video', protocol: 'async-video-task', baseUrl: 'https://video.example.com', enabled: true, credentialRef: 'video-key',
    modelProfiles: [{ id: 'motion', displayName: 'Motion', enabled: true, capabilities: ['image-to-video'], parameterSchema: {}, limits: {} }],
  }
  const imageResult: Node<CanvasNodeData> = {
    id: 'image-result', type: 'task', position: { x: 0, y: 0 },
    data: { title: '已完成图片任务', image: 'project-asset:image-result-asset', status: 'ready', metadata: { capability: 'text-to-image', assetId: 'image-result-asset', mediaType: 'image/png', taskInfo: { status: 'completed', taskId: 'image-task' } } },
  }
  const target: Node<CanvasNodeData> = {
    id: 'image-video-target', type: 'task', position: { x: 320, y: 0 },
    data: { title: '图生视频', body: '镜头缓慢推近', metadata: { capability: 'image-to-video', taskOwner: 'node' } },
  }
  const review = buildTaskReview(target, [imageResult, target], [{ id: 'result-edge', source: imageResult.id, target: target.id, data: { order: 0 } }], [videoConnection])
  assert.equal(review.blockingReason, undefined)
  assert.equal(review.request?.kind, 'video-generation')
  assert.deepEqual(buildTaskSnapshot(review, 'project-1', () => 'image-video-result').snapshot?.inputs.map((input) => input.kind), ['text', 'image'])
})

test('a linked video node combines connected text with its local motion instruction', () => {
  const videoConnection: ProviderConnection = {
    id: 'video-provider', displayName: 'Video', protocol: 'async-video-task', baseUrl: 'https://video.example.com', enabled: true, credentialRef: 'video-key',
    modelProfiles: [{ id: 'motion', displayName: 'Motion', enabled: true, capabilities: ['text-to-video'], parameterSchema: {}, limits: {} }],
  }
  const source: Node<CanvasNodeData> = { id: 'video-text', type: 'text', position: { x: 0, y: 0 }, data: { title: '场景', body: '夜晚的上海外滩' } }
  const target: Node<CanvasNodeData> = { id: 'video-target', type: 'task', position: { x: 0, y: 0 }, data: { title: '文生视频', body: '镜头缓慢推近', metadata: { capability: 'text-to-video', taskOwner: 'node' } } }
  const review = buildTaskReview(target, [source, target], [{ id: 'video-text-edge', source: source.id, target: target.id, data: { order: 0 } }], [videoConnection])
  assert.equal(review.request?.kind, 'video-generation')
  assert.equal(review.request?.prompt, '夜晚的上海外滩\n镜头缓慢推近')
  assert.deepEqual(buildTaskSnapshot(review, 'project-1', () => 'linked-video-snapshot').snapshot?.inputs, [{ nodeId: target.id, kind: 'text', text: '夜晚的上海外滩\n镜头缓慢推近' }], 'the frozen input must equal the resolved prompt, otherwise the native video validator rejects it')
})

test('all implemented task result types update the original node without changing the canvas graph', () => {
  const nodes: Node<CanvasNodeData>[] = [
    {
      id: 'text-owner', type: 'text', position: { x: 0, y: 0 },
      data: { title: '文案', body: '原始提示', status: 'generating', metadata: { capability: 'text-to-text', taskOwner: 'node' } },
    },
    {
      id: 'image-owner', type: 'image', position: { x: 320, y: 0 },
      data: { title: '图片', body: '原始提示', status: 'generating', metadata: { capability: 'text-to-image', taskOwner: 'node' } },
    },
    {
      id: 'video-owner', type: 'task', position: { x: 640, y: 0 },
      data: { title: '视频', body: '原始提示', status: 'generating', metadata: { capability: 'text-to-video' } },
    },
    {
      id: 'vision-owner', type: 'task', position: { x: 960, y: 0 },
      data: { title: '图像分析', status: 'generating', metadata: { capability: 'image-to-text' } },
    },
  ]
  const edges = [
    { id: 'text-image', source: 'text-owner', target: 'image-owner' },
    { id: 'image-video', source: 'image-owner', target: 'video-owner' },
    { id: 'image-vision', source: 'image-owner', target: 'vision-owner' },
  ]
  const textDone = injectTaskResult(nodes, 'text-owner', { kind: 'text', content: '生成的文案', taskId: 'text-run', subtitle: '完成' })
  const imageDone = injectTaskResult(textDone, 'image-owner', { kind: 'media', preview: 'data:image/png;base64,image', assetId: 'image-asset', mediaType: 'image/png', subtitle: '完成' })
  const videoDone = injectTaskResult(imageDone, 'video-owner', { kind: 'media', preview: 'data:video/mp4;base64,video', assetId: 'video-asset', mediaType: 'video/mp4', subtitle: '完成' })
  const allDone = injectTaskResult(videoDone, 'vision-owner', { kind: 'text', content: '画面分析结果', taskId: 'vision-run', subtitle: '完成' })

  assert.deepEqual(allDone.map(({ id, type }) => ({ id, type })), nodes.map(({ id, type }) => ({ id, type })))
  assert.equal(allDone.length, nodes.length)
  assert.deepEqual(edges, [
    { id: 'text-image', source: 'text-owner', target: 'image-owner' },
    { id: 'image-video', source: 'image-owner', target: 'video-owner' },
    { id: 'image-vision', source: 'image-owner', target: 'vision-owner' },
  ])
  assert.equal(allDone.find((node) => node.id === 'text-owner')?.data.body, '生成的文案')
  assert.equal(allDone.find((node) => node.id === 'image-owner')?.data.image, 'data:image/png;base64,image')
  assert.equal(allDone.find((node) => node.id === 'video-owner')?.data.image, 'data:video/mp4;base64,video')
  assert.equal(allDone.find((node) => node.id === 'vision-owner')?.data.body, '画面分析结果')
  assert.ok(allDone.every((node) => node.data.status === 'ready'))
})

test('DeepSeek text generation freezes one exact text input without a fallback provider', () => {
  const textConnection: ProviderConnection = {
    id: 'deepseek', displayName: 'DeepSeek Flash', protocol: 'deepseek-chat', baseUrl: 'https://api.deepseek.com', enabled: true, credentialRef: 'deepseek-key', lastVerifiedAt: '1',
    modelProfiles: [{ id: 'deepseek-flash', displayName: 'DeepSeek Flash', enabled: true, capabilities: ['text-to-text'], parameterSchema: {}, limits: {} }],
  }
  const textTask: Node<CanvasNodeData> = {
    id: 'text-task', type: 'task', position: { x: 0, y: 0 },
    data: { title: '文案生成', body: '为一款手冲咖啡写三条小红书开场文案', status: 'needs-setup', metadata: { capability: 'text-to-text', generationSettings: { mode: '创作' } } },
  }
  const review = buildTaskReview(textTask, [textTask], [], [textConnection])
  assert.equal(review.blockingReason, undefined)
  const snapshot = buildTaskSnapshot(review, 'project-1', () => 'text-snapshot').snapshot
  assert.deepEqual(snapshot?.request, { kind: 'text-generation', prompt: textTask.data.body, mode: '创作' })
  assert.deepEqual(snapshot?.inputs, [{ nodeId: textTask.id, kind: 'text', text: textTask.data.body }])
  assert.equal(assessTaskReadiness(textTask, [{ ...textConnection, lastVerifiedAt: undefined }]).label, '可提交')
})

test('DeepSeek Flash vision profile can freeze an image-analysis task', () => {
  const visionConnection: ProviderConnection = {
    id: 'deepseek-vision', displayName: 'DeepSeek Flash 视觉理解', protocol: 'deepseek-chat', baseUrl: 'https://api.deepseek.com', enabled: true, credentialRef: 'deepseek-key', lastVerifiedAt: '1',
    modelProfiles: [{ id: 'deepseek-flash', displayName: 'DeepSeek Flash', enabled: true, capabilities: ['image-to-text', 'ocr', 'prompt-extraction'], parameterSchema: {}, limits: {} }],
  }
  const visionTask: Node<CanvasNodeData> = {
    id: 'deepseek-vision-task', type: 'task', position: { x: 0, y: 0 },
    data: { title: '画面描述', status: 'needs-setup', metadata: { capability: 'image-to-text', mode: '画面描述', language: '简体中文' } },
  }
  const review = buildTaskReview(visionTask, [visionTask, image], [{ id: 'vision-input', source: image.id, target: visionTask.id }], [visionConnection])
  assert.equal(review.blockingReason, undefined)
  const snapshot = buildTaskSnapshot(review, 'project-1', () => 'deepseek-vision-snapshot').snapshot
  assert.deepEqual(snapshot?.request, { kind: 'vision-analysis', mode: '画面描述', language: '简体中文' })
  assert.equal(snapshot?.modelId, 'deepseek-flash')
})

test('connected copywriting tasks freeze their linked text rather than task-card display copy', () => {
  const textConnection: ProviderConnection = {
    id: 'deepseek', displayName: 'DeepSeek Flash', protocol: 'deepseek-chat', baseUrl: 'https://api.deepseek.com', enabled: true, credentialRef: 'deepseek-key', lastVerifiedAt: '1',
    modelProfiles: [{ id: 'deepseek-flash', displayName: 'DeepSeek Flash', enabled: true, capabilities: ['text-to-text'], parameterSchema: {}, limits: {} }],
  }
  const source: Node<CanvasNodeData> = {
    id: 'copy-source', type: 'text', position: { x: 0, y: 0 },
    data: { title: '商品卖点', body: '为一款手冲咖啡写三条小红书开场文案。' },
  }
  const textTask: Node<CanvasNodeData> = {
    id: 'copy-task', type: 'task', position: { x: 320, y: 0 },
    data: { title: '文案生成', body: '创作 · 引用文本节点后可在提交审阅中选择模型。', status: 'needs-setup', metadata: { capability: 'text-to-text', sourceNodeId: source.id, generationSettings: { mode: '创作' } } },
  }
  const review = buildTaskReview(textTask, [source, textTask], [{ id: 'copy-input', source: source.id, target: textTask.id }], [textConnection])
  assert.equal(review.blockingReason, undefined)
  const snapshot = buildTaskSnapshot(review, 'project-1', () => 'linked-copy-snapshot').snapshot
  assert.deepEqual(snapshot?.request, { kind: 'text-generation', prompt: source.data.body, mode: '创作' })
  assert.deepEqual(snapshot?.inputs, [{ nodeId: source.id, kind: 'text', text: source.data.body }])
})

test('a configured enabled connection can submit its first task without a prior probe', () => {
  assert.equal(assessTaskReadiness(task, [{ ...connections[1], lastVerifiedAt: undefined }]).label, '可提交')
  const state = assessTaskReadiness(task, [connections[0]])
  assert.equal(state.label, '可提交')
  assert.match(state.reason, /首次执行时验证/)
  assert.equal(assessTaskReadiness(task, [{ ...connections[0], credentialRef: undefined }]).label, '待配置')
})

test('an enabled model without an API credential is not ready for review or submission', () => {
  const withoutCredential = { ...connections[1], credentialRef: undefined }
  const state = assessTaskReadiness(task, [withoutCredential])
  assert.equal(state.label, '待配置')
  assert.match(state.reason, /配置 API Key/)

  const configuredButUnverified = { ...connections[1], id: 'configured-later', lastVerifiedAt: undefined }
  assert.equal(
    assessTaskReadiness(task, [{ ...withoutCredential, lastVerifiedAt: undefined }, configuredButUnverified]).label,
    '可提交',
    'an unconfigured connection must not hide a later configured model',
  )
})

test('video review freezes a standalone prompt or exactly one image source without a fake provider fallback', () => {
  const videoConnection: ProviderConnection = {
    id: 'video-provider', displayName: 'BYO Video', protocol: 'async-video-task', baseUrl: 'https://video.example.com/v1', enabled: true, credentialRef: 'video-key',
    modelProfiles: [{ id: 'motion-1', displayName: 'Motion 1', enabled: true, capabilities: ['text-to-video', 'image-to-video'], parameterSchema: {}, limits: {} }],
  }
  const textVideo = { ...task, id: 'text-video', data: { ...task.data, title: '文生视频', body: '雨夜街道，镜头缓慢推近霓虹招牌', metadata: { capability: 'text-to-video', generationSettings: { ratio: '9:16', resolution: '720p', duration: '5s', cameraMotion: '推近', generateAudio: true } } } }
  const textReview = buildTaskReview(textVideo, [textVideo], [], [videoConnection])
  assert.equal(textReview.blockingReason, undefined)
  const textSnapshot = buildTaskSnapshot(textReview, 'project-1', () => 'video-1').snapshot
  assert.deepEqual(textSnapshot?.request, { kind: 'video-generation', prompt: textVideo.data.body, mode: 'text-to-video', options: { aspectRatio: '9:16', resolution: '720p', durationSeconds: 5, cameraMotion: '推近', generateAudio: true } })
  assert.deepEqual(textSnapshot?.inputs, [{ nodeId: textVideo.id, kind: 'text', text: textVideo.data.body }])
  const imageVideo = { ...textVideo, id: 'image-video', data: { ...textVideo.data, metadata: { capability: 'image-to-video' } } }
  const imageReview = buildTaskReview(imageVideo, [imageVideo, image], [{ id: 'source', source: image.id, target: imageVideo.id }], [videoConnection])
  assert.equal(imageReview.blockingReason, undefined)
  assert.deepEqual(buildTaskSnapshot(imageReview, 'project-1', () => 'video-2').snapshot?.inputs.map((input) => input.kind), ['text', 'image'])
})

test('unsupported protocols and a removed selected model do not fall back silently', () => {
  assert.equal(assessTaskReadiness(task, [{ ...connections[1], protocol: 'async-image-task' }]).label, '待适配')
  assert.equal(assessTaskReadiness(task, connections, { connectionId: 'missing', modelId: 'gpt-image-2' }).label, '待配置')
})

test('local reference images are accepted only by the implemented upload adapter', () => {
  const edges = [{ id: 'reference', source: 'image', target: task.id }]
  const toapis = buildTaskReview(task, [task, prompt, image], edges, connections, { connectionId: 'provider-1', modelId: 'gpt-image-2' })
  assert.equal(toapis.blockingReason, undefined)
  assert.equal(buildTaskSnapshot(toapis, 'project-1', () => 'task-1').snapshot?.inputs.length, 2)
  const wuyin = buildTaskReview(task, [task, prompt, image], edges, connections, { connectionId: 'provider-0', modelId: 'gpt-image-2.5-flare' })
  assert.match(wuyin.blockingReason ?? '', /不支持上传本地参考图/)
  assert.equal(buildTaskSnapshot(wuyin, 'project-1', () => 'task-1').snapshot, undefined)
})

test('remote tasks show resumable and uncertain states separately', () => {
  const node = { ...task, data: { ...task.data, status: 'queued' as const, metadata: { ...task.data.metadata, executionStatus: 'running', remoteTaskId: 'remote-1' } } }
  assert.equal(assessTaskReadiness(node, connections).label, '生成中')
  assert.equal(assessTaskReadiness({ ...node, data: { ...node.data, metadata: { ...node.data.metadata, remoteTaskId: undefined } } }, connections).label, '待核对')
  assert.equal(assessTaskReadiness({ ...node, data: { ...node.data, status: 'generating' as const, metadata: { ...node.data.metadata, remoteTaskId: undefined } } }, connections).label, '生成中')
  assert.equal(assessTaskReadiness({ ...node, data: { ...node.data, metadata: { ...node.data.metadata, executionStatus: 'failed' } } }, connections).label, '执行失败')
})

test('a media task waiting for its model capacity remains queued and is not treated as failed', () => {
  const queued = {
    ...task,
    data: {
      ...task.data,
      status: 'queued' as const,
      metadata: {
        ...task.data.metadata,
        queuedTaskId: 'queued-capacity-task',
        queuedConnectionId: 'provider-1',
        queuedModelId: 'gpt-image-2',
        executionStatus: 'queued',
        queuedNextPollAt: Date.now() + 6_000,
        queuedCapacityPosition: 2,
      },
    },
  }
  const readiness = assessTaskReadiness(queued, connections)
  assert.equal(readiness.label, '排队中')
  assert.equal(readiness.reason.includes('自动提交'), true)
  assert.equal(readiness.reason.includes('第 2 位'), true)
})

test('a provider cooldown is shown as a queue wait rather than a failed task', () => {
  const queued = {
    ...task,
    data: {
      ...task.data,
      status: 'queued' as const,
      metadata: {
        ...task.data.metadata,
        queuedTaskId: 'rate-limited-task',
        queuedConnectionId: 'provider-1',
        queuedModelId: 'gpt-image-2',
        executionStatus: 'queued',
        queuedNextPollAt: Date.now() + 30_000,
        queuedRateLimitedUntil: Date.now() + 30_000,
      },
    },
  }
  const readiness = assessTaskReadiness(queued, connections)
  assert.equal(readiness.label, '排队中')
  assert.equal(readiness.reason.includes('限流'), true)
})

test('freezing preserves exact prompt whitespace and rejects whitespace-only text', () => {
  const body = '  蓝色陶瓷杯\n'
  const review = buildTaskReview(task, [task, { ...prompt, data: { ...prompt.data, body } }], [], connections)
  const result = buildTaskSnapshot(review, 'project-1', () => 'task-1')
  assert.equal(result.snapshot?.inputs[0].text, body)
  assert.equal(result.snapshot?.request?.kind === 'image-generation' && result.snapshot.request.prompt, body)
  const empty = buildTaskReview(task, [task, { ...prompt, data: { ...prompt.data, body: ' \n' } }], [], connections)
  assert.equal(buildTaskSnapshot(empty, 'project-1', () => 'task-1').snapshot, undefined)
})

test('review rejects extra inputs that executors would silently ignore', () => {
  const extra = { ...prompt, id: 'second-prompt' }
  const review = buildTaskReview(task, [task, prompt, extra], [{ id: 'extra', source: extra.id, target: task.id }], connections)
  assert.match(review.blockingReason ?? '', /合并多个文本/)
  const vision = { ...task, data: { ...task.data, metadata: { capability: 'image-to-text', sourceNodeId: image.id, mode: '画面描述', language: '简体中文' } } }
  const visionConnection = { ...connections[1], protocol: 'openai-compatible-vision' as const, modelProfiles: [{ ...connections[1].modelProfiles[0], capabilities: ['image-to-text' as const] }] }
  const visionReview = buildTaskReview(vision, [vision, image, prompt], [{ id: 'extra', source: prompt.id, target: vision.id }], [visionConnection])
  assert.match(visionReview.blockingReason ?? '', /移除额外输入/)
})

test('reference URL blank lines are normalized before freezing', () => {
  const review = buildTaskReview(task, [task, prompt], [], connections, { connectionId: 'provider-1', modelId: 'gpt-image-2', options: { referenceUrls: [' ', ' https://example.com/ref.png ', ''] } })
  assert.deepEqual(review.request?.kind === 'image-generation' && review.request.options?.referenceUrls, ['https://example.com/ref.png'])
})

test('local redraw freezes one source image plus private mask references', () => {
  const instruction = '将杯子改为磨砂钴蓝陶瓷'
  const prompt = buildInpaintPrompt(instruction)
  assert.match(prompt, /只编辑主图中由蒙版指定的选区/)
  assert.match(prompt, /保持选区外区域/)
  assert.match(prompt, /不要在输出中显示涂鸦、笔触、蒙版/)
  const inpaint = {
    ...task,
    id: 'inpaint-task',
    data: {
      ...task.data,
      title: '局部重绘任务',
      metadata: {
        capability: 'image-inpaint',
        sourceNodeId: image.id,
        prompt,
        maskAssetId: 'mask-asset',
        compositePreviewAssetId: 'combined-preview-asset',
      },
    },
  }
  const inpaintConnection: ProviderConnection = {
    ...connections[1],
    protocol: 'openai-compatible-images',
    lastVerifiedAt: '1',
    modelProfiles: [{ ...connections[1].modelProfiles[0], capabilities: ['image-inpaint'] }],
  }
  const review = buildTaskReview(inpaint, [inpaint, image], [{ id: 'source', source: image.id, target: inpaint.id }], [inpaintConnection])
  const { snapshot, reason } = buildTaskSnapshot(review, 'project-1', () => 'inpaint-snapshot')
  assert.equal(reason, undefined)
  assert.equal(snapshot?.capability, 'image-inpaint')
  assert.deepEqual(snapshot?.inputs, [{ nodeId: image.id, kind: 'image', assetId: 'asset-1', mediaType: 'image/png' }])
  assert.deepEqual(snapshot?.request, {
    kind: 'image-inpaint',
    prompt,
    maskAssetId: 'mask-asset',
    compositePreviewAssetId: 'combined-preview-asset',
  })
})

test('ToAPIs official image editing is selectable through the shared inpaint capability', () => {
  const inpaint = {
    ...task,
    id: 'toapis-inpaint-task',
    data: {
      ...task.data,
      metadata: {
        capability: 'image-inpaint',
        sourceNodeId: image.id,
        prompt: buildInpaintPrompt('把杯子上的图案换成手绘星星'),
        maskAssetId: 'mask-asset',
      },
    },
  }
  const toapisInpaint = PROVIDER_PRESETS.find((preset) => preset.model === 'gpt-image-2-official')
  assert.ok(toapisInpaint)
  const connection: ProviderConnection = {
    id: 'toapis-inpaint-provider', displayName: toapisInpaint.name, protocol: toapisInpaint.protocol, baseUrl: toapisInpaint.baseUrl,
    enabled: true, credentialRef: 'test-reference', lastVerifiedAt: '1',
    modelProfiles: [{ id: toapisInpaint.model, displayName: toapisInpaint.model, enabled: true, capabilities: toapisInpaint.capabilities, parameterSchema: {}, limits: {} }],
  }
  const review = buildTaskReview(inpaint, [inpaint, image], [{ id: 'source', source: image.id, target: inpaint.id }], [connection])
  assert.equal(review.blockingReason, undefined)
  assert.equal(review.readiness.label, '可提交')
  assert.equal(buildTaskSnapshot(review, 'project-1', () => 'toapis-inpaint-snapshot').snapshot?.modelId, 'gpt-image-2-official')
})

test('local redraw validates the final fixed-constraint prompt before assets are created', () => {
  const tooLongInstruction = '改'.repeat(MAX_INPAINT_PROMPT_CHARS)
  assert.match(inpaintPromptProblem(tooLongInstruction) ?? '', /完整提示词不能超过/)
  assert.throws(() => buildInpaintPrompt(tooLongInstruction), /完整提示词不能超过/)
  assert.match(inpaintPromptTextProblem('x'.repeat(MAX_INPAINT_PROMPT_CHARS + 1)) ?? '', /完整提示词不能超过/)

  const inpaint = {
    ...task,
    id: 'too-long-inpaint',
    data: { ...task.data, metadata: { capability: 'image-inpaint', sourceNodeId: image.id, prompt: 'x'.repeat(MAX_INPAINT_PROMPT_CHARS + 1), maskAssetId: 'mask-asset' } },
  }
  const connection: ProviderConnection = { ...connections[1], protocol: 'openai-compatible-images', lastVerifiedAt: '1', modelProfiles: [{ ...connections[1].modelProfiles[0], capabilities: ['image-inpaint'] }] }
  assert.match(buildTaskReview(inpaint, [inpaint, image], [{ id: 'source', source: image.id, target: inpaint.id }], [connection]).blockingReason ?? '', /完整提示词不能超过/)
})

test('uncropped rendered image coordinates map identically to natural-pixel masks', () => {
  const shapes = [
    { name: '横图', rect: { left: 20, top: 40, width: 1600, height: 900 }, image: { width: 1600, height: 900 } },
    { name: '竖图', rect: { left: 20, top: 40, width: 900, height: 1600 }, image: { width: 900, height: 1600 } },
    { name: '方图', rect: { left: 20, top: 40, width: 1000, height: 1000 }, image: { width: 1000, height: 1000 } },
  ]
  for (const shape of shapes) {
    for (const [x, y, naturalX, naturalY] of [
      [shape.rect.left, shape.rect.top, 0, 0],
      [shape.rect.left + shape.rect.width, shape.rect.top, shape.image.width, 0],
      [shape.rect.left, shape.rect.top + shape.rect.height, 0, shape.image.height],
      [shape.rect.left + shape.rect.width, shape.rect.top + shape.rect.height, shape.image.width, shape.image.height],
      [shape.rect.left + shape.rect.width / 2, shape.rect.top + shape.rect.height / 2, shape.image.width / 2, shape.image.height / 2],
    ]) {
      const point = pointerToImagePercent({ clientX: x, clientY: y }, shape.rect)
      assert.ok(point, `${shape.name} should map each visible point`)
      const geometry = strokeToNaturalImageGeometry({ ...point!, size: 2 }, shape.image)
      assert.equal(geometry.x, naturalX, `${shape.name} x should preserve visible coordinates`)
      assert.equal(geometry.y, naturalY, `${shape.name} y should preserve visible coordinates`)
    }
    const size = brushToImageWidthPercent(36, shape.rect)
    assert.ok(size)
    assert.equal(strokeToNaturalImageGeometry({ x: 50, y: 50, size: size! }, shape.image).radius, 18)
  }
})

test('OpenAI-compatible image review freezes only supported options and flags synchronous billing uncertainty', () => {
  assert.deepEqual(imageGenerationReviewFields('openai-compatible-images'), ['size', 'quality', 'background'])
  assert.equal(hasSynchronousImageBillingRisk('openai-compatible-images'), true)
  assert.equal(hasSynchronousImageBillingRisk('toapis-async-images'), false)
  assert.deepEqual(imageGenerationReviewFields('toapis-async-images'), ['size', 'resolution', 'quality', 'background', 'referenceUrls'])
})

test('local redraw never substitutes a missing project preview with a demo image', () => {
  assert.equal(isRenderableInpaintPreview(undefined), false)
  assert.equal(isRenderableInpaintPreview(''), false)
  assert.equal(isRenderableInpaintPreview('project-asset:unhydrated'), false)
  assert.equal(isRenderableInpaintPreview('data:image/png;base64,abc'), true)
  assert.equal(hasRenderableInpaintSourceAsset({ image: 'https://example.com/demo.png' }), false)
  assert.equal(hasRenderableInpaintSourceAsset({ image: 'https://example.com/demo.png', metadata: {} }), false)
  assert.equal(hasRenderableInpaintSourceAsset({ image: 'data:image/png;base64,real', metadata: { assetId: 'asset-1' } }), true)
})

function frozen(status: TaskSnapshot['status'], id = 'snapshot-1', createdAt = '1'): TaskSnapshot {
  return { ...buildTaskSnapshot(buildTaskReview(task, [task, prompt], [], connections), 'project-1', () => id).snapshot!, status, createdAt, updatedAt: createdAt }
}

test('recovery selects latest attempt even if canvas points to an older cancelled record', () => {
  const old = { ...frozen('cancelled'), updatedAt: '999' }
  const next = frozen('running', 'snapshot-2', '2')
  const node = { ...task, data: { ...task.data, status: 'ready' as const, metadata: { ...task.data.metadata, queuedTaskId: old.id } } }
  for (const snapshots of [[old, next], [next, old]]) {
    const [restored] = reconcileFrozenTaskNodes([node], snapshots)
    assert.equal(restored.data.metadata?.queuedTaskId, next.id)
    assert.equal(restored.data.metadata?.executionStatus, 'running')
    assert.equal(restored.data.status, 'queued')
  }
})

test('cancellation clears all execution metadata and preserved local completion is scoped to its attempt', () => {
  const node = { ...task, data: { ...task.data, status: 'ready' as const, metadata: { ...task.data.metadata, queuedTaskId: 'snapshot-1', queuedProjectId: 'project-1', queuedConnectionId: 'provider-1', queuedModelId: 'gpt-image-2', executionStatus: 'queued' } } }
  const [cancelled] = reconcileFrozenTaskNodes([node], [frozen('cancelled')])
  assert.deepEqual(cancelled.data.metadata, task.data.metadata)
  assert.equal(reconcileFrozenTaskNodes([node], [frozen('completed')])[0].data.status, 'ready')
  assert.equal(reconcileFrozenTaskNodes([node], [frozen('completed', 'snapshot-2', '2')])[0].data.status, 'queued')
})

test('media recovery restores completed image and video outputs into their original owners', () => {
  const imageOwner: Node<CanvasNodeData> = {
    ...task,
    id: 'recover-image',
    type: 'image',
    data: { ...task.data, metadata: { capability: 'text-to-image', taskOwner: 'node' } },
  }
  const videoOwner: Node<CanvasNodeData> = {
    ...task,
    id: 'recover-video',
    type: 'task',
    data: { ...task.data, metadata: { capability: 'text-to-video' } },
  }
  const completedImage = {
    ...frozen('completed', 'recover-image-snapshot'),
    taskNodeId: imageOwner.id,
    output: { assetId: 'restored-image', mediaType: 'image/png' },
  }
  const completedVideo = {
    ...frozen('completed', 'recover-video-snapshot'),
    taskNodeId: videoOwner.id,
    output: { assetId: 'restored-video', mediaType: 'video/mp4' },
  }
  const restored = reconcileFrozenTaskNodes([imageOwner, videoOwner], [completedImage, completedVideo])

  assert.deepEqual(restored.map(({ id, type }) => ({ id, type })), [
    { id: imageOwner.id, type: imageOwner.type },
    { id: videoOwner.id, type: videoOwner.type },
  ])
  assert.equal(restored[0]?.data.image, 'project-asset:restored-image')
  assert.equal(restored[0]?.data.metadata?.assetId, 'restored-image')
  assert.equal(restored[1]?.data.image, 'project-asset:restored-video')
  assert.equal(restored[1]?.data.metadata?.mediaType, 'video/mp4')
  assert.ok(restored.every((node) => node.data.status === 'ready'))
})

test('explicit save waits for autosave and failed saves do not poison later writes', async () => {
  let finish!: (value: string) => void
  let signalStarted!: () => void
  const started = new Promise<void>((resolve) => { signalStarted = resolve })
  const calls: string[] = []
  const save = serialSaver(async (document: string) => {
    calls.push(document)
    if (document === 'old') return new Promise<string>((resolve) => { finish = resolve; signalStarted() })
    if (document === 'fail') throw new Error('disk full')
    return document
  })
  const old = save('old')
  const current = save('current')
  await started
  assert.deepEqual(calls, ['old'])
  finish('old')
  await old
  assert.equal(await current, 'current')
  assert.deepEqual(calls, ['old', 'current'])
  await assert.rejects(save('fail'), /disk full/)
  await assert.rejects(save.flush(), /disk full/)
  assert.equal(await save('recovered'), 'recovered')
  await save.flush()
})

test('a delayed cancellation response cannot replace a newer active task', () => {
  const [active] = reconcileFrozenTaskNodes([task], [frozen('running', 'snapshot-2', '2')])
  const [restored] = reconcileFrozenTaskNodes([active], [frozen('cancelled')])
  assert.equal(restored.data.metadata?.queuedTaskId, 'snapshot-2')
  assert.equal(restored.data.metadata?.executionStatus, 'running')
})

test('a stale canvas ready flag does not conceal a failed host task', () => {
  const node = { ...task, data: { ...task.data, status: 'ready' as const, metadata: { ...task.data.metadata, executionStatus: 'failed' } } }
  assert.equal(assessTaskReadiness(node, connections).label, '执行失败')
})
