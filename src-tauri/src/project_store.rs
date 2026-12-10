use base64::{engine::general_purpose::STANDARD, Engine as _};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    fs,
    path::PathBuf,
    time::{SystemTime, UNIX_EPOCH},
};
use tauri::{AppHandle, Manager};

const PROJECTS_DIRECTORY: &str = "projects";
const PROJECT_FILE: &str = "project.json";
const ASSETS_DIRECTORY: &str = "assets";
const SCHEMA_VERSION: u16 = 1;
const MAX_DOCUMENT_BYTES: usize = 15 * 1024 * 1024;
const MAX_ASSET_BYTES: usize = 30 * 1024 * 1024;
const MAX_VIDEO_ASSET_BYTES: usize = 100 * 1024 * 1024;

/// A versioned, portable project manifest. Media is never embedded: canvas node
/// metadata references validated files in the project's private asset directory.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectDocument {
    pub schema_version: u16,
    pub id: String,
    pub name: String,
    pub created_at: String,
    pub updated_at: String,
    pub nodes: Value,
    pub edges: Value,
    pub viewport: Value,
    #[serde(default)]
    pub media_library: Vec<ProjectMediaLibraryAsset>,
}

/// The project library is a small manifest of existing private asset files.
/// It never embeds media bytes or creates a second copy of an asset.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectMediaLibraryAsset {
    pub asset_id: String,
    pub media_type: String,
    pub title: String,
    pub source_node_id: String,
    pub saved_at: String,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectSummary {
    pub id: String,
    pub name: String,
    pub created_at: String,
    pub updated_at: String,
    pub node_count: usize,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportProjectAssetInput {
    pub project_id: String,
    pub asset_id: String,
    pub media_type: String,
    pub base64_data: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReadProjectAssetInput {
    pub project_id: String,
    pub asset_id: String,
    pub media_type: String,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectAssetData {
    pub asset_id: String,
    pub media_type: String,
    pub base64_data: String,
}

pub fn list(app: &AppHandle) -> Result<Vec<ProjectSummary>, String> {
    let root = projects_root(app)?;
    let entries = match fs::read_dir(root) {
        Ok(entries) => entries,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(error) => return Err(format!("读取项目目录失败：{error}")),
    };

    let mut projects = Vec::new();
    for entry in entries {
        let entry = entry.map_err(|error| format!("读取项目条目失败：{error}"))?;
        if !entry
            .file_type()
            .map_err(|error| error.to_string())?
            .is_dir()
        {
            continue;
        }
        let path = entry.path().join(PROJECT_FILE);
        if !path.exists() {
            continue;
        }
        let document = read_document(&path)?;
        projects.push(summary(&document));
    }
    projects.sort_by(|left, right| right.updated_at.cmp(&left.updated_at));
    Ok(projects)
}

pub fn load(app: &AppHandle, id: &str) -> Result<ProjectDocument, String> {
    validate_id(id)?;
    read_document(&project_path(app, id)?)
}

pub fn save(app: &AppHandle, mut incoming: ProjectDocument) -> Result<ProjectDocument, String> {
    validate_document(&incoming)?;
    let path = project_path(app, &incoming.id)?;
    let existing = match read_document(&path) {
        Ok(document) => Some(document),
        Err(error) if error == "未找到项目。" => None,
        Err(error) => return Err(error),
    };
    incoming.created_at = existing
        .map(|document| document.created_at)
        .filter(|value| !value.is_empty())
        .unwrap_or_else(now_millis);
    incoming.updated_at = now_millis();
    write_document(&path, &incoming)?;
    Ok(incoming)
}

/// Removes one explicitly addressed project and its private asset directory.
/// The renderer must obtain an intentional confirmation before this command.
pub fn remove(app: &AppHandle, id: &str) -> Result<(), String> {
    validate_id(id)?;
    let path = project_path(app, id)?;
    let metadata = fs::symlink_metadata(&path).map_err(|error| match error.kind() {
        std::io::ErrorKind::NotFound => "未找到要删除的项目。".to_string(),
        _ => format!("读取项目目录失败：{error}"),
    })?;
    if !metadata.is_dir() || metadata.file_type().is_symlink() {
        return Err("项目目录无效，未删除。".into());
    }
    fs::remove_dir_all(path).map_err(|error| format!("删除项目失败：{error}"))
}

/// Receives bytes only for a file the user selected in the renderer, validates
/// the type and size, and writes it below that project's private asset folder.
/// The project manifest stores only the resulting asset ID and MIME type.
pub fn import_asset(app: &AppHandle, input: ImportProjectAssetInput) -> Result<(), String> {
    validate_id(&input.project_id)?;
    validate_id(&input.asset_id)?;
    validate_media_type(&input.media_type)?;
    if input.base64_data.len()
        > max_asset_bytes(&input.media_type)
            .saturating_mul(4)
            .saturating_div(3)
            .saturating_add(8)
    {
        return Err("素材超过该类型的导入上限。".into());
    }
    let bytes = STANDARD
        .decode(input.base64_data)
        .map_err(|_| "素材编码无效，未导入。".to_string())?;
    if bytes.is_empty() || bytes.len() > max_asset_bytes(&input.media_type) {
        return Err("素材为空或超过该类型的导入上限。".into());
    }

    let manifest = project_path(app, &input.project_id)?;
    if !manifest.exists() {
        return Err("导入素材前请先保存项目。".into());
    }
    let destination = asset_path(app, &input.project_id, &input.asset_id)?;
    if destination.exists() {
        return Err("项目中已存在同 ID 的素材。".into());
    }
    let parent = destination.parent().ok_or("素材路径无效。")?;
    fs::create_dir_all(parent).map_err(|error| format!("创建素材目录失败：{error}"))?;
    let temporary = destination.with_extension("tmp");
    fs::write(&temporary, bytes).map_err(|error| format!("写入素材临时文件失败：{error}"))?;
    fs::rename(&temporary, destination).map_err(|error| format!("原子保存素材失败：{error}"))
}

pub fn read_asset(
    app: &AppHandle,
    input: ReadProjectAssetInput,
) -> Result<ProjectAssetData, String> {
    validate_id(&input.project_id)?;
    validate_id(&input.asset_id)?;
    validate_media_type(&input.media_type)?;
    let path = asset_path(app, &input.project_id, &input.asset_id)?;
    let bytes = fs::read(path).map_err(|error| match error.kind() {
        std::io::ErrorKind::NotFound => "未找到项目素材。".to_string(),
        _ => format!("读取项目素材失败：{error}"),
    })?;
    if bytes.is_empty() || bytes.len() > max_asset_bytes(&input.media_type) {
        return Err("项目素材大小无效，未加载。".into());
    }
    Ok(ProjectAssetData {
        asset_id: input.asset_id,
        media_type: input.media_type,
        base64_data: STANDARD.encode(bytes),
    })
}

/// Native adapters may read a validated project asset for an approved task.
/// This is deliberately not an IPC result, so media bytes never cross back to
/// the renderer merely for provider execution.
pub fn read_asset_bytes(
    app: &AppHandle,
    project_id: &str,
    asset_id: &str,
    media_type: &str,
) -> Result<Vec<u8>, String> {
    validate_id(project_id)?;
    validate_id(asset_id)?;
    validate_media_type(media_type)?;
    let bytes =
        fs::read(asset_path(app, project_id, asset_id)?).map_err(|error| match error.kind() {
            std::io::ErrorKind::NotFound => "未找到项目素材。".to_string(),
            _ => "读取项目素材失败。".to_string(),
        })?;
    if bytes.is_empty() || bytes.len() > max_asset_bytes(media_type) {
        return Err("项目素材大小无效，未加载。".into());
    }
    Ok(bytes)
}

/// Stores bytes produced by an approved native adapter. Like user-imported
/// assets, generated media remains private to the project and is referenced
/// from the canvas by asset ID rather than embedded in project JSON.
pub fn write_generated_image(
    app: &AppHandle,
    project_id: &str,
    asset_id: &str,
    media_type: &str,
    bytes: &[u8],
) -> Result<(), String> {
    validate_id(project_id)?;
    validate_id(asset_id)?;
    validate_media_type(media_type)?;
    if !matches!(
        media_type,
        "image/jpeg" | "image/png" | "image/webp" | "image/gif"
    ) || bytes.is_empty()
        || bytes.len() > MAX_ASSET_BYTES
    {
        return Err("生成图片为空、类型不受支持或超过 30 MB 上限。".into());
    }
    if !project_path(app, project_id)?.exists() {
        return Err("生成图片前请先保存项目。".into());
    }
    let destination = asset_path(app, project_id, asset_id)?;
    if destination.exists() {
        return Err("该生成任务已存在输出素材，未覆盖。".into());
    }
    let parent = destination.parent().ok_or("素材路径无效。")?;
    fs::create_dir_all(parent).map_err(|_| "创建生成素材目录失败。".to_string())?;
    let temporary = destination.with_extension("tmp");
    fs::write(&temporary, bytes).map_err(|_| "写入生成图片失败。".to_string())?;
    fs::rename(&temporary, destination).map_err(|_| "原子保存生成图片失败。".to_string())
}

/// Video results have a higher but still bounded project-local limit. They
/// never enter the project JSON, and the renderer only receives them through
/// the same explicitly requested asset-read bridge as imported media.
pub fn write_generated_video(
    app: &AppHandle,
    project_id: &str,
    asset_id: &str,
    media_type: &str,
    bytes: &[u8],
) -> Result<(), String> {
    validate_id(project_id)?;
    validate_id(asset_id)?;
    validate_media_type(media_type)?;
    if !matches!(media_type, "video/mp4" | "video/quicktime")
        || bytes.is_empty()
        || bytes.len() > MAX_VIDEO_ASSET_BYTES
    {
        return Err("生成视频为空、类型不受支持或超过 100 MB 上限。".into());
    }
    if !project_path(app, project_id)?.exists() {
        return Err("生成视频前请先保存项目。".into());
    }
    let destination = asset_path(app, project_id, asset_id)?;
    if destination.exists() {
        return Err("该生成任务已存在输出素材，未覆盖。".into());
    }
    let parent = destination.parent().ok_or("素材路径无效。")?;
    fs::create_dir_all(parent).map_err(|_| "创建生成素材目录失败。".to_string())?;
    let temporary = destination.with_extension("tmp");
    fs::write(&temporary, bytes).map_err(|_| "写入生成视频失败。".to_string())?;
    fs::rename(&temporary, destination).map_err(|_| "原子保存生成视频失败。".to_string())
}

fn max_asset_bytes(media_type: &str) -> usize {
    if matches!(media_type, "video/mp4" | "video/quicktime") {
        MAX_VIDEO_ASSET_BYTES
    } else {
        MAX_ASSET_BYTES
    }
}

fn projects_root(app: &AppHandle) -> Result<PathBuf, String> {
    let data_dir = app
        .path()
        .app_data_dir()
        .map_err(|error| error.to_string())?;
    Ok(data_dir.join(PROJECTS_DIRECTORY))
}

fn project_path(app: &AppHandle, id: &str) -> Result<PathBuf, String> {
    validate_id(id)?;
    Ok(projects_root(app)?.join(id).join(PROJECT_FILE))
}

fn asset_path(app: &AppHandle, project_id: &str, asset_id: &str) -> Result<PathBuf, String> {
    validate_id(project_id)?;
    validate_id(asset_id)?;
    Ok(projects_root(app)?
        .join(project_id)
        .join(ASSETS_DIRECTORY)
        .join(asset_id))
}

fn read_document(path: &PathBuf) -> Result<ProjectDocument, String> {
    let raw = match fs::read(path) {
        Ok(raw) => raw,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return Err("未找到项目。".into())
        }
        Err(error) => return Err(format!("读取项目失败：{error}")),
    };
    if raw.len() > MAX_DOCUMENT_BYTES {
        return Err("项目清单超过大小限制，未加载。".into());
    }
    let document: ProjectDocument =
        serde_json::from_slice(&raw).map_err(|_| "项目清单格式无效，未加载。".to_string())?;
    validate_document(&document)?;
    Ok(document)
}

fn write_document(path: &PathBuf, document: &ProjectDocument) -> Result<(), String> {
    let bytes = serde_json::to_vec_pretty(document).map_err(|error| error.to_string())?;
    if bytes.len() > MAX_DOCUMENT_BYTES {
        return Err("项目清单超过大小限制；请先拆分项目或导出素材。".into());
    }
    let parent = path.parent().ok_or("项目路径无效。")?;
    fs::create_dir_all(parent).map_err(|error| format!("创建项目目录失败：{error}"))?;
    let temporary = path.with_extension("json.tmp");
    fs::write(&temporary, bytes).map_err(|error| format!("写入项目临时文件失败：{error}"))?;
    fs::rename(&temporary, path).map_err(|error| format!("原子保存项目失败：{error}"))
}

fn summary(document: &ProjectDocument) -> ProjectSummary {
    ProjectSummary {
        id: document.id.clone(),
        name: document.name.clone(),
        created_at: document.created_at.clone(),
        updated_at: document.updated_at.clone(),
        node_count: document.nodes.as_array().map_or(0, Vec::len),
    }
}

fn validate_document(document: &ProjectDocument) -> Result<(), String> {
    if document.schema_version != SCHEMA_VERSION {
        return Err("项目版本不受支持。".into());
    }
    validate_id(&document.id)?;
    if document.name.trim().is_empty() || document.name.chars().count() > 120 {
        return Err("项目名称必须为 1 至 120 个字符。".into());
    }
    let nodes = document.nodes.as_array().ok_or("项目节点必须是数组。")?;
    let edges = document.edges.as_array().ok_or("项目连线必须是数组。")?;
    if nodes.len() > 5_000 || edges.len() > 10_000 {
        return Err("项目节点或连线数量超过 MVP 限制。".into());
    }
    if !document.viewport.is_object() {
        return Err("项目视口格式无效。".into());
    }
    if document.media_library.len() > 5_000 {
        return Err("项目素材库条目超过限制。".into());
    }
    let mut library_assets = std::collections::HashSet::new();
    for asset in &document.media_library {
        validate_id(&asset.asset_id)?;
        validate_media_type(&asset.media_type)?;
        validate_id(&asset.source_node_id)?;
        if asset.title.trim().is_empty() || asset.title.chars().count() > 240 {
            return Err("素材库标题必须为 1 至 240 个字符。".into());
        }
        if !library_assets.insert(&asset.asset_id) {
            return Err("项目素材库存在重复素材。".into());
        }
    }
    Ok(())
}

fn validate_id(id: &str) -> Result<(), String> {
    if id.is_empty()
        || id.len() > 128
        || !id
            .chars()
            .all(|value| value.is_ascii_alphanumeric() || value == '-' || value == '_')
    {
        return Err("项目 ID 无效。".into());
    }
    Ok(())
}

fn validate_media_type(media_type: &str) -> Result<(), String> {
    match media_type {
        "image/jpeg" | "image/png" | "image/webp" | "image/gif" | "video/mp4"
        | "video/quicktime" => Ok(()),
        _ => Err("当前仅允许导入 JPEG、PNG、WebP、GIF、MP4 或 MOV 素材。".into()),
    }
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

    fn document() -> ProjectDocument {
        ProjectDocument {
            schema_version: SCHEMA_VERSION,
            id: "project_abc-123".into(),
            name: "测试项目".into(),
            created_at: String::new(),
            updated_at: String::new(),
            nodes: json!([]),
            edges: json!([]),
            viewport: json!({ "x": 0, "y": 0, "zoom": 1 }),
            media_library: vec![],
        }
    }

    #[test]
    fn rejects_unsupported_schema_and_non_array_canvas_data() {
        let mut invalid = document();
        invalid.schema_version = 99;
        assert!(validate_document(&invalid).is_err());
        invalid.schema_version = SCHEMA_VERSION;
        invalid.nodes = json!({});
        assert!(validate_document(&invalid).is_err());
    }

    #[test]
    fn project_identifier_cannot_escape_the_project_directory() {
        assert!(validate_id("../outside").is_err());
        assert!(validate_id("project_a-1").is_ok());
    }

    #[test]
    fn asset_identifiers_and_media_types_are_restricted() {
        assert!(validate_id("asset_01").is_ok());
        assert!(validate_id("../asset").is_err());
        assert!(validate_media_type("image/png").is_ok());
        assert!(validate_media_type("application/octet-stream").is_err());
    }

    #[test]
    fn library_manifest_rejects_duplicate_or_invalid_assets() {
        let mut invalid = document();
        invalid.media_library = vec![
            ProjectMediaLibraryAsset {
                asset_id: "asset_1".into(),
                media_type: "image/png".into(),
                title: "图片".into(),
                source_node_id: "node_1".into(),
                saved_at: "1".into(),
            },
            ProjectMediaLibraryAsset {
                asset_id: "asset_1".into(),
                media_type: "image/png".into(),
                title: "图片副本".into(),
                source_node_id: "node_2".into(),
                saved_at: "2".into(),
            },
        ];
        assert!(validate_document(&invalid).is_err());
    }
}
