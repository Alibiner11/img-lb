//! Project-scoped task snapshot storage.
//!
//! Native task persistence and execution boundary. Renderer IPC is limited to
//! approved lifecycle commands; credentials and asset bytes stay here.

use crate::{
    adapter_registry, deepseek_chat, project_store, project_store::ProjectDocument, provider_store,
};
use base64::{engine::general_purpose::STANDARD, Engine as _};
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::{
    collections::HashSet,
    fs,
    io::Cursor,
    path::PathBuf,
    time::{SystemTime, UNIX_EPOCH},
};
use tauri::{AppHandle, Manager};

const TASKS_DIRECTORY: &str = "tasks";
const TASK_SCHEMA_VERSION: u16 = 1;
const MAX_INPUTS: usize = 64;
const MAX_PROMPT_CHARS: usize = 10_000;
const MAX_TASKS_PER_PROJECT: usize = 5_000;
const MAX_PROVIDER_IMAGE_BASE64_CHARS: usize = 40 * 1024 * 1024;
const RATE_LIMIT_INITIAL_BACKOFF_MS: u64 = 30_000;
const RATE_LIMIT_MAX_BACKOFF_MS: u64 = 5 * 60_000;
// Decoding happens before a paid edit request. Bound decompressed mask memory
// even when the compressed project asset is below the normal 30 MB limit.
const MAX_INPAINT_PIXELS: u64 = 16 * 1024 * 1024;

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskSnapshot {
    pub schema_version: u16,
    pub id: String,
    pub project_id: String,
    pub task_node_id: String,
    pub capability: String,
    pub connection_id: String,
    pub model_id: String,
    pub created_at: String,
    pub updated_at: String,
    pub status: TaskStatus,
    #[serde(default)]
    pub remote_task_id: Option<String>,
    /// Some documented providers require polling the opaque URL returned on
    /// submission. It is constrained by that adapter before persistence.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub remote_poll_url: Option<String>,
    #[serde(default)]
    pub error: Option<String>,
    #[serde(default)]
    pub request: Option<TaskRequest>,
    pub inputs: Vec<TaskInputSnapshot>,
    #[serde(default)]
    pub execution_target: Option<ExecutionTarget>,
    #[serde(default)]
    pub next_poll_at: Option<u64>,
    /// Set only after a media task is blocked by its model lane. It is the
    /// durable FIFO ticket, rather than the time at which a user happened to
    /// create a draft.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub capacity_queue_entered_at: Option<String>,
    /// A best-effort current position among tasks waiting for this same model.
    /// It is refreshed by the task's normal retry, so it is never used as the
    /// authority for scheduling.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub capacity_queue_position: Option<u32>,
    /// A provider 429 temporarily cools down the entire model lane. The
    /// marker lives with the task record so it survives an app restart.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rate_limited_until: Option<u64>,
    #[serde(default, skip_serializing_if = "is_zero")]
    pub rate_limit_attempts: u8,
    #[serde(default)]
    pub output: Option<ImageOutput>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text_output: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ExecutionTarget {
    pub protocol: String,
    pub base_url: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImageOutput {
    pub asset_id: String,
    pub media_type: String,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum TaskStatus {
    Queued,
    Uploading,
    Running,
    Completed,
    Failed,
    Cancelled,
    Reauthorize,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskInputSnapshot {
    pub node_id: String,
    pub kind: TaskInputKind,
    pub text: Option<String>,
    pub asset_id: Option<String>,
    pub media_type: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum TaskInputKind {
    Text,
    Image,
    Video,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "kebab-case", tag = "kind")]
pub enum TaskRequest {
    #[serde(alias = "textGeneration")]
    TextGeneration { prompt: String, mode: String },
    #[serde(alias = "visionAnalysis")]
    VisionAnalysis { mode: String, language: String },
    #[serde(alias = "imageGeneration")]
    ImageGeneration {
        prompt: String,
        #[serde(
            default,
            skip_serializing_if = "crate::async_images::ImageOptions::is_empty"
        )]
        options: crate::async_images::ImageOptions,
    },
    #[serde(alias = "imageInpaint")]
    ImageInpaint {
        prompt: String,
        #[serde(rename = "maskAssetId")]
        mask_asset_id: String,
        #[serde(
            default,
            rename = "compositePreviewAssetId",
            skip_serializing_if = "Option::is_none"
        )]
        composite_preview_asset_id: Option<String>,
    },
    #[serde(alias = "videoGeneration")]
    VideoGeneration {
        prompt: String,
        mode: String,
        #[serde(default)]
        options: crate::async_video::VideoOptions,
    },
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VisionExecutionResult {
    pub snapshot: TaskSnapshot,
    pub content: String,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TextExecutionResult {
    pub snapshot: TaskSnapshot,
    pub content: String,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImageExecutionResult {
    pub snapshot: TaskSnapshot,
    pub asset_id: Option<String>,
    pub media_type: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VideoExecutionResult {
    pub snapshot: TaskSnapshot,
    pub asset_id: Option<String>,
    pub media_type: Option<String>,
}

/// Persists a frozen work item after the host has validated the adapter,
/// connection, model, and uniqueness of the canvas task's active attempt.
pub fn queue(
    app: &AppHandle,
    snapshot: &TaskSnapshot,
    project: &ProjectDocument,
) -> Result<TaskSnapshot, String> {
    let _operation = task_operation(&snapshot.project_id, &snapshot.id)?;
    validate_snapshot(snapshot)?;
    let _queue_operation = crate::operation_lock::OperationLock::acquire(format!(
        "task-queue:{}",
        snapshot.project_id
    ))?;
    if snapshot.status != TaskStatus::Queued {
        return Err("新任务快照只能以 queued 状态创建。".into());
    }
    if snapshot.remote_task_id.is_some()
        || snapshot.execution_target.is_some()
        || snapshot.output.is_some()
        || snapshot.text_output.is_some()
        || snapshot.next_poll_at.is_some()
        || snapshot.capacity_queue_entered_at.is_some()
        || snapshot.capacity_queue_position.is_some()
        || snapshot.rate_limited_until.is_some()
        || snapshot.rate_limit_attempts != 0
    {
        return Err("新任务不能携带服务商任务 ID、执行目标或输出结果。".into());
    }
    validate_project_inputs(snapshot, project)?;
    validate_consumed_inputs(snapshot)?;
    validate_inpaint_mask_asset(app, snapshot)?;
    let existing = list(app, &snapshot.project_id)?;
    validate_new_attempt(snapshot, &existing)?;
    let connection = provider_store::validate_queue_target(
        app,
        &snapshot.connection_id,
        &snapshot.model_id,
        &snapshot.capability,
    )?;
    if !adapter_registry::supports_queue(&connection.protocol, &snapshot.capability) {
        return Err("所选连接没有已注册的本地队列 Adapter，不能冻结任务。".into());
    }
    validate_image_request(&connection, snapshot)?;
    let path = task_path(app, &snapshot.project_id, &snapshot.id)?;
    if path.exists() {
        return Err("任务快照 ID 已存在，未覆盖已有队列记录。".into());
    }
    let mut frozen = snapshot.clone();
    let previous_time = existing
        .iter()
        .filter_map(|item| item.created_at.parse::<u64>().ok())
        .max()
        .unwrap_or(0);
    frozen.created_at = now_millis()
        .parse::<u64>()
        .unwrap_or(0)
        .max(previous_time.saturating_add(1))
        .to_string();
    frozen.updated_at = frozen.created_at.clone();
    frozen.execution_target = Some(execution_target(&connection));
    write_snapshot(&path, &frozen)?;
    Ok(frozen)
}

pub fn cancel_queued(
    app: &AppHandle,
    project_id: &str,
    task_id: &str,
) -> Result<TaskSnapshot, String> {
    let _operation = task_operation(project_id, task_id)?;
    let path = task_path(app, project_id, task_id)?;
    let mut snapshot = read_snapshot(&path)?;
    cancel_snapshot(&mut snapshot)?;
    write_snapshot(&path, &snapshot)?;
    Ok(snapshot)
}

pub fn list(app: &AppHandle, project_id: &str) -> Result<Vec<TaskSnapshot>, String> {
    validate_id(project_id, "项目")?;
    let root = tasks_root(app, project_id)?;
    let entries = match fs::read_dir(root) {
        Ok(entries) => entries,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(error) => return Err(format!("读取任务队列失败：{error}")),
    };
    let mut snapshots = Vec::new();
    for entry in entries.take(MAX_TASKS_PER_PROJECT + 1) {
        let entry = entry.map_err(|error| format!("读取任务记录失败：{error}"))?;
        let path = entry.path();
        if !entry
            .file_type()
            .map_err(|error| error.to_string())?
            .is_file()
            || path.extension().and_then(|value| value.to_str()) != Some("json")
        {
            continue;
        }
        snapshots.push(read_snapshot(&path)?);
    }
    if snapshots.len() > MAX_TASKS_PER_PROJECT {
        return Err("项目任务数量超过 MVP 限制。".into());
    }
    snapshots.sort_by(|left, right| right.updated_at.cmp(&left.updated_at));
    Ok(snapshots)
}

/// A project delete must not race a queued or remotely resumable task: its
/// assets and task receipt live together under that project's private root.
pub fn has_active_tasks(app: &AppHandle, project_id: &str) -> Result<bool, String> {
    Ok(list(app, project_id)?
        .iter()
        .any(|task| blocks_project_deletion(&task.status)))
}

pub fn run_queued_vision(
    app: &AppHandle,
    project: &ProjectDocument,
    task_id: &str,
) -> Result<VisionExecutionResult, String> {
    let _operation = task_operation(&project.id, task_id)?;
    let path = task_path(app, &project.id, task_id)?;
    let mut snapshot = read_snapshot(&path)?;
    if snapshot.status == TaskStatus::Completed {
        let content = snapshot
            .text_output
            .clone()
            .ok_or("旧任务缺少已保存的分析结果。")?;
        return Ok(VisionExecutionResult { snapshot, content });
    }
    if snapshot.status != TaskStatus::Queued {
        return Err("只能执行本地待提交任务。".into());
    }
    validate_project_inputs(&snapshot, project)?;
    validate_consumed_inputs(&snapshot)?;
    let connection = provider_store::validate_queue_target(
        app,
        &snapshot.connection_id,
        &snapshot.model_id,
        &snapshot.capability,
    )?;
    if !matches!(
        connection.protocol.as_str(),
        "deepseek-chat"
            | "openai-compatible-vision"
            | "gemini-generate-content"
            | "anthropic-messages"
    ) || !adapter_registry::supports_queue(&connection.protocol, &snapshot.capability)
    {
        return Err("所选连接没有可执行的视觉 Adapter。".into());
    }
    validate_execution_target(&snapshot, &connection)?;
    let (mode, language) = match snapshot.request.clone() {
        Some(TaskRequest::VisionAnalysis { mode, language }) => (mode, language),
        _ => return Err("图生文任务缺少请求参数。".into()),
    };
    let image = snapshot
        .inputs
        .iter()
        .find(|input| input.kind == TaskInputKind::Image)
        .ok_or("图生文任务缺少项目图片输入。")?;
    let asset_id = image.asset_id.as_deref().ok_or("图生文素材引用无效。")?;
    let media_type = image.media_type.as_deref().ok_or("图生文素材类型无效。")?;
    snapshot.status = TaskStatus::Running;
    snapshot.updated_at = now_millis();
    write_snapshot(&path, &snapshot)?;
    let outcome = match connection.protocol.as_str() {
        "deepseek-chat" => execute_deepseek_vision(
            app,
            &connection,
            &snapshot,
            asset_id,
            media_type,
            &mode,
            &language,
        ),
        "openai-compatible-vision" => execute_openai_compatible_vision(
            app,
            &connection,
            &snapshot,
            asset_id,
            media_type,
            &mode,
            &language,
        ),
        "gemini-generate-content" => execute_gemini_vision(
            app,
            &connection,
            &snapshot,
            asset_id,
            media_type,
            &mode,
            &language,
        ),
        "anthropic-messages" => execute_anthropic_vision(
            app,
            &connection,
            &snapshot,
            asset_id,
            media_type,
            &mode,
            &language,
        ),
        _ => Err("所选连接没有可执行的视觉 Adapter。".into()),
    };
    match outcome {
        Ok(content) => {
            snapshot.text_output = Some(content.clone());
            snapshot.status = TaskStatus::Completed;
            snapshot.error = None;
            snapshot.updated_at = now_millis();
            write_snapshot(&path, &snapshot)?;
            Ok(VisionExecutionResult { snapshot, content })
        }
        Err(error) => {
            snapshot.status = TaskStatus::Failed;
            snapshot.error = Some(error.clone());
            snapshot.updated_at = now_millis();
            write_snapshot(&path, &snapshot)?;
            Err(error)
        }
    }
}

fn execute_deepseek_vision(
    app: &AppHandle,
    connection: &provider_store::ProviderConnection,
    snapshot: &TaskSnapshot,
    asset_id: &str,
    media_type: &str,
    mode: &str,
    language: &str,
) -> Result<String, String> {
    let bytes = project_store::read_asset_bytes(app, &snapshot.project_id, asset_id, media_type)?;
    let prompt = vision_instruction(mode)?;
    let api_key = provider_store::read_api_key(app, &connection.id)?;
    deepseek_chat::analyze_image(
        connection,
        &api_key,
        &snapshot.model_id,
        prompt,
        language,
        media_type,
        &bytes,
    )
}

/// Executes one frozen DeepSeek text task. The task is synchronous and has no
/// provider-side query endpoint, so an interrupted request is never retried
/// automatically: the user must inspect the provider record before creating a
/// fresh task.
pub fn run_queued_text(
    app: &AppHandle,
    project: &ProjectDocument,
    task_id: &str,
) -> Result<TextExecutionResult, String> {
    let _operation = task_operation(&project.id, task_id)?;
    let path = task_path(app, &project.id, task_id)?;
    let mut snapshot = read_snapshot(&path)?;
    if snapshot.status == TaskStatus::Completed {
        let content = snapshot
            .text_output
            .clone()
            .ok_or("旧文案任务缺少已保存的结果。")?;
        return Ok(TextExecutionResult { snapshot, content });
    }
    if snapshot.status != TaskStatus::Queued {
        return Err("文案任务不能自动重复提交；请先核对 DeepSeek 请求记录。".into());
    }
    validate_project_inputs(&snapshot, project)?;
    validate_consumed_inputs(&snapshot)?;
    let connection = provider_store::validate_queue_target(
        app,
        &snapshot.connection_id,
        &snapshot.model_id,
        &snapshot.capability,
    )?;
    if connection.protocol != crate::deepseek_chat::PROTOCOL
        || !adapter_registry::supports_queue(&connection.protocol, &snapshot.capability)
    {
        return Err("所选连接没有可执行的 DeepSeek 文案 Adapter。".into());
    }
    validate_execution_target(&snapshot, &connection)?;
    let (prompt, mode) = match snapshot.request.clone() {
        Some(TaskRequest::TextGeneration { prompt, mode }) => (prompt, mode),
        _ => return Err("文案任务缺少已冻结的模式或提示词。".into()),
    };
    snapshot.status = TaskStatus::Running;
    snapshot.execution_target = Some(execution_target(&connection));
    snapshot.error = None;
    snapshot.updated_at = now_millis();
    write_snapshot(&path, &snapshot)?;
    let outcome = (|| {
        let key = provider_store::read_api_key(app, &connection.id)?;
        crate::deepseek_chat::generate(&connection, &key, &snapshot.model_id, &prompt, &mode)
    })();
    match outcome {
        Ok(content) => {
            snapshot.text_output = Some(content.clone());
            snapshot.status = TaskStatus::Completed;
            snapshot.error = None;
            snapshot.updated_at = now_millis();
            write_snapshot(&path, &snapshot)?;
            Ok(TextExecutionResult { snapshot, content })
        }
        Err(error) => {
            snapshot.status = TaskStatus::Failed;
            snapshot.error = Some(error.clone());
            snapshot.updated_at = now_millis();
            write_snapshot(&path, &snapshot)?;
            Err(error)
        }
    }
}

/// One durable image lifecycle step. The host enforces the poll deadline;
/// calling this command again can only query the saved remote task ID.
pub fn run_queued_image(
    app: &AppHandle,
    project: &ProjectDocument,
    task_id: &str,
) -> Result<ImageExecutionResult, String> {
    let _operation = task_operation(&project.id, task_id)?;
    let path = task_path(app, &project.id, task_id)?;
    let mut snapshot = read_snapshot(&path)?;
    if snapshot.status == TaskStatus::Completed {
        return image_execution_result(snapshot);
    }
    // The asset rename may have succeeded before a crash interrupted the final
    // snapshot write. Recover locally even if the provider URL has expired.
    if snapshot.status == TaskStatus::Running
        && matches!(
            snapshot.capability.as_str(),
            "text-to-image" | "image-inpaint"
        )
    {
        if let Ok(bytes) =
            project_store::read_asset_bytes(app, &snapshot.project_id, &snapshot.id, "image/png")
        {
            recover_image_output(&mut snapshot, &bytes)?;
            write_snapshot(&path, &snapshot)?;
            return image_execution_result(snapshot);
        }
    }
    if snapshot.status != TaskStatus::Queued
        && !(snapshot.status == TaskStatus::Running && snapshot.remote_task_id.is_some())
    {
        return Err("该任务不能重新提交；请检查服务商任务记录。".into());
    }
    let connection = if snapshot.remote_task_id.is_some() {
        provider_store::validate_resume_connection(app, &snapshot.connection_id)?
    } else {
        provider_store::validate_queue_target(
            app,
            &snapshot.connection_id,
            &snapshot.model_id,
            &snapshot.capability,
        )?
    };
    if !adapter_registry::supports_queue(&connection.protocol, &snapshot.capability)
        || !matches!(
            snapshot.capability.as_str(),
            "text-to-image" | "image-inpaint"
        )
    {
        return Err("所选连接没有可执行的图片 Adapter。".into());
    }
    validate_execution_target(&snapshot, &connection)?;
    validate_image_request(&connection, &snapshot)?;
    // Inputs are frozen. Once submitted, editing/deleting a source must not
    // prevent retrieving an already paid output.
    if snapshot.status == TaskStatus::Queued {
        validate_project_inputs(&snapshot, project)?;
        validate_consumed_inputs(&snapshot)?;
        validate_inpaint_mask_asset(app, &snapshot)?;
    }
    let request = snapshot
        .request
        .clone()
        .ok_or("图片任务缺少已冻结的提示词。")?;
    if snapshot
        .next_poll_at
        .is_some_and(|deadline| deadline > now_millis().parse::<u64>().unwrap_or(0))
    {
        return image_execution_result(snapshot);
    }
    // A model-wide submission lock makes the count-and-persist step atomic
    // across task nodes and projects. A full lane remains queued rather than
    // turning normal capacity pressure into a failed or duplicate request.
    let submission_lock = if snapshot.remote_task_id.is_none() {
        match acquire_model_submission_slot(app, &connection, &mut snapshot, &path)? {
            MediaSubmissionSlot::Acquired(lock) => Some(lock),
            MediaSubmissionSlot::WaitForCapacity => {
                return image_execution_result(snapshot);
            }
        }
    } else {
        None
    };
    let asynchronous = crate::async_images::supports(&connection.protocol)
        || connection.protocol == crate::bfl_images::PROTOCOL;
    snapshot.status = TaskStatus::Running;
    snapshot.execution_target = Some(execution_target(&connection));
    snapshot.error = None;
    clear_model_queue_state(&mut snapshot);
    snapshot.updated_at = now_millis();
    write_snapshot(&path, &snapshot)?;
    // The persisted Running snapshot is now the durable capacity reservation;
    // release the short critical section before a potentially long provider
    // request. A competing submit observes it while holding the same lock.
    drop(submission_lock);
    let outcome = (|| -> Result<Option<(String, Vec<u8>)>, String> {
        if !asynchronous {
            return match (&connection.protocol[..], &request) {
                ("gemini-generate-content", TaskRequest::ImageGeneration { prompt, .. }) => {
                    execute_gemini_image_generation(app, &connection, &snapshot.model_id, prompt)
                        .map(Some)
                }
                ("gemini-interactions-image", TaskRequest::ImageGeneration { prompt, options }) => {
                    if !options.is_empty() {
                        return Err("Nano Banana 当前 Canvas 适配器不接受未映射的图片参数。".into());
                    }
                    let key = provider_store::read_api_key(app, &connection.id)?;
                    crate::gemini_interactions_image::generate(
                        &connection,
                        &key,
                        &snapshot.model_id,
                        prompt,
                    )
                    .map(Some)
                }
                ("openai-compatible-images", TaskRequest::ImageGeneration { prompt, options }) => {
                    execute_openai_compatible_image_generation(
                        app,
                        &connection,
                        &snapshot.model_id,
                        prompt,
                        options,
                    )
                    .map(Some)
                }
                (
                    "volcengine-seedream-images",
                    TaskRequest::ImageGeneration { prompt, options },
                ) => {
                    let key = provider_store::read_api_key(app, &connection.id)?;
                    let url = crate::volcengine_seedream::generate(
                        &connection,
                        &key,
                        &snapshot.model_id,
                        prompt,
                        options,
                    )?;
                    crate::async_images::download(&url).map(Some)
                }
                (
                    "openai-compatible-images",
                    TaskRequest::ImageInpaint {
                        prompt,
                        mask_asset_id,
                        ..
                    },
                ) => execute_openai_compatible_image_inpaint(
                    app,
                    &connection,
                    &snapshot,
                    &snapshot.model_id,
                    prompt,
                    mask_asset_id,
                )
                .map(Some),
                _ => Err("所选连接不支持该图片任务请求。".into()),
            };
        }
        let key = provider_store::read_api_key(app, &connection.id)?;
        if snapshot.remote_task_id.is_none() {
            let remote_id = match &request {
                TaskRequest::ImageGeneration { prompt, options } => {
                    if connection.protocol == crate::bfl_images::PROTOCOL {
                        let submission = crate::bfl_images::submit(
                            &connection,
                            &key,
                            &snapshot.model_id,
                            prompt,
                            options,
                        )?;
                        snapshot.remote_poll_url = Some(submission.polling_url);
                        submission.id
                    } else {
                        let mut references = options.reference_urls.clone();
                        // Load and check all local inputs before the first upload.
                        let images = snapshot
                            .inputs
                            .iter()
                            .filter(|input| input.kind == TaskInputKind::Image)
                            .map(|input| {
                                let media_type =
                                    input.media_type.as_deref().ok_or("参考图类型无效。")?;
                                let bytes = project_store::read_asset_bytes(
                                    app,
                                    &snapshot.project_id,
                                    input.asset_id.as_deref().ok_or("参考图素材引用无效。")?,
                                    media_type,
                                )?;
                                if bytes.len() > 10 * 1024 * 1024 {
                                    return Err("ToAPIs 参考图不能超过 10 MB。".into());
                                }
                                Ok((media_type, bytes))
                            })
                            .collect::<Result<Vec<_>, String>>()?;
                        for (media_type, bytes) in images {
                            references.push(crate::async_images::upload_reference(
                                &connection,
                                &key,
                                media_type,
                                bytes,
                            )?);
                        }
                        let body = crate::async_images::payload(
                            &connection.protocol,
                            &snapshot.model_id,
                            prompt,
                            options,
                            &references,
                        )?;
                        crate::async_images::submit(&connection, &key, &snapshot.model_id, &body)?
                    }
                }
                TaskRequest::ImageInpaint {
                    prompt,
                    mask_asset_id,
                    ..
                } if connection.protocol == crate::async_images::TOAPIS => {
                    let source = snapshot
                        .inputs
                        .first()
                        .filter(|input| input.kind == TaskInputKind::Image)
                        .ok_or("局部重绘缺少来源图片。")?;
                    let source_media_type =
                        source.media_type.as_deref().ok_or("来源图片类型无效。")?;
                    let source_bytes = project_store::read_asset_bytes(
                        app,
                        &snapshot.project_id,
                        source.asset_id.as_deref().ok_or("来源图片素材引用无效。")?,
                        source_media_type,
                    )?;
                    let mask_bytes = project_store::read_asset_bytes(
                        app,
                        &snapshot.project_id,
                        mask_asset_id,
                        "image/png",
                    )?;
                    validate_inpaint_asset_pair(&source_bytes, source_media_type, &mask_bytes)?;
                    // Validate both inputs before the first upload. Otherwise an oversized
                    // mask would leave an unnecessary source upload at the provider.
                    crate::async_images::validate_upload_image_bytes(&source_bytes)?;
                    crate::async_images::validate_upload_image_bytes(&mask_bytes)?;
                    let source_url = crate::async_images::upload_reference(
                        &connection,
                        &key,
                        source_media_type,
                        source_bytes,
                    )?;
                    let mask_url = crate::async_images::upload_reference(
                        &connection,
                        &key,
                        "image/png",
                        mask_bytes,
                    )?;
                    let body = crate::async_images::inpaint_payload(
                        &snapshot.model_id,
                        prompt,
                        &source_url,
                        &mask_url,
                    )?;
                    crate::async_images::submit(&connection, &key, &snapshot.model_id, &body)?
                }
                _ => return Err("所选连接不支持该异步图片任务请求。".into()),
            };
            snapshot.remote_task_id = Some(remote_id);
            snapshot.next_poll_at = Some(poll_deadline(6_000));
            // Persist immediately before any subsequent request.
            write_snapshot(&path, &snapshot)?;
            return Ok(None);
        }
        snapshot.next_poll_at = Some(poll_deadline(6_000));
        write_snapshot(&path, &snapshot)?;
        let poll = if connection.protocol == crate::bfl_images::PROTOCOL {
            crate::bfl_images::poll(
                &connection,
                &key,
                snapshot.remote_task_id.as_deref().unwrap(),
                snapshot
                    .remote_poll_url
                    .as_deref()
                    .ok_or("BFL 任务缺少已冻结的轮询地址，不能安全重构或重新提交。")?,
            )?
        } else {
            crate::async_images::poll(
                &connection,
                &key,
                snapshot.remote_task_id.as_deref().unwrap(),
            )?
        };
        match poll {
            crate::async_images::PollResult::Pending(delay) => {
                snapshot.next_poll_at = Some(poll_deadline(delay));
                Ok(None)
            }
            crate::async_images::PollResult::Failed => {
                snapshot.status = TaskStatus::Failed;
                Err("服务商报告图片生成失败，请检查控制台任务详情及退款记录。".into())
            }
            crate::async_images::PollResult::Completed(url) => {
                crate::async_images::download(&url).map(Some)
            }
        }
    })();
    match outcome {
        Ok(Some((media_type, bytes))) => {
            // Recover the window where asset persistence succeeded before the
            // completed snapshot was written; do not overwrite existing assets.
            match project_store::read_asset_bytes(
                app,
                &snapshot.project_id,
                &snapshot.id,
                &media_type,
            ) {
                Ok(existing) if existing == bytes => {}
                _ => {
                    if let Err(error) = project_store::write_generated_image(
                        app,
                        &snapshot.project_id,
                        &snapshot.id,
                        &media_type,
                        &bytes,
                    ) {
                        snapshot.error = Some(error.clone());
                        write_snapshot(&path, &snapshot)?;
                        return Err(error);
                    }
                }
            }
            snapshot.output = Some(ImageOutput {
                asset_id: snapshot.id.clone(),
                media_type,
            });
            snapshot.status = TaskStatus::Completed;
            snapshot.next_poll_at = None;
        }
        Ok(None) => {}
        Err(error) => {
            if is_provider_rate_limited(&error) {
                defer_for_provider_rate_limit(app, &connection, &mut snapshot, &path)?;
                return image_execution_result(snapshot);
            }
            if snapshot.remote_task_id.is_none() {
                snapshot.status = TaskStatus::Failed;
            }
            snapshot.error = Some(error.clone());
            snapshot.updated_at = now_millis();
            write_snapshot(&path, &snapshot)?;
            return Err(error);
        }
    }
    snapshot.updated_at = now_millis();
    write_snapshot(&path, &snapshot)?;
    image_execution_result(snapshot)
}

/// Durable counterpart to the image runner. A video request is submitted at
/// most once: every later invocation only polls the frozen remote task ID and
/// persists the downloaded MP4/MOV into the private project asset directory.
pub fn run_queued_video(
    app: &AppHandle,
    project: &ProjectDocument,
    task_id: &str,
) -> Result<VideoExecutionResult, String> {
    let _operation = task_operation(&project.id, task_id)?;
    let path = task_path(app, &project.id, task_id)?;
    let mut snapshot = read_snapshot(&path)?;
    if snapshot.status == TaskStatus::Completed {
        return video_execution_result(snapshot);
    }
    if snapshot.status == TaskStatus::Running {
        for declared_media_type in ["video/mp4", "video/quicktime"] {
            if let Ok(bytes) = project_store::read_asset_bytes(
                app,
                &snapshot.project_id,
                &snapshot.id,
                declared_media_type,
            ) {
                let media_type = crate::async_video::validate_generated_video(&bytes)?;
                snapshot.output = Some(ImageOutput {
                    asset_id: snapshot.id.clone(),
                    media_type: media_type.into(),
                });
                snapshot.status = TaskStatus::Completed;
                snapshot.next_poll_at = None;
                snapshot.error = None;
                snapshot.updated_at = now_millis();
                write_snapshot(&path, &snapshot)?;
                return video_execution_result(snapshot);
            }
        }
    }
    if snapshot.status != TaskStatus::Queued
        && !(snapshot.status == TaskStatus::Running && snapshot.remote_task_id.is_some())
    {
        return Err("该视频任务不能重新提交；请检查服务商任务记录。".into());
    }
    let connection = if snapshot.remote_task_id.is_some() {
        provider_store::validate_resume_connection(app, &snapshot.connection_id)?
    } else {
        provider_store::validate_queue_target(
            app,
            &snapshot.connection_id,
            &snapshot.model_id,
            &snapshot.capability,
        )?
    };
    if !matches!(
        connection.protocol.as_str(),
        crate::async_video::PROTOCOL
            | crate::gemini_video::PROTOCOL
            | crate::gemini_omni::PROTOCOL
            | crate::bfl_flux3::PROTOCOL
            | crate::volcengine_seedance::PROTOCOL
            | crate::alibaba_wan::PROTOCOL
            | crate::minimax_h3::PROTOCOL
            | crate::minimax_hailuo::PROTOCOL
            | crate::vidu_q3::PROTOCOL
            | crate::pixverse::PROTOCOL
            | crate::xai_grok_video::PROTOCOL
            | crate::toapis_video::PROTOCOL
    ) || !adapter_registry::supports_queue(&connection.protocol, &snapshot.capability)
        || !matches!(
            snapshot.capability.as_str(),
            "text-to-video" | "image-to-video"
        )
    {
        return Err("所选连接没有可执行的异步视频 Adapter。".into());
    }
    validate_execution_target(&snapshot, &connection)?;
    validate_video_request(&snapshot, &connection.protocol)?;
    if snapshot.status == TaskStatus::Queued {
        validate_project_inputs(&snapshot, project)?;
        validate_consumed_inputs(&snapshot)?;
    }
    if snapshot
        .next_poll_at
        .is_some_and(|deadline| deadline > now_millis().parse::<u64>().unwrap_or(0))
    {
        return video_execution_result(snapshot);
    }
    let submission_lock = if snapshot.remote_task_id.is_none() {
        match acquire_model_submission_slot(app, &connection, &mut snapshot, &path)? {
            MediaSubmissionSlot::Acquired(lock) => Some(lock),
            MediaSubmissionSlot::WaitForCapacity => {
                return video_execution_result(snapshot);
            }
        }
    } else {
        None
    };
    snapshot.status = TaskStatus::Running;
    snapshot.execution_target = Some(execution_target(&connection));
    snapshot.error = None;
    clear_model_queue_state(&mut snapshot);
    snapshot.updated_at = now_millis();
    write_snapshot(&path, &snapshot)?;
    drop(submission_lock);
    let outcome = (|| -> Result<Option<(String, Vec<u8>)>, String> {
        let TaskRequest::VideoGeneration {
            prompt,
            mode,
            options,
        } = snapshot
            .request
            .clone()
            .ok_or("视频任务缺少已冻结的提示词。")?
        else {
            return Err("视频任务请求类型无效。".into());
        };
        let key = provider_store::read_api_key(app, &connection.id)?;
        if snapshot.remote_task_id.is_none() {
            if connection.protocol == crate::wuyin_video::PROTOCOL {
                if snapshot
                    .inputs
                    .iter()
                    .any(|input| input.kind == TaskInputKind::Image)
                {
                    return Err("无音科技 Wan 3.0 图生视频需要公开 HTTPS 图片 URL；当前不会上传画布私有图片。".into());
                }
                let body =
                    crate::wuyin_video::payload(&snapshot.model_id, &prompt, &mode, &options)?;
                snapshot.remote_task_id =
                    Some(crate::wuyin_video::submit(&connection, &key, &body)?);
                snapshot.next_poll_at = Some(poll_deadline(6_000));
                write_snapshot(&path, &snapshot)?;
                return Ok(None);
            }
            let images = snapshot
                .inputs
                .iter()
                .filter(|input| input.kind == TaskInputKind::Image)
                .map(|input| {
                    Ok(crate::async_video::ImageInput {
                        media_type: input.media_type.clone().ok_or("图生视频输入类型无效。")?,
                        bytes: project_store::read_asset_bytes(
                            app,
                            &snapshot.project_id,
                            input.asset_id.as_deref().ok_or("图生视频输入素材无效。")?,
                            input
                                .media_type
                                .as_deref()
                                .ok_or("图生视频输入类型无效。")?,
                        )?,
                    })
                })
                .collect::<Result<Vec<_>, String>>()?;
            if connection.protocol == crate::toapis_video::PROTOCOL {
                snapshot.remote_task_id = Some(crate::toapis_video::submit(
                    &connection,
                    &key,
                    &snapshot.model_id,
                    &prompt,
                    &mode,
                    &options,
                    &images,
                )?);
                snapshot.next_poll_at = Some(poll_deadline(6_000));
                write_snapshot(&path, &snapshot)?;
                return Ok(None);
            }
            if connection.protocol == crate::bfl_flux3::PROTOCOL {
                let submission = crate::bfl_flux3::submit(
                    &connection,
                    &key,
                    &snapshot.model_id,
                    &prompt,
                    &mode,
                    &options,
                    &images,
                )?;
                snapshot.remote_task_id = Some(submission.id);
                snapshot.remote_poll_url = Some(submission.polling_url);
                snapshot.next_poll_at = Some(poll_deadline(6_000));
                write_snapshot(&path, &snapshot)?;
                return Ok(None);
            }
            snapshot.remote_task_id = Some(
                if connection.protocol == crate::gemini_video::PROTOCOL {
                    crate::gemini_video::submit(
                        &connection,
                        &key,
                        &snapshot.model_id,
                        &prompt,
                        &mode,
                        &options,
                        &images,
                    )?
                } else if connection.protocol == crate::gemini_omni::PROTOCOL {
                    crate::gemini_omni::submit(
                        &connection,
                        &key,
                        &snapshot.model_id,
                        &prompt,
                        &mode,
                        &options,
                        &images,
                    )?
                } else if connection.protocol == crate::volcengine_seedance::PROTOCOL {
                    if !images.is_empty() {
                        return Err("当前 Doubao Seedance 适配器不能将画布私有图片作为官方视频参考素材上传。".into());
                    }
                    crate::volcengine_seedance::submit(
                        &connection,
                        &key,
                        &snapshot.model_id,
                        &prompt,
                        &mode,
                        &options,
                    )?
                } else if connection.protocol == crate::alibaba_wan::PROTOCOL {
                    crate::alibaba_wan::submit(
                        &connection,
                        &key,
                        &snapshot.model_id,
                        &prompt,
                        &mode,
                        &options,
                        &images,
                    )?
                } else if connection.protocol == crate::minimax_h3::PROTOCOL {
                    if !images.is_empty() {
                        return Err(
                            "当前 MiniMax H3 适配器仅支持文生视频，不能提交画布图片。".into()
                        );
                    }
                    crate::minimax_h3::submit(
                        &connection,
                        &key,
                        &snapshot.model_id,
                        &prompt,
                        &mode,
                        &options,
                    )?
                } else if connection.protocol == crate::minimax_hailuo::PROTOCOL {
                    crate::minimax_hailuo::submit(
                        &connection,
                        &key,
                        &snapshot.model_id,
                        &prompt,
                        &mode,
                        &options,
                        &images,
                    )?
                } else if connection.protocol == crate::vidu_q3::PROTOCOL {
                    crate::vidu_q3::submit(
                        &connection,
                        &key,
                        &snapshot.model_id,
                        &prompt,
                        &mode,
                        &options,
                        &images,
                    )?
                } else if connection.protocol == crate::pixverse::PROTOCOL {
                    crate::pixverse::submit(
                        &connection,
                        &key,
                        &snapshot.model_id,
                        &prompt,
                        &mode,
                        &options,
                        &images,
                    )?
                } else if connection.protocol == crate::xai_grok_video::PROTOCOL {
                    crate::xai_grok_video::submit(
                        &connection,
                        &key,
                        &snapshot.model_id,
                        &prompt,
                        &mode,
                        &options,
                        &images,
                    )?
                } else {
                    let body = crate::async_video::payload(
                        &snapshot.model_id,
                        &prompt,
                        &mode,
                        &options,
                        &images,
                    )?;
                    crate::async_video::submit(&connection, &key, &body)?
                },
            );
            snapshot.next_poll_at = Some(poll_deadline(6_000));
            write_snapshot(&path, &snapshot)?;
            return Ok(None);
        }
        snapshot.next_poll_at = Some(poll_deadline(6_000));
        write_snapshot(&path, &snapshot)?;
        let poll = if connection.protocol == crate::gemini_video::PROTOCOL {
            crate::gemini_video::poll(
                &connection,
                &key,
                snapshot.remote_task_id.as_deref().unwrap(),
            )?
        } else if connection.protocol == crate::gemini_omni::PROTOCOL {
            crate::gemini_omni::poll(
                &connection,
                &key,
                snapshot.remote_task_id.as_deref().unwrap(),
            )?
        } else if connection.protocol == crate::bfl_flux3::PROTOCOL {
            crate::bfl_flux3::poll(
                &connection,
                &key,
                snapshot.remote_task_id.as_deref().unwrap(),
                snapshot
                    .remote_poll_url
                    .as_deref()
                    .ok_or("BFL FLUX 3 任务缺少已冻结的轮询地址，不能安全重构或重新提交。")?,
            )?
        } else if connection.protocol == crate::volcengine_seedance::PROTOCOL {
            crate::volcengine_seedance::poll(
                &connection,
                &key,
                snapshot.remote_task_id.as_deref().unwrap(),
            )?
        } else if connection.protocol == crate::alibaba_wan::PROTOCOL {
            crate::alibaba_wan::poll(
                &connection,
                &key,
                snapshot.remote_task_id.as_deref().unwrap(),
            )?
        } else if connection.protocol == crate::minimax_h3::PROTOCOL {
            crate::minimax_h3::poll(
                &connection,
                &key,
                snapshot.remote_task_id.as_deref().unwrap(),
            )?
        } else if connection.protocol == crate::minimax_hailuo::PROTOCOL {
            crate::minimax_hailuo::poll(
                &connection,
                &key,
                snapshot.remote_task_id.as_deref().unwrap(),
            )?
        } else if connection.protocol == crate::vidu_q3::PROTOCOL {
            crate::vidu_q3::poll(
                &connection,
                &key,
                snapshot.remote_task_id.as_deref().unwrap(),
            )?
        } else if connection.protocol == crate::pixverse::PROTOCOL {
            crate::pixverse::poll(
                &connection,
                &key,
                snapshot.remote_task_id.as_deref().unwrap(),
            )?
        } else if connection.protocol == crate::xai_grok_video::PROTOCOL {
            crate::xai_grok_video::poll(
                &connection,
                &key,
                snapshot.remote_task_id.as_deref().unwrap(),
            )?
        } else if connection.protocol == crate::wuyin_video::PROTOCOL {
            crate::wuyin_video::poll(
                &connection,
                &key,
                snapshot.remote_task_id.as_deref().unwrap(),
            )?
        } else if connection.protocol == crate::toapis_video::PROTOCOL {
            crate::toapis_video::poll(
                &connection,
                &key,
                snapshot.remote_task_id.as_deref().unwrap(),
            )?
        } else {
            crate::async_video::poll(
                &connection,
                &key,
                snapshot.remote_task_id.as_deref().unwrap(),
            )?
        };
        match poll {
            crate::async_video::PollResult::Pending(delay) => {
                snapshot.next_poll_at = Some(poll_deadline(delay));
                Ok(None)
            }
            crate::async_video::PollResult::Failed => {
                snapshot.status = TaskStatus::Failed;
                Err("服务商报告视频生成失败，请检查控制台任务详情及退款记录。".into())
            }
            crate::async_video::PollResult::Completed(url) => {
                if connection.protocol == crate::gemini_video::PROTOCOL {
                    crate::gemini_video::download(&url, &key).map(Some)
                } else if connection.protocol == crate::gemini_omni::PROTOCOL {
                    crate::gemini_omni::download(&url, &key).map(Some)
                } else {
                    crate::async_video::download(&url).map(Some)
                }
            }
        }
    })();
    match outcome {
        Ok(Some((media_type, bytes))) => {
            match project_store::read_asset_bytes(
                app,
                &snapshot.project_id,
                &snapshot.id,
                &media_type,
            ) {
                Ok(existing) if existing == bytes => {}
                _ => project_store::write_generated_video(
                    app,
                    &snapshot.project_id,
                    &snapshot.id,
                    &media_type,
                    &bytes,
                )?,
            }
            snapshot.output = Some(ImageOutput {
                asset_id: snapshot.id.clone(),
                media_type,
            });
            snapshot.status = TaskStatus::Completed;
            snapshot.next_poll_at = None;
        }
        Ok(None) => {}
        Err(error) => {
            if is_provider_rate_limited(&error) {
                defer_for_provider_rate_limit(app, &connection, &mut snapshot, &path)?;
                return video_execution_result(snapshot);
            }
            if snapshot.remote_task_id.is_none() {
                snapshot.status = TaskStatus::Failed;
            }
            snapshot.error = Some(error.clone());
            snapshot.updated_at = now_millis();
            write_snapshot(&path, &snapshot)?;
            return Err(error);
        }
    }
    snapshot.updated_at = now_millis();
    write_snapshot(&path, &snapshot)?;
    video_execution_result(snapshot)
}

fn video_execution_result(snapshot: TaskSnapshot) -> Result<VideoExecutionResult, String> {
    if snapshot.status == TaskStatus::Completed && snapshot.output.is_none() {
        return Err("旧视频任务缺少输出记录，请在项目素材中查找已生成视频。".into());
    }
    Ok(VideoExecutionResult {
        asset_id: snapshot
            .output
            .as_ref()
            .map(|output| output.asset_id.clone()),
        media_type: snapshot
            .output
            .as_ref()
            .map(|output| output.media_type.clone()),
        snapshot,
    })
}

fn execution_target(connection: &provider_store::ProviderConnection) -> ExecutionTarget {
    ExecutionTarget {
        protocol: connection.protocol.clone(),
        base_url: connection.base_url.trim_end_matches('/').into(),
    }
}

fn recover_image_output(snapshot: &mut TaskSnapshot, bytes: &[u8]) -> Result<(), String> {
    let media_type = crate::async_images::validate_generated_image(bytes)?;
    snapshot.output = Some(ImageOutput {
        asset_id: snapshot.id.clone(),
        media_type: media_type.into(),
    });
    snapshot.status = TaskStatus::Completed;
    snapshot.next_poll_at = None;
    snapshot.error = None;
    snapshot.updated_at = now_millis();
    Ok(())
}

fn validate_execution_target(
    snapshot: &TaskSnapshot,
    connection: &provider_store::ProviderConnection,
) -> Result<(), String> {
    if snapshot
        .execution_target
        .as_ref()
        .is_some_and(|target| target != &execution_target(connection))
    {
        return Err("任务冻结后服务商地址或协议已改变，请恢复原连接后执行或查询。".into());
    }
    Ok(())
}

fn validate_new_attempt(snapshot: &TaskSnapshot, existing: &[TaskSnapshot]) -> Result<(), String> {
    if existing.len() >= MAX_TASKS_PER_PROJECT {
        return Err("项目任务数量已达到上限。".into());
    }
    if existing.iter().any(|item| {
        // Completed and failed runs release the active-task lock so the owner node can start another attempt.
        let terminal_attempt = matches!(
            item.status,
            TaskStatus::Cancelled | TaskStatus::Completed | TaskStatus::Failed
        );
        item.task_node_id == snapshot.task_node_id && !terminal_attempt
    }) {
        return Err("该节点已有未结束的任务记录，请先恢复或取消原任务。".into());
    }
    Ok(())
}

fn validate_consumed_inputs(snapshot: &TaskSnapshot) -> Result<(), String> {
    let texts = snapshot
        .inputs
        .iter()
        .filter(|input| input.kind == TaskInputKind::Text)
        .count();
    match &snapshot.request {
        Some(TaskRequest::TextGeneration { .. }) if texts != 1 || snapshot.inputs.len() != 1 => {
            Err("文案生成必须且只能使用一个文本输入。".into())
        }
        Some(TaskRequest::ImageGeneration { .. }) if texts != 1 => {
            Err("文生图目前使用一个提示词节点，请先合并多个文本输入。".into())
        }
        Some(TaskRequest::VisionAnalysis { .. }) if texts != 0 || snapshot.inputs.len() != 1 => {
            Err("图生文目前使用一张图片，请移除额外输入。".into())
        }
        Some(TaskRequest::ImageInpaint { .. })
            if texts != 0
                || snapshot.inputs.len() != 1
                || snapshot.inputs[0].kind != TaskInputKind::Image =>
        {
            Err("局部重绘必须且只能使用一张来源图片，蒙版会作为私有素材单独提交。".into())
        }
        Some(TaskRequest::VideoGeneration { mode, .. })
            if mode == "text-to-video" && (texts != 1 || snapshot.inputs.len() != 1) =>
        {
            Err("文生视频必须且只能使用一个提示词输入。".into())
        }
        Some(TaskRequest::VideoGeneration { mode, .. })
            if mode == "image-to-video"
                && (texts != 1
                    || snapshot.inputs.len() != 2
                    || snapshot
                        .inputs
                        .iter()
                        .filter(|input| input.kind == TaskInputKind::Image)
                        .count()
                        != 1) =>
        {
            Err("图生视频必须使用一个提示词和一张来源图片。".into())
        }
        _ => Ok(()),
    }
}

fn poll_deadline(delay: u64) -> u64 {
    let now = now_millis().parse::<u64>().unwrap_or(0);
    now.saturating_add(delay).saturating_add(now % 1_000)
}

fn image_execution_result(snapshot: TaskSnapshot) -> Result<ImageExecutionResult, String> {
    if snapshot.status == TaskStatus::Completed && snapshot.output.is_none() {
        return Err("旧任务缺少输出记录，请在项目素材中查找已生成图片。".into());
    }
    Ok(ImageExecutionResult {
        asset_id: snapshot
            .output
            .as_ref()
            .map(|output| output.asset_id.clone()),
        media_type: snapshot
            .output
            .as_ref()
            .map(|output| output.media_type.clone()),
        snapshot,
    })
}

fn validate_image_request(
    connection: &provider_store::ProviderConnection,
    snapshot: &TaskSnapshot,
) -> Result<(), String> {
    let Some(request) = &snapshot.request else {
        return Ok(());
    };
    if let TaskRequest::ImageInpaint { .. } = request {
        if !matches!(
            connection.protocol.as_str(),
            "openai-compatible-images" | crate::async_images::TOAPIS
        ) {
            return Err("局部重绘需要已适配的图片编辑连接。".into());
        }
        if connection.protocol == crate::async_images::TOAPIS {
            crate::async_images::validate_inpaint_model(&snapshot.model_id)?;
        }
        return Ok(());
    }
    let TaskRequest::ImageGeneration { prompt, options } = request else {
        return Ok(());
    };
    let image_count = snapshot
        .inputs
        .iter()
        .filter(|input| input.kind == TaskInputKind::Image)
        .count();
    if connection.protocol == crate::bfl_images::PROTOCOL {
        if image_count > 0 {
            return Err(
                "当前 BFL FLUX 适配器只支持文生图；参考图编辑将在单独官方契约接入后开放。".into(),
            );
        }
        crate::bfl_images::validate_request(&snapshot.model_id, prompt, options)?;
    } else if connection.protocol == crate::volcengine_seedream::PROTOCOL {
        if image_count > 0 {
            return Err(
                "当前 Doubao Seedream 适配器只支持文生图；官方图生图字段将在逐字段核验后开放。"
                    .into(),
            );
        }
        crate::volcengine_seedream::validate_request(&snapshot.model_id, prompt, options)?;
    } else if crate::async_images::supports(&connection.protocol) {
        if image_count + options.reference_urls.len() > 6 {
            return Err("最多允许 6 张参考图。".into());
        }
        if connection.protocol == crate::async_images::WUYIN && image_count > 0 {
            return Err(
                "无音科技暂不接收本地参考素材，请在生成参数中填写公开 HTTPS 图片地址。".into(),
            );
        }
        crate::async_images::payload(
            &connection.protocol,
            &snapshot.model_id,
            prompt,
            options,
            &options.reference_urls,
        )?;
    } else if connection.protocol == "openai-compatible-images" {
        if image_count > 0 || !options.reference_urls.is_empty() {
            return Err("OpenAI 兼容文生图不接收画布参考图；请使用局部重绘编辑已有图片。".into());
        }
        validate_openai_image_options(options)?;
    } else if image_count > 0
        || options.size.is_some()
        || options.resolution.is_some()
        || options.quality.is_some()
        || options.background.is_some()
        || !options.reference_urls.is_empty()
    {
        return Err("当前 Gemini 图片适配器只接收文本提示词，不支持这些图片参数或参考图。".into());
    }
    Ok(())
}

fn validate_video_request(snapshot: &TaskSnapshot, protocol: &str) -> Result<(), String> {
    let Some(TaskRequest::VideoGeneration {
        prompt,
        mode,
        options,
    }) = &snapshot.request
    else {
        return Err("视频任务缺少已冻结的生成参数。".into());
    };
    if snapshot.capability != *mode || !matches!(mode.as_str(), "text-to-video" | "image-to-video")
    {
        return Err("视频任务能力与生成模式不匹配。".into());
    }
    if protocol == crate::gemini_video::PROTOCOL {
        // Shape/size validation of the actual project images happens before
        // submission, once the inputs are loaded from the private asset store.
        crate::gemini_video::validate_request(&snapshot.model_id, prompt, mode, options, &[])
            .or_else(|error| {
                if mode == "image-to-video" && error.contains("必须且只能有一张") {
                    Ok(())
                } else {
                    Err(error)
                }
            })?;
    } else if protocol == crate::gemini_omni::PROTOCOL {
        // Project-image size/type validation happens before the first paid
        // Interactions request, after bytes are loaded from private storage.
        crate::gemini_omni::validate_request(&snapshot.model_id, prompt, mode, options, &[])
            .or_else(|error| {
                if mode == "image-to-video" && error.contains("必须且只能有一张") {
                    Ok(())
                } else {
                    Err(error)
                }
            })?;
    } else if protocol == crate::bfl_flux3::PROTOCOL {
        // Image decoding and BFL's 256px minimum are checked again with the
        // real private asset bytes immediately before the paid submission.
        crate::bfl_flux3::validate_request(&snapshot.model_id, prompt, mode, options, &[])
            .or_else(|error| {
                if mode == "image-to-video" && error.contains("必须且只能有一张") {
                    Ok(())
                } else {
                    Err(error)
                }
            })?;
    } else if protocol == crate::volcengine_seedance::PROTOCOL {
        crate::volcengine_seedance::validate_request(&snapshot.model_id, prompt, mode, options)?;
    } else if protocol == crate::alibaba_wan::PROTOCOL {
        // Local inputs are read once at submission and encoded only for the
        // documented data-URI field; the adapter rejects unsupported image
        // types and counts before a paid task is created.
        let images = snapshot
            .inputs
            .iter()
            .filter(|input| input.kind == TaskInputKind::Image)
            .map(|input| {
                Ok(crate::async_video::ImageInput {
                    media_type: input.media_type.clone().ok_or("图生视频输入类型无效。")?,
                    bytes: Vec::new(),
                })
            })
            .collect::<Result<Vec<_>, String>>()?;
        crate::alibaba_wan::validate_request(&snapshot.model_id, prompt, mode, options, &images)?;
    } else if protocol == crate::minimax_h3::PROTOCOL {
        if snapshot
            .inputs
            .iter()
            .any(|input| input.kind == TaskInputKind::Image)
        {
            return Err("当前 MiniMax H3 适配器仅支持文生视频，不能提交画布图片。".into());
        }
        crate::minimax_h3::validate_request(&snapshot.model_id, prompt, mode, options)?;
    } else if protocol == crate::minimax_hailuo::PROTOCOL {
        let images = snapshot
            .inputs
            .iter()
            .filter(|input| input.kind == TaskInputKind::Image)
            .map(|input| {
                Ok(crate::async_video::ImageInput {
                    media_type: input.media_type.clone().ok_or("图生视频输入类型无效。")?,
                    bytes: Vec::new(),
                })
            })
            .collect::<Result<Vec<_>, String>>()?;
        crate::minimax_hailuo::validate_request(
            &snapshot.model_id,
            prompt,
            mode,
            options,
            &images,
        )?;
    } else if protocol == crate::vidu_q3::PROTOCOL {
        let images = snapshot
            .inputs
            .iter()
            .filter(|input| input.kind == TaskInputKind::Image)
            .map(|input| {
                Ok(crate::async_video::ImageInput {
                    media_type: input.media_type.clone().ok_or("图生视频输入类型无效。")?,
                    bytes: Vec::new(),
                })
            })
            .collect::<Result<Vec<_>, String>>()?;
        crate::vidu_q3::validate_request(&snapshot.model_id, prompt, mode, options, &images)?;
    } else if protocol == crate::pixverse::PROTOCOL {
        let images = snapshot
            .inputs
            .iter()
            .filter(|input| input.kind == TaskInputKind::Image)
            .map(|input| {
                Ok(crate::async_video::ImageInput {
                    media_type: input.media_type.clone().ok_or("图生视频输入类型无效。")?,
                    bytes: Vec::new(),
                })
            })
            .collect::<Result<Vec<_>, String>>()?;
        crate::pixverse::validate_request(&snapshot.model_id, prompt, mode, options, &images)?;
    } else if protocol == crate::xai_grok_video::PROTOCOL {
        let images = snapshot
            .inputs
            .iter()
            .filter(|input| input.kind == TaskInputKind::Image)
            .map(|input| {
                Ok(crate::async_video::ImageInput {
                    media_type: input.media_type.clone().ok_or("图生视频输入类型无效。")?,
                    bytes: Vec::new(),
                })
            })
            .collect::<Result<Vec<_>, String>>()?;
        crate::xai_grok_video::validate_request(
            &snapshot.model_id,
            prompt,
            mode,
            options,
            &images,
        )?;
    } else if protocol == crate::toapis_video::PROTOCOL {
        // At freeze-time only the private asset metadata is available. Use one
        // placeholder byte to validate mode/count/MIME; the real bytes are
        // loaded and checked against ToAPIs' 10 MB limit immediately before
        // the first paid submission.
        let images = snapshot
            .inputs
            .iter()
            .filter(|input| input.kind == TaskInputKind::Image)
            .map(|input| {
                Ok(crate::async_video::ImageInput {
                    media_type: input.media_type.clone().ok_or("图生视频输入类型无效。")?,
                    bytes: vec![0],
                })
            })
            .collect::<Result<Vec<_>, String>>()?;
        crate::toapis_video::validate_request(&snapshot.model_id, prompt, mode, options, &images)?;
    } else {
        crate::async_video::validate_request(&snapshot.model_id, prompt, mode, options)?;
    }
    Ok(())
}

fn validate_openai_image_options(
    options: &crate::async_images::ImageOptions,
) -> Result<(), String> {
    if options.resolution.is_some() || !options.reference_urls.is_empty() {
        return Err("OpenAI 兼容图片接口不支持 resolution 或参考图参数。".into());
    }
    Ok(())
}

fn validate_inpaint_mask_asset(app: &AppHandle, snapshot: &TaskSnapshot) -> Result<(), String> {
    let Some(TaskRequest::ImageInpaint { mask_asset_id, .. }) = &snapshot.request else {
        return Ok(());
    };
    let source = snapshot
        .inputs
        .first()
        .filter(|input| input.kind == TaskInputKind::Image)
        .ok_or("局部重绘缺少来源图片。")?;
    let source_media_type = source.media_type.as_deref().ok_or("来源图片类型无效。")?;
    let source_asset_id = source.asset_id.as_deref().ok_or("来源图片素材引用无效。")?;
    let source_bytes = project_store::read_asset_bytes(
        app,
        &snapshot.project_id,
        source_asset_id,
        source_media_type,
    )?;
    let mask_bytes =
        project_store::read_asset_bytes(app, &snapshot.project_id, mask_asset_id, "image/png")?;
    validate_inpaint_asset_pair(&source_bytes, source_media_type, &mask_bytes)?;
    Ok(())
}

fn validate_editable_png_mask(bytes: &[u8]) -> Result<(u32, u32), String> {
    if crate::async_images::image_media_type(bytes) != Ok("image/png") {
        return Err("局部重绘蒙版必须是项目内有效的 PNG 素材。".into());
    }
    let mut decoder = png::Decoder::new(Cursor::new(bytes));
    decoder.set_transformations(png::Transformations::EXPAND | png::Transformations::STRIP_16);
    let mut reader = decoder
        .read_info()
        .map_err(|_| "局部重绘蒙版 PNG 无法解码。")?;
    let dimensions = {
        let info = reader.info();
        (info.width, info.height)
    };
    validate_inpaint_dimensions(dimensions.0, dimensions.1)?;
    let mut buffer = vec![0; reader.output_buffer_size()];
    let frame = reader
        .next_frame(&mut buffer)
        .map_err(|_| "局部重绘蒙版 PNG 像素数据无效。")?;
    let pixels = &buffer[..frame.buffer_size()];
    let has_transparent_pixel = match frame.color_type {
        png::ColorType::Rgba => pixels.chunks_exact(4).any(|pixel| pixel[3] < u8::MAX),
        png::ColorType::GrayscaleAlpha => pixels.chunks_exact(2).any(|pixel| pixel[1] < u8::MAX),
        _ => return Err("局部重绘蒙版必须带有 Alpha 通道。".into()),
    };
    if !has_transparent_pixel {
        return Err("局部重绘蒙版必须至少标记一个透明的可编辑像素。".into());
    }
    Ok(dimensions)
}

fn validate_inpaint_asset_pair(
    source_bytes: &[u8],
    source_media_type: &str,
    mask_bytes: &[u8],
) -> Result<(), String> {
    let source_dimensions = source_image_dimensions(source_bytes, source_media_type)?;
    let mask_dimensions = validate_editable_png_mask(mask_bytes)?;
    if mask_dimensions != source_dimensions {
        return Err("局部重绘蒙版必须与来源图片的像素尺寸完全一致。".into());
    }
    Ok(())
}

fn source_image_dimensions(bytes: &[u8], declared_media_type: &str) -> Result<(u32, u32), String> {
    if crate::async_images::image_media_type(bytes) != Ok(declared_media_type) {
        return Err("局部重绘来源图片不是声明的有效项目图片。".into());
    }
    let dimensions = match declared_media_type {
        "image/png" => png_dimensions(bytes),
        "image/jpeg" => jpeg_dimensions(bytes),
        "image/gif" => gif_dimensions(bytes),
        "image/webp" => webp_dimensions(bytes),
        _ => Err("局部重绘来源图片类型不受支持。".into()),
    }?;
    validate_inpaint_dimensions(dimensions.0, dimensions.1)?;
    Ok(dimensions)
}

fn validate_inpaint_dimensions(width: u32, height: u32) -> Result<(), String> {
    if width == 0
        || height == 0
        || u64::from(width).saturating_mul(u64::from(height)) > MAX_INPAINT_PIXELS
    {
        return Err("局部重绘图片尺寸无效或超过安全上限。".into());
    }
    Ok(())
}

fn png_dimensions(bytes: &[u8]) -> Result<(u32, u32), String> {
    let width = bytes
        .get(16..20)
        .and_then(|value| value.try_into().ok())
        .map(u32::from_be_bytes)
        .ok_or("局部重绘来源 PNG 尺寸无效。")?;
    let height = bytes
        .get(20..24)
        .and_then(|value| value.try_into().ok())
        .map(u32::from_be_bytes)
        .ok_or("局部重绘来源 PNG 尺寸无效。")?;
    Ok((width, height))
}

fn gif_dimensions(bytes: &[u8]) -> Result<(u32, u32), String> {
    let width = bytes
        .get(6..8)
        .and_then(|value| value.try_into().ok())
        .map(u16::from_le_bytes)
        .map(u32::from)
        .ok_or("局部重绘来源 GIF 尺寸无效。")?;
    let height = bytes
        .get(8..10)
        .and_then(|value| value.try_into().ok())
        .map(u16::from_le_bytes)
        .map(u32::from)
        .ok_or("局部重绘来源 GIF 尺寸无效。")?;
    Ok((width, height))
}

fn jpeg_dimensions(bytes: &[u8]) -> Result<(u32, u32), String> {
    if !bytes.starts_with(&[0xff, 0xd8, 0xff]) {
        return Err("局部重绘来源 JPEG 无法解码。".into());
    }
    let mut index = 2;
    while index < bytes.len() {
        while bytes.get(index) == Some(&0xff) {
            index += 1;
        }
        let marker = *bytes.get(index).ok_or("局部重绘来源 JPEG 尺寸无效。")?;
        index += 1;
        if marker == 0xd9 || marker == 0xda {
            break;
        }
        if matches!(marker, 0x01 | 0xd0..=0xd7) {
            continue;
        }
        let length = bytes
            .get(index..index + 2)
            .and_then(|value| value.try_into().ok())
            .map(u16::from_be_bytes)
            .map(usize::from)
            .filter(|length| *length >= 2)
            .ok_or("局部重绘来源 JPEG 尺寸无效。")?;
        let end = index
            .checked_add(length)
            .ok_or("局部重绘来源 JPEG 尺寸无效。")?;
        if end > bytes.len() {
            return Err("局部重绘来源 JPEG 尺寸无效。".into());
        }
        if matches!(marker, 0xc0..=0xc3 | 0xc5..=0xc7 | 0xc9..=0xcb | 0xcd..=0xcf) {
            if length < 8 {
                return Err("局部重绘来源 JPEG 尺寸无效。".into());
            }
            let height = u16::from_be_bytes([bytes[index + 3], bytes[index + 4]]) as u32;
            let width = u16::from_be_bytes([bytes[index + 5], bytes[index + 6]]) as u32;
            return Ok((width, height));
        }
        index = end;
    }
    Err("局部重绘来源 JPEG 缺少尺寸信息。".into())
}

fn webp_dimensions(bytes: &[u8]) -> Result<(u32, u32), String> {
    if !bytes.starts_with(b"RIFF") || bytes.get(8..12) != Some(b"WEBP") {
        return Err("局部重绘来源 WebP 无法解码。".into());
    }
    let mut index = 12;
    while let Some(header) = bytes.get(index..index + 8) {
        let tag = &header[..4];
        let length = u32::from_le_bytes(header[4..8].try_into().unwrap()) as usize;
        let data = bytes
            .get(index + 8..index + 8 + length)
            .ok_or("局部重绘来源 WebP 尺寸无效。")?;
        let dimensions = match tag {
            b"VP8X" if data.len() >= 10 => {
                let width = 1 + u32::from_le_bytes([data[4], data[5], data[6], 0]);
                let height = 1 + u32::from_le_bytes([data[7], data[8], data[9], 0]);
                Some((width, height))
            }
            b"VP8 " if data.len() >= 10 && data.get(3..6) == Some(&[0x9d, 0x01, 0x2a]) => {
                let width = u16::from_le_bytes([data[6], data[7]]) as u32 & 0x3fff;
                let height = u16::from_le_bytes([data[8], data[9]]) as u32 & 0x3fff;
                Some((width, height))
            }
            b"VP8L" if data.len() >= 5 && data[0] == 0x2f => {
                let packed = u32::from_le_bytes(data[1..5].try_into().unwrap());
                Some((((packed & 0x3fff) + 1), ((packed >> 14) & 0x3fff) + 1))
            }
            _ => None,
        };
        if let Some(dimensions) = dimensions {
            return Ok(dimensions);
        }
        index = index
            .checked_add(8)
            .and_then(|next| next.checked_add(length))
            .and_then(|next| next.checked_add(length & 1))
            .ok_or("局部重绘来源 WebP 尺寸无效。")?;
    }
    Err("局部重绘来源 WebP 缺少尺寸信息。".into())
}

fn execute_openai_compatible_vision(
    app: &AppHandle,
    connection: &provider_store::ProviderConnection,
    snapshot: &TaskSnapshot,
    asset_id: &str,
    media_type: &str,
    mode: &str,
    language: &str,
) -> Result<String, String> {
    let bytes = project_store::read_asset_bytes(app, &snapshot.project_id, asset_id, media_type)?;
    let prompt = vision_instruction(mode)?;
    let api_key = provider_store::read_api_key(app, &connection.id)?;
    let endpoint = format!(
        "{}/chat/completions",
        connection.base_url.trim_end_matches('/')
    );
    let payload = build_vision_payload(&snapshot.model_id, prompt, language, media_type, &bytes);
    let client = reqwest::blocking::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(std::time::Duration::from_millis(
            connection.timeout_ms.unwrap_or(15_000).min(30_000),
        ))
        .build()
        .map_err(|_| "无法初始化安全网络客户端。".to_string())?;
    let response = client
        .post(endpoint)
        .bearer_auth(api_key)
        .json(&payload)
        .send()
        .map_err(|error| {
            if error.is_timeout() {
                "视觉分析请求超时。".to_string()
            } else {
                "无法连接视觉服务。".to_string()
            }
        })?;
    if !response.status().is_success() {
        return Err("视觉服务拒绝请求、限流或暂不可用。".into());
    }
    let value = crate::provider_response::read_json(response, 1024 * 1024)?;
    extract_vision_content(&value)
}

fn vision_instruction(mode: &str) -> Result<&'static str, String> {
    match mode {
        "画面描述" => Ok("请客观描述图片中的主体、场景、构图、光线、色彩、风格与可见文字。不要猜测作者、版权或原始提示词。"),
        "提取画中文字（OCR）" => Ok("请逐行提取图片中可辨认的文字；无法辨认处标注为 [无法辨认]，不要捏造。"),
        "生成创作提示词" => Ok("请基于可见内容生成可编辑的创作提示词草案，并明确这是模型推断，不是原始提示词。"),
        _ => Err("图生文模式无效。".into()),
    }
}

fn build_vision_payload(
    model: &str,
    prompt: &str,
    language: &str,
    media_type: &str,
    bytes: &[u8],
) -> serde_json::Value {
    json!({ "model": model, "messages": [{ "role": "user", "content": [{ "type": "text", "text": format!("{prompt}\n请使用 {language} 输出。") }, { "type": "image_url", "image_url": { "url": format!("data:{media_type};base64,{}", STANDARD.encode(bytes)), "detail": "auto" } }]}], "temperature": 0.2 })
}

fn extract_vision_content(value: &serde_json::Value) -> Result<String, String> {
    let content = value
        .pointer("/choices/0/message/content")
        .and_then(|value| value.as_str())
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .ok_or("视觉服务没有返回可用文本。")?;
    if content.chars().count() > 100_000 {
        return Err("视觉服务返回文本超过安全上限。".into());
    }
    Ok(content.to_string())
}

fn execute_gemini_vision(
    app: &AppHandle,
    connection: &provider_store::ProviderConnection,
    snapshot: &TaskSnapshot,
    asset_id: &str,
    media_type: &str,
    mode: &str,
    language: &str,
) -> Result<String, String> {
    let bytes = project_store::read_asset_bytes(app, &snapshot.project_id, asset_id, media_type)?;
    let prompt = vision_instruction(mode)?;
    let api_key = provider_store::read_api_key(app, &connection.id)?;
    let endpoint = gemini_generation_endpoint(&connection.base_url, &snapshot.model_id)?;
    let response = gemini_client(connection)?
        .post(endpoint)
        .header("x-goog-api-key", api_key)
        .json(&json!({
            "contents": [{ "role": "user", "parts": [
                { "text": format!("{prompt}\n请使用 {language} 输出。") },
                { "inline_data": { "mime_type": media_type, "data": STANDARD.encode(bytes) } }
            ] }],
            "generationConfig": { "temperature": 0.2 }
        }))
        .send()
        .map_err(vision_network_error)?;
    if !response.status().is_success() {
        return Err("Gemini 视觉服务拒绝请求、限流或暂不可用。".into());
    }
    let value = crate::provider_response::read_json(response, 1024 * 1024)?;
    extract_gemini_text(&value)
}

fn execute_anthropic_vision(
    app: &AppHandle,
    connection: &provider_store::ProviderConnection,
    snapshot: &TaskSnapshot,
    asset_id: &str,
    media_type: &str,
    mode: &str,
    language: &str,
) -> Result<String, String> {
    let bytes = project_store::read_asset_bytes(app, &snapshot.project_id, asset_id, media_type)?;
    let prompt = vision_instruction(mode)?;
    let api_key = provider_store::read_api_key(app, &connection.id)?;
    let endpoint = anthropic_messages_endpoint(&connection.base_url)?;
    let response = vision_client(connection)?
        .post(endpoint)
        .header("x-api-key", api_key)
        .header("anthropic-version", "2023-06-01")
        .json(&json!({
            "model": snapshot.model_id,
            "max_tokens": 4096,
            "temperature": 0.2,
            "messages": [{ "role": "user", "content": [
                { "type": "image", "source": { "type": "base64", "media_type": media_type, "data": STANDARD.encode(bytes) } },
                { "type": "text", "text": format!("{prompt}\n请使用 {language} 输出。") }
            ] }]
        }))
        .send()
        .map_err(vision_network_error)?;
    if !response.status().is_success() {
        return Err("Claude 视觉服务拒绝请求、限流或暂不可用。".into());
    }
    let value = crate::provider_response::read_json(response, 1024 * 1024)?;
    extract_anthropic_text(&value)
}

fn vision_client(
    connection: &provider_store::ProviderConnection,
) -> Result<reqwest::blocking::Client, String> {
    reqwest::blocking::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(std::time::Duration::from_millis(
            connection.timeout_ms.unwrap_or(15_000).min(30_000),
        ))
        .build()
        .map_err(|_| "无法初始化安全网络客户端。".to_string())
}

fn vision_network_error(error: reqwest::Error) -> String {
    if error.is_timeout() {
        "视觉分析请求超时。".into()
    } else {
        "无法连接视觉服务。".into()
    }
}

fn anthropic_messages_endpoint(base_url: &str) -> Result<reqwest::Url, String> {
    let mut url = reqwest::Url::parse(base_url).map_err(|_| "Anthropic 接口地址无效。")?;
    url.path_segments_mut()
        .map_err(|_| "Anthropic 接口地址无法追加 Messages 路径。")?
        .pop_if_empty()
        .push("messages");
    Ok(url)
}

fn extract_gemini_text(value: &serde_json::Value) -> Result<String, String> {
    let text = value
        .pointer("/candidates/0/content/parts")
        .and_then(|parts| parts.as_array())
        .map(|parts| {
            parts
                .iter()
                .filter_map(|part| part.get("text").and_then(|text| text.as_str()))
                .collect::<Vec<_>>()
                .join("\n")
        })
        .filter(|text| !text.trim().is_empty())
        .ok_or("Gemini 视觉服务没有返回可用文本。")?;
    bounded_vision_text(text)
}

fn extract_anthropic_text(value: &serde_json::Value) -> Result<String, String> {
    let text = value
        .get("content")
        .and_then(|content| content.as_array())
        .map(|content| {
            content
                .iter()
                .filter(|part| part.get("type").and_then(|kind| kind.as_str()) == Some("text"))
                .filter_map(|part| part.get("text").and_then(|text| text.as_str()))
                .collect::<Vec<_>>()
                .join("\n")
        })
        .filter(|text| !text.trim().is_empty())
        .ok_or("Claude 视觉服务没有返回可用文本。")?;
    bounded_vision_text(text)
}

fn bounded_vision_text(text: String) -> Result<String, String> {
    let text = text.trim();
    if text.chars().count() > 100_000 {
        return Err("视觉服务返回文本超过安全上限。".into());
    }
    Ok(text.to_string())
}

fn execute_gemini_image_generation(
    app: &AppHandle,
    connection: &provider_store::ProviderConnection,
    model: &str,
    prompt: &str,
) -> Result<(String, Vec<u8>), String> {
    let api_key = provider_store::read_api_key(app, &connection.id)?;
    submit_gemini_image_generation(connection, &api_key, model, prompt)
}

fn submit_gemini_image_generation(
    connection: &provider_store::ProviderConnection,
    api_key: &str,
    model: &str,
    prompt: &str,
) -> Result<(String, Vec<u8>), String> {
    let endpoint = gemini_generation_endpoint(&connection.base_url, model)?;
    let response = gemini_client(connection)?
        .post(endpoint)
        .header("x-goog-api-key", api_key)
        .json(&build_gemini_image_payload(prompt))
        .send()
        .map_err(|error| {
            if error.is_timeout() {
                "图片生成请求超时。".to_string()
            } else {
                "无法连接图片生成服务。".to_string()
            }
        })?;
    if !response.status().is_success() {
        return Err("图片生成服务拒绝请求、限流或暂不可用。".into());
    }
    let value = crate::provider_response::read_json(response, 42 * 1024 * 1024)?;
    extract_gemini_image(&value)
}

fn gemini_generation_endpoint(base_url: &str, model: &str) -> Result<reqwest::Url, String> {
    let mut url = reqwest::Url::parse(base_url).map_err(|_| "Gemini 接口地址无效。")?;
    url.path_segments_mut()
        .map_err(|_| "Gemini 接口地址无法追加模型路径。")?
        .pop_if_empty()
        .push("models")
        .push(&format!(
            "{}:generateContent",
            model.strip_prefix("models/").unwrap_or(model)
        ));
    Ok(url)
}

fn gemini_client(
    connection: &provider_store::ProviderConnection,
) -> Result<reqwest::blocking::Client, String> {
    reqwest::blocking::Client::builder()
        // Image generation may be long-running. Its timeout must not inherit
        // the short, user-configurable catalog-probe timeout.
        .connect_timeout(std::time::Duration::from_millis(
            connection.timeout_ms.unwrap_or(15_000).min(30_000),
        ))
        .timeout(std::time::Duration::from_secs(180))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|_| "无法初始化安全网络客户端。".to_string())
}

fn build_gemini_image_payload(prompt: &str) -> serde_json::Value {
    json!({
        "contents": [{ "role": "user", "parts": [{ "text": prompt }] }],
        "generationConfig": { "responseModalities": ["TEXT", "IMAGE"] }
    })
}

fn extract_gemini_image(value: &serde_json::Value) -> Result<(String, Vec<u8>), String> {
    let parts = value
        .pointer("/candidates/0/content/parts")
        .and_then(|value| value.as_array())
        .ok_or("图片生成服务没有返回图片结果。")?;
    let image = parts
        .iter()
        .find_map(|part| {
            part.get("inlineData")
                .or_else(|| part.get("inline_data"))
                .and_then(|data| data.as_object())
        })
        .ok_or("图片生成服务没有返回内嵌图片。")?;
    let media_type = image
        .get("mimeType")
        .or_else(|| image.get("mime_type"))
        .and_then(|value| value.as_str())
        .filter(|value| {
            matches!(
                *value,
                "image/jpeg" | "image/png" | "image/webp" | "image/gif"
            )
        })
        .ok_or("图片生成服务返回了不受支持的图片类型。")?;
    let encoded = image
        .get("data")
        .and_then(|value| value.as_str())
        .filter(|value| !value.is_empty())
        .ok_or("图片生成服务没有返回图片数据。")?;
    if encoded.len() > 40 * 1024 * 1024 {
        return Err("图片生成服务返回的图片大小无效。".into());
    }
    let bytes = STANDARD
        .decode(encoded)
        .map_err(|_| "图片生成服务返回的图片编码无效。".to_string())?;
    if bytes.is_empty() || bytes.len() > 30 * 1024 * 1024 {
        return Err("图片生成服务返回的图片大小无效。".into());
    }
    let verified_media_type = crate::async_images::validate_generated_image(&bytes)?;
    if verified_media_type != media_type {
        return Err("图片生成服务返回的图片类型与实际内容不一致。".into());
    }
    Ok((verified_media_type.to_string(), bytes))
}

/// OpenAI-compatible image APIs deliberately use the standardized Images
/// surface, never a provider-specific editor route. Both operations request
/// base64 output so generated bytes remain in the private project store and a
/// provider-controlled URL never becomes a renderer-visible asset reference.
fn execute_openai_compatible_image_generation(
    app: &AppHandle,
    connection: &provider_store::ProviderConnection,
    model: &str,
    prompt: &str,
    options: &crate::async_images::ImageOptions,
) -> Result<(String, Vec<u8>), String> {
    let api_key = provider_store::read_api_key(app, &connection.id)?;
    submit_openai_compatible_image_generation(connection, &api_key, model, prompt, options)
}

fn submit_openai_compatible_image_generation(
    connection: &provider_store::ProviderConnection,
    api_key: &str,
    model: &str,
    prompt: &str,
    options: &crate::async_images::ImageOptions,
) -> Result<(String, Vec<u8>), String> {
    let endpoint = openai_images_endpoint(&connection.base_url, "generations")?;
    let client = openai_image_client(connection)?;
    let response = client
        .post(endpoint)
        .bearer_auth(api_key)
        .json(&build_openai_image_generation_payload(
            model, prompt, options,
        ))
        .send()
        .map_err(openai_image_network_error)?;
    extract_openai_image(&read_openai_image_response(response)?)
}

fn execute_openai_compatible_image_inpaint(
    app: &AppHandle,
    connection: &provider_store::ProviderConnection,
    snapshot: &TaskSnapshot,
    model: &str,
    prompt: &str,
    mask_asset_id: &str,
) -> Result<(String, Vec<u8>), String> {
    let source = snapshot
        .inputs
        .first()
        .filter(|input| input.kind == TaskInputKind::Image)
        .ok_or("局部重绘缺少来源图片。")?;
    let source_media_type = source.media_type.as_deref().ok_or("来源图片类型无效。")?;
    let source_asset_id = source.asset_id.as_deref().ok_or("来源图片素材引用无效。")?;
    let source_bytes = project_store::read_asset_bytes(
        app,
        &snapshot.project_id,
        source_asset_id,
        source_media_type,
    )?;
    let mask_bytes =
        project_store::read_asset_bytes(app, &snapshot.project_id, mask_asset_id, "image/png")?;
    validate_inpaint_asset_pair(&source_bytes, source_media_type, &mask_bytes)?;
    let api_key = provider_store::read_api_key(app, &connection.id)?;
    submit_openai_compatible_image_inpaint(
        connection,
        &api_key,
        model,
        prompt,
        source_media_type,
        source_bytes,
        mask_bytes,
    )
}

fn submit_openai_compatible_image_inpaint(
    connection: &provider_store::ProviderConnection,
    api_key: &str,
    model: &str,
    prompt: &str,
    source_media_type: &str,
    source_bytes: Vec<u8>,
    mask_bytes: Vec<u8>,
) -> Result<(String, Vec<u8>), String> {
    let endpoint = openai_images_endpoint(&connection.base_url, "edits")?;
    let source_part = reqwest::blocking::multipart::Part::bytes(source_bytes)
        .file_name("source-image")
        .mime_str(source_media_type)
        .map_err(|_| "来源图片类型无效。")?;
    let mask_part = reqwest::blocking::multipart::Part::bytes(mask_bytes)
        .file_name("selection-mask.png")
        .mime_str("image/png")
        .map_err(|_| "局部重绘蒙版类型无效。")?;
    let form = reqwest::blocking::multipart::Form::new()
        .text("model", model.to_string())
        .text("prompt", prompt.to_string())
        .text("response_format", "b64_json")
        .part("image", source_part)
        .part("mask", mask_part);
    let response = openai_image_client(connection)?
        .post(endpoint)
        .bearer_auth(api_key)
        .multipart(form)
        .send()
        .map_err(openai_image_network_error)?;
    extract_openai_image(&read_openai_image_response(response)?)
}

fn openai_images_endpoint(base_url: &str, operation: &str) -> Result<reqwest::Url, String> {
    if !matches!(operation, "generations" | "edits") {
        return Err("OpenAI 兼容图片操作无效。".into());
    }
    let mut url = reqwest::Url::parse(base_url).map_err(|_| "OpenAI 兼容图片接口地址无效。")?;
    if !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err("OpenAI 兼容图片接口地址不能包含凭证、查询参数或片段。".into());
    }
    url.path_segments_mut()
        .map_err(|_| "OpenAI 兼容图片接口地址无法追加图片路径。")?
        .pop_if_empty()
        .push("images")
        .push(operation);
    Ok(url)
}

fn openai_image_client(
    connection: &provider_store::ProviderConnection,
) -> Result<reqwest::blocking::Client, String> {
    reqwest::blocking::Client::builder()
        .connect_timeout(std::time::Duration::from_millis(
            connection.timeout_ms.unwrap_or(15_000).min(30_000),
        ))
        .timeout(std::time::Duration::from_secs(180))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|_| "无法初始化安全网络客户端。".to_string())
}

fn openai_image_network_error(error: reqwest::Error) -> String {
    if error.is_timeout() {
        "图片生成请求超时。".into()
    } else {
        "无法连接图片生成服务。".into()
    }
}

fn build_openai_image_generation_payload(
    model: &str,
    prompt: &str,
    options: &crate::async_images::ImageOptions,
) -> serde_json::Value {
    let mut payload = json!({
        "model": model,
        "prompt": prompt,
        "n": 1,
        "response_format": "b64_json",
    });
    if let Some(size) = &options.size {
        payload["size"] = json!(size);
    }
    if let Some(quality) = &options.quality {
        payload["quality"] = json!(quality);
    }
    if let Some(background) = &options.background {
        payload["background"] = json!(background);
    }
    payload
}

fn read_openai_image_response(
    response: reqwest::blocking::Response,
) -> Result<serde_json::Value, String> {
    match response.status().as_u16() {
        200..=299 => crate::provider_response::read_json(response, 42 * 1024 * 1024),
        401 | 403 => Err("图片服务拒绝凭证，请检查 API Key 与模型权限。".into()),
        429 => Err("图片服务限流，请稍后再试。".into()),
        400 | 422 => Err("图片服务拒绝参数，请检查模型、提示词和蒙版格式。".into()),
        _ => Err("图片服务暂不可用或接口地址不兼容。".into()),
    }
}

fn extract_openai_image(value: &serde_json::Value) -> Result<(String, Vec<u8>), String> {
    let encoded = value
        .pointer("/data/0/b64_json")
        .and_then(|value| value.as_str())
        .filter(|value| !value.is_empty())
        .ok_or("图片服务没有返回 Base64 图片结果。")?;
    if encoded.len() > MAX_PROVIDER_IMAGE_BASE64_CHARS {
        return Err("图片服务返回的图片大小无效。".into());
    }
    let bytes = STANDARD
        .decode(encoded)
        .map_err(|_| "图片服务返回的图片编码无效。".to_string())?;
    if bytes.is_empty() || bytes.len() > 30 * 1024 * 1024 {
        return Err("图片服务返回的图片大小无效。".into());
    }
    let media_type = crate::async_images::validate_generated_image(&bytes)?;
    Ok((media_type.to_string(), bytes))
}

fn task_path(app: &AppHandle, project_id: &str, task_id: &str) -> Result<PathBuf, String> {
    validate_id(project_id, "项目")?;
    validate_id(task_id, "任务")?;
    Ok(tasks_root(app, project_id)?.join(format!("{task_id}.json")))
}

fn task_operation(
    project_id: &str,
    task_id: &str,
) -> Result<crate::operation_lock::OperationLock, String> {
    validate_id(project_id, "项目")?;
    validate_id(task_id, "任务")?;
    crate::operation_lock::OperationLock::acquire(format!("task:{project_id}:{task_id}"))
}

enum MediaSubmissionSlot {
    Acquired(crate::operation_lock::OperationLock),
    WaitForCapacity,
}

fn acquire_model_submission_slot(
    app: &AppHandle,
    connection: &provider_store::ProviderConnection,
    candidate: &mut TaskSnapshot,
    candidate_path: &PathBuf,
) -> Result<MediaSubmissionSlot, String> {
    let lock = model_submission_operation_blocking(&connection.id, &candidate.model_id)?;
    let mut lane = inspect_model_lane(
        app,
        &connection.id,
        &candidate.model_id,
        (&candidate.project_id, &candidate.id),
    )?;
    let now = now_millis().parse::<u64>().unwrap_or(0);
    let queue_position = lane.queue_position(candidate);
    let cooldown = lane.rate_limited_until.filter(|deadline| *deadline > now);
    let at_capacity = model_concurrency_limit(connection, &candidate.model_id)
        .is_some_and(|limit| enforce_model_submission_limit(limit, lane.active).is_err());
    // The same short lock covers ticket persistence and the active-count
    // check. A later task therefore cannot observe an empty lane and overtake
    // a task that has just been parked.
    if cooldown.is_some() || queue_position > 1 || at_capacity {
        park_for_model_capacity(
            candidate,
            queue_position,
            cooldown.unwrap_or_else(|| poll_deadline(6_000)),
        );
        write_snapshot(candidate_path, candidate)?;
        drop(lock);
        return Ok(MediaSubmissionSlot::WaitForCapacity);
    }
    Ok(MediaSubmissionSlot::Acquired(lock))
}

fn model_concurrency_limit(
    connection: &provider_store::ProviderConnection,
    model_id: &str,
) -> Option<u8> {
    connection
        .model_profiles
        .iter()
        .find(|profile| profile.id == model_id)
        .and_then(|profile| profile.max_concurrent_tasks)
        // Existing connection records predate per-model policy. Retain their
        // configured safe limit until the user saves the model again.
        .or(connection.max_concurrent_tasks)
}

#[cfg(test)]
fn model_submission_operation(
    connection_id: &str,
    model_id: &str,
) -> Result<Option<crate::operation_lock::OperationLock>, String> {
    validate_id(connection_id, "连接")?;
    crate::operation_lock::OperationLock::try_acquire(format!(
        "media-submission:{connection_id}:{}:{model_id}",
        model_id.len()
    ))
}

fn model_submission_operation_blocking(
    connection_id: &str,
    model_id: &str,
) -> Result<crate::operation_lock::OperationLock, String> {
    validate_id(connection_id, "连接")?;
    crate::operation_lock::OperationLock::acquire(format!(
        "media-submission:{connection_id}:{}:{model_id}",
        model_id.len()
    ))
}

fn enforce_model_submission_limit(limit: u8, active: usize) -> Result<(), String> {
    if active >= usize::from(limit) {
        return Err(format!("当前模型最多同时执行 {limit} 个媒体任务。"));
    }
    Ok(())
}

#[derive(Default)]
struct ModelLaneState {
    active: usize,
    queue: Vec<ModelQueueTicket>,
    rate_limited_until: Option<u64>,
}

struct ModelQueueTicket {
    project_id: String,
    task_id: String,
    entered_at: u64,
}

impl ModelLaneState {
    fn queue_position(&mut self, candidate: &TaskSnapshot) -> u32 {
        let entered_at = candidate
            .capacity_queue_entered_at
            .as_deref()
            .and_then(|value| value.parse::<u64>().ok())
            .unwrap_or_else(|| now_millis().parse::<u64>().unwrap_or(0));
        self.queue.push(ModelQueueTicket {
            project_id: candidate.project_id.clone(),
            task_id: candidate.id.clone(),
            entered_at,
        });
        self.queue.sort_by(|left, right| {
            (left.entered_at, &left.project_id, &left.task_id).cmp(&(
                right.entered_at,
                &right.project_id,
                &right.task_id,
            ))
        });
        self.queue
            .iter()
            .position(|ticket| {
                ticket.project_id == candidate.project_id && ticket.task_id == candidate.id
            })
            .and_then(|index| u32::try_from(index + 1).ok())
            .unwrap_or(u32::MAX)
    }
}

fn inspect_model_lane(
    app: &AppHandle,
    connection_id: &str,
    model_id: &str,
    exclude: (&str, &str),
) -> Result<ModelLaneState, String> {
    let projects_root = app
        .path()
        .app_data_dir()
        .map_err(|error| error.to_string())?
        .join("projects");
    let project_entries = match fs::read_dir(&projects_root) {
        Ok(entries) => entries,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return Ok(ModelLaneState::default())
        }
        Err(error) => return Err(format!("读取连接任务并发记录失败：{error}")),
    };
    let mut lane = ModelLaneState::default();
    for project_entry in project_entries {
        let project_entry =
            project_entry.map_err(|error| format!("读取连接任务并发记录失败：{error}"))?;
        if !project_entry
            .file_type()
            .map_err(|error| format!("读取连接任务并发记录失败：{error}"))?
            .is_dir()
        {
            continue;
        }
        let task_entries = match fs::read_dir(project_entry.path().join(TASKS_DIRECTORY)) {
            Ok(entries) => entries,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => continue,
            Err(error) => return Err(format!("读取连接任务并发记录失败：{error}")),
        };
        let mut scanned = 0;
        for task_entry in task_entries {
            let task_entry =
                task_entry.map_err(|error| format!("读取连接任务并发记录失败：{error}"))?;
            let path = task_entry.path();
            if !task_entry
                .file_type()
                .map_err(|error| format!("读取连接任务并发记录失败：{error}"))?
                .is_file()
                || path.extension().and_then(|value| value.to_str()) != Some("json")
            {
                continue;
            }
            scanned += 1;
            if scanned > MAX_TASKS_PER_PROJECT {
                return Err("项目任务数量超过 MVP 限制，无法安全判断连接并发。".into());
            }
            let bytes =
                fs::read(&path).map_err(|_| "任务记录无效，无法安全判断连接并发。".to_string())?;
            // A malformed or legacy record must not make an unrelated
            // connection permanently unable to submit work. Read only the
            // immutable routing/status envelope first; strict snapshot
            // validation remains mandatory for a record that can actually
            // consume this connection's active-task capacity.
            if !belongs_to_media_model(&bytes, connection_id, model_id)? {
                continue;
            }
            let task = read_snapshot(&path)
                .map_err(|_| "正在执行的同连接任务记录无效，无法安全判断连接并发。".to_string())?;
            if (task.project_id.as_str(), task.id.as_str()) == exclude {
                continue;
            }
            if counts_against_connection_limit(&task) {
                lane.active += 1;
            }
            if task.status == TaskStatus::Queued {
                if let Some(entered_at) = task.capacity_queue_entered_at.as_deref() {
                    lane.queue.push(ModelQueueTicket {
                        project_id: task.project_id,
                        task_id: task.id,
                        entered_at: entered_at.parse::<u64>().map_err(|_| {
                            "任务队列顺序记录无效，不能安全抢占模型额度。".to_string()
                        })?,
                    });
                }
            }
            if !matches!(
                task.status,
                TaskStatus::Completed | TaskStatus::Failed | TaskStatus::Cancelled
            ) {
                lane.rate_limited_until = match (lane.rate_limited_until, task.rate_limited_until) {
                    (Some(current), Some(next)) => Some(current.max(next)),
                    (None, next) => next,
                    (current, None) => current,
                };
            }
        }
    }
    Ok(lane)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct TaskConcurrencyEnvelope {
    connection_id: Option<String>,
    model_id: Option<String>,
    capability: Option<String>,
    status: Option<String>,
}

fn belongs_to_media_model(
    bytes: &[u8],
    connection_id: &str,
    model_id: &str,
) -> Result<bool, String> {
    let envelope: TaskConcurrencyEnvelope = serde_json::from_slice(bytes)
        .map_err(|_| "任务记录无效，无法安全判断连接并发。".to_string())?;
    if envelope.connection_id.as_deref() != Some(connection_id)
        || envelope.model_id.as_deref() != Some(model_id)
        || !matches!(
            envelope.capability.as_deref(),
            Some("text-to-image" | "image-inpaint" | "text-to-video" | "image-to-video")
        )
    {
        return Ok(false);
    }
    matches!(
        envelope.status.as_deref(),
        Some(
            "uploading"
                | "running"
                | "reauthorize"
                | "queued"
                | "completed"
                | "failed"
                | "cancelled"
        )
    )
    .then_some(true)
    .ok_or_else(|| "任务记录无效，无法安全判断连接并发。".into())
}

fn park_for_model_capacity(snapshot: &mut TaskSnapshot, position: u32, next_poll_at: u64) {
    snapshot.status = TaskStatus::Queued;
    snapshot.error = None;
    snapshot
        .capacity_queue_entered_at
        .get_or_insert_with(now_millis);
    snapshot.capacity_queue_position = Some(position);
    snapshot.next_poll_at = Some(next_poll_at);
    snapshot.updated_at = now_millis();
}

fn clear_model_queue_state(snapshot: &mut TaskSnapshot) {
    snapshot.capacity_queue_entered_at = None;
    snapshot.capacity_queue_position = None;
    snapshot.rate_limited_until = None;
    snapshot.rate_limit_attempts = 0;
}

fn defer_for_provider_rate_limit(
    app: &AppHandle,
    connection: &provider_store::ProviderConnection,
    snapshot: &mut TaskSnapshot,
    path: &PathBuf,
) -> Result<(), String> {
    // A 429 is safe to retry only when the provider did not hand back a task
    // ID. For an accepted remote task we merely slow its polling. Either case
    // publishes a lane-wide cooldown before releasing this short lock.
    let _lane_lock = model_submission_operation_blocking(&connection.id, &snapshot.model_id)?;
    snapshot.rate_limit_attempts = snapshot.rate_limit_attempts.saturating_add(1);
    let delay = provider_rate_limit_delay(snapshot.rate_limit_attempts);
    let deadline = poll_deadline(delay);
    snapshot.rate_limited_until = Some(deadline);
    if snapshot.remote_task_id.is_none() {
        let mut lane = inspect_model_lane(
            app,
            &connection.id,
            &snapshot.model_id,
            (&snapshot.project_id, &snapshot.id),
        )?;
        let position = lane.queue_position(snapshot);
        park_for_model_capacity(snapshot, position, deadline);
    } else {
        snapshot.next_poll_at = Some(deadline);
        snapshot.updated_at = now_millis();
    }
    snapshot.error = Some(format!(
        "服务商暂时限流；已降低此模型的提交频率，将在约 {} 秒后自动重试。",
        delay / 1_000
    ));
    write_snapshot(path, snapshot)
}

fn provider_rate_limit_delay(attempts: u8) -> u64 {
    let exponent = u32::from(attempts.saturating_sub(1)).min(4);
    RATE_LIMIT_INITIAL_BACKOFF_MS
        .saturating_mul(2_u64.pow(exponent))
        .min(RATE_LIMIT_MAX_BACKOFF_MS)
}

fn is_provider_rate_limited(error: &str) -> bool {
    let normalized = error.to_ascii_lowercase();
    error.contains("限流")
        || normalized.contains("429")
        || normalized.contains("too many request")
        || normalized.contains("rate limit")
}

fn is_zero(value: &u8) -> bool {
    *value == 0
}

fn counts_against_connection_limit(task: &TaskSnapshot) -> bool {
    matches!(task.status, TaskStatus::Uploading | TaskStatus::Running)
        || (task.status == TaskStatus::Reauthorize && task.remote_task_id.is_some())
}

fn blocks_project_deletion(status: &TaskStatus) -> bool {
    matches!(
        status,
        TaskStatus::Queued | TaskStatus::Uploading | TaskStatus::Running | TaskStatus::Reauthorize
    )
}

fn tasks_root(app: &AppHandle, project_id: &str) -> Result<PathBuf, String> {
    validate_id(project_id, "项目")?;
    let root = app
        .path()
        .app_data_dir()
        .map_err(|error| error.to_string())?;
    Ok(root.join("projects").join(project_id).join(TASKS_DIRECTORY))
}

fn write_snapshot(path: &PathBuf, snapshot: &TaskSnapshot) -> Result<(), String> {
    let parent = path.parent().ok_or("任务快照路径无效。")?;
    fs::create_dir_all(parent).map_err(|error| format!("创建任务目录失败：{error}"))?;
    let bytes = serde_json::to_vec_pretty(snapshot).map_err(|error| error.to_string())?;
    let temporary = path.with_extension("json.tmp");
    fs::write(&temporary, bytes).map_err(|error| format!("写入任务临时文件失败：{error}"))?;
    fs::rename(&temporary, path).map_err(|error| format!("原子保存任务快照失败：{error}"))
}

fn read_snapshot(path: &PathBuf) -> Result<TaskSnapshot, String> {
    let bytes = fs::read(path).map_err(|error| match error.kind() {
        std::io::ErrorKind::NotFound => "未找到任务快照。".to_string(),
        _ => format!("读取任务快照失败：{error}"),
    })?;
    let snapshot: TaskSnapshot =
        serde_json::from_slice(&bytes).map_err(|_| "任务快照格式无效。".to_string())?;
    validate_snapshot(&snapshot)?;
    Ok(snapshot)
}

fn validate_snapshot(snapshot: &TaskSnapshot) -> Result<(), String> {
    if snapshot.schema_version != TASK_SCHEMA_VERSION {
        return Err("任务快照版本不受支持。".into());
    }
    validate_id(&snapshot.id, "任务")?;
    validate_id(&snapshot.project_id, "项目")?;
    validate_id(&snapshot.task_node_id, "任务节点")?;
    validate_id(&snapshot.connection_id, "连接")?;
    if let Some(id) = &snapshot.remote_task_id {
        if snapshot.execution_target.as_ref().is_some_and(|target| {
            matches!(
                target.protocol.as_str(),
                crate::bfl_images::PROTOCOL | crate::bfl_flux3::PROTOCOL
            )
        }) {
            let url = snapshot
                .remote_poll_url
                .as_deref()
                .ok_or("BFL 任务缺少轮询地址。")?;
            if snapshot
                .execution_target
                .as_ref()
                .is_some_and(|target| target.protocol == crate::bfl_flux3::PROTOCOL)
            {
                crate::bfl_flux3::validate_remote_id(id)?;
                crate::bfl_flux3::validate_poll_url(url)?;
            } else {
                crate::bfl_images::validate_remote_id(id)?;
                crate::bfl_images::validate_poll_url(url)?;
            }
        } else {
            crate::async_images::validate_remote_id(id)?;
        }
    }
    if let Some(output) = &snapshot.output {
        if output.asset_id != snapshot.id {
            return Err("任务输出素材与任务 ID 不匹配。".into());
        }
        if output.media_type.starts_with("image/") {
            validate_media_type(&output.media_type)?;
        } else {
            validate_video_media_type(&output.media_type)?;
        }
    }
    if snapshot.model_id.trim().is_empty() || snapshot.model_id.len() > 200 {
        return Err("任务模型 ID 无效。".into());
    }
    if snapshot.inputs.is_empty() || snapshot.inputs.len() > MAX_INPUTS {
        return Err("任务必须包含 1 至 64 个输入。".into());
    }
    if snapshot.capability == "image-to-text" && snapshot.request.is_none() {
        return Err("图生文任务缺少已冻结的分析模式和输出语言。".into());
    }
    if snapshot.capability == "text-to-text" && snapshot.request.is_none() {
        return Err("文案任务缺少已冻结的模式和提示词。".into());
    }
    if snapshot.capability == "text-to-image" && snapshot.request.is_none() {
        return Err("文生图任务缺少已冻结的最终提示词。".into());
    }
    if snapshot.capability == "image-inpaint" && snapshot.request.is_none() {
        return Err("局部重绘任务缺少已冻结的提示词和蒙版。".into());
    }
    if matches!(
        snapshot.capability.as_str(),
        "text-to-video" | "image-to-video"
    ) && snapshot.request.is_none()
    {
        return Err("视频任务缺少已冻结的最终提示词和参数。".into());
    }
    if let Some(TaskRequest::VisionAnalysis { mode, language }) = &snapshot.request {
        if snapshot.capability != "image-to-text"
            || !matches!(
                mode.as_str(),
                "画面描述" | "提取画中文字（OCR）" | "生成创作提示词"
            )
            || !matches!(language.as_str(), "简体中文" | "English")
        {
            return Err("图生文任务请求参数无效。".into());
        }
    }
    if let Some(TaskRequest::TextGeneration { prompt, mode }) = &snapshot.request {
        if snapshot.capability != "text-to-text"
            || !matches!(mode.as_str(), "创作" | "改写" | "翻译")
            || prompt.trim().is_empty()
            || prompt.chars().count() > MAX_PROMPT_CHARS
        {
            return Err("文案任务提示词或模式无效。".into());
        }
    }
    if let Some(TaskRequest::ImageGeneration { prompt, options }) = &snapshot.request {
        crate::async_images::validate_options(options)?;
        if snapshot.capability != "text-to-image"
            || prompt.trim().is_empty()
            || prompt.chars().count() > MAX_PROMPT_CHARS
        {
            return Err("文生图任务提示词无效。".into());
        }
    }
    if let Some(TaskRequest::ImageInpaint {
        prompt,
        mask_asset_id,
        composite_preview_asset_id,
    }) = &snapshot.request
    {
        if snapshot.capability != "image-inpaint"
            || prompt.trim().is_empty()
            || prompt.chars().count() > MAX_PROMPT_CHARS
        {
            return Err("局部重绘提示词无效。".into());
        }
        validate_id(mask_asset_id, "局部重绘蒙版素材")?;
        if let Some(asset_id) = composite_preview_asset_id {
            validate_id(asset_id, "局部重绘合成预览素材")?;
        }
    }
    if let Some(TaskRequest::VideoGeneration {
        prompt,
        mode,
        options,
    }) = &snapshot.request
    {
        if snapshot.capability != *mode
            || !matches!(mode.as_str(), "text-to-video" | "image-to-video")
            || prompt.trim().is_empty()
            || prompt.chars().count() > MAX_PROMPT_CHARS
        {
            return Err("视频任务提示词或模式无效。".into());
        }
        crate::async_video::validate_request(&snapshot.model_id, prompt, mode, options)?;
    }
    let mut node_ids = HashSet::new();
    for input in &snapshot.inputs {
        if !node_ids.insert(&input.node_id) {
            return Err("任务输入不能重复引用同一节点。".into());
        }
        validate_id(&input.node_id, "输入节点")?;
        match input.kind {
            TaskInputKind::Text => {
                if input.asset_id.is_some() || input.media_type.is_some() {
                    return Err("文本输入不能携带素材引用。".into());
                }
                if input.text.as_deref().is_none_or(|value| {
                    value.trim().is_empty() || value.chars().count() > MAX_PROMPT_CHARS
                }) {
                    return Err("文本输入不能为空且不能超过 10,000 个字符。".into());
                }
            }
            TaskInputKind::Image => {
                if input.text.is_some() {
                    return Err("图片输入不能嵌入文本或 Base64 数据。".into());
                }
                validate_id(
                    input
                        .asset_id
                        .as_deref()
                        .ok_or("图片输入缺少项目素材引用。")?,
                    "素材",
                )?;
                validate_media_type(
                    input
                        .media_type
                        .as_deref()
                        .ok_or("图片输入缺少素材类型。")?,
                )?;
            }
            TaskInputKind::Video => {
                if input.text.is_some() {
                    return Err("视频输入不能嵌入文本或 Base64 数据。".into());
                }
                validate_id(
                    input
                        .asset_id
                        .as_deref()
                        .ok_or("视频输入缺少项目素材引用。")?,
                    "素材",
                )?;
                validate_video_media_type(
                    input
                        .media_type
                        .as_deref()
                        .ok_or("视频输入缺少素材类型。")?,
                )?;
            }
        }
    }
    Ok(())
}

fn validate_project_inputs(
    snapshot: &TaskSnapshot,
    project: &ProjectDocument,
) -> Result<(), String> {
    if project.id != snapshot.project_id {
        return Err("任务快照与项目不匹配。".into());
    }
    let nodes = project.nodes.as_array().ok_or("项目节点格式无效。")?;
    let task_exists = nodes.iter().any(|node| {
        if node.get("id").and_then(|value| value.as_str()) != Some(snapshot.task_node_id.as_str()) {
            return false;
        }
        match node.get("type").and_then(|value| value.as_str()) {
            Some("task") => true,
            // Text generation can run on the existing text node.
            Some("text") if snapshot.capability == "text-to-text" => {
                node.get("data")
                    .and_then(|value| value.get("metadata"))
                    .and_then(|value| value.get("capability"))
                    .and_then(|value| value.as_str())
                    == Some("text-to-text")
            }
            // Image generation owns its prompt and result on one IMAGE node.
            // There is no intermediate task or prompt node to validate.
            Some("image") if snapshot.capability == "text-to-image" => node
                .get("data")
                .and_then(|value| value.get("metadata"))
                .is_some_and(|metadata| {
                    metadata.get("capability").and_then(|value| value.as_str())
                        == Some("text-to-image")
                        && metadata.get("taskOwner").and_then(|value| value.as_str())
                            == Some("node")
                }),
            _ => false,
        }
    });
    if !task_exists {
        return Err("任务节点不存在或不属于当前项目。".into());
    }
    for input in &snapshot.inputs {
        let node = nodes
            .iter()
            .find(|node| {
                node.get("id").and_then(|value| value.as_str()) == Some(input.node_id.as_str())
            })
            .ok_or("任务输入节点已不存在，不能冻结快照。")?;
        let data = node
            .get("data")
            .and_then(|value| value.as_object())
            .ok_or("任务输入节点数据无效。")?;
        match input.kind {
            TaskInputKind::Text
                if node.get("type").and_then(|value| value.as_str()) == Some("text")
                    && data.get("body").and_then(|value| value.as_str())
                        == input.text.as_deref() => {}
            // Direct nodes own their editable prompt. It is frozen as a
            // normal text input but does not need a throwaway prompt node.
            TaskInputKind::Text
                if input.node_id == snapshot.task_node_id
                    && matches!(&snapshot.request, Some(TaskRequest::ImageGeneration { prompt, .. } | TaskRequest::VideoGeneration { prompt, .. } | TaskRequest::TextGeneration { prompt, .. }) if input.text.as_deref() == Some(prompt.as_str())) =>
                {}
            TaskInputKind::Image
                if node.get("type").and_then(|value| value.as_str()) == Some("image")
                    && data
                        .get("metadata")
                        .and_then(|value| value.get("assetId"))
                        .and_then(|value| value.as_str())
                        == input.asset_id.as_deref()
                    && data
                        .get("metadata")
                        .and_then(|value| value.get("mediaType"))
                        .and_then(|value| value.as_str())
                        == input.media_type.as_deref() => {}
            TaskInputKind::Video
                if node.get("type").and_then(|value| value.as_str()) == Some("video")
                    && data
                        .get("metadata")
                        .and_then(|value| value.get("assetId"))
                        .and_then(|value| value.as_str())
                        == input.asset_id.as_deref()
                    && data
                        .get("metadata")
                        .and_then(|value| value.get("mediaType"))
                        .and_then(|value| value.as_str())
                        == input.media_type.as_deref() => {}
            _ => return Err("任务输入已改变或不再是受支持的项目引用，请重新审阅。".into()),
        }
    }
    if let Some(
        TaskRequest::ImageGeneration { prompt, .. } | TaskRequest::VideoGeneration { prompt, .. },
    ) = &snapshot.request
    {
        if !snapshot.inputs.iter().any(|input| {
            input.kind == TaskInputKind::Text && input.text.as_deref() == Some(prompt.as_str())
        }) {
            return Err("文生图最终提示词不匹配已冻结的文本输入。".into());
        }
    }
    Ok(())
}

fn validate_id(value: &str, label: &str) -> Result<(), String> {
    if value.is_empty()
        || value.len() > 128
        || !value
            .chars()
            .all(|char| char.is_ascii_alphanumeric() || char == '-' || char == '_')
    {
        return Err(format!("{label} ID 无效。"));
    }
    Ok(())
}

fn validate_media_type(value: &str) -> Result<(), String> {
    match value {
        "image/jpeg" | "image/png" | "image/webp" | "image/gif" => Ok(()),
        _ => Err("任务图片仅允许项目内的 JPEG、PNG、WebP 或 GIF 素材。".into()),
    }
}

fn validate_video_media_type(value: &str) -> Result<(), String> {
    match value {
        "video/mp4" | "video/quicktime" => Ok(()),
        _ => Err("任务视频仅允许项目内的 MP4 或 MOV 素材。".into()),
    }
}

fn cancel_snapshot(snapshot: &mut TaskSnapshot) -> Result<(), String> {
    if snapshot.status != TaskStatus::Queued {
        return Err("只能取消尚未发送给服务商的本地待提交任务。".into());
    }
    snapshot.status = TaskStatus::Cancelled;
    clear_model_queue_state(snapshot);
    snapshot.next_poll_at = None;
    snapshot.error = None;
    snapshot.updated_at = now_millis();
    Ok(())
}

fn now_millis() -> String {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis()
        .to_string()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::{
        io::{Read, Write},
        net::TcpListener,
        thread,
        time::Duration,
    };

    fn snapshot() -> TaskSnapshot {
        TaskSnapshot {
            schema_version: TASK_SCHEMA_VERSION,
            id: "task_123".into(),
            project_id: "project_123".into(),
            task_node_id: "node_task".into(),
            capability: "image-to-text".into(),
            connection_id: "connection_123".into(),
            model_id: "vision-model".into(),
            created_at: "1".into(),
            updated_at: "1".into(),
            status: TaskStatus::Queued,
            execution_target: None,
            next_poll_at: None,
            capacity_queue_entered_at: None,
            capacity_queue_position: None,
            rate_limited_until: None,
            rate_limit_attempts: 0,
            output: None,
            text_output: None,
            remote_task_id: None,
            remote_poll_url: None,
            error: None,
            request: Some(TaskRequest::VisionAnalysis {
                mode: "画面描述".into(),
                language: "简体中文".into(),
            }),
            inputs: vec![TaskInputSnapshot {
                node_id: "node_image".into(),
                kind: TaskInputKind::Image,
                text: None,
                asset_id: Some("asset_123".into()),
                media_type: Some("image/png".into()),
            }],
        }
    }

    #[test]
    fn renderer_request_tags_round_trip_and_legacy_snapshots_remain_readable() {
        for (kind, legacy_kind, fields) in [
            (
                "image-generation",
                "imageGeneration",
                json!({ "prompt": "一只猫" }),
            ),
            (
                "vision-analysis",
                "visionAnalysis",
                json!({ "mode": "画面描述", "language": "简体中文" }),
            ),
            (
                "image-inpaint",
                "imageInpaint",
                json!({ "prompt": "把天空变成黄昏", "maskAssetId": "mask_123", "compositePreviewAssetId": "preview_123" }),
            ),
            (
                "video-generation",
                "videoGeneration",
                json!({ "prompt": "镜头缓慢推近", "mode": "text-to-video", "options": { "durationSeconds": 5, "cameraMotion": "推近" } }),
            ),
        ] {
            let mut request = fields.clone();
            request["kind"] = json!(kind);
            let parsed: TaskRequest = serde_json::from_value(request.clone()).unwrap();
            assert_eq!(serde_json::to_value(parsed).unwrap(), request);
            let mut legacy = fields;
            legacy["kind"] = json!(legacy_kind);
            let parsed: TaskRequest = serde_json::from_value(legacy).unwrap();
            assert_eq!(serde_json::to_value(parsed).unwrap(), request);
        }
        let mut wire = serde_json::to_value(snapshot()).unwrap();
        wire["request"] =
            json!({ "kind": "vision-analysis", "mode": "画面描述", "language": "简体中文" });
        let parsed: TaskSnapshot = serde_json::from_value(wire).unwrap();
        assert!(validate_snapshot(&parsed).is_ok());
    }

    #[test]
    fn snapshot_rejects_embedded_media_and_duplicate_inputs() {
        let mut invalid = snapshot();
        invalid.inputs[0].text = Some("data:image/png;base64,abc".into());
        assert!(validate_snapshot(&invalid).is_err());
        invalid.inputs[0].text = None;
        invalid.inputs.push(invalid.inputs[0].clone());
        assert!(validate_snapshot(&invalid).is_err());
    }

    #[test]
    fn standalone_video_prompt_is_a_frozen_task_input_without_a_dummy_node() {
        let mut video = snapshot();
        video.capability = "text-to-video".into();
        video.model_id = "video-model".into();
        video.request = Some(TaskRequest::VideoGeneration {
            prompt: "镜头从广角缓慢推近主体".into(),
            mode: "text-to-video".into(),
            options: crate::async_video::VideoOptions {
                duration_seconds: Some(5),
                ..Default::default()
            },
        });
        video.inputs = vec![TaskInputSnapshot {
            node_id: "node_task".into(),
            kind: TaskInputKind::Text,
            text: Some("镜头从广角缓慢推近主体".into()),
            asset_id: None,
            media_type: None,
        }];
        assert!(validate_snapshot(&video).is_ok());
        let document = ProjectDocument {
            schema_version: 1,
            id: "project_123".into(),
            name: "视频项目".into(),
            created_at: "1".into(),
            updated_at: "1".into(),
            nodes: json!([{ "id": "node_task", "type": "task", "data": { "body": "镜头从广角缓慢推近主体" } }]),
            edges: json!([]),
            viewport: json!({}),
            media_library: vec![],
        };
        assert!(validate_project_inputs(&video, &document).is_ok());
    }

    #[test]
    fn text_generation_uses_the_existing_text_node_as_its_task_owner() {
        let mut text = snapshot();
        text.task_node_id = "node_text".into();
        text.capability = "text-to-text".into();
        text.model_id = "text-model".into();
        text.request = Some(TaskRequest::TextGeneration {
            prompt: "上游内容\n当前节点要求".into(),
            mode: "创作".into(),
        });
        text.inputs = vec![TaskInputSnapshot {
            node_id: "node_text".into(),
            kind: TaskInputKind::Text,
            text: Some("上游内容\n当前节点要求".into()),
            asset_id: None,
            media_type: None,
        }];
        let document = ProjectDocument {
            schema_version: 1,
            id: "project_123".into(),
            name: "文案项目".into(),
            created_at: "1".into(),
            updated_at: "1".into(),
            nodes: json!([{ "id": "node_text", "type": "text", "data": { "body": "当前节点要求", "metadata": { "capability": "text-to-text" } } }]),
            edges: json!([]),
            viewport: json!({}),
            media_library: vec![],
        };
        assert!(validate_snapshot(&text).is_ok());
        assert!(validate_project_inputs(&text, &document).is_ok());
    }

    #[test]
    fn vision_request_is_limited_to_reviewed_modes_and_languages() {
        let mut invalid = snapshot();
        invalid.request = Some(TaskRequest::VisionAnalysis {
            mode: "任意指令".into(),
            language: "简体中文".into(),
        });
        assert!(validate_snapshot(&invalid).is_err());
    }

    #[test]
    fn vision_adapter_builds_a_host_only_data_url_and_rejects_empty_content() {
        let payload = build_vision_payload(
            "vision-model",
            "描述画面",
            "简体中文",
            "image/png",
            &[1, 2, 3],
        );
        assert_eq!(
            payload
                .pointer("/messages/0/content/1/image_url/url")
                .and_then(|value| value.as_str()),
            Some("data:image/png;base64,AQID")
        );
        assert_eq!(
            extract_vision_content(&json!({ "choices": [{ "message": { "content": "  " } }] })),
            Err("视觉服务没有返回可用文本。".into())
        );
    }

    #[test]
    fn native_gemini_and_claude_decoders_only_accept_bounded_text_blocks() {
        assert_eq!(
            extract_gemini_text(&json!({
                "candidates": [{ "content": { "parts": [{ "text": "画面中有一艘船" }] } }]
            })),
            Ok("画面中有一艘船".into())
        );
        assert_eq!(
            extract_anthropic_text(&json!({
                "content": [{ "type": "tool_use", "name": "ignored" }, { "type": "text", "text": "可见文字" }]
            })),
            Ok("可见文字".into())
        );
        assert!(extract_gemini_text(&json!({ "candidates": [] })).is_err());
        assert!(extract_anthropic_text(&json!({ "content": [] })).is_err());
        assert_eq!(
            anthropic_messages_endpoint("https://api.anthropic.com/v1")
                .unwrap()
                .as_str(),
            "https://api.anthropic.com/v1/messages"
        );
    }

    #[test]
    fn gemini_image_adapter_accepts_inline_image_bytes_only() {
        let payload = build_gemini_image_payload("一颗香蕉");
        assert_eq!(
            payload.pointer("/generationConfig/responseModalities/1"),
            Some(&json!("IMAGE"))
        );
        let image = png_image(1, 1, png::ColorType::Rgba, &[12, 34, 56, 255]);
        assert_eq!(
            extract_gemini_image(&json!({
                "candidates": [{ "content": { "parts": [{
                    "inlineData": { "mimeType": "image/png", "data": STANDARD.encode(&image) }
                }] } }]
            })),
            Ok(("image/png".into(), image))
        );
        assert!(extract_gemini_image(&json!({
            "candidates": [{ "content": { "parts": [{
                "inlineData": { "mimeType": "text/plain", "data": "AQID" }
            }] } }]
        }))
        .is_err());
    }

    #[test]
    fn gemini_generation_uses_official_api_key_header_not_bearer_auth() {
        let output = png_image(1, 1, png::ColorType::Rgba, &[12, 34, 56, 255]);
        let (base_url, worker) = image_mock_server(format!(
            r#"{{"candidates":[{{"content":{{"parts":[{{"inlineData":{{"mimeType":"image/png","data":"{}"}}}}]}}}}]}}"#,
            STANDARD.encode(&output)
        ));
        let mut connection = image_connection(base_url);
        connection.protocol = "gemini-generate-content".into();
        let result =
            submit_gemini_image_generation(&connection, "test-secret", "gemini-test", "一艘船")
                .unwrap();
        assert_eq!(result, ("image/png".into(), output));
        let request = String::from_utf8(worker.join().unwrap())
            .unwrap()
            .to_ascii_lowercase();
        assert!(request.starts_with("post /v1/models/gemini-test:generatecontent http/1.1"));
        assert!(request.contains("x-goog-api-key: test-secret"));
        assert!(!request.contains("authorization: bearer test-secret"));
    }

    #[test]
    fn gemini_model_is_one_path_segment_and_cannot_inject_a_query() {
        let url = gemini_generation_endpoint("https://example.com/v1beta/", "test-model").unwrap();
        assert_eq!(url.path(), "/v1beta/models/test-model:generateContent");
        let injected =
            gemini_generation_endpoint("https://example.com/v1beta", "../other?key=value#fragment")
                .unwrap();
        assert!(injected.query().is_none());
        assert!(injected.fragment().is_none());
        assert_eq!(injected.path_segments().unwrap().count(), 3);
        assert_eq!(
            gemini_generation_endpoint("https://example.com/v1beta", "models/test-model")
                .unwrap()
                .path(),
            "/v1beta/models/test-model:generateContent"
        );
    }

    #[test]
    fn snapshot_requires_existing_task_and_input_nodes() {
        let document = ProjectDocument {
            schema_version: 1,
            id: "project_123".into(),
            name: "测试项目".into(),
            created_at: "1".into(),
            updated_at: "1".into(),
            nodes: json!([
                { "id": "node_task", "type": "task", "data": {} },
                { "id": "node_image", "type": "image", "data": { "metadata": { "assetId": "asset_123", "mediaType": "image/png" } } }
            ]),
            edges: json!([]),
            viewport: json!({}),
            media_library: vec![],
        };
        assert!(validate_project_inputs(&snapshot(), &document).is_ok());
        let mut invalid = snapshot();
        invalid.inputs[0].node_id = "missing_node".into();
        assert!(validate_project_inputs(&invalid, &document).is_err());
    }

    #[test]
    fn only_unsubmitted_snapshots_can_be_cancelled_locally() {
        let mut queued = snapshot();
        queued.capacity_queue_entered_at = Some("10".into());
        queued.capacity_queue_position = Some(2);
        queued.rate_limited_until = Some(99);
        queued.rate_limit_attempts = 1;
        assert!(cancel_snapshot(&mut queued).is_ok());
        assert_eq!(queued.status, TaskStatus::Cancelled);
        assert!(queued.capacity_queue_entered_at.is_none());
        assert!(queued.capacity_queue_position.is_none());
        assert!(queued.rate_limited_until.is_none());
        assert_eq!(queued.rate_limit_attempts, 0);
        assert!(cancel_snapshot(&mut queued).is_err());
    }

    #[test]
    fn asynchronous_recovery_records_round_trip_without_losing_remote_id_or_output() {
        let mut task = snapshot();
        task.status = TaskStatus::Running;
        task.remote_task_id = Some("image_remote_123".into());
        task.execution_target = Some(ExecutionTarget {
            protocol: crate::async_images::WUYIN.into(),
            base_url: "https://api.wuyinkeji.com".into(),
        });
        task.next_poll_at = Some(poll_deadline(90_000));
        let restored: TaskSnapshot =
            serde_json::from_value(serde_json::to_value(&task).unwrap()).unwrap();
        assert!(validate_snapshot(&restored).is_ok());
        assert_eq!(restored.remote_task_id, task.remote_task_id);
        assert_eq!(restored.execution_target, task.execution_target);
        assert!(cancel_snapshot(&mut task).is_err());
        task.status = TaskStatus::Completed;
        task.output = Some(ImageOutput {
            asset_id: task.id.clone(),
            media_type: "image/png".into(),
        });
        let result = image_execution_result(task.clone()).unwrap();
        assert_eq!(result.asset_id, Some(task.id.clone()));
        task.output.as_mut().unwrap().asset_id = "different-task".into();
        assert!(validate_snapshot(&task).is_err());
    }

    #[test]
    fn image_generation_requires_a_matching_frozen_prompt_input() {
        let mut invalid = snapshot();
        invalid.capability = "text-to-image".into();
        invalid.request = Some(TaskRequest::ImageGeneration {
            options: Default::default(),
            prompt: "一只猫".into(),
        });
        assert!(validate_snapshot(&invalid).is_ok());
        assert!(validate_project_inputs(&invalid, &ProjectDocument { schema_version: 1, id: "project_123".into(), name: "测试".into(), created_at: "1".into(), updated_at: "1".into(), nodes: json!([{ "id": "node_task", "type": "task", "data": {} }, { "id": "node_image", "type": "image", "data": { "metadata": { "assetId": "asset_123", "mediaType": "image/png" } } }]), edges: json!([]), viewport: json!({}), media_library: vec![] }).is_err());
    }

    #[test]
    fn inpaint_requires_exactly_one_source_image_and_a_valid_private_mask_id() {
        let mut task = snapshot();
        task.capability = "image-inpaint".into();
        task.request = Some(TaskRequest::ImageInpaint {
            prompt: "把天空变成黄昏".into(),
            mask_asset_id: "mask_123".into(),
            composite_preview_asset_id: Some("preview_123".into()),
        });
        assert!(validate_snapshot(&task).is_ok());
        assert!(validate_consumed_inputs(&task).is_ok());
        task.inputs.push(TaskInputSnapshot {
            node_id: "node_extra".into(),
            ..task.inputs[0].clone()
        });
        assert!(validate_consumed_inputs(&task).is_err());
        task.inputs.pop();
        task.inputs.push(TaskInputSnapshot {
            node_id: "node_text".into(),
            kind: TaskInputKind::Text,
            text: Some("not permitted".into()),
            asset_id: None,
            media_type: None,
        });
        assert!(validate_consumed_inputs(&task).is_err());
        if let Some(TaskRequest::ImageInpaint { mask_asset_id, .. }) = &mut task.request {
            *mask_asset_id = "../not-a-private-asset".into();
        }
        assert!(validate_snapshot(&task).is_err());
    }

    #[test]
    fn inpaint_request_accepts_the_toapis_async_adapter() {
        let mut task = snapshot();
        task.capability = "image-inpaint".into();
        task.model_id = "gpt-image-2-official".into();
        task.request = Some(TaskRequest::ImageInpaint {
            prompt: "把天空变成黄昏".into(),
            mask_asset_id: "mask_123".into(),
            composite_preview_asset_id: None,
        });
        let connection: provider_store::ProviderConnection = serde_json::from_value(json!({
            "id": "connection_123",
            "displayName": "ToAPIs",
            "protocol": crate::async_images::TOAPIS,
            "baseUrl": "https://toapis.cn/v1",
            "modelProfiles": [],
            "enabled": true,
        }))
        .unwrap();
        assert!(validate_image_request(&connection, &task).is_ok());

        task.model_id = "gpt-image-2".into();
        assert!(validate_image_request(&connection, &task).is_err());
    }

    fn png_image(width: u32, height: u32, color: png::ColorType, pixels: &[u8]) -> Vec<u8> {
        let mut bytes = Vec::new();
        let mut encoder = png::Encoder::new(&mut bytes, width, height);
        encoder.set_color(color);
        encoder.set_depth(png::BitDepth::Eight);
        encoder
            .write_header()
            .unwrap()
            .write_image_data(pixels)
            .unwrap();
        bytes
    }

    #[test]
    fn inpaint_mask_decodes_with_alpha_transparency_and_source_dimensions() {
        let source = png_image(
            2,
            2,
            png::ColorType::Rgba,
            &[
                12, 34, 56, 255, 12, 34, 56, 255, 12, 34, 56, 255, 12, 34, 56, 255,
            ],
        );
        let editable_mask = png_image(
            2,
            2,
            png::ColorType::Rgba,
            &[0, 0, 0, 255, 0, 0, 0, 0, 0, 0, 0, 255, 0, 0, 0, 255],
        );
        assert_eq!(validate_editable_png_mask(&editable_mask), Ok((2, 2)));
        assert!(validate_inpaint_asset_pair(&source, "image/png", &editable_mask).is_ok());
    }

    #[test]
    fn inpaint_mask_rejects_missing_alpha_no_selection_and_dimension_mismatch() {
        let source = png_image(
            2,
            2,
            png::ColorType::Rgba,
            &[
                12, 34, 56, 255, 12, 34, 56, 255, 12, 34, 56, 255, 12, 34, 56, 255,
            ],
        );
        let no_alpha = png_image(
            2,
            2,
            png::ColorType::Rgb,
            &[0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
        );
        assert!(validate_editable_png_mask(&no_alpha)
            .unwrap_err()
            .contains("Alpha"));
        let no_selection = png_image(
            2,
            2,
            png::ColorType::Rgba,
            &[0, 0, 0, 255, 0, 0, 0, 255, 0, 0, 0, 255, 0, 0, 0, 255],
        );
        assert!(validate_editable_png_mask(&no_selection)
            .unwrap_err()
            .contains("透明"));
        let wrong_size = png_image(
            3,
            2,
            png::ColorType::Rgba,
            &[
                0, 0, 0, 0, 0, 0, 0, 255, 0, 0, 0, 255, 0, 0, 0, 255, 0, 0, 0, 255, 0, 0, 0, 255,
            ],
        );
        assert!(
            validate_inpaint_asset_pair(&source, "image/png", &wrong_size)
                .unwrap_err()
                .contains("尺寸")
        );
        assert!(
            validate_editable_png_mask(b"\x89PNG\r\n\x1a\nnot-a-real-png")
                .unwrap_err()
                .contains("无法解码")
        );
    }

    fn image_connection(base_url: String) -> provider_store::ProviderConnection {
        serde_json::from_value(json!({
            "id": "connection_123",
            "displayName": "mock image provider",
            "protocol": "openai-compatible-images",
            "baseUrl": base_url,
            "modelProfiles": [],
            "enabled": true,
        }))
        .unwrap()
    }

    fn image_mock_server(response_body: String) -> (String, thread::JoinHandle<Vec<u8>>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let base_url = format!("http://{}/v1", listener.local_addr().unwrap());
        let worker = thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            stream
                .set_read_timeout(Some(Duration::from_secs(5)))
                .unwrap();
            let mut request = Vec::new();
            let mut buffer = [0u8; 4096];
            loop {
                let count = stream.read(&mut buffer).unwrap();
                assert!(count > 0, "client closed mock provider request early");
                request.extend_from_slice(&buffer[..count]);
                if let Some(headers_end) = request.windows(4).position(|part| part == b"\r\n\r\n") {
                    let headers =
                        String::from_utf8_lossy(&request[..headers_end]).to_ascii_lowercase();
                    let content_length = headers
                        .lines()
                        .find_map(|line| {
                            line.strip_prefix("content-length:")
                                .and_then(|value| value.trim().parse::<usize>().ok())
                        })
                        .unwrap_or(0);
                    if request.len() >= headers_end + 4 + content_length {
                        break;
                    }
                }
            }
            write!(stream, "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{response_body}", response_body.len()).unwrap();
            request
        });
        (base_url, worker)
    }

    #[test]
    fn openai_compatible_generation_uses_standard_endpoint_and_private_base64_output() {
        let output = png_image(1, 1, png::ColorType::Rgba, &[12, 34, 56, 255]);
        let (base_url, worker) = image_mock_server(format!(
            r#"{{"data":[{{"b64_json":"{}"}}]}}"#,
            STANDARD.encode(&output)
        ));
        let result = submit_openai_compatible_image_generation(
            &image_connection(base_url),
            "test-key",
            "image-model",
            "a sailboat at dusk",
            &crate::async_images::ImageOptions {
                size: Some("1024x1024".into()),
                quality: Some("high".into()),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(result, ("image/png".into(), output));
        let request = String::from_utf8(worker.join().unwrap()).unwrap();
        assert!(request.starts_with("POST /v1/images/generations HTTP/1.1"));
        assert!(
            request.contains("authorization: Bearer test-key")
                || request.contains("Authorization: Bearer test-key")
        );
        assert!(request.contains("\"response_format\":\"b64_json\""));
        assert!(request.contains("\"model\":\"image-model\""));
    }

    #[test]
    fn openai_compatible_inpaint_submits_source_and_mask_as_multipart() {
        let output = png_image(1, 1, png::ColorType::Rgba, &[12, 34, 56, 255]);
        let (base_url, worker) = image_mock_server(format!(
            r#"{{"data":[{{"b64_json":"{}"}}]}}"#,
            STANDARD.encode(&output)
        ));
        let result = submit_openai_compatible_image_inpaint(
            &image_connection(base_url),
            "test-key",
            "image-model",
            "only replace the selected sky",
            "image/png",
            b"\x89PNG\r\n\x1a\nsource".to_vec(),
            b"\x89PNG\r\n\x1a\nmask".to_vec(),
        )
        .unwrap();
        assert_eq!(result.0, "image/png");
        let request = String::from_utf8_lossy(&worker.join().unwrap()).to_string();
        assert!(request.starts_with("POST /v1/images/edits HTTP/1.1"));
        assert!(request
            .to_ascii_lowercase()
            .contains("content-type: multipart/form-data"));
        assert!(request.contains("name=\"model\""));
        assert!(request.contains("name=\"prompt\""));
        assert!(request.contains("name=\"image\""));
        assert!(request.contains("name=\"mask\""));
        assert!(request.contains("selection-mask.png"));
    }

    #[test]
    fn openai_image_response_rejects_non_images_and_unsafe_endpoints() {
        assert!(
            extract_openai_image(&json!({ "data": [{ "b64_json": "PHNjcmlwdD4=" }] })).is_err()
        );
        assert!(extract_openai_image(&json!({
            "data": [{ "b64_json": "iVBORw0KGgo=" }]
        }))
        .is_err());
        assert!(openai_images_endpoint("https://example.com/v1?token=secret", "edits").is_err());
        assert_eq!(
            openai_images_endpoint("https://example.com/v1/", "generations")
                .unwrap()
                .path(),
            "/v1/images/generations"
        );
    }

    #[test]
    fn a_node_cannot_be_queued_again_while_a_previous_attempt_is_live() {
        let next = snapshot();
        for status in [
            TaskStatus::Queued,
            TaskStatus::Running,
            TaskStatus::Reauthorize,
        ] {
            let mut existing = snapshot();
            existing.id = "other_snapshot".into();
            existing.status = status;
            assert!(validate_new_attempt(&next, &[existing]).is_err());
        }
        for status in [
            TaskStatus::Completed,
            TaskStatus::Failed,
            TaskStatus::Cancelled,
        ] {
            let mut terminal = snapshot();
            terminal.status = status;
            assert!(validate_new_attempt(&next, &[terminal]).is_ok());
        }
        let mut other = snapshot();
        other.task_node_id = "another_node".into();
        assert!(validate_new_attempt(&next, &[other]).is_ok());
    }

    #[test]
    fn only_terminal_task_records_allow_project_deletion() {
        for status in [
            TaskStatus::Queued,
            TaskStatus::Uploading,
            TaskStatus::Running,
            TaskStatus::Reauthorize,
        ] {
            assert!(blocks_project_deletion(&status));
        }
        for status in [
            TaskStatus::Completed,
            TaskStatus::Failed,
            TaskStatus::Cancelled,
        ] {
            assert!(!blocks_project_deletion(&status));
        }
    }

    #[test]
    fn completed_or_failed_node_can_generate_again_without_a_new_node() {
        let next = snapshot();
        for status in [
            TaskStatus::Completed,
            TaskStatus::Failed,
            TaskStatus::Cancelled,
        ] {
            let mut existing = next.clone();
            existing.id = format!("prior-{status:?}");
            existing.status = status;
            assert!(validate_new_attempt(&next, &[existing]).is_ok());
        }
        let mut active = next.clone();
        active.status = TaskStatus::Running;
        assert!(validate_new_attempt(&next, &[active]).is_err());
    }

    #[test]
    fn image_generation_uses_the_existing_image_node_as_its_task_owner() {
        let mut image = snapshot();
        image.task_node_id = "node_image_task".into();
        image.capability = "text-to-image".into();
        image.model_id = "image-model".into();
        image.request = Some(TaskRequest::ImageGeneration {
            prompt: "上游风格\n蓝色陶瓷杯".into(),
            options: Default::default(),
        });
        image.inputs = vec![TaskInputSnapshot {
            node_id: "node_image_task".into(),
            kind: TaskInputKind::Text,
            text: Some("上游风格\n蓝色陶瓷杯".into()),
            asset_id: None,
            media_type: None,
        }];
        let document = ProjectDocument {
            schema_version: 1,
            id: "project_123".into(),
            name: "图片项目".into(),
            created_at: "1".into(),
            updated_at: "1".into(),
            nodes: json!([{
                "id": "node_image_task",
                "type": "image",
                "data": {
                    "body": "蓝色陶瓷杯",
                    "metadata": { "capability": "text-to-image", "taskOwner": "node" }
                }
            }]),
            edges: json!([]),
            viewport: json!({}),
            media_library: vec![],
        };
        assert!(validate_snapshot(&image).is_ok());
        assert!(validate_project_inputs(&image, &document).is_ok());
    }

    #[test]
    fn configured_model_limit_counts_running_image_work_but_not_completed_work() {
        let mut task = snapshot();
        task.capability = "text-to-image".into();
        task.request = Some(TaskRequest::ImageGeneration {
            prompt: "一只猫".into(),
            options: Default::default(),
        });
        task.status = TaskStatus::Running;
        assert!(counts_against_connection_limit(&task));
        assert!(enforce_model_submission_limit(1, 1).is_err());
        task.status = TaskStatus::Completed;
        assert!(!counts_against_connection_limit(&task));
        assert!(enforce_model_submission_limit(1, 0).is_ok());
        task.status = TaskStatus::Reauthorize;
        task.remote_task_id = Some("remote_task_123".into());
        assert!(counts_against_connection_limit(&task));
    }

    #[test]
    fn dormant_or_other_model_tasks_do_not_block_a_model_limit_scan() {
        let legacy_inpaint = json!({
            "schemaVersion": 1,
            "connectionId": "old-image-provider",
            "capability": "image-inpaint",
            "status": "queued",
            "request": { "kind": "image-inpaint", "instruction": "legacy", "mask": {} }
        });
        let bytes = serde_json::to_vec(&legacy_inpaint).unwrap();
        assert!(!belongs_to_media_model(&bytes, "new-image-provider", "new-image-model").unwrap());
        assert!(!belongs_to_media_model(&bytes, "old-image-provider", "old-image-model").unwrap());

        let active = json!({
            "connectionId": "new-image-provider",
            "modelId": "new-image-model",
            "capability": "text-to-image",
            "status": "running",
            "remoteTaskId": "image_123"
        });
        assert!(belongs_to_media_model(
            &serde_json::to_vec(&active).unwrap(),
            "new-image-provider",
            "new-image-model",
        )
        .unwrap());

        let unknown_active_state = json!({
            "connectionId": "new-image-provider",
            "modelId": "new-image-model",
            "capability": "text-to-image",
            "status": "mystery"
        });
        assert!(belongs_to_media_model(
            &serde_json::to_vec(&unknown_active_state).unwrap(),
            "new-image-provider",
            "new-image-model",
        )
        .is_err());
    }

    #[test]
    fn model_submission_lock_prevents_simultaneous_count_and_reserve_for_one_model() {
        let first = model_submission_operation("connection_limit_test", "model_a")
            .unwrap()
            .unwrap();
        assert!(
            model_submission_operation("connection_limit_test", "model_a")
                .unwrap()
                .is_none()
        );
        assert!(
            model_submission_operation("connection_limit_test", "model_b")
                .unwrap()
                .is_some()
        );
        drop(first);
        assert!(
            model_submission_operation("connection_limit_test", "model_a")
                .unwrap()
                .is_some()
        );
    }

    #[test]
    fn fifo_ticket_prevents_a_later_task_from_overtaking_an_earlier_waiter() {
        let mut lane = ModelLaneState {
            active: 1,
            queue: vec![ModelQueueTicket {
                project_id: "project_earlier".into(),
                task_id: "task_earlier".into(),
                entered_at: 10,
            }],
            rate_limited_until: None,
        };
        let mut later = snapshot();
        later.project_id = "project_later".into();
        later.id = "task_later".into();
        later.capacity_queue_entered_at = Some("11".into());
        assert_eq!(lane.queue_position(&later), 2);

        let mut earlier = snapshot();
        earlier.project_id = "project_earlier".into();
        earlier.id = "task_earlier".into();
        earlier.capacity_queue_entered_at = Some("10".into());
        let mut only_earlier = ModelLaneState::default();
        assert_eq!(only_earlier.queue_position(&earlier), 1);
    }

    #[test]
    fn rate_limit_backoff_is_bounded_and_only_matches_rate_limit_errors() {
        assert_eq!(provider_rate_limit_delay(1), RATE_LIMIT_INITIAL_BACKOFF_MS);
        assert_eq!(provider_rate_limit_delay(2), 60_000);
        assert_eq!(provider_rate_limit_delay(5), RATE_LIMIT_MAX_BACKOFF_MS);
        assert_eq!(
            provider_rate_limit_delay(u8::MAX),
            RATE_LIMIT_MAX_BACKOFF_MS
        );
        assert!(is_provider_rate_limited("HTTP 429 Too Many Requests"));
        assert!(is_provider_rate_limited("服务商暂时限流"));
        assert!(!is_provider_rate_limited("图片服务拒绝参数"));
    }

    #[test]
    fn execution_cannot_silently_ignore_extra_reviewed_inputs() {
        let mut vision = snapshot();
        assert!(validate_consumed_inputs(&vision).is_ok());
        let mut second = vision.inputs[0].clone();
        second.node_id = "second_image".into();
        vision.inputs.push(second);
        assert!(validate_consumed_inputs(&vision).is_err());
        let mut image = snapshot();
        image.capability = "text-to-image".into();
        image.request = Some(TaskRequest::ImageGeneration {
            prompt: "  cat\n".into(),
            options: Default::default(),
        });
        let text = TaskInputSnapshot {
            node_id: "prompt".into(),
            kind: TaskInputKind::Text,
            text: Some("  cat\n".into()),
            asset_id: None,
            media_type: None,
        };
        image.inputs.push(text.clone());
        assert!(validate_consumed_inputs(&image).is_ok());
        assert!(validate_snapshot(&image).is_ok());
        image.inputs.push(TaskInputSnapshot {
            node_id: "other_prompt".into(),
            ..text
        });
        assert!(validate_consumed_inputs(&image).is_err());
        image.inputs[1].text = Some(" \n".into());
        assert!(validate_snapshot(&image).is_err());
    }

    #[test]
    fn frozen_vision_target_cannot_be_redirected_by_editing_connection() {
        let mut connection: provider_store::ProviderConnection = serde_json::from_value(json!({
            "id": "connection_123", "displayName": "test", "protocol": "openai-compatible-vision", "baseUrl": "https://toapis.cn/v1/", "modelProfiles": [], "enabled": true
        })).unwrap();
        let mut task = snapshot();
        task.execution_target = Some(execution_target(&connection));
        connection.base_url = "https://toapis.cn/v1".into();
        assert!(validate_execution_target(&task, &connection).is_ok());
        connection.base_url = "https://another.example/v1".into();
        assert!(validate_execution_target(&task, &connection).is_err());
    }

    #[test]
    fn locally_saved_image_recovers_without_remote_url_or_credentials() {
        let mut task = snapshot();
        task.status = TaskStatus::Running;
        task.next_poll_at = Some(u64::MAX);
        task.error = Some("interrupted".into());
        assert!(recover_image_output(&mut task, b"<html>error</html>").is_err());
        let output = png_image(1, 1, png::ColorType::Rgba, &[12, 34, 56, 255]);
        recover_image_output(&mut task, &output).unwrap();
        assert_eq!(task.status, TaskStatus::Completed);
        assert_eq!(task.output.unwrap().asset_id, task.id);
        assert!(task.next_poll_at.is_none());
        assert!(task.error.is_none());
    }

    #[test]
    fn analysis_result_survives_snapshot_persistence() {
        let mut task = snapshot();
        task.status = TaskStatus::Completed;
        task.text_output = Some("已识别的画面文字".into());
        let restored: TaskSnapshot =
            serde_json::from_slice(&serde_json::to_vec(&task).unwrap()).unwrap();
        assert_eq!(restored.text_output, task.text_output);
        assert!(validate_snapshot(&restored).is_ok());
    }
}
