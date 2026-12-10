import { useCallback, useEffect, useRef, useState } from "react";
import { IconCheck, IconX } from "@tabler/icons-react";
import type { XYPosition } from "@xyflow/react";
import type { Capability, TaskSnapshot } from "./domain";
import {
  type CanvasCommandKind,
  type HandleCommandRequest,
  CanvasWorkspace,
} from "./features/canvas/CanvasWorkspace";
import { createLocalMediaFiles, InpaintModal, LocalMediaOperationModal, ProjectMediaLibraryModal, type LocalMediaOperation, VisionModal } from "./features/canvas/CanvasModals";
import {
  createInpaintDraft,
  createVisionDraft,
  type DraftMutation,
} from "./features/canvas/drafts";
import { importProjectAsset } from "./bridge/projectAssetBridge";
import { LibraryPage } from "./features/library/LibraryPage";
import { ProjectNameDialog } from "./features/projects/ProjectNameDialog";
import { useProjectWorkspace } from "./features/projects/useProjectWorkspace";
import { SettingsPage } from "./features/settings/SettingsPage";
import { useProviderConnections } from "./features/settings/useProviderConnections";
import { TaskQueue } from "./features/tasks/TaskQueue";
import { useImageTaskExecution } from "./features/tasks/useImageTaskExecution";
import { useVideoTaskExecution } from "./features/tasks/useVideoTaskExecution";
import { TaskReviewDialog } from "./features/tasks/TaskReviewDialog";
import {
  cancelQueuedTask,
  listProjectTasks,
  queueTaskSnapshot,
  runQueuedTextTask,
  runQueuedVisionTask,
} from "./bridge/taskBridge";
import {
  buildTaskReview,
  buildTaskSnapshot,
  type TaskSelection,
} from "./features/tasks/taskReview";
import { isDirectTaskOwner, isExecutableCanvasNode } from "./features/tasks/taskNodes";
import {
  nextIncomingEdgeOrder,
  resolvedNodePrompt,
} from "./features/canvas/nodeGraph";
import { focusExitEdges, type FocusMark } from "./features/canvas/focusEdit";
import { newId } from "./shared/id";
import "./settings.css";
import "./neutral-theme.css";

type Page = "library" | "canvas" | "settings";
type Toast = { id: number; message: string };

const TOAST_DURATION_MS = 5_000;

export function App() {
  const [page, setPage] = useState<Page>("library");
  const [selectedId, setSelectedId] = useState<string | null>("image");
  const [taskQueueOpen, setTaskQueueOpen] = useState(false);
  const [reviewTaskId, setReviewTaskId] = useState<string | null>(null);
  const [autoExecuteTaskId, setAutoExecuteTaskId] = useState<string | null>(null);
  const [visionSourceId, setVisionSourceId] = useState<string | null>(null);
  const [inpaintSourceId, setInpaintSourceId] = useState<string | null>(null);
  const [inpaintInitialInstruction, setInpaintInitialInstruction] = useState('');
  const [localMediaOperation, setLocalMediaOperation] = useState<{ nodeId: string; action: "crop" | "resize" | "split" | "video-frame" } | null>(null);
  const [mediaLibraryOpen, setMediaLibraryOpen] = useState(false);
  const [renameTarget, setRenameTarget] = useState<{ id: string; name: string } | null>(null);
  const [toast, setToastState] = useState<Toast | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const pendingUpload = useRef<{ position?: XYPosition; nodeId?: string } | undefined>(undefined);
  const toastId = useRef(0);
  const resumedMediaTaskIds = useRef(new Set<string>());
  const resumedProjectId = useRef<string | undefined>(undefined);
  const setToast = useCallback((message: string) => {
    setToastState({ id: ++toastId.current, message });
  }, []);
  const dismissToast = useCallback(() => setToastState(null), []);
  const workspace = useProjectWorkspace({ onNotice: setToast });
  const {
    connections,
    createConnection,
    testConnection,
    toggleConnection,
    deleteConnection,
  } = useProviderConnections({ onNotice: setToast });

  const createLocalMediaDerivatives = useCallback(async (operation: LocalMediaOperation) => {
    const current = localMediaOperation;
    if (!current) throw new Error('媒体操作已取消。')
    const source = workspace.nodes.find((node) => node.id === current.nodeId && (node.type === 'image' || node.type === 'video'))
    if (!source?.data.image) throw new Error('来源媒体节点已不存在或没有可读取的内容。')
    const files = await createLocalMediaFiles(source.data.image, operation)
    const label = operation.kind === 'crop' ? '裁剪' : operation.kind === 'resize' ? '像素尺寸调整' : operation.kind === 'split' ? '快速分割' : '抽取帧'
    await workspace.addDerivedImageAssets(source.id, files, label)
    setSelectedId(null)
  }, [localMediaOperation, workspace.addDerivedImageAssets, workspace.nodes])

  useEffect(() => {
    if (!toast) return;
    const timeout = window.setTimeout(dismissToast, TOAST_DURATION_MS);
    return () => window.clearTimeout(timeout);
  }, [dismissToast, toast?.id]);

  useEffect(() => {
    setSelectedId(
      workspace.nodes.some((node) => node.id === "image") ? "image" : null,
    );
  }, [workspace.project?.id]);

  const hasCapability = useCallback(
    (capability: Capability) =>
      connections.some(
        (connection) =>
          connection.enabled &&
          Boolean(connection.credentialRef) &&
          connection.modelProfiles.some(
            (model) => model.enabled && model.capabilities.includes(capability),
          ),
      ),
    [connections],
  );
  const appendDraft = useCallback(
    (draft: DraftMutation) => {
      workspace.setNodes((current) => [...current, ...draft.nodes]);
      workspace.setEdges((current) => [...current, ...draft.edges]);
      setToast(draft.message);
    },
    [workspace.setEdges, workspace.setNodes],
  );
  const createTextGenerationTask = useCallback(
    (sourceId: string) => {
      const source = workspace.nodes.find(
        (node) => node.id === sourceId && node.type === "text",
      );
      const prompt = source && resolvedNodePrompt(source, workspace.nodes, workspace.edges).trim();
      if (!source || !prompt) {
        setToast("请先在文本节点中写入文案要求，再创建生成任务。");
        return null;
      }
      const rawSettings = source.data.metadata?.generationSettings;
      const sourceSettings =
        rawSettings && typeof rawSettings === "object" && !Array.isArray(rawSettings)
          ? (rawSettings as Record<string, unknown>)
          : {};
      const mode =
        sourceSettings.mode === "改写" || sourceSettings.mode === "翻译"
          ? sourceSettings.mode
          : "创作";
      const preferredTarget =
        typeof sourceSettings.connectionId === "string" &&
        typeof sourceSettings.modelId === "string"
          ? {
              connectionId: sourceSettings.connectionId,
              modelId: sourceSettings.modelId,
            }
          : {};
      // Store the pending task and its generated text on the existing text node.
      workspace.setNodes((current) => current.map((node) => node.id === source.id
        ? (() => {
            const {
              queuedTaskId: _queuedTaskId,
              queuedCreatedAt: _queuedCreatedAt,
              queuedProjectId: _queuedProjectId,
              queuedConnectionId: _queuedConnectionId,
              queuedModelId: _queuedModelId,
              executionStatus: _executionStatus,
              executionError: _executionError,
              remoteTaskId: _remoteTaskId,
              taskInfo: _taskInfo,
              ...metadata
            } = node.data.metadata ?? {};
            return {
              ...node,
              selected: true,
              data: {
                ...node.data,
                status: "needs-setup" as const,
                metadata: {
                  ...metadata,
                  capability: "text-to-text",
                  taskOwner: "node",
                  generationKind: "text",
                  generationSettings: { mode, ...preferredTarget },
                },
              },
            };
          })()
        : { ...node, selected: false }));
      setSelectedId(source.id);
      setAutoExecuteTaskId(source.id);
      return source.id;
    },
    [workspace.edges, workspace.nodes, workspace.setNodes],
  );
  const createImageGenerationTask = useCallback(
    (sourceId: string) => {
      const source = workspace.nodes.find(
        (node) => node.id === sourceId && node.type === "image",
      );
      if (
        !source ||
        (typeof source.data.metadata?.assetId === "string" && !isDirectTaskOwner(source)) ||
        source.data.metadata?.generationKind === "image-editor"
      ) {
        setToast("请选择一个空白的图片生成节点，再创建文生图任务。");
        return null;
      }
      const prompt = resolvedNodePrompt(source, workspace.nodes, workspace.edges).trim();
      if (!prompt) {
        setToast("请先在图片节点中写入生成提示词，再创建文生图任务。");
        return null;
      }
      const rawSettings = source.data.metadata?.generationSettings;
      const settings =
        rawSettings && typeof rawSettings === "object" && !Array.isArray(rawSettings)
          ? (rawSettings as Record<string, unknown>)
          : {};
      const preferredTarget =
        typeof settings.connectionId === "string" &&
        typeof settings.modelId === "string"
          ? { connectionId: settings.connectionId, modelId: settings.modelId }
          : undefined;
      // Record task state and results on the image node that submitted the request.
      workspace.setNodes((current) => current.map((node) => node.id === source.id
        ? (() => {
            const {
              queuedTaskId: _queuedTaskId,
              queuedCreatedAt: _queuedCreatedAt,
              queuedProjectId: _queuedProjectId,
              queuedConnectionId: _queuedConnectionId,
              queuedModelId: _queuedModelId,
              executionStatus: _executionStatus,
              executionError: _executionError,
              remoteTaskId: _remoteTaskId,
              taskInfo: _taskInfo,
              ...metadata
            } = node.data.metadata ?? {};
            return {
              ...node,
              selected: true,
              data: {
                ...node.data,
                status: "needs-setup" as const,
                metadata: {
                  ...metadata,
                  capability: "text-to-image",
                  generationKind: "image",
                  taskOwner: "node",
                  generationSettings: preferredTarget,
                },
              },
            };
          })()
        : { ...node, selected: false }));
      setSelectedId(source.id);
      setAutoExecuteTaskId(source.id);
      return source.id;
    },
    [workspace.edges, workspace.nodes, workspace.setNodes],
  );
  const createVisionTask = useCallback(
    (sourceId: string, draft: Parameters<typeof createVisionDraft>[0]["draft"]) => {
      const source = workspace.nodes.find(
        (node) => node.id === sourceId && node.type === "image",
      );
      if (
        !source ||
        typeof source.data.metadata?.assetId !== "string" ||
        typeof source.data.metadata?.mediaType !== "string"
      ) {
        setToast("图生文只能使用已导入或已生成并保存到项目的图片素材。");
        return null;
      }
      const mutation = createVisionDraft({
        sourceId,
        draft,
        createId: newId,
        hasCapability,
      });
      appendDraft(mutation);
      setVisionSourceId(null);
      if (mutation.taskId) {
        setSelectedId(mutation.taskId);
        setAutoExecuteTaskId(mutation.taskId);
      }
      return mutation.taskId ?? null;
    },
    [appendDraft, hasCapability, workspace.nodes],
  );
  const createInpaintTask = useCallback(
    async (draft: Parameters<typeof createInpaintDraft>[0]["draft"]) => {
      const sourceId = inpaintSourceId;
      const source = workspace.nodes.find(
        (node) => node.id === sourceId && node.type === "image",
      );
      const projectId = workspace.project?.id;
      if (
        !sourceId ||
        !source ||
        !projectId ||
        typeof source.data.metadata?.assetId !== "string"
      ) {
        throw new Error("局部重绘需要一张已保存到当前项目的原图。");
      }
      const [mask, preview] = await Promise.all([
        importProjectAsset(projectId, newId("inpaint-mask"), draft.mask),
        importProjectAsset(projectId, newId("inpaint-preview"), draft.compositePreview),
      ]);
      if (!mask.persisted || !preview.persisted) {
        throw new Error("浏览器预览不能保存可执行的局部重绘素材，请在桌面应用中完成此操作。");
      }
      const mutation = createInpaintDraft({
        sourceId,
        draft,
        maskAssetId: mask.assetId,
        compositePreviewAssetId: preview.assetId,
        createId: newId,
        hasCapability,
      });
      appendDraft(mutation);
      setInpaintSourceId(null);
      if (mutation.taskId) {
        setSelectedId(mutation.taskId);
        setAutoExecuteTaskId(mutation.taskId);
      }
    },
    [appendDraft, hasCapability, inpaintSourceId, workspace.nodes, workspace.project?.id],
  );
  const onCreateOrdinaryNode = useCallback(
    (
      kind: CanvasCommandKind,
      requestedPosition?: { x: number; y: number },
      requestedLabel?: string,
    ): string | null => {
      const id = newId("ordinary");
      workspace.setNodes((current) => {
        const index = current.length;
        const fallbackPosition = {
          x: 180 + (index % 4) * 260,
          y: 180 + Math.floor(index / 4) * 220,
        };
        const position = requestedPosition ?? fallbackPosition;
        const node =
          kind === "text"
            ? {
                id,
                type: "text" as const,
                position,
                selected: true,
                data: {
                  title: requestedLabel ?? "文本节点",
                  body: "",
                  metadata: { ordinaryNode: true },
                },
              }
            : kind === "image" || kind === "image-editor"
              ? {
                  id,
                  type: "image" as const,
                  position,
                  selected: true,
                  data: {
                    title: requestedLabel ?? "图片节点",
                    image: "",
                    metadata: {
                      ordinaryNode: true,
                      generationKind: kind,
                      ...(kind === "image" ? { capability: "text-to-image", taskOwner: "node" } : {}),
                    },
                  },
                }
              : kind === "video"
                ? {
                  id,
                  type: "task" as const,
                  position,
                  selected: true,
                  data: {
                    title: requestedLabel ?? "文生视频",
                    body: "",
                    status: "needs-setup" as const,
                    metadata: {
                      ordinaryNode: true, generationKind: "video", capability: "text-to-video",
                    },
                  },
                }
                : {
                    id,
                    type: "task" as const,
                    position,
                    selected: true,
                    data: {
                      title:
                        requestedLabel ??
                        (kind === "audio" ? "音频节点" : kind === "playlist" ? "剪辑时间线" : "3D"),
                      body: "",
                      status: "needs-setup" as const,
                      metadata: { ordinaryNode: true, generationKind: kind },
                    },
                  };
        return [
          ...current.map((existing) => ({ ...existing, selected: false })),
          node,
        ];
      });
      setSelectedId(null);
      return id;
    },
    [workspace.setNodes],
  );

  const onCreateLinkedNodeAt = useCallback(
    (request: HandleCommandRequest): string | null => {
      const source = workspace.nodes.find(
        (node) => node.id === request.sourceId,
      );
      if (!source) return null;
      if (
        request.sourceHandleType === "source" &&
        request.kind === "text" &&
        source.type === "image"
      ) {
        if (
          typeof source.data.metadata?.assetId !== "string" ||
          typeof source.data.image !== "string"
        ) {
          setToast("请先导入或完成生成图片，再创建图生文任务。");
          return null;
        }
        setVisionSourceId(source.id);
        return null;
      }
      if (
        request.sourceHandleType === "source" &&
        request.kind === "image-editor" &&
        source.type === "image"
      ) {
        if (
          typeof source.data.metadata?.assetId !== "string" ||
          typeof source.data.image !== "string"
        ) {
          setToast("请先导入或完成生成图片，再创建局部重绘任务。");
          return null;
        }
        setInpaintSourceId(source.id);
        return null;
      }
      if (request.kind === "text-generation") {
        if (request.sourceHandleType !== "source") return null;
        return createTextGenerationTask(source.id);
      }
      const id = newId(`handle-${request.kind}`);
      const linkedSourceMetadata = request.sourceHandleType === "source"
        ? { sourceNodeId: source.id }
        : {};
      const isText = request.kind === "text";
      const isImage =
        request.kind === "image" || request.kind === "image-editor";
      const isVideo =
        request.kind === "video" ||
        request.kind === "video-editor" ||
        request.kind === "omnihuman";
      const videoCapability =
        request.kind === "video" && source.type === "image"
          ? "image-to-video"
          : request.kind === "video" && source.type === "text"
            ? "text-to-video"
            : undefined;
      const videoTitle = request.kind === "video-editor"
        ? "视频编辑"
        : request.kind === "omnihuman"
          ? "数字人生成"
          : videoCapability === "image-to-video"
            ? "图生视频"
            : "文生视频";
      const height =
        isText ? 132 : isImage ? 267 : 238;
      const position = {
        x: request.position.x,
        y: request.position.y - height / 2,
      };
      const node =
        isText
          ? {
              id,
              type: "text" as const,
              position,
              selected: true,
              data: {
                title: request.label,
                body: "",
                subtitle: "引用节点 · 可编辑",
                metadata: { ...linkedSourceMetadata, generationKind: "text" },
              },
            }
          : isImage
            ? {
                id,
                type: "image" as const,
                position,
                selected: true,
                data: {
                  title: request.label,
                  image: "",
                  subtitle: "引用节点 · 点击配置生成",
                  metadata: {
                    ...linkedSourceMetadata,
                    generationKind: request.kind,
                    ...(request.kind === "image" ? { capability: "text-to-image", taskOwner: "node" } : {}),
                  },
                },
              }
            : isVideo
              ? {
                  id,
                  type: "task" as const,
                  position,
                  selected: true,
                  data: {
                    title: videoTitle,
                    body: "",
                    status: "needs-setup" as const,
                    subtitle: videoCapability ? "引用节点 · 点击配置生成" : "需要专用视频 Adapter，当前不可提交",
                    metadata: {
                      ...linkedSourceMetadata,
                      generationKind: request.kind,
                      ...(videoCapability ? { capability: videoCapability, taskOwner: "node" } : {}),
                    },
                  },
                }
              : {
                  id,
                  type: "task" as const,
                  position,
                  selected: true,
                  data: {
                    title: request.label,
                    body: "",
                    status: "needs-setup" as const,
                    subtitle: "引用节点 · 点击配置生成",
                    metadata: {
                      ...linkedSourceMetadata,
                      generationKind: request.kind,
                    },
                  },
                };
      const targetId = request.sourceHandleType === "source" ? id : source.id;
      const edge =
        request.sourceHandleType === "source"
          ? {
              id: newId("edge"),
              source: source.id,
              sourceHandle: request.sourceHandleId ?? undefined,
              target: id,
              type: "default" as const,
              data: { order: nextIncomingEdgeOrder(workspace.edges, targetId) },
            }
          : {
              id: newId("edge"),
              source: id,
              target: source.id,
              targetHandle: request.sourceHandleId ?? undefined,
              type: "default" as const,
              data: { order: nextIncomingEdgeOrder(workspace.edges, targetId) },
            };
      workspace.setNodes((current) => [
        ...current.map((existing) => ({ ...existing, selected: false })),
        node,
      ]);
      workspace.setEdges((current) => [...current, edge]);
      setSelectedId(id);
      setToast(`已创建并连接${node.data.title}节点。`);
      return id;
    },
    [createTextGenerationTask, workspace.edges, workspace.nodes, workspace.setEdges, workspace.setNodes],
  );

  const openProject = async (id: string) => {
    if (await workspace.openProject(id)) setPage("canvas");
  };
  const createProject = async () => {
    if (await workspace.createProject()) setPage("canvas");
  };
  useEffect(() => {
    const openFromCanvas = (event: Event) => {
      const id = (event as CustomEvent<{ id?: string }>).detail?.id;
      if (id) void openProject(id);
    };
    const createFromCanvas = () => {
      void createProject();
    };
    window.addEventListener("canvas:open-project", openFromCanvas);
    window.addEventListener("canvas:new-project", createFromCanvas);
    return () => {
      window.removeEventListener("canvas:open-project", openFromCanvas);
      window.removeEventListener("canvas:new-project", createFromCanvas);
    };
  }, [workspace.openProject, workspace.createProject]);
  const createProjectFromPrompt = async (text: string) => {
    if (!text || !(await workspace.createProject())) return;
    const nodeId = newId("image");
    workspace.setNodes((current) => [...current, {
      id: nodeId,
      type: "image",
      position: { x: 360, y: 280 },
      selected: true,
      data: {
        title: "图片生成",
        body: text,
        image: "",
        status: "needs-setup",
        metadata: { capability: "text-to-image", generationKind: "image", taskOwner: "node" },
      },
    }]);
    setSelectedId(nodeId);
    setPage("canvas");
  };
  const queueReviewedTask = useCallback(
    async (
      taskId: string,
      selection?: TaskSelection,
      openQueue = true,
    ): Promise<TaskSnapshot | null> => {
      const task = workspace.nodes.find((node) => node.id === taskId && isExecutableCanvasNode(node));
      const projectId = workspace.project?.id;
      if (!task || !projectId) {
        setToast("项目或任务已不存在，请关闭审阅后重试。");
        return null;
      }
      const review = buildTaskReview(
        task,
        workspace.nodes,
        workspace.edges,
        connections,
        selection,
      );
      const result = buildTaskSnapshot(review, projectId, newId);
      if (!result.snapshot) {
        setToast(result.reason ?? "任务无法冻结。");
        return null;
      }
      try {
        await workspace.saveCurrentProject(projectId);
        const frozen = await queueTaskSnapshot(result.snapshot);
        workspace.applyTaskSnapshot(frozen);
        setToast(openQueue ? "任务已冻结，正在提交生成任务…" : "正在提交生成任务…");
        setReviewTaskId(null);
        if (openQueue) {
          setTaskQueueOpen(true);
          // The review dialog is an explicit user submission.  Freezing the
          // immutable snapshot is still the first step, but it must not leave
          // a paid-media task parked locally with no provider request.
          setAutoExecuteTaskId(taskId);
        }
        return frozen;
      } catch (reason) {
        const existing = (await listProjectTasks(projectId).catch(() => []))
          .filter((snapshot) => snapshot.taskNodeId === taskId)
          .sort(
            (left, right) => Number(right.createdAt) - Number(left.createdAt),
          )[0];
        if (existing) workspace.applyTaskSnapshot(existing);
        setToast(reason instanceof Error ? reason.message : "无法冻结任务。");
        return null;
      }
    },
    [
      connections,
      workspace.edges,
      workspace.applyTaskSnapshot,
      workspace.nodes,
      workspace.project?.id,
      workspace.saveCurrentProject,
    ],
  );
  const cancelFrozenTask = useCallback(
    async (_taskNodeId: string, queuedTaskId: string) => {
      const projectId = workspace.project?.id;
      if (!projectId) {
        setToast("项目尚未载入，无法取消任务。");
        return;
      }
      try {
        workspace.applyTaskSnapshot(
          await cancelQueuedTask(projectId, queuedTaskId),
        );
        setToast("已取消本地待提交任务；没有请求被发送给服务商。");
      } catch (reason) {
        setToast(
          reason instanceof Error ? reason.message : "无法取消本地任务。",
        );
      }
    },
    [workspace.applyTaskSnapshot, workspace.project?.id],
  );
  const runFrozenVisionTask = useCallback(
    async (taskNodeId: string, queuedTaskId: string) => {
      const projectId = workspace.project?.id;
      if (!projectId) {
        setToast("项目尚未载入，无法执行任务。");
        return;
      }
      try {
        workspace.markTaskRunning(taskNodeId, queuedTaskId);
        const result = await runQueuedVisionTask(projectId, queuedTaskId);
        workspace.applyTaskSnapshot(result.snapshot);
        if (
          !workspace.completeVisionTask(
            taskNodeId,
            result.content,
            result.snapshot.id,
          )
        )
          throw new Error("结果已保存，请打开原项目取回分析结果。");
        setToast("图生文已完成，结果已写入当前节点。");
      } catch (reason) {
        const snapshot = (
          await listProjectTasks(projectId).catch(() => [])
        ).find((item) => item.id === queuedTaskId);
        if (snapshot) workspace.applyTaskSnapshot(snapshot);
        setToast(
          reason instanceof Error ? reason.message : "图生文任务执行失败。",
        );
      }
    },
    [
      workspace.completeVisionTask,
      workspace.applyTaskSnapshot,
      workspace.markTaskRunning,
      workspace.project?.id,
    ],
  );
  const runFrozenTextTask = useCallback(
    async (taskNodeId: string, queuedTaskId: string) => {
      const projectId = workspace.project?.id;
      if (!projectId) {
        setToast("项目尚未载入，无法执行任务。");
        return;
      }
      try {
        workspace.markTaskRunning(taskNodeId, queuedTaskId);
        const result = await runQueuedTextTask(projectId, queuedTaskId);
        workspace.applyTaskSnapshot(result.snapshot);
        if (!workspace.completeTextTask(taskNodeId, result.content, result.snapshot.id))
          throw new Error("结果已保存，请打开原项目取回文案结果。");
        setToast("文案生成已完成，结果已写入当前文本节点。");
      } catch (reason) {
        const snapshot = (await listProjectTasks(projectId).catch(() => [])).find((item) => item.id === queuedTaskId);
        if (snapshot) workspace.applyTaskSnapshot(snapshot);
        setToast(reason instanceof Error ? reason.message : "文案任务执行失败。");
      }
    },
    [workspace.completeTextTask, workspace.applyTaskSnapshot, workspace.markTaskRunning, workspace.project?.id],
  );
  const { run: invokeFrozenImageTask, busy: busyImageTasks } =
    useImageTaskExecution({
      projectId: workspace.project?.id,
      onSnapshot: workspace.applyTaskSnapshot,
      onComplete: workspace.completeImageTask,
      onNotice: setToast,
    });
  const { run: invokeFrozenVideoTask, busy: busyVideoTasks } =
    useVideoTaskExecution({
      projectId: workspace.project?.id,
      onSnapshot: workspace.applyTaskSnapshot,
      onComplete: workspace.completeVideoTask,
      onNotice: setToast,
    });
  const runFrozenImageTask = useCallback((taskNodeId: string, queuedTaskId: string) => {
    workspace.markTaskRunning(taskNodeId, queuedTaskId);
    void invokeFrozenImageTask(taskNodeId, queuedTaskId);
  }, [invokeFrozenImageTask, workspace.markTaskRunning]);
  const runFrozenVideoTask = useCallback((taskNodeId: string, queuedTaskId: string) => {
    workspace.markTaskRunning(taskNodeId, queuedTaskId);
    void invokeFrozenVideoTask(taskNodeId, queuedTaskId);
  }, [invokeFrozenVideoTask, workspace.markTaskRunning]);

  const executeFrozenTask = useCallback(
    (taskNodeId: string, queuedTaskId: string, capability: TaskSnapshot["capability"]) => {
      if (capability === "text-to-text") {
        void runFrozenTextTask(taskNodeId, queuedTaskId);
      } else if (capability === "image-to-text") {
        void runFrozenVisionTask(taskNodeId, queuedTaskId);
      } else if (capability === "text-to-image" || capability === "image-inpaint") {
        void runFrozenImageTask(taskNodeId, queuedTaskId);
      } else if (capability === "text-to-video" || capability === "image-to-video") {
        void runFrozenVideoTask(taskNodeId, queuedTaskId);
      } else {
        setToast("该节点没有可执行的本地 Adapter。");
      }
    },
    [runFrozenImageTask, runFrozenTextTask, runFrozenVideoTask, runFrozenVisionTask],
  );

  // A queued capacity retry and an already-submitted remote media task both
  // survive an app restart. Resume only those explicit lifecycle states: a
  // user may still freeze a draft for later without it being auto-submitted.
  useEffect(() => {
    const projectId = workspace.project?.id;
    if (!projectId) return;
    if (resumedProjectId.current !== projectId) {
      resumedProjectId.current = projectId;
      resumedMediaTaskIds.current.clear();
    }
    for (const task of workspace.nodes.filter(isExecutableCanvasNode)) {
      const capability = task.data.metadata?.capability;
      const queuedTaskId = task.data.metadata?.queuedTaskId;
      const executionStatus = task.data.metadata?.executionStatus;
      const queuedNextPollAt = task.data.metadata?.queuedNextPollAt;
      const remoteTaskId = task.data.metadata?.remoteTaskId;
      const mediaTask = capability === "text-to-image" || capability === "image-inpaint"
        || capability === "text-to-video" || capability === "image-to-video";
      const resumesCapacityQueue = executionStatus === "queued" && typeof queuedNextPollAt === "number";
      const resumesRemoteTask = executionStatus === "running" && typeof remoteTaskId === "string" && remoteTaskId.length > 0;
      if (!mediaTask || typeof queuedTaskId !== "string" || (!resumesCapacityQueue && !resumesRemoteTask)) continue;
      const resumeKey = `${projectId}:${queuedTaskId}`;
      if (resumedMediaTaskIds.current.has(resumeKey)) continue;
      resumedMediaTaskIds.current.add(resumeKey);
      executeFrozenTask(task.id, queuedTaskId, capability);
    }
  }, [executeFrozenTask, workspace.nodes, workspace.project?.id]);

  // The composer arrow is the user's explicit submit intent.  It first
  // persists an immutable local snapshot, then immediately invokes the
  // matching Adapter.  The queue remains available for recovery and manual
  // inspection, but is no longer a second action required to generate.
  useEffect(() => {
    const taskId = autoExecuteTaskId;
    if (!taskId) return;
    setAutoExecuteTaskId(null);
    const task = workspace.nodes.find((node) => node.id === taskId && isExecutableCanvasNode(node));
    if (!task) {
      setToast("生成任务未创建，请检查输入后重试。");
      return;
    }
    const capability = task.data.metadata?.capability;
    if (
      capability !== "text-to-text" &&
      capability !== "text-to-image" &&
      capability !== "image-to-text" &&
      capability !== "image-inpaint" &&
      capability !== "text-to-video" &&
      capability !== "image-to-video"
    ) {
      setToast("该节点没有可执行的本地 Adapter。");
      return;
    }
    const queuedTaskId = task.data.metadata?.queuedTaskId;
    const executionStatus = task.data.metadata?.executionStatus;
    if (
      typeof queuedTaskId === "string"
      && (executionStatus === "queued" || executionStatus === "uploading" || executionStatus === "running")
    ) {
      executeFrozenTask(task.id, queuedTaskId, capability);
      return;
    }
    void (async () => {
      const frozen = await queueReviewedTask(task.id, undefined, false);
      if (frozen) executeFrozenTask(task.id, frozen.id, frozen.capability);
    })();
  }, [autoExecuteTaskId, executeFrozenTask, queueReviewedTask, workspace.nodes]);

  const taskCount = workspace.nodes.filter(isExecutableCanvasNode).length;
  return (
    <main className={`app-shell ${page === "canvas" ? "canvas-mode" : ""}`}>
      {page === "canvas" && (
        <CanvasWorkspace
          projectId={workspace.project?.id ?? "loading"}
          projectName={workspace.project?.name ?? "正在载入项目"}
          projectStatus={workspace.projectStatus}
          projects={workspace.projects}
          onOpenProject={(id) => {
            void workspace.openProject(id);
          }}
          onNewProject={() => {
            void workspace.createProject();
          }}
          viewport={workspace.viewport}
          onViewport={workspace.setViewport}
          nodes={workspace.nodes}
          edges={workspace.edges}
          connections={connections}
          selectedId={selectedId}
          onNodesChange={workspace.onNodesChange}
          onEdgesChange={workspace.onEdgesChange}
          onConnect={workspace.onConnect}
          onSelect={setSelectedId}
          onCreateOrdinaryNode={onCreateOrdinaryNode}
          onCreateLinkedNodeAt={onCreateLinkedNodeAt}
          onUpload={(request) => {
            pendingUpload.current = request;
            fileInput.current?.click();
          }}
          onOpenImageEditor={(nodeId, action) => {
            const source = workspace.nodes.find((node) => node.id === nodeId && node.type === "image");
            if (!source?.data.image) {
              setToast("该图片节点没有可编辑的素材。");
              return;
            }
            if (typeof source.data.metadata?.assetId !== "string") {
              setToast("局部编辑需要已保存到当前项目的原图；请先通过桌面项目重新导入该图片。");
              return;
            }
            const presets = {
              redraw: '',
              erase: '移除蒙版覆盖的对象，并以与周围环境一致的内容自然补全该区域。',
              'multi-angle': '保持人物、动作、主体、环境、光线与色彩不变；仅改变相机角度、镜头焦段和景别，生成空间上合理的新视角。',
              relight: '保持画面构图、主体和所有物体不变；只重塑蒙版区域的光线方向、明暗、色温与边缘光，使其与整体画面自然一致。',
              enhance: '在不改变主体、构图、颜色关系和内容的前提下，提升蒙版区域的清晰度、纹理细节与自然质感。',
              outpaint: '将蒙版区域自然扩展为与原图连续的场景；保持原始主体、构图、光线和风格一致，不出现边框或拼接痕迹。',
              cutout: '移除蒙版区域的背景，只保留未被蒙版覆盖的主体；边缘要干净、自然，不保留背景残片。',
            } as const;
            setInpaintSourceId(nodeId);
            setInpaintInitialInstruction(presets[action]);
            setToast(action === 'redraw' ? '已打开局部重绘：用蒙版圈选要重新生成的区域。' : '已打开图片编辑：用蒙版标记受影响的区域，再创建可审阅的局部编辑任务。');
          }}
          onLocalMediaOperation={(nodeId, action) => {
            const source = workspace.nodes.find((node) => node.id === nodeId && (node.type === 'image' || node.type === 'video'));
            if (!source?.data.image) {
              setToast('该节点没有可处理的媒体内容。');
              return;
            }
            if ((action === 'video-frame') !== (source.type === 'video')) {
              setToast(action === 'video-frame' ? '只能从视频节点抽取帧。' : '该本地图片工具只能处理图片节点。');
              return;
            }
            setLocalMediaOperation({ nodeId, action });
          }}
          onSaveMediaToLibrary={(nodeId) => {
            void workspace.saveNodeToMediaLibrary(nodeId).then((saved) => {
              if (saved) setMediaLibraryOpen(true);
            });
          }}
          onOpenMediaLibrary={() => setMediaLibraryOpen(true)}
          onBack={() => setPage("library")}
          onSettings={() => setPage("settings")}
          onRename={() => workspace.project && setRenameTarget({ id: workspace.project.id, name: workspace.project.name })}
          onAddTextNode={workspace.addTextNode}
          onCreateTextGeneration={(sourceId) => Boolean(createTextGenerationTask(sourceId))}
          onCreateImageGeneration={(sourceId) => Boolean(createImageGenerationTask(sourceId))}
          onReviewTask={(taskId) => {
            if (!workspace.nodes.some((node) => node.id === taskId && isExecutableCanvasNode(node))) {
              setToast("任务节点已不存在，无法开始生成。");
              return false;
            }
            setSelectedId(taskId);
            setAutoExecuteTaskId(taskId);
            return true;
          }}
          onUpdateNodeData={workspace.updateNodeData}
          onFocusNotice={setToast}
          onCommitFocusDependencies={(sourceNodeId: string, marks: FocusMark[]) => {
            workspace.setEdges((current) => focusExitEdges(current, sourceNodeId, marks, newId));
          }}
          onUndo={workspace.undo}
          onRedo={workspace.redo}
          canUndo={workspace.canUndo}
          canRedo={workspace.canRedo}
          queueCount={taskCount}
          onOpenQueue={() => setTaskQueueOpen(true)}
        />
      )}
      {page === "library" && (
        <LibraryPage
          projects={workspace.projects}
          onOpen={openProject}
          onNew={createProject}
          onCreateWithPrompt={createProjectFromPrompt}
          onCanvas={() => {
            if (workspace.project) setPage("canvas")
            else setToast("请先新建或打开一个项目。")
          }}
          onSettings={() => setPage("settings")}
          onRenameProject={(project) => setRenameTarget({ id: project.id, name: project.name })}
          onDeleteProject={(project) => workspace.deleteStoredProject(project.id)}
        />
      )}
      {page === "settings" && (
        <SettingsPage
          connections={connections}
          onAdd={createConnection}
          onTest={testConnection}
          onToggle={toggleConnection}
          onRemove={deleteConnection}
          onBack={() => setPage("canvas")}
          createId={() => newId("connection")}
        />
      )}
      <input
        ref={fileInput}
        className="sr-only"
        type="file"
        accept="image/jpeg,image/png,image/webp,image/gif,video/mp4,video/quicktime"
        onChange={(event) => {
          const file = event.target.files?.[0];
          const request = pendingUpload.current;
          pendingUpload.current = undefined;
          if (file && request?.nodeId) void workspace.replaceMediaAsset(file, request.nodeId);
          else if (file) void workspace.addImageAsset(file, request?.position);
          event.target.value = "";
        }}
      />
      {toast && (
        <div className="toast" role="status">
          <IconCheck size={16} />
          <span className="toast-message">{toast.message}</span>
          <button onClick={dismissToast} title="关闭">
            <IconX size={16} />
          </button>
        </div>
      )}
      {taskQueueOpen && (
        <TaskQueue
          busyTaskIds={new Set([...busyImageTasks, ...busyVideoTasks])}
          nodes={workspace.nodes}
          connections={connections}
          onClose={() => setTaskQueueOpen(false)}
          onOpenSettings={() => {
            setTaskQueueOpen(false);
            setPage("settings");
          }}
          onReview={(taskId) => {
            setTaskQueueOpen(false);
            setReviewTaskId(taskId);
          }}
          onCancel={(taskNodeId, queuedTaskId) =>
            void cancelFrozenTask(taskNodeId, queuedTaskId)
          }
          onRunText={(taskNodeId, queuedTaskId) =>
            void runFrozenTextTask(taskNodeId, queuedTaskId)
          }
          onRunVision={(taskNodeId, queuedTaskId) =>
            void runFrozenVisionTask(taskNodeId, queuedTaskId)
          }
          onRunImage={(taskNodeId, queuedTaskId) =>
            void runFrozenImageTask(taskNodeId, queuedTaskId)
          }
          onRunVideo={(taskNodeId, queuedTaskId) =>
            void runFrozenVideoTask(taskNodeId, queuedTaskId)
          }
        />
      )}
      {reviewTaskId && (
        <TaskReviewDialog
          taskId={reviewTaskId}
          nodes={workspace.nodes}
          edges={workspace.edges}
          connections={connections}
          onClose={() => setReviewTaskId(null)}
          onOpenSettings={() => {
            setReviewTaskId(null);
            setPage("settings");
          }}
          onQueue={queueReviewedTask}
        />
      )}
      {visionSourceId && (() => {
        const source = workspace.nodes.find((node) => node.id === visionSourceId && node.type === "image");
        return source?.data.image ? <VisionModal image={source.data.image} onClose={() => setVisionSourceId(null)} onCreate={(draft) => { createVisionTask(visionSourceId, draft); }} /> : null;
      })()}
      {inpaintSourceId && (() => {
        const source = workspace.nodes.find((node) => node.id === inpaintSourceId && node.type === "image");
        return source?.data.image ? <InpaintModal image={source.data.image} initialInstruction={inpaintInitialInstruction} onClose={() => setInpaintSourceId(null)} onSubmit={createInpaintTask} /> : null;
      })()}
      {localMediaOperation && (() => {
        const source = workspace.nodes.find((node) => node.id === localMediaOperation.nodeId && (node.type === 'image' || node.type === 'video'));
        return source?.data.image ? <LocalMediaOperationModal
          image={source.data.image}
          mediaKind={source.type === 'video' ? 'video' : 'image'}
          action={localMediaOperation.action}
          onClose={() => setLocalMediaOperation(null)}
          onSubmit={createLocalMediaDerivatives}
        /> : null;
      })()}
      {mediaLibraryOpen && workspace.project && (
        <ProjectMediaLibraryModal
          projectId={workspace.project.id}
          assets={workspace.project.mediaLibrary ?? []}
          onClose={() => setMediaLibraryOpen(false)}
          onInsert={workspace.addMediaLibraryAssetToCanvas}
        />
      )}
      {renameTarget && (
        <ProjectNameDialog
          initialName={renameTarget.name}
          onClose={() => setRenameTarget(null)}
          onSave={(name) => workspace.renameStoredProject(renameTarget.id, name)}
        />
      )}
    </main>
  );
}
