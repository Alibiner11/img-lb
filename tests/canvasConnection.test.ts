import assert from 'node:assert/strict'
import type { Connection, Edge } from '@xyflow/react'
import { getMediaPreviewFrame, resolveMediaAspectRatio, resolveNodeStatus, resolveHandleOffset, resolveHandleTransform } from '../src/CanvasNodes'
import { CANVAS_NODE_EDGE_TONES, getCanvasNodeEdgeTone, getCanvasNodeEdgeToneForNode, getCanvasPositionFromClient, getComposerAnchor, getHandleCommandMenuAnchor, getNodeComposerModelTargets, getNodeComposerProfile, getBlankCanvasCommandMenu, getCanvasCommandMenuAnchor, getCanvasEdges, getCommandMenuTransformOrigin, getDeleteChanges, getHandleCommandMenu, getShiftSelection, getVisibleCanvasNodePosition, isDeletionKey, shouldOpenDoubleClickMenu, shouldShowNodeComposer, CANVAS_EDGE_FLOW_CONFIG, CANVAS_GESTURE_CONFIG, CANVAS_VIEW_CONTROL_CONFIG } from '../src/features/canvas/CanvasWorkspace'
import { appendCanvasConnection } from '../src/features/canvas/canvasConnection'
import { buildResolvedPrompt, inputNodeIds, isValidCanvasConnection, nextIncomingEdgeOrder, orderedIncomingEdges, resolveCanvasInputs, resolvedNodePrompt } from '../src/features/canvas/nodeGraph'
import { appendFocusToken, assembleFocusPrompt, focusExitEdges, isFocusTargetNode, removeFocusToken, selectFocusCandidate, type FocusMark } from '../src/features/canvas/focusEdit'
import { buildFinalTextPrompt, buildTaskReview, buildTaskSnapshot } from '../src/features/tasks/taskReview'
import type { ProviderConnection } from '../src/domain'

const blank: Edge[] = []

assert.strictEqual(
  appendCanvasConnection(blank, { source: null, target: 'target' }),
  blank,
  'a connection without a source must not mutate the graph',
)
assert.strictEqual(
  appendCanvasConnection(blank, { source: 'same', target: 'same' }),
  blank,
  'a self-connection must not mutate the graph',
)

const connection: Connection = { source: 'source', target: 'target', sourceHandle: 'source', targetHandle: 'target' }
const connected = appendCanvasConnection(blank, connection)
assert.equal(connected.length, 1, 'a valid external-handle drag must create one edge')
assert.equal(connected[0].source, 'source')
assert.equal(connected[0].target, 'target')
assert.equal(connected[0].type, 'default', 'new user edges must use the Bezier-mapped default type')
assert.equal(connected[0].style, undefined, 'edge appearance must not differ by when the connection was drawn')
assert.equal(connected[0].sourceHandle, 'source', 'the physical source Handle must remain part of the saved edge')
assert.equal(connected[0].targetHandle, 'target', 'the physical target Handle must remain part of the saved edge')
assert.equal(
  appendCanvasConnection(connected, connection).length,
  1,
  'the same source/target pair must not be duplicated by a repeated pointer completion',
)
assert.equal(connected[0].data?.order, 0, 'a saved edge must retain its input order for deterministic prompt assembly')

const graphNodes = [
  { id: 'text-first', type: 'text' as const, position: { x: 0, y: 0 }, data: { title: '风格', body: '胶片摄影' } },
  { id: 'text-second', type: 'text' as const, position: { x: 0, y: 0 }, data: { title: '主体', body: '红色跑车' } },
  { id: 'image-target', type: 'image' as const, position: { x: 0, y: 0 }, data: { title: '图片生成', body: '雨夜街道', metadata: { capability: 'text-to-image', taskOwner: 'node' } } },
]
const graphEdges: Edge[] = [
  { id: 'second', source: 'text-second', target: 'image-target', data: { order: 1 } },
  { id: 'first', source: 'text-first', target: 'image-target', data: { order: 0 } },
]
assert.deepEqual(orderedIncomingEdges(graphEdges, 'image-target').map((edge) => edge.id), ['first', 'second'], 'parent edge order must not depend on storage order')
assert.equal(nextIncomingEdgeOrder([{ id: 'legacy-first', source: 'x', target: 'image-target' }, { id: 'legacy-second', source: 'y', target: 'image-target' }], 'image-target'), 2, 'a new ordered edge must remain after historic unordered inputs')
assert.deepEqual(resolveCanvasInputs(graphNodes[2], graphNodes, graphEdges).map((input) => input.text), ['胶片摄影', '红色跑车'])
assert.equal(resolvedNodePrompt(graphNodes[2], graphNodes, graphEdges), '胶片摄影\n红色跑车\n雨夜街道', 'linked text must be visible as the resolved image prompt')
assert.equal(buildResolvedPrompt(['胶片摄影', '红色跑车'], '{{Text 2}}，{{Text 1}}'), '红色跑车，胶片摄影')
assert.equal(isValidCanvasConnection(graphNodes, graphEdges, { source: 'text-first', target: 'image-target', sourceHandle: 'right', targetHandle: 'left' }), false, 'a source node may only contribute one semantic input regardless of its physical handle')
assert.equal(isValidCanvasConnection([...graphNodes, { id: 'ordinary-target', type: 'task' as const, position: { x: 0, y: 0 }, data: { title: '音频占位', metadata: { generationKind: 'audio' } } }], graphEdges, { source: 'text-first', target: 'ordinary-target' }), false, 'a target without an implemented consumer must reject a connection instead of silently dropping data')
const olderTargetContext = { id: 'older-context', type: 'image' as const, position: { x: 0, y: 0 }, data: { title: '上下文图片', metadata: { sourceNodeId: 'image-target' } } }
assert.deepEqual(inputNodeIds(olderTargetContext, [{ id: 'context-edge', source: olderTargetContext.id, target: 'image-target' }]), [], 'a historic target-handle node must not read its downstream target as an input')

const focusTarget = { id: 'focus-image', type: 'image' as const, position: { x: 0, y: 0 }, data: { title: '参考图', image: 'data:image/png;base64,AA==', metadata: { assetId: 'asset-focus', mediaType: 'image/png' } } }
const focusGenerator = { id: 'focus-generator', type: 'image' as const, position: { x: 0, y: 0 }, data: { title: '图片生成', body: '让它变成蓝色', metadata: { capability: 'text-to-image', taskOwner: 'node' } } }
const focusMark: FocusMark = {
  id: 'focus-mark', targetNodeId: focusTarget.id, labelName: '杯子', labelDescription: '白色陶瓷杯', box2d: [0.1, 0.2, 0.7, 0.55],
  candidates: [
    { labelName: '杯子', labelDescription: '白色陶瓷杯', box2d: [0.1, 0.2, 0.7, 0.55] },
    { labelName: '桌面', box2d: [0.7, 0, 1, 1] },
  ], selectedIndex: 0, clickPosition: { x: 0.34, y: 0.42 },
}
assert.equal(isFocusTargetNode(focusTarget, focusGenerator.id), true, 'focus editing may only point at a different image node with pixels')
assert.equal(isFocusTargetNode(focusGenerator, focusGenerator.id), false, 'the source generation node must be locked as a non-target')
const focusPrompt = appendFocusToken(focusGenerator.data.body ?? '', focusMark)
assert.equal(removeFocusToken(focusPrompt, focusMark.id), '让它变成蓝色', 'removing a visual mark must remove only its paired prompt token')
const deskMark = selectFocusCandidate(focusMark, 1)
assert.equal(deskMark.labelName, '桌面', 'candidate changes must update the selected semantic target, not only the visible label')
const focusNodes = [focusTarget, focusGenerator]
const focusEdges: Edge[] = [{ id: 'reference', source: focusTarget.id, target: focusGenerator.id, data: { order: 0 } }]
assert.equal(
  assembleFocusPrompt(focusPrompt, focusGenerator.id, focusNodes, focusEdges),
  '让它变成蓝色 {"box_2d":[0.1,0.2,0.7,0.55],"label_name":"杯子","label_desc":"白色陶瓷杯","image_index":0}',
  'provider-bound prompts must replace focus markup with a normalized region bound to its ordered reference image',
)
assert.equal(focusExitEdges(focusEdges, focusGenerator.id, [focusMark], () => 'unused').length, 1, 'exiting focus mode must not duplicate an existing dependency in either direction')
assert.equal(
  focusExitEdges([], focusGenerator.id, [focusMark, { ...focusMark, id: 'second-mark' }], (prefix) => `${prefix}-1`).length,
  1,
  'multiple picks on one image produce exactly one semantic dependency edge',
)
console.log('focus edit prompt and graph contract: ok')

console.log('canvas connection contract: ok')

assert.deepEqual(resolveHandleOffset('right', { x: -24, y: 40 }, 1), { x: -24, y: 40 })
assert.deepEqual(resolveHandleOffset('left', { x: -40, y: -40 }, 1), { x: -40, y: -40 })
assert.deepEqual(resolveHandleOffset('right', { x: 20, y: -20 }, 2), { x: 10, y: -10 }, 'browser movement must be converted through canvas zoom')
assert.equal(resolveHandleOffset('right', { x: -25, y: 0 }, 1), null, 'the right-handle left bound is 24px')
assert.equal(resolveHandleOffset('left', { x: 25, y: 41 }, 1), null, 'the left-handle vertical bound is 40px')
assert.equal(
  resolveHandleTransform(),
  'translate(0px, -50%)',
  'the idle side controls must share the canvas node horizontal centreline',
)
assert.equal(
  resolveHandleTransform(24),
  'translate(24px, -50%)',
  'hover response may move a side control horizontally but must retain that shared centreline',
)
console.log('handle travel contract: ok')

assert.equal(
  resolveNodeStatus({ title: '执行中任务', status: 'generating', metadata: { executionStatus: 'running' } }),
  'generating',
  'an Adapter invocation must select the loading overlay before its first provider response',
)
assert.equal(
  resolveNodeStatus({ title: '文案', status: 'queued', metadata: { taskInfo: { status: 'pending' } } }),
  'generating',
  'pending text taskInfo must select the same loading overlay',
)
console.log('node generation-status render contract: ok')

assert.equal(resolveMediaAspectRatio(1024, 1024), 1, 'a square result must keep a square node frame')
assert.equal(resolveMediaAspectRatio(1920, 1080), 16 / 9, 'a widescreen result must expose its real frame ratio')
assert.equal(resolveMediaAspectRatio(1080, 1920), 9 / 16, 'a portrait result must not be forced into a landscape card')
assert.equal(resolveMediaAspectRatio(0, 1080), undefined, 'invalid metadata must not collapse a canvas node')
assert.deepEqual(getMediaPreviewFrame(1), { width: 300, height: 300 }, 'square outputs must occupy a square preview frame, not their source pixel size')
assert.deepEqual(getMediaPreviewFrame(16 / 9), { width: 360, height: 203 }, 'widescreen outputs must fit the common preview width')
assert.deepEqual(getMediaPreviewFrame(9 / 16), { width: 169, height: 300 }, 'portrait outputs must fit the common preview height')
assert.equal(getMediaPreviewFrame(1 / 64), undefined, 'malformed extreme ratios must not round into a zero-pixel media preview')
console.log('media node aspect-ratio contract: ok')

assert.equal(
  shouldShowNodeComposer({ id: 'running', type: 'image', position: { x: 0, y: 0 }, data: { title: '图片生成', metadata: { executionStatus: 'running' } } }),
  false,
  'an active task must leave attention on its node status animation rather than an open composer',
)
assert.equal(
  shouldShowNodeComposer({ id: 'failed', type: 'image', position: { x: 0, y: 0 }, data: { title: '图片生成', metadata: { executionStatus: 'failed' } } }),
  true,
  'a failed task must remain editable after the user selects it again',
)
console.log('composer execution-focus contract: ok')

const composer = getComposerAnchor({
  id: 'edge-node',
  type: 'task',
  position: { x: 860, y: 90 },
  measured: { width: 260, height: 240 },
  data: { title: '图生文分析' },
}, { x: 0, y: 0, zoom: 1 })
assert.deepEqual(composer, { left: 990, top: 346 }, 'the node editor must remain centred below its measured node with a 16px visible gap')
console.log('canvas composer anchor contract: ok')

assert.deepEqual(
  getCommandMenuTransformOrigin({ x: 18, y: 690 }, { x: 12, y: 468 }, { width: 288, height: 240 }),
  { x: 6, y: 222 },
  'a flipped command menu must animate from the original pointer point, not its top-left corner',
)
console.log('command menu transform-origin contract: ok')

assert.deepEqual(
  getNodeComposerProfile({ id: 'text', type: 'text', position: { x: 0, y: 0 }, data: { title: '文本' } }).kind,
  'text',
  'text nodes must receive their own prompt editor profile',
)
assert.deepEqual(
  getNodeComposerProfile({ id: 'image', type: 'image', position: { x: 0, y: 0 }, data: { title: '图片' } }).kind,
  'image',
  'image nodes must receive their own prompt editor profile',
)
assert.deepEqual(
  getNodeComposerProfile({ id: 'video', type: 'video', position: { x: 0, y: 0 }, data: { title: '视频' } }).kind,
  'video',
  'video nodes must retain video-specific controls',
)
assert.deepEqual(
  getNodeComposerProfile({ id: 'vision', type: 'task', position: { x: 0, y: 0 }, data: { title: '图生文', metadata: { capability: 'image-to-text' } } }).optionGroups.map((group) => group.label),
  ['分析方式', '模型'],
  'image-to-text tasks must retain analysis-specific controls',
)
assert.deepEqual(
  getNodeComposerProfile({ id: 'audio', type: 'task', position: { x: 0, y: 0 }, data: { title: '音频', metadata: { generationKind: 'audio' } } }).optionGroups.map((group) => group.label),
  ['音频方式', '生成时长', '模型'],
  'audio task nodes must not inherit image-generation controls',
)
assert.deepEqual(
  getNodeComposerProfile({ id: '3d', type: 'task', position: { x: 0, y: 0 }, data: { title: '3D', metadata: { generationKind: 'three-d' } } }).optionGroups.map((group) => group.label),
  ['建模方式', '模型质量', '模型'],
  '3D task nodes must receive modelling-specific controls',
)
assert.deepEqual(
  getNodeComposerProfile({ id: 'timeline', type: 'task', position: { x: 0, y: 0 }, data: { title: '剪辑时间线', metadata: { generationKind: 'playlist' } } }).optionGroups.map((group) => group.label),
  ['剪辑方式', '画面比例', '清晰度'],
  'timeline task nodes must receive editing-specific controls',
)
assert.equal(
  getNodeComposerProfile({ id: 'task', type: 'task', position: { x: 0, y: 0 }, data: { title: '图片生成', metadata: { generationKind: 'image' } } }).kind,
  'image',
  'generic image-generation task nodes must retain image-specific controls',
)
console.log('per-TypeNode composer profile contract: ok')

const composerConnections: ProviderConnection[] = [
  {
    id: 'image-provider', displayName: 'Image Provider', protocol: 'toapis-async-images', baseUrl: 'https://example.com', enabled: true, credentialRef: 'configured-key',
    modelProfiles: [
      { id: 'image-enabled', displayName: 'Image Enabled', enabled: true, capabilities: ['text-to-image'], parameterSchema: {}, limits: {} },
      { id: 'text-only', displayName: 'Text Only', enabled: true, capabilities: ['text-to-text'], parameterSchema: {}, limits: {} },
      { id: 'video-only', displayName: 'Video Only', enabled: true, capabilities: ['text-to-video'], parameterSchema: {}, limits: {} },
      { id: 'vision-only', displayName: 'Vision Only', enabled: true, capabilities: ['image-to-text'], parameterSchema: {}, limits: {} },
      { id: 'image-disabled', displayName: 'Image Disabled', enabled: false, capabilities: ['text-to-image'], parameterSchema: {}, limits: {} },
    ],
  },
  {
    id: 'disabled-provider', displayName: 'Disabled Provider', protocol: 'toapis-async-images', baseUrl: 'https://example.com', enabled: false,
    modelProfiles: [{ id: 'other-image', displayName: 'Other Image', enabled: true, capabilities: ['text-to-image'], parameterSchema: {}, limits: {} }],
  },
  {
    id: 'no-api-provider', displayName: 'No API Provider', protocol: 'toapis-async-images', baseUrl: 'https://example.com', enabled: true,
    modelProfiles: [{ id: 'unconfigured-image', displayName: 'Unconfigured Image', enabled: true, capabilities: ['text-to-image'], parameterSchema: {}, limits: {} }],
  },
  {
    id: 'text-provider', displayName: 'Text Provider', protocol: 'deepseek-chat', baseUrl: 'https://example.com', enabled: true, credentialRef: 'configured-key', lastVerifiedAt: '1',
    modelProfiles: [{ id: 'text-only', displayName: 'Text Only', enabled: true, capabilities: ['text-to-text'], parameterSchema: {}, limits: {} }],
  },
  {
    id: 'video-provider', displayName: 'Video Provider', protocol: 'async-video-task', baseUrl: 'https://example.com', enabled: true, credentialRef: 'configured-key',
    modelProfiles: [{ id: 'video-only', displayName: 'Video Only', enabled: true, capabilities: ['text-to-video'], parameterSchema: {}, limits: {} }],
  },
  {
    id: 'vision-provider', displayName: 'Vision Provider', protocol: 'deepseek-chat', baseUrl: 'https://example.com', enabled: true, credentialRef: 'configured-key',
    modelProfiles: [{ id: 'vision-only', displayName: 'Vision Only', enabled: true, capabilities: ['image-to-text'], parameterSchema: {}, limits: {} }],
  },
]
assert.deepEqual(
  getNodeComposerModelTargets(
    { id: 'image-task', type: 'task', position: { x: 0, y: 0 }, data: { title: '图片任务', metadata: { capability: 'text-to-image' } } },
    composerConnections,
  ),
  [{ connectionId: 'image-provider', modelId: 'image-enabled', label: 'Image Provider / Image Enabled' }],
  'a composer must expose only enabled configured models that support its own capability',
)
assert.deepEqual(
  getNodeComposerModelTargets(
    { id: 'legacy-image-node', type: 'image', position: { x: 0, y: 0 }, data: { title: '图片生成', image: '' } },
    composerConnections,
  ).map((target) => target.modelId),
  ['image-enabled'],
  'an existing empty image-generation node must map to text-to-image models',
)
assert.deepEqual(
  getNodeComposerModelTargets(
    { id: 'image-asset', type: 'image', position: { x: 0, y: 0 }, data: { title: '已导入图片', metadata: { assetId: 'asset-1' } } },
    composerConnections,
  ),
  [],
  'an imported image asset must not be presented as an image-generation task',
)
assert.deepEqual(
  getNodeComposerModelTargets(
    { id: 'text-input', type: 'text', position: { x: 0, y: 0 }, data: { title: '文本' } },
    composerConnections,
  ).map((target) => target.modelId),
  ['text-only'],
  'a text prompt node must retain an executable compatible target for its later text task',
)
assert.deepEqual(
  getNodeComposerModelTargets(
    { id: 'video-task', type: 'task', position: { x: 0, y: 0 }, data: { title: '视频任务', metadata: { capability: 'text-to-video' } } },
    composerConnections,
  ).map((target) => target.modelId),
  ['video-only'],
  'a video composer must not offer image, text, or vision-only models',
)
assert.deepEqual(
  getNodeComposerModelTargets(
    { id: 'vision-task', type: 'task', position: { x: 0, y: 0 }, data: { title: '图生文任务', metadata: { capability: 'image-to-text' } } },
    composerConnections,
  ).map((target) => target.modelId),
  ['vision-only'],
  'a vision composer must not offer image, text, or video-only models',
)
assert.deepEqual(
  getNodeComposerModelTargets(
    { id: 'non-executable-text', type: 'text', position: { x: 0, y: 0 }, data: { title: '文本' } },
    [composerConnections[0]],
  ),
  [],
  'a protocol must not appear in a node picker when it only declares but cannot execute that capability',
)
console.log('composer model catalog contract: ok')

assert.equal(
  buildFinalTextPrompt(['第一段', '第二段'], '{{Text 2}}{{Text 1}} 衔接续写'),
  '第二段\n第一段 衔接续写',
  'text placeholders must be expanded in parent-edge order without an intermediary node',
)
assert.equal(
  buildFinalTextPrompt(['第一段', '第二段'], '衔接续写'),
  '第一段\n第二段\n衔接续写',
  'unreferenced text parents must prefix the node prompt exactly once',
)
const textGenerationNode = {
  id: 'text-task', type: 'text', position: { x: 0, y: 0 }, data: {
    title: '文本', body: '{{Text 2}}{{Text 1}} 衔接续写',
    metadata: { capability: 'text-to-text', generationSettings: { mode: '创作' } },
  },
}
const textGenerationReview = buildTaskReview(
  textGenerationNode,
  [
    { id: 'text-one', type: 'text', position: { x: 0, y: 0 }, data: { title: '文本一', body: '第一段' } },
    { id: 'text-two', type: 'text', position: { x: 0, y: 0 }, data: { title: '文本二', body: '第二段' } },
    textGenerationNode,
  ],
  [
    { id: 'edge-one', source: 'text-one', target: 'text-task' },
    { id: 'edge-two', source: 'text-two', target: 'text-task' },
  ],
  composerConnections,
  { connectionId: 'text-provider', modelId: 'text-only' },
)
const textGenerationSnapshot = buildTaskSnapshot(textGenerationReview, 'project', (prefix) => `${prefix}-1`).snapshot
assert.equal(textGenerationSnapshot?.taskNodeId, 'text-task', 'the existing text node must remain the task owner')
assert.equal(textGenerationSnapshot?.request?.kind, 'text-generation')
assert.deepEqual(
  textGenerationSnapshot?.inputs,
  [{ nodeId: 'text-task', kind: 'text', text: '第二段\n第一段 衔接续写' }],
  'the host receives the one finalized prompt, never a generated intermediate node',
)
console.log('text-node task contract: ok')

assert.deepEqual(
  getHandleCommandMenuAnchor({ x: 310, y: 180 }, { width: 1000, height: 800 }),
  { x: 310, y: 180 },
  'a dropped connection should open command menu at its release point when there is room',
)
assert.deepEqual(
  getHandleCommandMenuAnchor({ x: 960, y: 760 }, { width: 1000, height: 800 }),
  { x: 672, y: 370 },
  'the command menu must flip into the visible canvas area without moving the pending edge endpoint',
)
console.log('handle command menu contract: ok')

assert.deepEqual(
  getHandleCommandMenu('text', 'target'),
  {
    heading: '添加上下文',
    choices: [
      { kind: 'text', label: '文本节点' },
      { kind: 'image', label: '图片节点' },
    ],
  },
  'text-node left handles offer context choices only',
)
assert.deepEqual(
  getHandleCommandMenu('text', 'source').choices[0],
  { kind: 'text-generation', label: '文案生成', description: '创作、改写、翻译' },
  'text-node right handles must create a reviewable copywriting task rather than an untracked note',
)
assert.deepEqual(
  getHandleCommandMenu('image', 'source').choices.map(({ kind }) => kind),
  ['text', 'image', 'video', 'audio', 'image-editor', 'three-d'],
  'image-node right handles retain image editing and 3D options',
)
assert.deepEqual(
  getHandleCommandMenu('video', 'target').choices.map(({ kind }) => kind),
  ['text', 'image', 'audio'],
  'video-node left handles accept only its context set',
)
assert.deepEqual(
  getHandleCommandMenu('audio', 'source').choices.map(({ kind }) => kind),
  ['video', 'omnihuman'],
  'audio-node right handles offer downstream video and digital-human creation',
)
console.log('per-node handle command contract: ok')

assert.equal(
  shouldOpenDoubleClickMenu(10_000, 10_249),
  true,
  'the canvas opens a blank-canvas command only when the second pane click lands within 250ms',
)
assert.equal(
  shouldOpenDoubleClickMenu(10_000, 10_250),
  false,
  'the canvas uses a strict < 250ms threshold rather than browser click detail alone',
)
assert.deepEqual(
  getBlankCanvasCommandMenu().groups.map((group) => group.choices.map(({ kind }) => kind)),
  [
    ['text', 'image', 'video', 'audio', 'three-d'],
    ['playlist', 'three-d-studio'],
  ],
  'double-click command has its content and utility groups, not the reduced toolbar menu',
)
assert.equal(
  getBlankCanvasCommandMenu().showUpload,
  true,
  'double-click commands retain the default Add Source upload group',
)
assert.deepEqual(
  getCanvasCommandMenuAnchor({ x: 990, y: 790 }, { width: 1000, height: 800 }),
  { x: 700, y: 398 },
  'the portaled double-click command must flip into the viewport with a 12px gutter',
)
console.log('blank-canvas double-click command contract: ok')

assert.deepEqual(CANVAS_GESTURE_CONFIG.panOnDrag, [1, 2], 'the canvas pans only from the middle or right mouse button')
assert.equal(CANVAS_GESTURE_CONFIG.panOnScroll, true, 'wheel and two-finger scroll must pan the canvas')
assert.equal(CANVAS_GESTURE_CONFIG.panOnScrollSpeed, 1.2, 'the canvas scroll speed is 1.2')
assert.equal(CANVAS_GESTURE_CONFIG.zoomOnScroll, false, 'unmodified wheel input must not zoom the canvas')
assert.equal(CANVAS_GESTURE_CONFIG.zoomOnPinch, true, 'trackpad pinch must zoom the canvas')
assert.equal(CANVAS_GESTURE_CONFIG.selectionOnDrag, false, 'the canvas reserves bare primary-button drags for nodes')
assert.equal(CANVAS_GESTURE_CONFIG.selectionKeyCode, 'Shift', 'the canvas enables selection gestures with Shift')
assert.equal(CANVAS_GESTURE_CONFIG.multiSelectionKeyCode, null, 'the canvas handles Shift multi-select in its own canvas handlers')
assert.equal(CANVAS_GESTURE_CONFIG.deleteKeyCode, null, 'the canvas routes delete through its scoped keyboard handler')
assert.deepEqual(CANVAS_VIEW_CONTROL_CONFIG.snapGrid, [20, 20], 'grid snapping follows the visible 20px dot lattice')
assert.equal(CANVAS_VIEW_CONTROL_CONFIG.minZoom, 0.15, 'viewport slider preserves its .15 minimum zoom')
assert.equal(CANVAS_VIEW_CONTROL_CONFIG.maxZoom, 2, 'viewport slider preserves its 2x maximum zoom')
assert.equal(isDeletionKey({ key: 'Delete', code: 'Delete' } as KeyboardEvent), true)
assert.equal(isDeletionKey({ key: 'Backspace', code: 'Backspace' } as KeyboardEvent), true)
assert.equal(isDeletionKey({ key: 'x', code: 'KeyX' } as KeyboardEvent), false)
assert.deepEqual([...getShiftSelection(new Set(['image']), 'text')].sort(), ['image', 'text'])
assert.deepEqual([...getShiftSelection(new Set(['image', 'text']), 'image')], ['text'])
assert.deepEqual(
  getDeleteChanges(
    [
      { id: 'selected', type: 'text', position: { x: 0, y: 0 }, selected: true, data: { title: 'selected' } },
      { id: 'kept', type: 'text', position: { x: 100, y: 0 }, data: { title: 'kept' } },
    ],
    [
      { id: 'attached', source: 'selected', target: 'kept' },
      { id: 'standalone', source: 'kept', target: 'kept' },
    ],
  ),
  { nodeChanges: [{ type: 'remove', id: 'selected' }], edgeChanges: [{ type: 'remove', id: 'attached' }] },
  'delete removes the live selected node and every attached edge',
)
console.log('canvas gesture contract: ok')

const highlightedEdges = getCanvasEdges(
  [
    { id: 'attached', source: 'selected', target: 'kept' },
    { id: 'unrelated', source: 'kept', target: 'other' },
  ],
  new Set(['selected']),
  [
    { id: 'selected', type: 'text', position: { x: 0, y: 0 }, data: { title: 'selected' } },
    { id: 'kept', type: 'image', position: { x: 100, y: 0 }, data: { title: 'kept' } },
    { id: 'other', type: 'task', position: { x: 200, y: 0 }, data: { title: 'other', metadata: { capability: 'image-to-video' } } },
  ],
)
assert.deepEqual(
  highlightedEdges.map((edge) => edge.style),
  [
    { strokeWidth: 2.5 },
    { strokeWidth: 2.5 },
  ],
  'edge geometry owns the gradient; a saved edge must not carry a stale flat color',
)
assert.deepEqual(
  highlightedEdges.map((edge) => edge.data),
  [
    {
      isEndpointSelected: true,
      sourceTone: CANVAS_NODE_EDGE_TONES.text,
      targetTone: CANVAS_NODE_EDGE_TONES.image,
    },
    {
      isEndpointSelected: false,
      sourceTone: CANVAS_NODE_EDGE_TONES.image,
      targetTone: CANVAS_NODE_EDGE_TONES.video,
    },
  ],
  'each link must preserve its source-to-target type gradient and only brighten selected endpoints',
)
console.log('selected-node edge highlight contract: ok')

assert.deepEqual(getCanvasNodeEdgeTone('text'), CANVAS_NODE_EDGE_TONES.text)
assert.deepEqual(getCanvasNodeEdgeTone('image'), CANVAS_NODE_EDGE_TONES.image)
assert.deepEqual(getCanvasNodeEdgeTone('video'), CANVAS_NODE_EDGE_TONES.video)
assert.deepEqual(
  CANVAS_NODE_EDGE_TONES,
  {
    text: { muted: '#838991', selected: '#f1f4f7' },
    image: { muted: '#2b668f', selected: '#5abcf2' },
    video: { muted: '#2c7054', selected: '#59d69b' },
  },
  'text, image, and video edges must retain their stable semantic palettes',
)
assert.deepEqual(
  getCanvasNodeEdgeToneForNode({
    id: 'video-task',
    type: 'task',
    position: { x: 0, y: 0 },
    data: { title: '图生视频', metadata: { capability: 'image-to-video' } },
  }),
  CANVAS_NODE_EDGE_TONES.video,
  'a task-rendered image-to-video node must remain semantically green',
)
assert.deepEqual(
  getCanvasNodeEdgeToneForNode({
    id: 'image-task',
    type: 'task',
    position: { x: 0, y: 0 },
    data: { title: '文生图', metadata: { capability: 'text-to-image' } },
  }),
  CANVAS_NODE_EDGE_TONES.image,
  'a task-rendered image generator must remain semantically blue',
)
assert.deepEqual(
  getCanvasNodeEdgeTone('task'),
  CANVAS_NODE_EDGE_TONES.text,
  'capabilities without an assigned connection tone must remain neutral',
)
console.log('canvas edge semantic-color contract: ok')

assert.deepEqual(
  CANVAS_EDGE_FLOW_CONFIG,
  {
    durationSeconds: 3.8,
    strokeWidth: 2.5,
    mutedOpacity: 0.5,
    selectedOpacity: 0.74,
    mutedFlowOpacity: 0.68,
    selectedFlowOpacity: 0.82,
    flowFieldRadius: 42,
    flowHighlightWidth: 3.6,
    flowAuraWidth: 8,
    flowAuraOpacity: 0.16,
  },
  'every canvas edge must use the shared, restrained travelling-light cadence and visual weight',
)
console.log('canvas edge flow contract: ok')

assert.deepEqual(
  getCanvasPositionFromClient({ x: 440, y: 300 }, { left: 40, top: 20 }, { x: 100, y: 40, zoom: 2 }),
  { x: 150, y: 120 },
  'a blank-canvas add menu must create its chosen node at the interaction point',
)
console.log('contextual node placement contract: ok')

assert.deepEqual(
  getVisibleCanvasNodePosition(
    { x: 1_180, y: 760 },
    { x: -200, y: -100, zoom: 1 },
    { width: 1_000, height: 700 },
  ),
  { x: 816, y: 512 },
  'an imported node from a lower-right canvas click must stay fully visible',
)
assert.deepEqual(
  getVisibleCanvasNodePosition(
    undefined,
    { x: 100, y: 40, zoom: 2 },
    { width: 1_000, height: 800 },
  ),
  { x: 20, y: 48 },
  'toolbar imports must enter at the centre of the current zoomed viewport',
)
console.log('visible imported-media placement contract: ok')
