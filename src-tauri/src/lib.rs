//! Native host boundary. The renderer must never access files or credentials directly.

mod adapter_registry;
mod alibaba_wan;
mod async_images;
mod async_video;
mod bfl_flux3;
mod bfl_images;
mod deepseek_chat;
mod gemini_interactions_image;
mod gemini_omni;
mod gemini_video;
mod minimax_h3;
mod minimax_hailuo;
mod operation_lock;
mod pixverse;
mod project_store;
mod provider_response;
mod provider_store;
mod toapis_video;
mod vidu_q3;
mod volcengine_seedance;
mod volcengine_seedream;
mod wuyin_video;
mod xai_grok_video;
// Public to the native adapter runtime, but not registered as renderer IPC.
pub mod task_store;

#[tauri::command]
fn list_provider_connections(
    app: tauri::AppHandle,
) -> Result<Vec<provider_store::ProviderConnection>, String> {
    provider_store::list(&app)
}

#[tauri::command]
fn save_provider_connection(
    app: tauri::AppHandle,
    input: provider_store::SaveProviderConnectionInput,
) -> Result<provider_store::ProviderConnection, String> {
    provider_store::upsert(&app, input)
}

#[tauri::command]
fn delete_provider_connection(app: tauri::AppHandle, id: String) -> Result<(), String> {
    provider_store::remove(&app, &id)
}

#[tauri::command]
async fn test_provider_connection(
    app: tauri::AppHandle,
    id: String,
) -> Result<provider_store::ConnectionTestResult, String> {
    tauri::async_runtime::spawn_blocking(move || provider_store::test_connection(&app, &id))
        .await
        .map_err(|_| "连接测试意外中断，请重新测试。".to_string())?
}

#[tauri::command]
fn list_local_projects(
    app: tauri::AppHandle,
) -> Result<Vec<project_store::ProjectSummary>, String> {
    project_store::list(&app)
}

#[tauri::command]
fn load_local_project(
    app: tauri::AppHandle,
    id: String,
) -> Result<project_store::ProjectDocument, String> {
    project_store::load(&app, &id)
}

#[tauri::command]
fn save_local_project(
    app: tauri::AppHandle,
    document: project_store::ProjectDocument,
) -> Result<project_store::ProjectDocument, String> {
    project_store::save(&app, document)
}

#[tauri::command]
fn delete_local_project(app: tauri::AppHandle, id: String) -> Result<(), String> {
    if task_store::has_active_tasks(&app, &id)? {
        return Err(
            "项目仍有排队、执行中或待重新授权的任务；请先在任务队列完成或取消它们。".into(),
        );
    }
    project_store::remove(&app, &id)
}

#[tauri::command]
fn import_project_asset(
    app: tauri::AppHandle,
    input: project_store::ImportProjectAssetInput,
) -> Result<(), String> {
    project_store::import_asset(&app, input)
}

#[tauri::command]
fn read_project_asset(
    app: tauri::AppHandle,
    input: project_store::ReadProjectAssetInput,
) -> Result<project_store::ProjectAssetData, String> {
    project_store::read_asset(&app, input)
}

#[tauri::command]
fn queue_task_snapshot(
    app: tauri::AppHandle,
    snapshot: task_store::TaskSnapshot,
) -> Result<task_store::TaskSnapshot, String> {
    let project = project_store::load(&app, &snapshot.project_id)?;
    task_store::queue(&app, &snapshot, &project)
}

#[tauri::command]
fn cancel_queued_task(
    app: tauri::AppHandle,
    project_id: String,
    task_id: String,
) -> Result<task_store::TaskSnapshot, String> {
    task_store::cancel_queued(&app, &project_id, &task_id)
}

#[tauri::command]
fn list_project_tasks(
    app: tauri::AppHandle,
    project_id: String,
) -> Result<Vec<task_store::TaskSnapshot>, String> {
    task_store::list(&app, &project_id)
}

#[tauri::command]
async fn run_queued_vision_task(
    app: tauri::AppHandle,
    project_id: String,
    task_id: String,
) -> Result<task_store::VisionExecutionResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let project = project_store::load(&app, &project_id)?;
        task_store::run_queued_vision(&app, &project, &task_id)
    })
    .await
    .map_err(|_| "图生文执行意外中断，请检查任务状态。".to_string())?
}

#[tauri::command]
async fn run_queued_text_task(
    app: tauri::AppHandle,
    project_id: String,
    task_id: String,
) -> Result<task_store::TextExecutionResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let project = project_store::load(&app, &project_id)?;
        task_store::run_queued_text(&app, &project, &task_id)
    })
    .await
    .map_err(|_| "文案生成执行意外中断，请检查任务状态。".to_string())?
}

#[tauri::command]
async fn run_queued_image_task(
    app: tauri::AppHandle,
    project_id: String,
    task_id: String,
) -> Result<task_store::ImageExecutionResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let project = project_store::load(&app, &project_id)?;
        task_store::run_queued_image(&app, &project, &task_id)
    })
    .await
    .map_err(|_| "文生图执行意外中断，请检查任务状态。".to_string())?
}

#[tauri::command]
async fn run_queued_video_task(
    app: tauri::AppHandle,
    project_id: String,
    task_id: String,
) -> Result<task_store::VideoExecutionResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let project = project_store::load(&app, &project_id)?;
        task_store::run_queued_video(&app, &project, &task_id)
    })
    .await
    .map_err(|_| "视频生成执行意外中断，请检查任务状态。".to_string())?
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![
            list_provider_connections,
            save_provider_connection,
            delete_provider_connection,
            test_provider_connection,
            list_local_projects,
            load_local_project,
            save_local_project,
            delete_local_project,
            import_project_asset,
            read_project_asset,
            queue_task_snapshot,
            cancel_queued_task,
            list_project_tasks,
            run_queued_text_task,
            run_queued_vision_task,
            run_queued_image_task,
            run_queued_video_task,
        ])
        .run(tauri::generate_context!())
        .expect("error while running Canvas Lab");
}
