import {
  Background,
  BaseEdge,
  Handle,
  MiniMap,
  Position,
  ReactFlow,
  SelectionMode,
  getBezierPath,
  useNodeId,
  useReactFlow,
  useUpdateNodeInternals,
  type Edge,
  type EdgeProps,
  type Node,
  type OnConnect,
  type OnConnectEnd,
  type OnEdgesChange,
  type OnNodesChange,
  type Viewport,
  type XYPosition,
} from "@xyflow/react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { createPortal } from "react-dom";
import {
  IconAdjustments,
  IconArrowBackUp,
  IconArrowUp,
  IconArrowForwardUp,
  IconAspectRatio,
  IconChevronDown,
  IconCheck,
  IconCube,
  IconCube3dSphere,
  IconDownload,
  IconFolder,
  IconHelpCircle,
  IconEye,
  IconEyeOff,
  IconLayoutGrid,
  IconLayoutList,
  IconHistory,
  IconMessageCircle,
  IconMicrophone,
  IconMovie,
  IconMap,
  IconPhoto,
  IconPlus,
  IconSearch,
  IconSettings,
  IconSparkles,
  IconTextCaption,
  IconTimeline,
  IconUserScan,
  IconVideo,
  IconVolume,
  IconWand,
  IconX,
} from "@tabler/icons-react";
import {
  ImageNode,
  CanvasMediaActionProvider,
  FocusEditCanvasProvider,
  TaskNode,
  TextNode,
  VideoNode,
  type CanvasNodeData,
  type ImageEditAction,
} from "../../CanvasNodes";
import {
  listLocalProjects,
  type LocalProjectSummary,
} from "../../bridge/projectBridge";
import type { Capability, ProviderConnection } from "../../domain";
import { supportsExecution } from "../../providers/imageGeneration";
import { resolveCanvasInputs, resolvedNodePrompt } from "./nodeGraph";
import { appendFocusToken, isFocusTargetNode, removeFocusToken, replaceFocusToken, selectFocusCandidate, type FocusCandidate, type FocusMark } from "./focusEdit";

type CanvasComment = {
  id: string;
  position: XYPosition;
  text: string;
};
export type LinkedNodeKind =
  | "text"
  | "text-generation"
  | "image"
  | "video"
  | "audio"
  | "three-d"
  | "image-editor"
  | "video-editor"
  | "omnihuman"
  | "playlist"
  | "three-d-studio";
export type CanvasCommandKind = LinkedNodeKind;
export type CanvasCommandNodeType = "text" | "image" | "video" | "audio";
export type HandleCommandOption = {
  kind: LinkedNodeKind;
  label: string;
  description?: string;
};
export type HandleCommandRequest = {
  sourceId: string;
  sourceHandleType: "source" | "target";
  sourceHandleId: string | null;
  kind: LinkedNodeKind;
  label: string;
  position: XYPosition;
};

const textOption: HandleCommandOption = {
  kind: "text",
  label: "文本生成",
  description: "脚本、广告词、品牌文案",
};
const textGenerationOption: HandleCommandOption = {
  kind: "text-generation",
  label: "文案生成",
  description: "创作、改写、翻译",
};
const imageOption: HandleCommandOption = { kind: "image", label: "图片生成" };
const audioOption: HandleCommandOption = { kind: "audio", label: "音频生成" };
const worldOption: HandleCommandOption = { kind: "three-d", label: "3D" };

/** Target handles create context. Source handles generate downstream content. */
export function getHandleCommandMenu(
  nodeType: CanvasCommandNodeType,
  handleType: "source" | "target",
): { heading: string; choices: HandleCommandOption[] } {
  if (handleType === "target") {
    const contextChoices: Record<CanvasCommandNodeType, HandleCommandOption[]> = {
      text: [
        { kind: "text", label: "文本节点" },
        { kind: "image", label: "图片节点" },
      ],
      image: [
        {
          kind: "text",
          label: "文本生成与编辑",
          description: "引用图片作为上下文",
        },
        {
          kind: "image",
          label: "图片生成、编辑与上传",
          description: "引用图片作为上下文",
        },
      ],
      video: [textOption, imageOption, audioOption],
      audio: [{ kind: "text", label: "文本节点" }],
    };
    return { heading: "添加上下文", choices: contextChoices[nodeType] };
  }

  const generationChoices: Record<CanvasCommandNodeType, HandleCommandOption[]> = {
    text: [
      textGenerationOption,
      imageOption,
      { kind: "video", label: "视频生成" },
      audioOption,
      worldOption,
    ],
    image: [
      textOption,
      imageOption,
      { kind: "video", label: "视频生成" },
      audioOption,
      { kind: "image-editor", label: "图片编辑" },
      worldOption,
    ],
    video: [
      textOption,
      audioOption,
      { kind: "video-editor", label: "视频编辑" },
      worldOption,
    ],
    audio: [
      { kind: "video", label: "视频生成" },
      { kind: "omnihuman", label: "数字人生成" },
    ],
  };
  return { heading: "引用该节点生成", choices: generationChoices[nodeType] };
}

/** The blank-canvas menu includes content blocks, utilities, and upload. Node handles offer choices tied to their connection direction. */
export function getBlankCanvasCommandMenu(): {
  groups: Array<{ heading: string; choices: HandleCommandOption[] }>;
  showUpload: boolean;
} {
  return {
    groups: [
      {
        heading: "添加节点",
        choices: [
          { kind: "text", label: "文本", description: "脚本、广告词、品牌文案" },
          { kind: "image", label: "图片", description: "宣传图、海报、封面" },
          { kind: "video", label: "视频", description: "宣传视频、动画、电影" },
          { kind: "audio", label: "音频", description: "音乐、配音、音效" },
          { kind: "three-d", label: "3D", description: "生成 3D 场景与对象" },
        ],
      },
      {
        heading: "添加辅助工具",
        choices: [
          { kind: "playlist", label: "剪辑时间线", description: "时间轴串联多段素材" },
          { kind: "three-d-studio", label: "3D 片场", description: "布置场景、角色与镜头调度" },
        ],
      },
    ],
    // `eke` defaults this to true and `lpe` does not override it for
    // `source: \"double_click\"`; yZe consequently renders Add Source.
    showUpload: true,
  };
}

function getCommandNodeType(node: Node<CanvasNodeData>): CanvasCommandNodeType {
  if (node.type === "text" || node.data.metadata?.capability === "text-to-text") return "text";
  if (
    node.type === "video" ||
    node.data.metadata?.capability === "text-to-video" ||
    node.data.metadata?.capability === "image-to-video"
  ) return "video";
  if (node.type === "task" && node.data.metadata?.generationKind === "audio")
    return "audio";
  return "image";
}

const nodeTypes = {
  image: ImageNode,
  text: TextNode,
  task: TaskNode,
  video: VideoNode,
  command: CommandAnchorNode,
};

type CanvasEdgeTone = {
  muted: string;
  selected: string;
};

/**
 * Connection color is semantic: text stays neutral, images are cool blue and
 * video is green. Other capabilities deliberately inherit the neutral text
 * tone until they have a product-level connection color of their own.
 */
export const CANVAS_NODE_EDGE_TONES: Record<"text" | "image" | "video", CanvasEdgeTone> = {
  text: { muted: "#838991", selected: "#f1f4f7" },
  image: { muted: "#2b668f", selected: "#5abcf2" },
  video: { muted: "#2c7054", selected: "#59d69b" },
};

export function getCanvasNodeEdgeTone(nodeType: string | undefined): CanvasEdgeTone {
  if (nodeType === "image" || nodeType === "video" || nodeType === "text") {
    return CANVAS_NODE_EDGE_TONES[nodeType];
  }
  return CANVAS_NODE_EDGE_TONES.text;
}

/**
 * Most generated image/video cards are backed by the generic `task` renderer.
 * Their visible semantic type therefore lives in capability/generationKind,
 * rather than in React Flow's node type.
 */
export function getCanvasNodeEdgeToneForNode(
  node: Node<CanvasNodeData> | undefined,
): CanvasEdgeTone {
  const capability = node?.data.metadata?.capability;
  const generationKind = node?.data.metadata?.generationKind;

  if (
    node?.type === "video" ||
    capability === "text-to-video" ||
    capability === "image-to-video" ||
    generationKind === "video"
  ) {
    return CANVAS_NODE_EDGE_TONES.video;
  }

  if (
    node?.type === "image" ||
    capability === "text-to-image" ||
    capability === "image-inpaint" ||
    generationKind === "image" ||
    generationKind === "image-editor"
  ) {
    return CANVAS_NODE_EDGE_TONES.image;
  }

  return CANVAS_NODE_EDGE_TONES.text;
}

export const CANVAS_EDGE_FLOW_CONFIG = {
  durationSeconds: 3.8,
  strokeWidth: 2.5,
  // Both resting states deliberately remain visible. Selection increases the
  // line's clarity without competing with the energy field travelling over it.
  mutedOpacity: 0.5,
  selectedOpacity: 0.74,
  mutedFlowOpacity: 0.68,
  selectedFlowOpacity: 0.82,
  // The path itself is illuminated through this moving radial mask. Its broad
  // falloff, rather than a moving dash, makes the brightness field visible
  // without a capsule-shaped core or a hard head/tail.
  flowFieldRadius: 42,
  flowHighlightWidth: 3.6,
  flowAuraWidth: 8,
  flowAuraOpacity: 0.16,
};

/**
 * A soft, one-way field of luminance travels from source to target. The static
 * semantic gradient is the readable connection; a full path becomes visible
 * only where an animated radial mask creates a broad local brightness field.
 */
function FlowingBezierEdge({
  id,
  sourceX,
  sourceY,
  sourcePosition,
  targetX,
  targetY,
  targetPosition,
  markerStart,
  markerEnd,
  interactionWidth,
  style,
  data,
}: EdgeProps) {
  const [edgePath] = getBezierPath({
    sourceX,
    sourceY,
    sourcePosition,
    targetX,
    targetY,
    targetPosition,
  });
  const edgeId = id.replace(/[^a-zA-Z0-9_-]/g, "-");
  const baseGradientId = `canvas-edge-base-${edgeId}`;
  const flowFieldGradientId = `canvas-edge-flow-field-${edgeId}`;
  const flowFieldMaskId = `canvas-edge-flow-mask-${edgeId}`;
  const edgeData = data as
    | { isEndpointSelected?: boolean; sourceTone?: CanvasEdgeTone; targetTone?: CanvasEdgeTone }
    | undefined;
  const isEndpointSelected = edgeData?.isEndpointSelected === true;
  const sourceTone = edgeData?.sourceTone ?? CANVAS_NODE_EDGE_TONES.text;
  const targetTone = edgeData?.targetTone ?? CANVAS_NODE_EDGE_TONES.text;
  const sourceColor = isEndpointSelected ? sourceTone.selected : sourceTone.muted;
  const targetColor = isEndpointSelected ? targetTone.selected : targetTone.muted;
  const baseOpacity = isEndpointSelected
    ? CANVAS_EDGE_FLOW_CONFIG.selectedOpacity
    : CANVAS_EDGE_FLOW_CONFIG.mutedOpacity;
  const flowOpacity = isEndpointSelected
    ? CANVAS_EDGE_FLOW_CONFIG.selectedFlowOpacity
    : CANVAS_EDGE_FLOW_CONFIG.mutedFlowOpacity;
  const flowFieldBounds = {
    x: Math.min(sourceX, targetX) - 40,
    y: Math.min(sourceY, targetY) - 40,
    width: Math.abs(sourceX - targetX) + 80,
    height: Math.abs(sourceY - targetY) + 80,
  };

  return (
    <>
      <defs>
        <linearGradient
          id={baseGradientId}
          gradientUnits="userSpaceOnUse"
          x1={sourceX}
          y1={sourceY}
          x2={targetX}
          y2={targetY}
        >
          <stop offset="0%" stopColor={sourceColor} stopOpacity={baseOpacity} />
          <stop offset="100%" stopColor={targetColor} stopOpacity={baseOpacity} />
        </linearGradient>
        <radialGradient id={flowFieldGradientId} cx="50%" cy="50%" r="50%">
          <stop offset="0%" stopColor="#ffffff" stopOpacity="1" />
          <stop offset="22%" stopColor="#ffffff" stopOpacity="0.8" />
          <stop offset="58%" stopColor="#ffffff" stopOpacity="0.28" />
          <stop offset="82%" stopColor="#ffffff" stopOpacity="0.04" />
          <stop offset="100%" stopColor="#ffffff" stopOpacity="0" />
        </radialGradient>
        <mask
          id={flowFieldMaskId}
          maskUnits="userSpaceOnUse"
          maskContentUnits="userSpaceOnUse"
          x={flowFieldBounds.x}
          y={flowFieldBounds.y}
          width={flowFieldBounds.width}
          height={flowFieldBounds.height}
        >
          <rect
            x={flowFieldBounds.x}
            y={flowFieldBounds.y}
            width={flowFieldBounds.width}
            height={flowFieldBounds.height}
            fill="#000000"
          />
          <circle
            cx="0"
            cy="0"
            fill={`url(#${flowFieldGradientId})`}
            r={CANVAS_EDGE_FLOW_CONFIG.flowFieldRadius}
          >
            <animateMotion
              path={edgePath}
              dur={`${CANVAS_EDGE_FLOW_CONFIG.durationSeconds}s`}
              repeatCount="indefinite"
            />
          </circle>
        </mask>
      </defs>
      <BaseEdge
        id={id}
        path={edgePath}
        markerStart={markerStart}
        markerEnd={markerEnd}
        interactionWidth={interactionWidth}
        style={{ ...style, stroke: `url(#${baseGradientId})` }}
      />
      <path
        aria-hidden="true"
        className="canvas-edge-flow canvas-edge-flow-aura"
        data-highlighted={isEndpointSelected ? "true" : "false"}
        d={edgePath}
        fill="none"
        mask={`url(#${flowFieldMaskId})`}
        pointerEvents="none"
        stroke="#ffffff"
        strokeLinecap="round"
        strokeWidth={CANVAS_EDGE_FLOW_CONFIG.flowAuraWidth}
        opacity={CANVAS_EDGE_FLOW_CONFIG.flowAuraOpacity}
        style={{ mixBlendMode: "screen" }}
      />
      <path
        aria-hidden="true"
        className="canvas-edge-flow canvas-edge-flow-highlight"
        data-highlighted={isEndpointSelected ? "true" : "false"}
        d={edgePath}
        fill="none"
        mask={`url(#${flowFieldMaskId})`}
        pointerEvents="none"
        stroke="#ffffff"
        strokeLinecap="round"
        strokeWidth={CANVAS_EDGE_FLOW_CONFIG.flowHighlightWidth}
        opacity={flowOpacity}
        style={{ mixBlendMode: "screen" }}
      />
    </>
  );
}

// Every visible canvas connection shares the directional light-path renderer.
// Keep the old smoothstep alias so historic local projects remain readable.
const edgeTypes = { default: FlowingBezierEdge, smoothstep: FlowingBezierEdge };

/**
 * Endpoint selection switches the whole type-gradient to its high-luminance
 * palette. The animated field only adds neutral luminance, so it preserves
 * that stable source-to-target semantic gradient while it travels.
 */
export function getCanvasEdges(
  edges: Edge[],
  selectedNodeIds: ReadonlySet<string>,
  nodes: readonly Node<CanvasNodeData>[] = [],
): Edge[] {
  const nodesById = new Map(nodes.map((node) => [node.id, node]));
  return edges.map(({ style: _legacyStyle, ...edge }) => {
    const isEndpointSelected =
      selectedNodeIds.has(edge.source) || selectedNodeIds.has(edge.target);
    const isHighlighted = edge.selected === true || isEndpointSelected;
    return {
      ...edge,
      data: {
        ...edge.data,
        isEndpointSelected: isHighlighted,
        sourceTone: getCanvasNodeEdgeToneForNode(nodesById.get(edge.source)),
        targetTone: getCanvasNodeEdgeToneForNode(nodesById.get(edge.target)),
      },
      style: {
        strokeWidth: CANVAS_EDGE_FLOW_CONFIG.strokeWidth,
      },
    };
  });
}

/** React Flow gesture options for the canvas. */
export const CANVAS_GESTURE_CONFIG = {
  zoomOnPinch: true,
  panOnScroll: true,
  panOnScrollSpeed: 1.2,
  zoomOnScroll: false,
  panOnDrag: [1, 2],
  // Primary-button drags move nodes. Shift enables selection, and canvas handlers implement multi-node click selection.
  selectNodesOnDrag: false,
  selectionOnDrag: false,
  selectionMode: SelectionMode.Partial,
  multiSelectionKeyCode: null,
  selectionKeyCode: "Shift",
  zoomOnDoubleClick: false,
  onlyRenderVisibleElements: true,
  fitView: true,
  connectionRadius: 30,
  autoPanOnNodeDrag: true,
  autoPanOnConnect: true,
  autoPanSpeed: 15,
  elevateNodesOnSelect: true,
  elevateEdgesOnSelect: false,
  defaultEdgeOptions: { zIndex: 0 },
  // The canvas keyboard handler owns deletion.
  deleteKeyCode: null,
};

/** Options for the canvas viewport controls. */
export const CANVAS_VIEW_CONTROL_CONFIG = {
  snapGrid: [20, 20] as [number, number],
  minZoom: 0.15,
  maxZoom: 2,
  resetDuration: 300,
};

function IconCheckmark() {
  return (
    <span className="project-check" aria-hidden="true">
      ✓
    </span>
  );
}

/** An invisible command node provides the pending connection endpoint while its creation menu is open. */
function CommandAnchorNode() {
  const id = useNodeId();
  const updateNodeInternals = useUpdateNodeInternals();

  useEffect(() => {
    if (!id) return;
    const frame = requestAnimationFrame(() => updateNodeInternals(id));
    return () => cancelAnimationFrame(frame);
  }, [id, updateNodeInternals]);

  return (
    <div className="canvas-lab-command-anchor" aria-hidden="true">
      <Handle
        type="target"
        position={Position.Left}
        className="canvas-lab-command-handle"
      />
      <Handle
        type="source"
        position={Position.Right}
        className="canvas-lab-command-handle"
      />
    </div>
  );
}

function eventClientPosition(event: MouseEvent | TouchEvent): XYPosition {
  const pointer = "changedTouches" in event ? event.changedTouches[0] : event;
  return { x: pointer.clientX, y: pointer.clientY };
}

export function getHandleCommandMenuAnchor(
  drop: XYPosition,
  flowSize: { width: number; height: number },
  menuSize = { width: 288, height: 390 },
): XYPosition {
  const gutter = 12;
  const { width, height } = menuSize;
  const rightSpace = flowSize.width - gutter;
  const bottomSpace = flowSize.height - gutter;
  const left =
    drop.x + width <= rightSpace
      ? drop.x
      : drop.x - width >= gutter
        ? drop.x - width
        : Math.max(gutter, Math.min(rightSpace - width, drop.x));
  const top =
    drop.y + height <= bottomSpace
      ? drop.y
      : drop.y - height >= gutter
        ? drop.y - height
        : Math.max(gutter, Math.min(bottomSpace - height, drop.y));
  return { x: left, y: top };
}

/** Source-equivalent `bZe`: command surfaces are positioned in viewport
 * coordinates and flip before they cross a 12px window gutter. */
export function getCanvasCommandMenuAnchor(
  anchor: XYPosition,
  viewport: { width: number; height: number },
  menuSize = { width: 288, height: 390 },
): XYPosition {
  const gutter = 12;
  const availableWidth = Math.max(0, viewport.width - gutter * 2);
  const availableHeight = Math.max(0, viewport.height - gutter * 2);
  const width = Math.min(menuSize.width, availableWidth);
  const height = Math.min(menuSize.height, availableHeight);
  const canOpenRight = anchor.x + width <= viewport.width - gutter;
  const canOpenLeft = anchor.x - width >= gutter;
  const rawLeft = canOpenRight ? anchor.x : canOpenLeft ? anchor.x - width : anchor.x;
  const canOpenDown = anchor.y + height <= viewport.height - gutter;
  const canOpenUp = anchor.y - height >= gutter;
  const rawTop = canOpenDown ? anchor.y : canOpenUp ? anchor.y - height : anchor.y;
  return {
    x: Math.min(Math.max(rawLeft, gutter), viewport.width - width - gutter),
    y: Math.min(Math.max(rawTop, gutter), viewport.height - height - gutter),
  };
}

/** Scale the command menu from the pointer or release point, including when the panel flips at the viewport gutter. */
export function getCommandMenuTransformOrigin(
  pointer: XYPosition,
  menuPosition: XYPosition,
  menuSize: { width: number; height: number },
): XYPosition {
  return {
    x: Math.min(Math.max(pointer.x - menuPosition.x, 0), menuSize.width),
    y: Math.min(Math.max(pointer.y - menuPosition.y, 0), menuSize.height),
  };
}

export function shouldOpenDoubleClickMenu(
  previousClickAt: number | null,
  clickAt: number,
) {
  return previousClickAt !== null && clickAt - previousClickAt < 250;
}

export function getCanvasPositionFromClient(
  client: XYPosition,
  bounds: Pick<DOMRect, "left" | "top">,
  viewport: Viewport,
): XYPosition {
  return {
    x: (client.x - bounds.left - viewport.x) / viewport.zoom,
    y: (client.y - bounds.top - viewport.y) / viewport.zoom,
  };
}

/** Clamp imported media to the visible canvas rectangle after converting the click to canvas coordinates. */
export const IMPORTED_MEDIA_NODE_SIZE = { width: 360, height: 264 };

export function getVisibleCanvasNodePosition(
  requested: XYPosition | undefined,
  viewport: Viewport,
  viewportSize: { width: number; height: number },
  nodeSize = IMPORTED_MEDIA_NODE_SIZE,
): XYPosition {
  const zoom = Math.max(viewport.zoom, 0.01);
  const left = -viewport.x / zoom;
  const top = -viewport.y / zoom;
  const width = viewportSize.width / zoom;
  const height = viewportSize.height / zoom;
  const gutter = 24 / zoom;
  // Image nodes label themselves just above their DOM box.
  const labelClearance = 24 / zoom;
  const center = {
    x: left + (width - nodeSize.width) / 2,
    y: top + (height - nodeSize.height) / 2,
  };
  const minX = left + gutter;
  const minY = top + gutter + labelClearance;
  const maxX = left + width - gutter - nodeSize.width;
  const maxY = top + height - gutter - nodeSize.height;
  const clamp = (value: number, minimum: number, maximum: number) =>
    maximum < minimum ? (minimum + maximum) / 2 : Math.min(Math.max(value, minimum), maximum);
  return {
    x: clamp(requested?.x ?? center.x, minX, maxX),
    y: clamp(requested?.y ?? center.y, minY, maxY),
  };
}

/**
 * Once a task is in the local/provider execution lifecycle, its node loading
 * state is the single source of progress feedback. Keeping the composer open
 * at that point competes with the status animation and makes the canvas look
 * as if the node were still awaiting input.
 */
export function shouldShowNodeComposer(node: Node<CanvasNodeData>): boolean {
  const executionStatus = node.data.metadata?.executionStatus;
  return executionStatus !== "queued"
    && executionStatus !== "uploading"
    && executionStatus !== "running";
}

export function isDeletionKey(event: Pick<KeyboardEvent, "key" | "code">) {
  return (
    event.key === "Backspace" ||
    event.key === "Delete" ||
    event.code === "Backspace" ||
    event.code === "Delete"
  );
}

export function getShiftSelection(
  selectedIds: ReadonlySet<string>,
  nodeId: string,
) {
  const next = new Set(selectedIds);
  if (next.has(nodeId)) next.delete(nodeId);
  else next.add(nodeId);
  return next;
}

export function getDeleteChanges(
  nodes: Node<CanvasNodeData>[],
  edges: Edge[],
) {
  const selectedIds = new Set(
    nodes.filter((node) => node.selected).map((node) => node.id),
  );
  const edgeIds = edges
    .filter(
      (edge) =>
        edge.selected ||
        selectedIds.has(edge.source) ||
        selectedIds.has(edge.target),
    )
    .map((edge) => edge.id);
  return {
    nodeChanges: [...selectedIds].map((id) => ({ type: "remove" as const, id })),
    edgeChanges: edgeIds.map((id) => ({ type: "remove" as const, id })),
  };
}

export function CanvasWorkspace(input: {
  projectId: string;
  projectName: string;
  projectStatus: string;
  projects?: LocalProjectSummary[];
  onOpenProject?: (id: string) => void | Promise<void>;
  onNewProject?: () => void | Promise<void>;
  viewport: Viewport;
  onViewport: (viewport: Viewport) => void;
  nodes: Node<CanvasNodeData>[];
  edges: Edge[];
  selectedId: string | null;
  onNodesChange: OnNodesChange<Node<CanvasNodeData>>;
  onEdgesChange: OnEdgesChange;
  onConnect: OnConnect;
  onSelect: (id: string | null) => void;
  onCreateOrdinaryNode: (
    kind: CanvasCommandKind,
    position?: XYPosition,
    label?: string,
  ) => string | null;
  onCreateLinkedNodeAt: (request: HandleCommandRequest) => string | null;
  onUpload: (request?: { position?: XYPosition; nodeId?: string }) => void;
  onOpenImageEditor?: (nodeId: string, action: ImageEditAction) => void;
  onLocalMediaOperation?: (nodeId: string, action: "crop" | "resize" | "split" | "video-frame") => void;
  onSaveMediaToLibrary?: (nodeId: string) => void;
  onOpenMediaLibrary?: () => void;
  onBack: () => void;
  onSettings: () => void;
  onRename: () => void;
  onAddTextNode: (position: XYPosition) => void;
  onCreateTextGeneration: (sourceId: string) => boolean;
  onCreateImageGeneration: (sourceId: string) => boolean;
  onReviewTask: (taskId: string) => boolean;
  onUpdateNodeData: (id: string, patch: Partial<CanvasNodeData>) => void;
  connections: ProviderConnection[];
  onUndo: () => void;
  onRedo: () => void;
  canUndo: boolean;
  canRedo: boolean;
  queueCount: number;
  onOpenQueue: () => void;
  onRecognizeFocus?: (request: { sourceNodeId: string; targetNodeId: string; position: XYPosition }) => Promise<FocusCandidate[]>;
  onCommitFocusDependencies?: (sourceNodeId: string, marks: FocusMark[]) => void;
  onFocusNotice?: (message: string) => void;
}) {
  const props = input;
  const { zoomOnDoubleClick: zoomOnDoubleClick, ...canvasConfig } =
    CANVAS_GESTURE_CONFIG;
  const onOpenProject =
    input.onOpenProject ??
    ((id: string) => {
      window.dispatchEvent(
        new CustomEvent("canvas:open-project", { detail: { id } }),
      );
    });
  const onNewProject =
    input.onNewProject ??
    (() => {
      window.dispatchEvent(new Event("canvas:new-project"));
    });
  const flowAreaRef = useRef<HTMLDivElement>(null);
  const [composerViewport, setComposerViewport] = useState(props.viewport);
  const [flowSize, setFlowSize] = useState({ width: 0, height: 0 });
  const [ordinaryMenuOpen, setOrdinaryMenuOpen] = useState(false);
  const [ordinaryMenuAnchor, setOrdinaryMenuAnchor] = useState<{
    client: XYPosition;
    position: XYPosition;
  } | null>(null);
  const [projectMenuOpen, setProjectMenuOpen] = useState(false);
  const [projectQuery, setProjectQuery] = useState("");
  const [menuProjects, setMenuProjects] = useState<LocalProjectSummary[]>([]);
  const [handleCommand, setHandleCommand] = useState<{
    id: string;
    sourceId: string;
    sourceNodeType: CanvasCommandNodeType;
    sourceHandleType: "source" | "target";
    sourceHandleId: string | null;
    position: XYPosition;
    anchor: XYPosition;
  } | null>(null);
  const [blankCanvasCommand, setBlankCanvasCommand] = useState<{
    id: string;
    position: XYPosition;
    anchor: XYPosition;
  } | null>(null);
  const lastPaneClickAt = useRef<number | null>(null);
  const [commandEdgeReady, setCommandEdgeReady] = useState(false);
  const [commandMenuSize, setCommandMenuSize] = useState({
    width: 288,
    height: 390,
  });
  const [edgesVisible, setEdgesVisible] = useState(true);
  const [snapToGrid, setSnapToGrid] = useState(false);
  const [miniMapOpen, setMiniMapOpen] = useState(false);
  const [nodeSearchOpen, setNodeSearchOpen] = useState(false);
  const [nodeSearchQuery, setNodeSearchQuery] = useState("");
  const [historyOpen, setHistoryOpen] = useState(false);
  const [historyQuery, setHistoryQuery] = useState("");
  const [historyType, setHistoryType] = useState<"all" | "image" | "video" | "audio" | "three-d">("all");
  const [commentMode, setCommentMode] = useState(false);
  const [comments, setComments] = useState<CanvasComment[]>([]);
  const [commentsProjectId, setCommentsProjectId] = useState<string | null>(null);
  const [canvasHelpOpen, setCanvasHelpOpen] = useState(false);
  const [focusSourceId, setFocusSourceId] = useState<string | null>(null);
  const [focusMarks, setFocusMarks] = useState<FocusMark[]>([]);
  const [mediaPreviewNodeId, setMediaPreviewNodeId] = useState<string | null>(null);
  const focusLastClickAt = useRef(0);

  const [pendingOrdinaryNodeId, setPendingOrdinaryNodeId] = useState<
    string | null
  >(null);
  const requestMediaUpload = (position?: XYPosition) => {
    props.onUpload({ position: getVisibleCanvasNodePosition(position, composerViewport, flowSize) });
  };
  const shiftSelectionSnapshot = useRef<{
    nodeId: string;
    selectedIds: Set<string>;
  } | null>(null);
  const leaveFocusEdit = useCallback(() => {
    if (focusSourceId) props.onCommitFocusDependencies?.(focusSourceId, focusMarks);
    setFocusSourceId(null);
    setFocusMarks((current) => current.filter((mark) => mark.isLoading));
  }, [focusMarks, focusSourceId, props]);
  const toggleFocusEdit = useCallback((nodeId: string) => {
    if (focusSourceId === nodeId) {
      leaveFocusEdit();
      return;
    }
    setFocusMarks([]);
    setFocusSourceId(nodeId);
  }, [focusSourceId, leaveFocusEdit]);
  const updateFocusPrompt = useCallback((mark: FocusMark, operation: "append" | "replace" | "remove") => {
    if (!focusSourceId) return;
    const source = props.nodes.find((node) => node.id === focusSourceId);
    if (!source) return;
    const body = operation === "append"
      ? appendFocusToken(source.data.body ?? "", mark)
      : operation === "replace"
        ? replaceFocusToken(source.data.body ?? "", mark)
        : removeFocusToken(source.data.body ?? "", mark.id);
    props.onUpdateNodeData(focusSourceId, { body });
  }, [focusSourceId, props]);
  const onFocusTargetClick = useCallback((targetNodeId: string, position: XYPosition) => {
    if (!focusSourceId) return;
    const target = props.nodes.find((node) => node.id === targetNodeId);
    if (!target || !isFocusTargetNode(target, focusSourceId)) return;
    if (Date.now() - focusLastClickAt.current < 1000) {
      props.onFocusNotice?.("点击太快，请稍后再试。");
      return;
    }
    focusLastClickAt.current = Date.now();
    if (!props.onRecognizeFocus) {
      props.onFocusNotice?.("焦点编辑需要已配置并验证的智能选区服务；请改用局部重绘蒙版。");
      return;
    }
    const pending: FocusMark = {
      id: crypto.randomUUID(), targetNodeId, labelName: "识别中…", box2d: [position.y, position.x, position.y, position.x],
      candidates: [], selectedIndex: 0, clickPosition: position, isLoading: true,
    };
    setFocusMarks((current) => [...current, pending]);
    updateFocusPrompt(pending, "append");
    void props.onRecognizeFocus({ sourceNodeId: focusSourceId, targetNodeId, position }).then((candidates) => {
      if (!candidates.length) throw new Error("未检测到此位置的对象。");
      const resolved: FocusMark = { ...pending, ...candidates[0], candidates, selectedIndex: 0, isLoading: false };
      setFocusMarks((current) => current.map((mark) => mark.id === pending.id ? resolved : mark));
      updateFocusPrompt(resolved, "replace");
    }).catch((reason: unknown) => {
      setFocusMarks((current) => current.filter((mark) => mark.id !== pending.id));
      updateFocusPrompt(pending, "remove");
      props.onFocusNotice?.(reason instanceof Error ? reason.message : "识别对象失败。");
    });
  }, [focusSourceId, props, updateFocusPrompt]);
  const removeFocusMark = useCallback((markId: string) => {
    const mark = focusMarks.find((item) => item.id === markId);
    if (!mark) return;
    setFocusMarks((current) => current.filter((item) => item.id !== markId));
    updateFocusPrompt(mark, "remove");
  }, [focusMarks, updateFocusPrompt]);
  const chooseFocusCandidate = useCallback((markId: string, candidateIndex: number) => {
    const mark = focusMarks.find((item) => item.id === markId);
    if (!mark) return;
    const next = selectFocusCandidate(mark, candidateIndex);
    setFocusMarks((current) => current.map((item) => item.id === markId ? next : item));
    updateFocusPrompt(next, "replace");
  }, [focusMarks, updateFocusPrompt]);
  useEffect(() => {
    if (!focusSourceId) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") leaveFocusEdit();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [focusSourceId, leaveFocusEdit]);
  const focusEditContext = useMemo(() => focusSourceId ? {
    sourceNodeId: focusSourceId,
    marks: focusMarks,
    onTargetClick: onFocusTargetClick,
    onRemoveMark: removeFocusMark,
    onSelectCandidate: chooseFocusCandidate,
  } : null, [chooseFocusCandidate, focusMarks, focusSourceId, onFocusTargetClick, removeFocusMark]);
  const mediaActions = useMemo(() => ({
    selectedNodeId: props.selectedId,
    onMediaDimensions: (nodeId: string, width: number, height: number) => {
      const node = props.nodes.find((candidate) => candidate.id === nodeId)
      if (!node) return
      if (node.data.metadata?.mediaWidth === width && node.data.metadata?.mediaHeight === height) return
      props.onUpdateNodeData(nodeId, {
        metadata: { ...node.data.metadata, mediaWidth: width, mediaHeight: height },
      })
    },
    canUploadEmptyNode: (nodeId: string) => !props.edges.some((edge) => edge.target === nodeId),
    onUploadToNode: (nodeId: string) => props.onUpload({ nodeId }),
    onDownload: (nodeId: string) => {
      const node = props.nodes.find((candidate) => candidate.id === nodeId);
      if (!node?.data.image) return;
      const link = document.createElement("a");
      link.href = node.data.image;
      link.download = node.data.title || (node.type === "video" ? "video" : "image");
      link.rel = "noopener";
      document.body.append(link);
      link.click();
      link.remove();
    },
    onFullscreen: (nodeId: string) => setMediaPreviewNodeId(nodeId),
    onLocalMediaOperation: (nodeId: string, action: "crop" | "resize" | "split" | "video-frame") => {
      if (!props.onLocalMediaOperation) {
        props.onFocusNotice?.('本地媒体工具不可用。');
        return;
      }
      props.onLocalMediaOperation(nodeId, action);
    },
    onSaveToMediaLibrary: (nodeId: string) => {
      if (!props.onSaveMediaToLibrary) {
        props.onFocusNotice?.('当前画布未连接项目素材库。');
        return;
      }
      props.onSaveMediaToLibrary(nodeId);
    },
    onOpenImageEditor: (nodeId: string, action: ImageEditAction) => {
      if (!props.onOpenImageEditor) {
        const label = action === 'redraw' ? '重绘' : action === 'erase' ? '擦除' : action === 'multi-angle' ? '多角度' : action === 'relight' ? '重打光' : action === 'enhance' ? '图像增强' : action === 'outpaint' ? '扩图' : '抠图'
        props.onFocusNotice?.(`${label}需要已保存的图片素材。`);
        return;
      }
      props.onOpenImageEditor(nodeId, action);
    },
    onToggleFocusEdit: (nodeId: string) => {
      const node = props.nodes.find((candidate) => candidate.id === nodeId);
      if (node?.type !== "image") {
        props.onFocusNotice?.("焦点编辑只能从图片节点开始。 ");
        return;
      }
      toggleFocusEdit(nodeId);
    },
    onUnavailable: (label: string) => props.onFocusNotice?.(label),
  }), [props, toggleFocusEdit]);
  const mediaPreviewNode = mediaPreviewNodeId
    ? props.nodes.find((node) => node.id === mediaPreviewNodeId && node.data.image) ?? null
    : null;

  useEffect(() => {
    const element = flowAreaRef.current;
    if (!element) return;
    const measure = () =>
      setFlowSize({ width: element.clientWidth, height: element.clientHeight });
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  // Persist comments locally using the project ID.
  useEffect(() => {
    let savedComments: CanvasComment[] = [];
    try {
      const raw = localStorage.getItem(`canvas-comments:${props.projectId}`);
      const candidate: unknown = raw ? JSON.parse(raw) : [];
      if (Array.isArray(candidate)) {
        savedComments = candidate.flatMap((item) => {
          if (!item || typeof item !== "object") return [];
          const value = item as Partial<CanvasComment>;
          if (
            typeof value.id !== "string" ||
            typeof value.text !== "string" ||
            typeof value.position?.x !== "number" ||
            typeof value.position?.y !== "number"
          )
            return [];
          return [{ id: value.id, text: value.text, position: value.position }];
        });
      }
    } catch {
      savedComments = [];
    }
    setComments(savedComments);
    setCommentsProjectId(props.projectId);
    setCommentMode(false);
    setNodeSearchOpen(false);
    setHistoryOpen(false);
  }, [props.projectId]);

  useEffect(() => {
    if (commentsProjectId !== props.projectId) return;
    try {
      localStorage.setItem(
        `canvas-comments:${props.projectId}`,
        JSON.stringify(comments),
      );
    } catch {
      // Local storage is an optional enhancement; the active canvas remains usable.
    }
  }, [comments, commentsProjectId, props.projectId]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target;
      if (
        target instanceof HTMLInputElement ||
        target instanceof HTMLTextAreaElement ||
        target instanceof HTMLSelectElement ||
        (target instanceof HTMLElement && target.isContentEditable)
      )
        return;
      if (!event.metaKey && !event.ctrlKey) return;
      if (event.key.toLowerCase() === "z") {
        event.preventDefault();
        if (event.shiftKey) props.onRedo();
        else props.onUndo();
        return;
      }
      if (event.ctrlKey && event.key.toLowerCase() === "y") {
        event.preventDefault();
        props.onRedo();
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [props.onRedo, props.onUndo]);

  useEffect(() => {
    if (!pendingOrdinaryNodeId) return;
    const pendingNode = props.nodes.find(
      (node) => node.id === pendingOrdinaryNodeId,
    );
    if (
      !pendingNode?.selected ||
      !props.nodes.every(
        (node) => node.id === pendingOrdinaryNodeId || !node.selected,
      )
    )
      return;
    setOrdinaryMenuOpen(false);
    setOrdinaryMenuAnchor(null);
    setPendingOrdinaryNodeId(null);
  }, [pendingOrdinaryNodeId, props.nodes]);

  useEffect(() => {
    if (!projectMenuOpen || props.projects) return;
    void listLocalProjects()
      .then(setMenuProjects)
      .catch(() => setMenuProjects([]));
  }, [projectMenuOpen, props.projects]);

  useEffect(() => {
    const uploadReference = () => requestMediaUpload();
    window.addEventListener("canvas:upload-reference", uploadReference);
    return () =>
      window.removeEventListener("canvas:upload-reference", uploadReference);
  }, [composerViewport, flowSize, props.onUpload]);

  // Allow React Flow to measure the invisible command handles before connecting the temporary edge.
  useEffect(() => {
    if (!handleCommand) {
      setCommandEdgeReady(false);
      return;
    }
    setCommandEdgeReady(false);
    let secondFrame: number | undefined;
    const firstFrame = requestAnimationFrame(() => {
      secondFrame = requestAnimationFrame(() => setCommandEdgeReady(true));
    });
    return () => {
      cancelAnimationFrame(firstFrame);
      if (secondFrame !== undefined) cancelAnimationFrame(secondFrame);
    };
  }, [handleCommand]);

  const onConnectEnd: OnConnectEnd = (event, connectionState) => {
    // A menu is needed only for a released connection without a valid target. Node links are already committed by onConnect.
    if (
      connectionState.isValid ||
      !connectionState.fromNode ||
      !connectionState.fromHandle
    )
      return;
    const sourceId = connectionState.fromNode.id;
    const sourceHandleType = connectionState.fromHandle.type;
    if (
      !sourceId ||
      (sourceHandleType !== "source" && sourceHandleType !== "target")
    )
      return;
    const bounds = flowAreaRef.current?.getBoundingClientRect();
    if (!bounds) return;
    const client = eventClientPosition(event);
    const anchor = { x: client.x - bounds.left, y: client.y - bounds.top };
    const position = {
      x: (anchor.x - composerViewport.x) / composerViewport.zoom,
      y: (anchor.y - composerViewport.y) / composerViewport.zoom,
    };
    const sourceNode = props.nodes.find((node) => node.id === sourceId);
    if (!sourceNode) return;
    props.onSelect(null);
    setBlankCanvasCommand(null);
    setCommandEdgeReady(false);
    setHandleCommand({
      id: `command-${crypto.randomUUID()}`,
      sourceId,
      sourceNodeType: getCommandNodeType(sourceNode),
      sourceHandleType,
      sourceHandleId: connectionState.fromHandle.id ?? null,
      position,
      anchor,
    });
  };

  const createFromHandleCommand = (choice: HandleCommandOption) => {
    if (!handleCommand) return;
    const request: HandleCommandRequest = {
      sourceId: handleCommand.sourceId,
      sourceHandleType: handleCommand.sourceHandleType,
      sourceHandleId: handleCommand.sourceHandleId,
      kind: choice.kind,
      label: choice.label,
      position: handleCommand.position,
    };
    setHandleCommand(null);
    const id = props.onCreateLinkedNodeAt(request);
    if (id) setPendingOrdinaryNodeId(id);
  };

  const openBlankCanvasCommand = (event: { clientX: number; clientY: number }) => {
    const clickAt = Date.now();
    if (!shouldOpenDoubleClickMenu(lastPaneClickAt.current, clickAt)) {
      lastPaneClickAt.current = clickAt;
      return;
    }
    lastPaneClickAt.current = null;
    const bounds = flowAreaRef.current?.getBoundingClientRect();
    if (!bounds) return;
    const anchor = { x: event.clientX, y: event.clientY };
    const position = getCanvasPositionFromClient(anchor, bounds, composerViewport);
    // A blank-canvas command node is temporary and has no pending edge.
    props.onSelect(null);
    setHandleCommand(null);
    setOrdinaryMenuOpen(false);
    setOrdinaryMenuAnchor(null);
    setBlankCanvasCommand({
      id: `command-${crypto.randomUUID()}`,
      position,
      anchor,
    });
  };

  const createFromBlankCanvasCommand = (choice: HandleCommandOption) => {
    if (!blankCanvasCommand) return;
    const { position } = blankCanvasCommand;
    setBlankCanvasCommand(null);
    const id = props.onCreateOrdinaryNode(choice.kind, position, choice.label);
    if (id) setPendingOrdinaryNodeId(id);
  };

  const openOrdinaryNodeMenuAt = (event: { clientX: number; clientY: number }) => {
    const bounds = flowAreaRef.current?.getBoundingClientRect();
    if (!bounds) return;
    const client = { x: event.clientX, y: event.clientY };
    setOrdinaryMenuAnchor({
      client,
      position: getCanvasPositionFromClient(client, bounds, composerViewport),
    });
    setOrdinaryMenuOpen(true);
  };

  const nodes = props.nodes;
  const selectedNode =
    props.nodes.find((node) => node.id === props.selectedId) ?? null;
  // Every TypeNode owns the same anchored editor surface. Its node profile
  // determines the fields inside the editor; the render type must not decide
  // whether the editor is available.
  const composerAnchor = selectedNode
    ? getComposerAnchor(selectedNode, composerViewport)
    : null;
  const commandMenuAnchor = handleCommand
    ? getHandleCommandMenuAnchor(handleCommand.anchor, flowSize, commandMenuSize)
    : null;
  const blankCommandMenuAnchor = blankCanvasCommand
    ? getCanvasCommandMenuAnchor(
        blankCanvasCommand.anchor,
        {
          width: typeof window === "undefined" ? 0 : window.innerWidth,
          height: typeof window === "undefined" ? 0 : window.innerHeight,
        },
        commandMenuSize,
      )
    : null;
  const commandNode: Node<CanvasNodeData> | null = useMemo(
    () =>
      handleCommand || blankCanvasCommand
        ? {
            id: handleCommand?.id ?? blankCanvasCommand!.id,
            type: "command",
            position: handleCommand?.position ?? blankCanvasCommand!.position,
            // Carry the one-pixel size on the controlled node so React Flow can resolve its invisible handles.
            width: 1,
            height: 1,
            draggable: false,
            selectable: false,
            zIndex: 1000,
            data: { title: "command" },
          }
        : null,
    [blankCanvasCommand, handleCommand],
  );
  const commandEdge: Edge | null = handleCommand && commandEdgeReady
    ? handleCommand.sourceHandleType === "source"
      ? {
          id: `command-edge-${handleCommand.id}`,
          source: handleCommand.sourceId,
          target: handleCommand.id,
          type: "default",
          selectable: false,
          deletable: false,
        }
      : {
          id: `command-edge-${handleCommand.id}`,
          source: handleCommand.id,
          target: handleCommand.sourceId,
          type: "default",
          selectable: false,
          deletable: false,
        }
    : null;
  const selectedNodeIds = new Set(
    props.nodes
      .filter((node) => node.selected || node.id === props.selectedId)
      .map((node) => node.id),
  );
  const renderedNodes = commandNode ? [...nodes, commandNode] : nodes;
  const canvasEdges = getCanvasEdges(
    props.edges,
    selectedNodeIds,
    renderedNodes,
  );
  const renderedCommandEdge = commandEdge
    ? getCanvasEdges([commandEdge], selectedNodeIds, renderedNodes)[0]
    : null;
  const renderedEdges = !edgesVisible
    ? []
    : renderedCommandEdge
      ? [
          ...canvasEdges,
          renderedCommandEdge,
        ]
      : canvasEdges;

  const matchingProjects = (props.projects ?? menuProjects).filter((project) =>
    project.name
      .toLocaleLowerCase()
      .includes(projectQuery.trim().toLocaleLowerCase()),
  );
  const nodeMatchesQuery = (node: Node<CanvasNodeData>, query: string) =>
    `${node.data.title ?? ""} ${node.data.body ?? ""}`
      .toLocaleLowerCase()
      .includes(query.trim().toLocaleLowerCase());
  const matchingNodes = props.nodes.filter((node) =>
    nodeMatchesQuery(node, nodeSearchQuery),
  );
  const historyNodes = props.nodes.filter((node) => {
    const kind = getNodeComposerProfile(node).kind;
    return (
      nodeMatchesQuery(node, historyQuery) &&
      (historyType === "all" || kind === historyType)
    );
  });
  const focusCanvasNode = (id: string) => {
    props.onSelect(id);
    window.dispatchEvent(new CustomEvent("canvas:focus-node", { detail: { id } }));
    setNodeSearchOpen(false);
    setHistoryOpen(false);
  };

  return (
    <section className="workspace">
      <header className="topbar">
        <div className="project-title canvas-control">
          <button
            className="back-button brand-trigger"
            title="返回项目库"
            onClick={props.onBack}
          >
            <IconLayoutGrid size={17} />
          </button>
          <span className="control-divider" />
          <button
            className="project-name-button title-label-trigger"
            onClick={props.onRename}
            title="重命名项目"
          >
            <strong>{props.projectName}</strong>
          </button>
          <button
            className={`title-menu-trigger ${projectMenuOpen ? "is-active" : ""}`}
            title="项目菜单"
            onClick={() => setProjectMenuOpen((open) => !open)}
          >
            <IconChevronDown size={16} />
          </button>
          <button
            className="title-menu-trigger"
            title="打开项目素材库"
            aria-label="打开项目素材库"
            onClick={props.onOpenMediaLibrary}
          >
            <IconPhoto size={16} />
          </button>
          {projectMenuOpen && (
            <div className="project-menu" role="dialog" aria-label="项目切换">
              <div className="project-toolbar">
                <label className="project-search">
                  <IconSearch size={15} />
                  <input
                    autoFocus
                    type="search"
                    value={projectQuery}
                    onChange={(event) => setProjectQuery(event.target.value)}
                    placeholder="搜索项目"
                  />
                </label>
              </div>
              <div className="project-list">
                {matchingProjects.length === 0 ? (
                  <span className="project-empty">没有匹配的项目</span>
                ) : (
                  matchingProjects.map((project) => (
                    <button
                      className={`project-row ${project.id === props.projectId ? "is-selected" : ""}`}
                      key={project.id}
                      onClick={() => {
                        setProjectMenuOpen(false);
                        void onOpenProject(project.id);
                      }}
                    >
                      <span className="project-thumbnail">
                        <IconPhoto size={15} />
                      </span>
                      <span className="project-copy">{project.name}</span>
                      {project.id === props.projectId && <IconCheckmark />}
                    </button>
                  ))
                )}
              </div>
              <footer className="project-menu-footer">
                <button
                  className="project-create"
                  onClick={() => {
                    setProjectMenuOpen(false);
                    void onNewProject();
                  }}
                >
                  <IconPlus size={16} />
                  新建项目
                </button>
              </footer>
            </div>
          )}
        </div>
        <div className="top-actions">
          <button
            className="quiet-button"
            title="撤销（⌘/Ctrl+Z）"
            onClick={props.onUndo}
            disabled={!props.canUndo}
          >
            <IconArrowBackUp size={17} />
          </button>
          <button
            className="quiet-button"
            title="重做（⌘/Ctrl+Shift+Z）"
            onClick={props.onRedo}
            disabled={!props.canRedo}
          >
            <IconArrowForwardUp size={17} />
          </button>
          <button
            className="quiet-button"
            title="任务队列"
            onClick={props.onOpenQueue}
          >
            <IconAdjustments size={17} />
            <span className="count">{props.queueCount}</span>
          </button>
          <button className="quiet-button" title="导出">
            <IconDownload size={17} />
          </button>
          <button
            className="quiet-button"
            title="设置"
            onClick={props.onSettings}
          >
            <IconSettings size={17} />
          </button>
        </div>
      </header>
      <div className="workspace-body">
        <aside className="canvas-tools" aria-label="画布工具">
          <button
            className="tool active"
            title="新建节点"
            onClick={() => {
              setHandleCommand(null);
              setBlankCanvasCommand(null);
              setNodeSearchOpen(false);
              setHistoryOpen(false);
              setCommentMode(false);
              setOrdinaryMenuAnchor(null);
              setOrdinaryMenuOpen((open) => !open);
            }}
          >
            <IconPlus size={18} />
          </button>
          <button
            className="tool"
            title="节点搜索"
            aria-pressed={nodeSearchOpen}
            onClick={() => {
              setOrdinaryMenuOpen(false);
              setHistoryOpen(false);
              setCommentMode(false);
              setNodeSearchOpen((open) => !open);
            }}
          >
            <IconSearch size={18} />
          </button>
          <button
            className="tool tool-with-notice"
            title="上传素材"
            onClick={() => requestMediaUpload()}
          >
            <IconFolder size={18} />
            <span className="tool-notice-dot" aria-hidden="true" />
          </button>
          <button className="tool" title="工作流" onClick={props.onOpenQueue}>
            <IconLayoutList size={18} />
          </button>
          <button
            className={`tool ${commentMode ? "is-active" : ""}`}
            title={commentMode ? "取消评论" : "添加评论"}
            aria-pressed={commentMode}
            onClick={() => {
              setOrdinaryMenuOpen(false);
              setNodeSearchOpen(false);
              setHistoryOpen(false);
              setCommentMode((active) => !active);
            }}
          >
            <IconMessageCircle size={18} />
          </button>
          <button
            className={`tool ${historyOpen ? "is-active" : ""}`}
            title="历史"
            aria-pressed={historyOpen}
            onClick={() => {
              setOrdinaryMenuOpen(false);
              setNodeSearchOpen(false);
              setCommentMode(false);
              setHistoryOpen((open) => !open);
            }}
          >
            <IconHistory size={18} />
          </button>
          <span className="tool-separator" />
          <button
            className="tool tool-avatar"
            title="设置"
            onClick={props.onSettings}
          >
            L
          </button>
          {ordinaryMenuOpen && (
            <div
              className="node-menu"
              style={ordinaryMenuAnchor ? {
                position: "fixed",
                zIndex: 40,
                left: ordinaryMenuAnchor.client.x + 10,
                top: ordinaryMenuAnchor.client.y + 10,
              } : undefined}
              role="menu"
              aria-label="新建节点"
            >
              <span className="node-menu-title">新建节点</span>
              <button
                type="button"
                className="node-menu-item"
                onClick={() => {
                  setOrdinaryMenuOpen(false);
                  setOrdinaryMenuAnchor(null);
                  const id = props.onCreateOrdinaryNode("text", ordinaryMenuAnchor?.position);
                  if (id) setPendingOrdinaryNodeId(id);
                }}
              >
                <span className="node-menu-icon"><IconTextCaption size={18} /></span>
                <span>
                  <strong>文本</strong>
                  <small>记录灵感和提示词</small>
                </span>
              </button>
              <button
                type="button"
                className="node-menu-item"
                onClick={() => {
                  setOrdinaryMenuOpen(false);
                  setOrdinaryMenuAnchor(null);
                  const id = props.onCreateOrdinaryNode("image", ordinaryMenuAnchor?.position);
                  if (id) setPendingOrdinaryNodeId(id);
                }}
              >
                <span className="node-menu-icon">
                  <IconPhoto size={18} />
                </span>
                <span>
                  <strong>图片</strong>
                  <small>从提示词或参考图生成</small>
                </span>
              </button>
              <button
                type="button"
                className="node-menu-item"
                onClick={() => {
                  setOrdinaryMenuOpen(false);
                  setOrdinaryMenuAnchor(null);
                  const id = props.onCreateOrdinaryNode("video", ordinaryMenuAnchor?.position);
                  if (id) setPendingOrdinaryNodeId(id);
                }}
              >
                <span className="node-menu-icon">
                  <IconVideo size={18} />
                </span>
                <span>
                  <strong>视频</strong>
                  <small>创建带运动的片段</small>
                </span>
              </button>
            </div>
          )}
        </aside>
        <div className="flow-area" ref={flowAreaRef}>
          <CanvasMediaActionProvider value={mediaActions}>
          <FocusEditCanvasProvider value={focusEditContext}>
          <ReactFlow
            className="dark"
            key={props.projectId}
            defaultViewport={props.viewport}
            nodes={renderedNodes}
            edges={renderedEdges}
            nodeTypes={nodeTypes}
            edgeTypes={edgeTypes}
            onNodesChange={props.onNodesChange}
            onEdgesChange={props.onEdgesChange}
            onConnect={props.onConnect}
            onConnectEnd={onConnectEnd}
            onInit={(instance) => setComposerViewport(instance.getViewport())}
            onMove={(_, viewport) => setComposerViewport(viewport)}
            onMoveEnd={(_, viewport) => {
              setComposerViewport(viewport);
              props.onViewport(viewport);
            }}
            onPointerDownCapture={(event) => {
              if (!event.shiftKey) {
                shiftSelectionSnapshot.current = null;
                return;
              }
              // Snapshot selection on pointer-down before React Flow changes it during the click.
              const nodeId =
                event.target instanceof Element
                  ? event.target.closest(".react-flow__node")?.getAttribute("data-id")
                  : null;
              if (!nodeId) {
                shiftSelectionSnapshot.current = null;
                return;
              }
              shiftSelectionSnapshot.current = {
                nodeId,
                selectedIds: new Set(
                  props.nodes
                    .filter((candidate) => candidate.selected)
                    .map((candidate) => candidate.id),
                ),
              };
            }}
            onNodeClick={(event, node) => {
              if (!event.shiftKey) {
                props.onSelect(node.id);
                return;
              }
              const snapshot =
                shiftSelectionSnapshot.current?.nodeId === node.id
                  ? shiftSelectionSnapshot.current.selectedIds
                  : new Set(
                      props.nodes
                        .filter((candidate) => candidate.selected)
                        .map((candidate) => candidate.id),
                    );
              shiftSelectionSnapshot.current = null;
              const next = getShiftSelection(snapshot, node.id);
              props.onNodesChange(
                props.nodes.map((candidate) => ({
                  type: "select" as const,
                  id: candidate.id,
                  selected: next.has(candidate.id),
                })),
              );
              props.onSelect(next.size === 1 ? [...next][0] : null);
              event.preventDefault();
              event.stopPropagation();
            }}
            onPaneClick={(event) => {
              props.onSelect(null);
              setHandleCommand(null);
              // Close the active command menu before applying the blank-canvas double-click timing.
              setBlankCanvasCommand(null);
              if (commentMode) {
                const bounds = flowAreaRef.current?.getBoundingClientRect();
                if (bounds) {
                  const position = getCanvasPositionFromClient(
                    { x: event.clientX, y: event.clientY },
                    bounds,
                    composerViewport,
                  );
                  setComments((current) => [
                    ...current,
                    { id: crypto.randomUUID(), position, text: "" },
                  ]);
                }
                setCommentMode(false);
                return;
              }
              openBlankCanvasCommand(event);
            }}
            onPaneContextMenu={(event) => {
              event.preventDefault();
              props.onSelect(null);
              setHandleCommand(null);
              setBlankCanvasCommand(null);
              openOrdinaryNodeMenuAt(event);
            }}
            zoomOnDoubleClick={zoomOnDoubleClick}
            snapToGrid={snapToGrid}
            snapGrid={CANVAS_VIEW_CONTROL_CONFIG.snapGrid}
            {...canvasConfig}
          >
            <CanvasPaneBindings
              canvasRootRef={flowAreaRef}
              onNodesChange={props.onNodesChange}
              onEdgesChange={props.onEdgesChange}
              onSelect={props.onSelect}
            />
            <Background color="#3a3a3a" gap={20} size={1} />
            {miniMapOpen && (
              <MiniMap
                className="canvas-lab-minimap"
                pannable
                zoomable
                nodeColor="#555"
                maskColor="rgb(0 0 0 / 0.58)"
              />
            )}
          </ReactFlow>
          </FocusEditCanvasProvider>
          </CanvasMediaActionProvider>
          {comments.map((comment) => (
            <div
              className="canvas-comment nodrag nowheel"
              key={comment.id}
              style={{
                left: comment.position.x * composerViewport.zoom + composerViewport.x,
                top: comment.position.y * composerViewport.zoom + composerViewport.y,
              }}
              onPointerDown={(event) => event.stopPropagation()}
            >
              <IconMessageCircle size={14} />
              <input
                aria-label="画布评论"
                autoFocus={
                  comment.text === "" &&
                  comments[comments.length - 1]?.id === comment.id
                }
                value={comment.text}
                placeholder="添加评论…"
                onChange={(event) => {
                  const text = event.target.value;
                  setComments((current) =>
                    current.map((item) =>
                      item.id === comment.id ? { ...item, text } : item,
                    ),
                  );
                }}
              />
              <button
                title="删除评论"
                onClick={() =>
                  setComments((current) =>
                    current.filter((item) => item.id !== comment.id),
                  )
                }
              >
                <IconX size={13} />
              </button>
            </div>
          ))}
          {nodeSearchOpen && (
            <aside className="canvas-floating-panel canvas-node-search" aria-label="节点搜索">
              <header>
                <strong>节点搜索</strong>
                <button title="关闭" onClick={() => setNodeSearchOpen(false)}><IconX size={16} /></button>
              </header>
              <label>
                <IconSearch size={15} />
                <input
                  autoFocus
                  type="search"
                  value={nodeSearchQuery}
                  onChange={(event) => setNodeSearchQuery(event.target.value)}
                  placeholder="搜索节点"
                />
              </label>
              <div className="canvas-panel-list">
                {matchingNodes.length === 0 ? <span>没有匹配的节点</span> : matchingNodes.map((node) => (
                  <button key={node.id} onClick={() => focusCanvasNode(node.id)}>
                    <span className={`canvas-history-kind kind-${getNodeComposerProfile(node).kind}`} />
                    <span><strong>{node.data.title || "未命名节点"}</strong><small>{getNodeComposerProfile(node).kind}</small></span>
                  </button>
                ))}
              </div>
            </aside>
          )}
          {historyOpen && (
            <aside className="canvas-floating-panel canvas-history-panel" aria-label="历史">
              <header>
                <strong>历史</strong>
                <button title="关闭" onClick={() => setHistoryOpen(false)}><IconX size={16} /></button>
              </header>
              <div className="canvas-history-tabs" role="tablist" aria-label="历史类型">
                {(["all", "image", "video", "audio", "three-d"] as const).map((type) => (
                  <button
                    key={type}
                    role="tab"
                    aria-selected={historyType === type}
                    className={historyType === type ? "is-active" : ""}
                    onClick={() => setHistoryType(type)}
                  >
                    {{ all: "全部", image: "图片", video: "视频", audio: "音频", "three-d": "3D" }[type]}
                  </button>
                ))}
              </div>
              <label>
                <IconSearch size={15} />
                <input
                  type="search"
                  value={historyQuery}
                  onChange={(event) => setHistoryQuery(event.target.value)}
                  placeholder="搜索历史"
                />
              </label>
              <div className="canvas-panel-list">
                {historyNodes.length === 0 ? <span>没有匹配的历史内容</span> : historyNodes.map((node) => (
                  <button key={node.id} onClick={() => focusCanvasNode(node.id)}>
                    <span className={`canvas-history-kind kind-${getNodeComposerProfile(node).kind}`} />
                    <span><strong>{node.data.title || "未命名节点"}</strong><small>{getNodeComposerProfile(node).kind}</small></span>
                  </button>
                ))}
              </div>
            </aside>
          )}
          {canvasHelpOpen && (
            <aside className="canvas-help-panel" role="dialog" aria-label="画布快捷键">
              <header><strong>快捷键</strong><button title="关闭" onClick={() => setCanvasHelpOpen(false)}><IconX size={16} /></button></header>
              <div className="canvas-shortcut-list">
                <section>
                  <h2>基础</h2>
                  <div className="canvas-shortcut-row"><span>删除选中节点或连线</span><span><kbd>Delete</kbd><kbd>Backspace</kbd></span></div>
                  <div className="canvas-shortcut-row"><span>撤销</span><span><kbd>⌘ / Ctrl</kbd><kbd>Z</kbd></span></div>
                  <div className="canvas-shortcut-row"><span>重做</span><span><kbd>⌘ / Ctrl</kbd><kbd>Shift</kbd><kbd>Z</kbd></span></div>
                  <div className="canvas-shortcut-row"><span>Windows 重做</span><span><kbd>Ctrl</kbd><kbd>Y</kbd></span></div>
                </section>
                <section>
                  <h2>选择</h2>
                  <div className="canvas-shortcut-row"><span>多选节点</span><span><kbd>Shift</kbd><kbd>单击节点</kbd></span></div>
                </section>
              </div>
            </aside>
          )}
          <div className="canvas-view-dock">
            <div className="canvas-view-controls" role="toolbar" aria-label="画布视图控制">
              <button
                title={miniMapOpen ? "关闭小地图" : "打开小地图"}
                aria-pressed={miniMapOpen}
                className={miniMapOpen ? "is-active" : ""}
                onClick={() => setMiniMapOpen((open) => !open)}
              ><IconMap size={20} /></button>
              <button
                title={edgesVisible ? "隐藏节点连线" : "显示节点连线"}
                aria-pressed={!edgesVisible}
                className={!edgesVisible ? "is-active" : ""}
                onClick={() => setEdgesVisible((visible) => !visible)}
              >{edgesVisible ? <IconEye size={20} /> : <IconEyeOff size={20} />}</button>
              <button
                title="网格吸附"
                aria-pressed={snapToGrid}
                className={snapToGrid ? "is-active" : ""}
                onClick={() => setSnapToGrid((active) => !active)}
              ><IconLayoutGrid size={20} /></button>
              <button
                title="重置"
                onClick={() => window.dispatchEvent(new Event("canvas:fit-view"))}
              ><IconSearch size={20} /></button>
              <label title="缩放">
                <span className="sr-only">画布缩放</span>
                <input
                  type="range"
                  min={CANVAS_VIEW_CONTROL_CONFIG.minZoom * 100}
                  max={CANVAS_VIEW_CONTROL_CONFIG.maxZoom * 100}
                  step="1"
                  value={Math.round(composerViewport.zoom * 100)}
                  onChange={(event) =>
                    window.dispatchEvent(
                      new CustomEvent("canvas:set-zoom", {
                        detail: { zoom: Number(event.currentTarget.value) / 100 },
                      }),
                    )
                  }
                />
              </label>
            </div>
            <button
              className={`canvas-help-button ${canvasHelpOpen ? "is-active" : ""}`}
              title="快捷键"
              aria-pressed={canvasHelpOpen}
              onClick={() => setCanvasHelpOpen((open) => !open)}
            ><IconHelpCircle size={23} /></button>
          </div>
        {handleCommand && commandMenuAnchor && (
            <HandleCommandMenu
              anchor={commandMenuAnchor}
              pointer={handleCommand.anchor}
              menuSize={commandMenuSize}
              sourceId={handleCommand.sourceId}
              sourceNodeType={handleCommand.sourceNodeType}
              sourceHandleType={handleCommand.sourceHandleType}
              onMeasure={setCommandMenuSize}
              onCreate={createFromHandleCommand}
            />
          )}
          {blankCanvasCommand && blankCommandMenuAnchor && (
            <BlankCanvasCommandMenu
              anchor={blankCommandMenuAnchor}
              pointer={blankCanvasCommand.anchor}
              menuSize={commandMenuSize}
              onMeasure={setCommandMenuSize}
              onCreate={createFromBlankCanvasCommand}
              onUpload={() => {
                const position = blankCanvasCommand.position;
                setBlankCanvasCommand(null);
                requestMediaUpload(position);
              }}
            />
          )}
          {selectedNode && composerAnchor && shouldShowNodeComposer(selectedNode) && (
            <NodeComposer
              node={selectedNode}
              nodes={props.nodes}
              edges={props.edges}
              anchor={composerAnchor}
              connections={props.connections}
              onUpdate={props.onUpdateNodeData}
              onCreateTextGeneration={props.onCreateTextGeneration}
              onCreateImageGeneration={props.onCreateImageGeneration}
              onReviewTask={props.onReviewTask}
              focusEditing={focusSourceId === selectedNode.id}
              canFocusEdit={selectedNode.type === "image" && composerCapability(selectedNode) === "text-to-image"}
              onToggleFocus={() => toggleFocusEdit(selectedNode.id)}
              onDismiss={() => props.onSelect(null)}
            />
          )}
          {mediaPreviewNode && <MediaPreviewDialog node={mediaPreviewNode} onClose={() => setMediaPreviewNodeId(null)} />}
        </div>
      </div>
    </section>
  );
}

function MediaPreviewDialog({ node, onClose }: { node: Node<CanvasNodeData>; onClose: () => void }) {
  useEffect(() => {
    const close = (event: KeyboardEvent) => { if (event.key === "Escape") onClose(); };
    window.addEventListener("keydown", close);
    return () => window.removeEventListener("keydown", close);
  }, [onClose]);
  const isVideo = node.type === "video" || String(node.data.metadata?.mediaType ?? "").startsWith("video/");
  return createPortal(
    <div className="media-preview-backdrop nodrag nowheel" role="dialog" aria-modal="true" aria-label={`${node.data.title} 全屏预览`} onMouseDown={onClose}>
      <section className="media-preview-dialog" onMouseDown={(event) => event.stopPropagation()}>
        <header><span>{node.data.title}</span><button type="button" onClick={onClose} aria-label="关闭全屏预览"><IconX size={20} /></button></header>
        {isVideo
          ? <video src={node.data.image} controls autoPlay className="media-preview-content" />
          : <img src={node.data.image} alt={`${node.data.title} 全屏预览`} className="media-preview-content" />}
      </section>
    </div>,
    document.body,
  );
}

function CanvasPaneBindings({
  canvasRootRef,
  onNodesChange,
  onEdgesChange,
  onSelect,
}: {
  canvasRootRef: { current: HTMLDivElement | null };
  onNodesChange: OnNodesChange<Node<CanvasNodeData>>;
  onEdgesChange: OnEdgesChange;
  onSelect: (id: string | null) => void;
}) {
  const { fitView, getNodes, getEdges, zoomTo } = useReactFlow<Node<CanvasNodeData>>();
  const keyboardScope = useRef(false);

  useEffect(() => {
    const fit = () => void fitView({
      padding: 0.36,
      duration: CANVAS_VIEW_CONTROL_CONFIG.resetDuration,
    });
    window.addEventListener("canvas:fit-view", fit);
    return () => window.removeEventListener("canvas:fit-view", fit);
  }, [fitView]);

  useEffect(() => {
    const focusNode = (event: Event) => {
      const id = (event as CustomEvent<{ id?: string }>).detail?.id;
      if (!id || !getNodes().some((node) => node.id === id)) return;
      void fitView({ nodes: [{ id }], padding: 0.8, duration: 260 });
    };
    const setZoom = (event: Event) => {
      const zoom = (event as CustomEvent<{ zoom?: number }>).detail?.zoom;
      if (
        typeof zoom !== "number" ||
        !Number.isFinite(zoom) ||
        zoom < CANVAS_VIEW_CONTROL_CONFIG.minZoom ||
        zoom > CANVAS_VIEW_CONTROL_CONFIG.maxZoom
      )
        return;
      void zoomTo(zoom, { duration: 0 });
    };
    window.addEventListener("canvas:focus-node", focusNode);
    window.addEventListener("canvas:set-zoom", setZoom);
    return () => {
      window.removeEventListener("canvas:focus-node", focusNode);
      window.removeEventListener("canvas:set-zoom", setZoom);
    };
  }, [fitView, getNodes, zoomTo]);

  // Scope deletion to the canvas and read the live React Flow store to avoid stale node snapshots.
  useEffect(() => {
    const isEditorOrControl = (target: EventTarget | null) => {
      if (!(target instanceof Element)) return false;
      return Boolean(
        target.closest(
          "input, textarea, select, [contenteditable='true'], [role='textbox'], a, button, [role='button'], [role='combobox'], [role='dialog'], [role='listbox'], [role='menu'], [role='menuitem'], [role='slider']",
        ),
      );
    };
    const updateScope = (event: Event) => {
      const target = event.composedPath()[0] ?? event.target;
      keyboardScope.current =
        !isEditorOrControl(target) &&
        target instanceof globalThis.Node &&
        Boolean(canvasRootRef.current?.contains(target));
    };
    const resetScope = () => {
      keyboardScope.current = false;
    };
    const resetOnHidden = () => {
      if (document.visibilityState === "hidden") resetScope();
    };
    document.addEventListener("pointerdown", updateScope, true);
    document.addEventListener("focusin", updateScope, true);
    document.addEventListener("visibilitychange", resetOnHidden);
    window.addEventListener("blur", resetScope);
    return () => {
      document.removeEventListener("pointerdown", updateScope, true);
      document.removeEventListener("focusin", updateScope, true);
      document.removeEventListener("visibilitychange", resetOnHidden);
      window.removeEventListener("blur", resetScope);
    };
  }, [canvasRootRef]);

  useEffect(() => {
    const deleteSelectedCanvasElements = (event: KeyboardEvent) => {
      if (
        !isDeletionKey(event) ||
        event.defaultPrevented ||
        event.isComposing ||
        event.metaKey ||
        event.ctrlKey ||
        event.altKey ||
        event.shiftKey ||
        !keyboardScope.current
      )
        return;
      const changes = getDeleteChanges(getNodes(), getEdges());
      if (changes.nodeChanges.length === 0 && changes.edgeChanges.length === 0)
        return;
      onEdgesChange(changes.edgeChanges);
      onNodesChange(changes.nodeChanges);
      onSelect(null);
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
    };
    window.addEventListener("keydown", deleteSelectedCanvasElements);
    return () => window.removeEventListener("keydown", deleteSelectedCanvasElements);
  }, [getEdges, getNodes, onEdgesChange, onNodesChange, onSelect]);

  return null;
}

type GenerationSettings = {
  model?: string;
  connectionId?: string;
  modelId?: string;
  ratio?: string;
  resolution?: string;
  duration?: string;
  mode?: string;
  cameraMotion?: string;
  generateAudio?: boolean;
};
type ComposerKind = "text" | "image" | "video" | "analysis" | "audio" | "three-d" | "timeline";
type ComposerOptionGroup = {
  label: string;
  key: keyof GenerationSettings;
  options: string[];
};
type ComposerProfile = {
  kind: ComposerKind;
  defaults: Required<Pick<GenerationSettings, "model" | "ratio" | "resolution" | "duration" | "mode">> & Pick<GenerationSettings, "cameraMotion" | "generateAudio">;
  placeholder: string;
  summaryKeys: (keyof GenerationSettings)[];
  optionGroups: ComposerOptionGroup[];
  allowsReference: boolean;
  showCount: boolean;
};
type ComposerAnchor = { left: number; top: number };
type ComposerSettingsPanel = "model" | "dimensions" | "camera";
type ComposerPopoverPlacement = {
  side: "top" | "bottom";
  style: CSSProperties;
};
export type ComposerModelTarget = {
  connectionId: string;
  modelId: string;
  label: string;
};
/** The composer gap combines the shell offset and the card margin. */
export const NODE_COMPOSER_GAP = 16;

function composerCapability(node: Node<CanvasNodeData>): Capability | undefined {
  const value = node.data.metadata?.capability;
  if (typeof value === "string") {
    const supported: readonly Capability[] = [
      "text-to-text", "text-to-image", "text-to-video", "image-to-video",
      "image-to-text", "ocr", "prompt-extraction", "image-inpaint", "segmentation",
    ];
    if (supported.includes(value as Capability)) return value as Capability;
  }
  // Plain text and empty image-generation nodes are configuration surfaces
  // for later tasks. Imported/result assets carry an asset ID and must not
  // masquerade as a fresh image-generation request.
  if (node.type === "text") return "text-to-text";
  if (
    node.type === "image" &&
    node.data.metadata?.generationKind !== "image-editor" &&
    typeof node.data.metadata?.assetId !== "string"
  ) return "text-to-image";
  return undefined;
}

/**
 * The composer never invents catalog entries. Its choices are exactly the
 * enabled, credential-configured models that declare support for this node.
 */
export function getNodeComposerModelTargets(
  node: Node<CanvasNodeData>,
  connections: ProviderConnection[],
): ComposerModelTarget[] {
  const capability = composerCapability(node);
  if (!capability) return [];
  return connections
    .filter((connection) => connection.enabled && Boolean(connection.credentialRef) && supportsExecution(connection.protocol, capability))
    .flatMap((connection) => connection.modelProfiles
      .filter((model) => model.enabled && model.capabilities.includes(capability))
      .map((model) => ({
        connectionId: connection.id,
        modelId: model.id,
        label: `${connection.displayName} / ${model.displayName}`,
      })));
}

/**
 * TypeNode's editor configuration. A node always receives an editor; this
 * profile is the sole source of truth for the editor's prompt and controls.
 */
export function getNodeComposerProfile(node: Node<CanvasNodeData>): ComposerProfile {
  const metadata = node.data.metadata ?? {};
  const capability = metadata.capability;
  const generationKind = metadata.generationKind;
  const hasKind = (value: string) => generationKind === value;

  if (capability === "text-to-text") return {
    kind: "text",
    defaults: { model: "在审阅中选择", ratio: "自动", resolution: "标准", duration: "一次", mode: "创作" },
    placeholder: "写下文案创作、改写或翻译要求…",
    summaryKeys: ["mode"],
    optionGroups: [
      { label: "文本方式", key: "mode", options: ["创作", "改写", "翻译"] },
    ],
    allowsReference: false,
    showCount: false,
  };

  if (capability === "image-to-text") return {
    kind: "analysis",
    defaults: { model: "GPT-4.1 Vision", ratio: "原图", resolution: "自适应", duration: "一次", mode: "画面描述" },
    placeholder: "说明希望模型关注的画面信息…",
    summaryKeys: ["mode"],
    optionGroups: [
      { label: "分析方式", key: "mode", options: ["画面描述", "提取画中文字（OCR）", "生成创作提示词"] },
      // The actual selectable models are supplied by ModelOptionGroup from
      // configured executable connections; this keeps the profile shape
      // consistent without making these labels selectable catalog entries.
      { label: "模型", key: "model", options: ["在审阅中选择"] },
    ],
    allowsReference: true,
    showCount: false,
  };

  if (node.type === "text" || capability === "text-to-text") return {
    kind: "text",
    defaults: { model: "GPT-4.1", ratio: "自动", resolution: "标准", duration: "一次", mode: "创作" },
    placeholder: "写下文本、提示词或创作要求…",
    summaryKeys: ["mode"],
    optionGroups: [
      { label: "文本方式", key: "mode", options: ["创作", "改写", "翻译"] },
      { label: "模型", key: "model", options: ["GPT-4.1", "Gemini 2.5 Flash"] },
    ],
    allowsReference: false,
    showCount: false,
  };

  if (hasKind("audio")) return {
    kind: "audio",
    defaults: { model: "ElevenLabs", ratio: "立体声", resolution: "高保真", duration: "30s", mode: "配音" },
    placeholder: "描述声音、情绪、节奏或输入要朗读的文案…",
    summaryKeys: ["mode", "duration"],
    optionGroups: [
      { label: "音频方式", key: "mode", options: ["配音", "背景音乐", "音效"] },
      { label: "生成时长", key: "duration", options: ["15s", "30s", "60s"] },
      { label: "模型", key: "model", options: ["ElevenLabs", "Suno"] },
    ],
    allowsReference: false,
    showCount: true,
  };

  if (hasKind("three-d") || hasKind("three-d-studio")) return {
    kind: "three-d",
    defaults: { model: "Hunyuan3D", ratio: "原比例", resolution: "高清", duration: "一次", mode: "单图建模" },
    placeholder: "描述要生成的模型、材质与几何细节…",
    summaryKeys: ["mode", "resolution"],
    optionGroups: [
      { label: "建模方式", key: "mode", options: ["单图建模", "多图建模"] },
      { label: "模型质量", key: "resolution", options: ["标准", "高清"] },
      { label: "模型", key: "model", options: ["Hunyuan3D", "Tripo"] },
    ],
    allowsReference: true,
    showCount: false,
  };

  if (hasKind("playlist")) return {
    kind: "timeline",
    defaults: { model: "智能编排", ratio: "16:9", resolution: "1080p", duration: "30s", mode: "自动剪辑" },
    placeholder: "说明素材顺序、节奏、转场与成片要求…",
    summaryKeys: ["mode", "ratio", "resolution"],
    optionGroups: [
      { label: "剪辑方式", key: "mode", options: ["自动剪辑", "节奏剪辑"] },
      { label: "画面比例", key: "ratio", options: ["16:9", "9:16", "1:1"] },
      { label: "清晰度", key: "resolution", options: ["720p", "1080p", "4K"] },
    ],
    allowsReference: true,
    showCount: false,
  };

  const isVideo =
    node.type === "video" ||
    capability === "image-to-video" ||
    capability === "text-to-video" ||
    hasKind("video") ||
    hasKind("video-editor") ||
    hasKind("omnihuman");
  if (isVideo) {
    const executableVideo = capability === "text-to-video" || capability === "image-to-video";
    const videoMode = capability === "image-to-video" ? "图生视频" : capability === "text-to-video" ? "文生视频" : "需要专用 Adapter";
    return {
      kind: "video",
      defaults: { model: "在审阅中选择", ratio: capability === "image-to-video" ? "自适应" : "16:9", resolution: "自适应", duration: "8s", mode: videoMode },
      placeholder: executableVideo ? "描述镜头运动、人物动作和节奏…" : "该视频能力需要专用 Provider Adapter 后才能执行。",
      summaryKeys: ["mode", "ratio", "resolution", "duration"],
      optionGroups: executableVideo ? [
        { label: "画面比例", key: "ratio", options: ["自适应", "16:9", "9:16", "1:1", "4:3", "3:4"] },
        { label: "清晰度", key: "resolution", options: ["自适应", "480p", "720p", "768p", "1080p", "2k", "4K"] },
        { label: "生成时长", key: "duration", options: ["3s", "4s", "5s", "8s", "10s", "12s"] },
        { label: "镜头运动", key: "cameraMotion", options: ["固定镜头", "推近", "拉远", "横移", "环绕", "跟拍"] },
      ] : [],
      // 图生视频的来源必须以画布连线的唯一私有图片冻结；不能把任意上传
      // 文件当作未追踪的“参考素材”。
      allowsReference: false,
      showCount: executableVideo,
    };
  }

  return {
    kind: "image",
    defaults: { model: "GPT Image 2", ratio: "16:9", resolution: "4K", duration: "1 张", mode: "生成图片" },
    placeholder: "描述想生成或编辑的画面…",
    summaryKeys: ["ratio", "resolution"],
    optionGroups: [
      { label: "生成方式", key: "mode", options: ["生成图片", "参考图", "局部编辑"] },
      { label: "画面比例", key: "ratio", options: ["16:9", "9:16", "1:1"] },
      { label: "清晰度", key: "resolution", options: ["1K", "2K", "4K"] },
      { label: "模型", key: "model", options: ["GPT Image 2", "Flux Kontext"] },
    ],
    allowsReference: true,
    showCount: true,
  };
}

export function getComposerAnchor(
  node: Node<CanvasNodeData>,
  viewport: Viewport,
): ComposerAnchor {
  const base =
    node.type === "text"
      ? { width: 250, height: 132 }
      : node.type === "video"
        ? { width: 260, height: 238 }
        : node.type === "image"
          ? { width: 400, height: 267 }
          : { width: 260, height: 238 };
  const measured = node.measured;
  const nodeWidth = measured?.width ?? base.width;
  const nodeHeight = measured?.height ?? base.height;
  const scale = viewport.zoom;
  const x = node.position.x * scale + viewport.x;
  const y = node.position.y * scale + viewport.y;
  // Do not clamp this to the viewport. The editor belongs to the node, and
  // its horizontal centre must continue to equal the node centre while users
  // pan, zoom, or place the node near an edge.
  return {
    left: x + (nodeWidth * scale) / 2,
    top: y + nodeHeight * scale + NODE_COMPOSER_GAP,
  };
}

// Use 18-pixel glyphs in the 36-pixel command tile to distinguish node families.
const commandIcons: Record<CanvasCommandKind, ReactNode> = {
  text: <IconTextCaption size={18} />,
  "text-generation": <IconSparkles size={18} />,
  image: <IconPhoto size={18} />,
  video: <IconVideo size={18} />,
  audio: <IconVolume size={18} />,
  "three-d": <IconCube size={18} />,
  "image-editor": <IconWand size={18} />,
  "video-editor": <IconMovie size={18} />,
  omnihuman: <IconUserScan size={18} />,
  playlist: <IconTimeline size={18} />,
  "three-d-studio": <IconCube3dSphere size={18} />,
};

function HandleCommandMenu({
  anchor,
  pointer,
  menuSize,
  sourceId,
  sourceNodeType,
  sourceHandleType,
  onMeasure,
  onCreate,
}: {
  anchor: XYPosition;
  pointer: XYPosition;
  menuSize: { width: number; height: number };
  sourceId: string;
  sourceNodeType: CanvasCommandNodeType;
  sourceHandleType: "source" | "target";
  onMeasure: (size: { width: number; height: number }) => void;
  onCreate: (choice: HandleCommandOption) => void;
}) {
  const menuRef = useRef<HTMLElement | null>(null);
  const { heading, choices } = useMemo(
    () => getHandleCommandMenu(sourceNodeType, sourceHandleType),
    [sourceNodeType, sourceHandleType],
  );
  const icons: Record<LinkedNodeKind, ReactNode> = commandIcons;
  const transformOrigin = getCommandMenuTransformOrigin(pointer, anchor, menuSize);

  useEffect(() => {
    const menu = menuRef.current;
    if (!menu) return;
    const report = () =>
      onMeasure({ width: menu.offsetWidth, height: menu.scrollHeight });
    report();
    const observer = new ResizeObserver(report);
    observer.observe(menu);
    return () => observer.disconnect();
  }, [choices, onMeasure]);

  return (
    <section
      ref={menuRef}
      className="handle-command-menu nodrag nowheel"
      style={{ left: anchor.x, top: anchor.y, transformOrigin: `${transformOrigin.x}px ${transformOrigin.y}px` }}
      aria-label={heading}
      onClick={(event) => event.stopPropagation()}
    >
      <h2>{heading}</h2>
      {choices.map((choice) => (
        <button
          key={choice.kind}
          type="button"
          onClick={() => onCreate(choice)}
        >
          <span className="handle-command-icon">{icons[choice.kind]}</span>
          <span>
            <strong>{choice.label}</strong>
            {choice.description && <small>{choice.description}</small>}
          </span>
        </button>
      ))}
      <span className="sr-only">来源节点 {sourceId}</span>
    </section>
  );
}

function BlankCanvasCommandMenu({
  anchor,
  pointer,
  menuSize,
  onMeasure,
  onCreate,
  onUpload,
}: {
  anchor: XYPosition;
  pointer: XYPosition;
  menuSize: { width: number; height: number };
  onMeasure: (size: { width: number; height: number }) => void;
  onCreate: (choice: HandleCommandOption) => void;
  onUpload: () => void;
}) {
  const menuRef = useRef<HTMLElement | null>(null);
  const { groups, showUpload } = useMemo(getBlankCanvasCommandMenu, []);
  const icons: Record<CanvasCommandKind, ReactNode> = commandIcons;
  const transformOrigin = getCommandMenuTransformOrigin(pointer, anchor, menuSize);

  useEffect(() => {
    const menu = menuRef.current;
    if (!menu) return;
    const report = () =>
      onMeasure({ width: menu.offsetWidth, height: menu.scrollHeight });
    report();
    const observer = new ResizeObserver(report);
    observer.observe(menu);
    return () => observer.disconnect();
  }, [groups, onMeasure]);

  return createPortal(
    <section
      ref={menuRef}
      className="handle-command-menu canvas-lab-blank-command-menu nodrag nowheel"
      style={{ left: anchor.x, top: anchor.y, transformOrigin: `${transformOrigin.x}px ${transformOrigin.y}px` }}
      aria-label="添加节点"
      onClick={(event) => event.stopPropagation()}
    >
      {groups.map((group) => (
        <div className="canvas-lab-command-group" key={group.heading}>
          <h2>{group.heading}</h2>
          {group.choices.map((choice) => (
            <button
              key={choice.kind}
              type="button"
              onClick={() => onCreate(choice)}
            >
              <span className="handle-command-icon">{icons[choice.kind]}</span>
              <span>
                <strong>{choice.label}</strong>
                {choice.description && <small>{choice.description}</small>}
              </span>
            </button>
          ))}
        </div>
      ))}
      {showUpload && (
        <div className="canvas-lab-command-group">
          <h2>添加素材</h2>
          <button type="button" onClick={onUpload}>
            <span className="handle-command-icon">
              <IconArrowUp size={18} />
            </span>
            <span>
              <strong>上传</strong>
              <small>从本地添加图片或视频</small>
            </span>
          </button>
        </div>
      )}
    </section>,
    document.body,
  );
}

function readGenerationSettings(
  node: Node<CanvasNodeData>,
): GenerationSettings {
  const value = node.data.metadata?.generationSettings;
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as GenerationSettings)
    : {};
}

function NodeComposer({
  node,
  nodes,
  edges,
  anchor,
  connections,
  onUpdate,
  onCreateTextGeneration,
  onCreateImageGeneration,
  onReviewTask,
  focusEditing,
  canFocusEdit,
  onToggleFocus,
  onDismiss,
}: {
  node: Node<CanvasNodeData>;
  nodes: Node<CanvasNodeData>[];
  edges: Edge[];
  anchor: ComposerAnchor;
  connections: ProviderConnection[];
  onUpdate: (id: string, patch: Partial<CanvasNodeData>) => void;
  onCreateTextGeneration: (sourceId: string) => void;
  onCreateImageGeneration: (sourceId: string) => void;
  onReviewTask: (taskId: string) => void;
  focusEditing: boolean;
  canFocusEdit: boolean;
  onToggleFocus: () => void;
  onDismiss: () => void;
}) {
  const [editing, setEditing] = useState(false);
  const [settingsPanel, setSettingsPanel] = useState<ComposerSettingsPanel | null>(null);
  const composerRef = useRef<HTMLElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const modelTriggerRef = useRef<HTMLButtonElement | null>(null);
  const dimensionsTriggerRef = useRef<HTMLButtonElement | null>(null);
  const cameraTriggerRef = useRef<HTMLButtonElement | null>(null);
  const [popoverPlacement, setPopoverPlacement] = useState<ComposerPopoverPlacement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const settings = readGenerationSettings(node);
  const profile = getNodeComposerProfile(node);
  const linkedInputs = useMemo(() => resolveCanvasInputs(node, nodes, edges), [edges, node, nodes]);
  const resolvedPrompt = useMemo(() => resolvedNodePrompt(node, nodes, edges), [edges, node, nodes]);
  const inheritedText = linkedInputs.filter((input) => input.kind === "text" && input.text?.trim());
  const current = { ...profile.defaults, ...settings };
  const modelTargets = getNodeComposerModelTargets(node, connections);
  const selectedModel = modelTargets.find((target) =>
    target.connectionId === settings.connectionId && target.modelId === settings.modelId,
  );
  const selectedProtocol = connections.find((connection) => connection.id === selectedModel?.connectionId)?.protocol;
  const modelLabel = selectedModel?.label
    ?? (composerCapability(node)
      ? modelTargets.length ? "选择模型" : "未配置兼容模型"
      : String(current.model));
  const executableVideo = profile.kind === "video" && (node.data.metadata?.capability === "text-to-video" || node.data.metadata?.capability === "image-to-video");
  const selectedToApisVideo = selectedProtocol === "toapis-async-video";
  const selectedToApisAudioModel = selectedToApisVideo && [
    "Veo3.1-fast-official",
    "Veo3.1-quality-official",
    "Veo3.1-lite-official",
    "seedance-2",
    "seedance-2-fast",
    "seedance-2-mini",
  ].includes(selectedModel?.modelId ?? "");
  const showVisualControls = profile.kind === "image" || executableVideo;
  // The ToAPIs video contract has no generic camera-motion field. Showing it
  // for that adapter would create a frozen request the native validator must
  // reject. Audio is likewise model-specific rather than protocol-wide.
  const showCameraControl = showVisualControls && !selectedToApisVideo;
  const showAudioControl = executableVideo && (!selectedToApisVideo || selectedToApisAudioModel);
  const dimensionGroups = profile.optionGroups.filter(
    (group) => group.key === "ratio" || group.key === "resolution",
  );
  const cameraGroups = profile.optionGroups.filter(
    (group) => (group.key === "cameraMotion" && !selectedToApisVideo) || group.key === "duration",
  );
  const settingsOpen = settingsPanel !== null;
  // Selecting a node only reveals its editor.  It must not steal keyboard
  // focus or make prompt/parameter changes possible until the user explicitly
  // enters this editor.
  useEffect(() => {
    setEditing(false);
    setSettingsPanel(null);
  }, [node.id]);
  useEffect(() => {
    if (editing) textareaRef.current?.focus();
  }, [editing]);
  useEffect(() => {
    if (!settingsPanel) return;
    const closeWhenClickingOutside = (event: PointerEvent) => {
      const target = event.target;
      if (target instanceof Node && !composerRef.current?.contains(target)) {
        setSettingsPanel(null);
      }
    };
    document.addEventListener("pointerdown", closeWhenClickingOutside, true);
    return () =>
      document.removeEventListener("pointerdown", closeWhenClickingOutside, true);
  }, [settingsPanel]);
  useLayoutEffect(() => {
    if (!settingsPanel) {
      setPopoverPlacement(null);
      return;
    }
    const composer = composerRef.current;
    const trigger = settingsPanel === "model"
      ? modelTriggerRef.current
      : settingsPanel === "dimensions"
        ? dimensionsTriggerRef.current
        : cameraTriggerRef.current;
    if (!composer || !trigger) return;

    // Align model and video panels to the start edge and center the image configuration panel.
    const align = settingsPanel === "dimensions" && profile.kind !== "video"
      ? "center"
      : "start";
    const preferredWidth = settingsPanel === "model" ? 280 : 320;
    const place = () => {
      const composerRect = composer.getBoundingClientRect();
      const triggerRect = trigger.getBoundingClientRect();
      const renderedHeight = popoverRef.current?.getBoundingClientRect().height
        ?? (settingsPanel === "model" ? 160 : 176);
      const gap = 8;
      const viewportGutter = 12;
      const spaceAbove = Math.max(0, triggerRect.top - gap - viewportGutter);
      const spaceBelow = Math.max(0, window.innerHeight - triggerRect.bottom - gap - viewportGutter);
      const side = spaceAbove >= renderedHeight || spaceAbove >= spaceBelow ? "top" : "bottom";
      const availableHeight = side === "top" ? spaceAbove : spaceBelow;
      const panelWidth = popoverRef.current?.getBoundingClientRect().width ?? preferredWidth;
      const preferredLeft = align === "center"
        ? triggerRect.left + triggerRect.width / 2 - panelWidth / 2
        : triggerRect.left;
      const viewportLeft = Math.min(
        Math.max(viewportGutter, preferredLeft),
        Math.max(viewportGutter, window.innerWidth - panelWidth - viewportGutter),
      );
      setPopoverPlacement({
        side,
        style: {
          left: viewportLeft - composerRect.left,
          top: side === "bottom" ? triggerRect.bottom - composerRect.top + gap : "auto",
          bottom: side === "top" ? composerRect.bottom - triggerRect.top + gap : "auto",
          maxHeight: Math.max(96, availableHeight),
          transform: "none",
        },
      });
    };
    place();
    const frame = requestAnimationFrame(place);
    const observer = new ResizeObserver(place);
    observer.observe(composer);
    if (popoverRef.current) observer.observe(popoverRef.current);
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
    };
  }, [anchor.left, anchor.top, profile.kind, settingsPanel]);
  const updateSetting = (key: keyof GenerationSettings, value: string) => {
    const metadata: Record<string, unknown> = {
      ...node.data.metadata,
      generationSettings: { ...settings, [key]: value },
    };
    // Vision request mode is part of the immutable request contract, rather
    // than a display-only composer setting. Persist it where task review
    // reads it so OCR/prompt extraction cannot silently fall back to caption.
    if (
      node.data.metadata?.capability === "image-to-text" &&
      key === "mode" &&
      (value === "画面描述" || value === "提取画中文字（OCR）" || value === "生成创作提示词")
    ) metadata.mode = value;
    onUpdate(node.id, { metadata });
  };
  const updateModelTarget = (target: ComposerModelTarget) => {
    const nextSettings: GenerationSettings = {
      ...settings,
      connectionId: target.connectionId,
      modelId: target.modelId,
      model: target.label,
    };
    const targetProtocol = connections.find((connection) => connection.id === target.connectionId)?.protocol;
    if (targetProtocol === "toapis-async-video") {
      // These UI fields are not a generic ToAPIs video contract. Drop a
      // value selected for a previous adapter when the model is changed, so
      // a valid model selection cannot retain an impossible request option.
      delete nextSettings.cameraMotion;
      if (!["Veo3.1-fast-official", "Veo3.1-quality-official", "Veo3.1-lite-official", "seedance-2", "seedance-2-fast", "seedance-2-mini"].includes(target.modelId)) {
        delete nextSettings.generateAudio;
      }
    }
    onUpdate(node.id, {
      metadata: {
        ...node.data.metadata,
        generationSettings: nextSettings,
      },
    });
  };
  const summary = profile.summaryKeys.map((key) => current[key]).join(" · ");
  const toggleGenerationSettings = (panel: ComposerSettingsPanel) => {
    // Opening a parameter control is an explicit editing action. This keeps
    // node selection passive, while allowing a model/size choice to take
    // effect with one subsequent click.
    setEditing(true);
    setSettingsPanel((open) => open === panel ? null : panel);
  };

  return (
    <section
      ref={composerRef}
      className={`node-composer nodrag nowheel anchor-below composer-${profile.kind} ${profile.allowsReference ? "" : "composer-no-reference"} ${editing ? "is-editing" : "is-preview"}`}
      style={{ left: anchor.left, top: anchor.top }}
      aria-label={`${node.data.title} 编辑器`}
      onClick={(event) => {
        event.stopPropagation();
        const target = event.target;
        if (!(target instanceof Element)) return;
        const isSettingsControl = target.closest(
          ".generation-popover, [aria-controls^=generation-settings-]",
        );
        if (!isSettingsControl) setSettingsPanel(null);
      }}
    >
      <div className="composer-quick-actions">
        {canFocusEdit && <>
          <button
            className={`composer-icon composer-focus-action ${focusEditing ? "is-active" : ""}`}
            type="button"
            title={focusEditing ? "退出焦点编辑（Esc）" : "焦点编辑"}
            aria-pressed={focusEditing}
            onClick={onToggleFocus}
          >
            <IconSparkles size={17} />
          </button>
          <span className="composer-divider" aria-hidden="true" />
        </>}
        <button
          className="composer-icon composer-magic-action"
          title="提示词增强（即将接入）"
          onClick={() => setEditing(true)}
        >
          <IconWand size={17} />
        </button>
        <span className="composer-divider" aria-hidden="true" />
        {profile.allowsReference &&
        <button
          className="composer-icon"
          title="添加参考素材"
          onClick={() => {
            if (!editing) return setEditing(true);
            window.dispatchEvent(new Event("canvas:upload-reference"));
          }}
        >
          <IconPlus size={18} />
        </button>}
      </div>
      {focusEditing && <p className="focus-edit-source-hint" role="status"><kbd>Esc</kbd> 退出模式；点击其他图片，引用其中的局部元素到此节点。</p>}
      {linkedInputs.length > 0 && <div className="composer-linked-inputs" aria-label="已连接的上游输入">
        <span>已连接输入</span>
        {linkedInputs.map((input) => <span className={`composer-linked-input kind-${input.kind}`} key={input.id} title={input.text ?? input.mediaType ?? input.title}>
          {input.kind === "text" ? "文本" : input.kind === "image" ? "图片" : input.kind === "video" ? "视频" : "节点"} · {input.title}
        </span>)}
      </div>}
      <textarea
        ref={textareaRef}
        value={node.data.body ?? ""}
        onChange={(event) => onUpdate(node.id, { body: event.target.value })}
        onClick={() => setEditing(true)}
        readOnly={!editing}
        tabIndex={editing ? 0 : -1}
        aria-readonly={!editing}
        placeholder={editing ? inheritedText.length ? "补充这次生成的本地提示词（已连接文本会自动合并）" : profile.placeholder : "点击此处开始编辑提示词"}
        rows={3}
      />
      {inheritedText.length > 0 && <div className="composer-resolved-prompt" aria-label="本次提交的合成提示词">
        <span>本次提示词</span><p>{resolvedPrompt || "等待输入文本"}</p>
      </div>}
      <div className="composer-footer">
        <div className="composer-options">
          <button
            ref={modelTriggerRef}
            className="model-picker"
            type="button"
            title={modelLabel}
            aria-expanded={settingsPanel === "model"}
            aria-controls={`generation-settings-${node.id}`}
            onClick={() => toggleGenerationSettings("model")}
          >
            <IconSparkles size={16} />
            {modelLabel}
            <IconChevronDown size={15} />
          </button>
          {dimensionGroups.length > 0 && <button
              ref={dimensionsTriggerRef}
              className="settings-summary"
              type="button"
              aria-expanded={settingsPanel === "dimensions"}
              aria-controls={`generation-settings-${node.id}`}
              onClick={() => toggleGenerationSettings("dimensions")}
            >
              <IconAspectRatio size={17} />
              {summary}
            </button>}
          {showCameraControl && <>
            <span className="composer-divider" aria-hidden="true" />
            <button
              ref={cameraTriggerRef}
              className="composer-control"
              title="风格控制（即将接入）"
              onClick={() => setEditing(true)}
            >
              <IconWand size={17} />
              <span>风格</span>
            </button>
            <span className="composer-divider" aria-hidden="true" />
            <button
              className="composer-control"
              title="设置镜头运动"
              onClick={() => toggleGenerationSettings("camera")}
            >
              <IconAdjustments size={17} />
              <span>摄影机控制</span>
            </button>
          </>}
          {showAudioControl && <>
            <span className="composer-divider" aria-hidden="true" />
            <button
              className={`composer-control composer-audio-control ${settings.generateAudio ? "is-active" : ""}`}
              title="切换是否请求生成音频"
              onClick={() => {
                setEditing(true);
                onUpdate(node.id, { metadata: { ...node.data.metadata, generationSettings: { ...settings, generateAudio: !settings.generateAudio } } });
              }}
            >
              <IconVolume size={17} />
              <span>{settings.generateAudio ? "音频开" : "音频关"}</span>
            </button>
          </>}
        </div>
        <div className="composer-actions">
          <button
            className="composer-icon"
            title="语音输入"
            onClick={() => !editing && setEditing(true)}
          >
            <IconMicrophone size={19} />
          </button>
          <span className="composer-divider" aria-hidden="true" />
          {profile.showCount && <span className="generation-count">1×</span>}
          <span className="composer-balance-status" aria-label="模型余额状态">余额状态待连接</span>
          <button
            className="composer-send"
            title={
              profile.kind === "text" && node.type === "text"
                ? "生成文案"
                : composerCapability(node) === "text-to-image" && node.type === "image"
                  ? "生成图片"
                  : composerCapability(node)
                    ? "执行生成任务"
                    : "保存节点参数"
            }
            onClick={() => {
              const started = profile.kind === "text" && node.type === "text"
                ? onCreateTextGeneration(node.id)
                : composerCapability(node) === "text-to-image" && node.type === "image"
                  ? onCreateImageGeneration(node.id)
                  : composerCapability(node)
                    ? onReviewTask(node.id)
                    : false;
              // A successful submission moves attention back to the node's
              // own queued/running animation. Invalid drafts stay editable.
              if (started) onDismiss();
              else if (!composerCapability(node)) onDismiss();
            }}
          >
            <IconArrowUp size={20} />
          </button>
        </div>
      </div>
      {settingsOpen && (
        <div
          ref={popoverRef}
          id={`generation-settings-${node.id}`}
          className={`generation-popover generation-popover-${settingsPanel}`}
          data-side={popoverPlacement?.side}
          data-align={settingsPanel === "dimensions" && profile.kind !== "video" ? "center" : "start"}
          style={popoverPlacement?.style ?? { visibility: "hidden" }}
          role="dialog"
          aria-label={settingsPanel === "model" ? "模型选择" : settingsPanel === "dimensions" ? "画面设定" : "摄影机控制"}
        >
          {settingsPanel === "model" ? (
            composerCapability(node) ? (
              <ModelOptionGroup
                label="模型"
                targets={modelTargets}
                selected={selectedModel}
                readOnly={!editing}
                onActivate={() => setEditing(true)}
                onChange={(target) => {
                  updateModelTarget(target);
                  setSettingsPanel(null);
                }}
              />
            ) : (
              <StaticModelOptionGroup
                label="模型"
                value={String(current.model ?? "")}
                options={profile.optionGroups.find((group) => group.key === "model")?.options ?? []}
                readOnly={!editing}
                onActivate={() => setEditing(true)}
                onChange={(value) => {
                  updateSetting("model", value);
                  setSettingsPanel(null);
                }}
              />
            )
          ) : (settingsPanel === "dimensions" ? dimensionGroups : cameraGroups).map((group) => (
            <OptionGroup
              key={group.key}
              label={group.label}
              value={String(current[group.key] ?? "")}
              options={group.options}
              readOnly={!editing}
              onActivate={() => setEditing(true)}
              onChange={(value) => {
                updateSetting(group.key, value);
                setSettingsPanel(null);
              }}
            />
          ))}
        </div>
      )}
    </section>
  );
}

function ModelOptionGroup({
  label,
  targets,
  selected,
  readOnly,
  onActivate,
  onChange,
}: {
  label: string;
  targets: ComposerModelTarget[];
  selected?: ComposerModelTarget;
  readOnly: boolean;
  onActivate: () => void;
  onChange: (target: ComposerModelTarget) => void;
}) {
  return (
    <div className="option-group model-option-group">
      <span>{label}</span>
      {targets.length === 0 ? <p>请先在设置中启用支持该能力的模型。</p> : <div className="composer-model-option-list">
        {targets.map((target) => (
          <button
            className={`model-option-card ${target.connectionId === selected?.connectionId && target.modelId === selected.modelId ? "active" : ""}`}
            key={`${target.connectionId}:${target.modelId}`}
            title={target.label}
            onClick={() => readOnly ? onActivate() : onChange(target)}
          >
            <strong>{target.label}</strong>
            {target.connectionId === selected?.connectionId && target.modelId === selected.modelId && <IconCheck aria-hidden="true" size={14} />}
          </button>
        ))}
      </div>}
    </div>
  );
}

function StaticModelOptionGroup({
  label,
  value,
  options,
  readOnly,
  onActivate,
  onChange,
}: {
  label: string;
  value: string;
  options: string[];
  readOnly: boolean;
  onActivate: () => void;
  onChange: (value: string) => void;
}) {
  return (
    <div className="option-group model-option-group">
      <span>{label}</span>
      <div className="composer-model-option-list">
        {options.map((option) => (
          <button
            className={`model-option-card ${option === value ? "active" : ""}`}
            key={option}
            onClick={() => readOnly ? onActivate() : onChange(option)}
          >
            <strong>{option}</strong>
            {option === value && <IconCheck aria-hidden="true" size={14} />}
          </button>
        ))}
      </div>
    </div>
  );
}

function OptionGroup({
  label,
  value,
  options,
  readOnly,
  onActivate,
  onChange,
}: {
  label: string;
  value: string;
  options: string[];
  readOnly: boolean;
  onActivate: () => void;
  onChange: (value: string) => void;
}) {
  return (
    <div className={`option-group option-group-${label === "画面比例" ? "ratio" : label === "清晰度" ? "quality" : "generic"}`}>
      <span>{label}</span>
      <div className="option-segmented-control">
        {options.map((option) => (
          <button
            className={option === value ? "active" : ""}
            key={option}
            onClick={() => readOnly ? onActivate() : onChange(option)}
          >
            {label === "画面比例" && <RatioGlyph ratio={option} />}
            <span>{option}</span>
          </button>
        ))}
      </div>
    </div>
  );
}

function RatioGlyph({ ratio }: { ratio: string }) {
  const parts = ratio.split(":").map(Number);
  const [width = 1, height = 1] = parts;
  const aspect = Number.isFinite(width) && Number.isFinite(height) && height > 0 ? width / height : 1;
  const glyphWidth = aspect >= 1 ? 14 : Math.max(5, 14 * aspect);
  const glyphHeight = aspect >= 1 ? Math.max(5, 14 / aspect) : 14;

  return (
    <span
      className="ratio-glyph"
      aria-hidden="true"
      style={{ width: `${glyphWidth}px`, height: `${glyphHeight}px` }}
    />
  );
}
