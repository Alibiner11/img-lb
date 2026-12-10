use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    collections::HashMap,
    fs,
    io::Write,
    path::PathBuf,
    sync::{Mutex, OnceLock},
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tauri::{AppHandle, Manager};

const CONNECTIONS_FILE: &str = "provider-connections.json";
const SECRETS_FILE: &str = "provider-secrets.json";
const CREDENTIAL_REF_PREFIX: &str = "local-vault:provider/";
// The app-owned vault is the persistent credential authority. This cache is
// deliberately process-local so provider execution does not repeatedly read
// even the app-private credential file.
static API_KEY_CACHE: OnceLock<Mutex<HashMap<String, String>>> = OnceLock::new();
const SUPPORTED_PROTOCOLS: &[&str] = &[
    "deepseek-chat",
    "openai-compatible-images",
    "openai-compatible-vision",
    "openai-compatible-transcription",
    "async-image-task",
    "wuyin-async-images",
    "wuyin-async-video",
    "toapis-async-images",
    "toapis-async-video",
    "async-video-task",
    "gemini-video-generation",
    "gemini-interactions-image",
    "gemini-omni-video",
    "bfl-flux-images",
    "bfl-flux3-video",
    "volcengine-seedream-images",
    "volcengine-seedance-video",
    "alibaba-wan-video",
    "minimax-h3-video",
    "minimax-hailuo-video",
    "vidu-q3-video",
    "pixverse-video",
    "xai-grok-video",
    "gemini-generate-content",
    "anthropic-messages",
    "custom-mapping",
    "custom-adapter",
];
const SUPPORTED_CAPABILITIES: &[&str] = &[
    "text-to-text",
    "text-to-image",
    "text-to-video",
    "image-to-video",
    "image-to-text",
    "ocr",
    "prompt-extraction",
    "image-inpaint",
    "segmentation",
];

/// Deliberately contains no API key. This is the only connection shape the
/// renderer or a project package is permitted to receive.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ProviderConnection {
    pub id: String,
    pub display_name: String,
    pub protocol: String,
    pub base_url: String,
    pub model_profiles: Vec<ModelProfile>,
    pub credential_ref: Option<String>,
    pub enabled: bool,
    pub mapping: Option<Value>,
    pub adapter_id: Option<String>,
    pub timeout_ms: Option<u64>,
    pub max_concurrent_tasks: Option<u8>,
    #[serde(default)]
    pub last_verified_at: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ModelProfile {
    pub id: String,
    pub display_name: String,
    pub capabilities: Vec<String>,
    pub enabled: bool,
    pub parameter_schema: Value,
    pub limits: Value,
    #[serde(default)]
    pub max_concurrent_tasks: Option<u8>,
}

/// `api_key` travels directly from a password field to this command. It is
/// never copied into `ProviderConnection`, project state, or a command result.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveProviderConnectionInput {
    #[serde(flatten)]
    pub connection: ProviderConnection,
    pub api_key: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectionTestResult {
    pub ok: bool,
    pub message: String,
    pub verified_at: Option<String>,
}

pub fn list(app: &AppHandle) -> Result<Vec<ProviderConnection>, String> {
    read_connections(app)
}

pub fn upsert(
    app: &AppHandle,
    input: SaveProviderConnectionInput,
) -> Result<ProviderConnection, String> {
    let _operation = crate::operation_lock::OperationLock::acquire("provider-catalog".into())?;
    validate_connection(&input.connection)?;
    let previous = read_connections(app)?;
    let mut next = previous.clone();
    let credential_ref = credential_ref(&input.connection.id);
    let mut connection = input.connection;
    let stored = previous.iter().find(|item| item.id == connection.id);
    // Verification and credential references are host-owned facts. A renderer
    // saving unrelated metadata cannot create or revive either of them.
    connection.last_verified_at = stored.and_then(|item| item.last_verified_at.clone());
    connection.credential_ref = stored.and_then(|item| item.credential_ref.clone());

    if let Some(api_key) = input.api_key.as_deref() {
        connection.credential_ref = (!api_key.trim().is_empty()).then_some(credential_ref);
    }

    if configuration_changed(stored, &connection, input.api_key.is_some()) {
        connection.last_verified_at = None;
    }

    if let Some(index) = next.iter().position(|item| item.id == connection.id) {
        next[index] = connection.clone();
    } else {
        next.push(connection.clone());
    }

    // Persist only redacted metadata first. On secret failure restore the last
    // metadata version, so the renderer never sees a false "saved" connection.
    write_connections(app, &next)?;
    if let Some(api_key) = input.api_key {
        let secret_result = if api_key.trim().is_empty() {
            delete_secret(app, &connection.id)
        } else {
            save_secret(app, &connection.id, &api_key)
        };
        if let Err(error) = secret_result {
            let _ = write_connections(app, &previous);
            return Err(error);
        }
    }
    Ok(connection)
}

pub fn remove(app: &AppHandle, id: &str) -> Result<(), String> {
    let _operation = crate::operation_lock::OperationLock::acquire("provider-catalog".into())?;
    validate_id(id)?;
    let previous = read_connections(app)?;
    if !previous.iter().any(|item| item.id == id) {
        return Ok(());
    }

    // Delete the app-owned credential before metadata. If the private vault
    // cannot be updated, retain the connection so the user can retry safely.
    delete_secret(app, id)?;
    let next: Vec<_> = previous.into_iter().filter(|item| item.id != id).collect();
    write_connections(app, &next)
}

/// Main-process-only accessor for future adapter execution. Never expose this
/// function through Tauri IPC or serialize its return value.
pub fn read_api_key(app: &AppHandle, id: &str) -> Result<String, String> {
    validate_id(id)?;
    if let Some(api_key) = cached_api_key(id) {
        return Ok(api_key);
    }
    let api_key = read_secrets(app)?
        .get(id)
        .cloned()
        .filter(|api_key| !api_key.trim().is_empty())
        .ok_or("未找到本机保存的 API Key。请在设置中重新输入后保存。")?;
    cache_api_key(id, &api_key);
    Ok(api_key)
}

pub fn test_connection(app: &AppHandle, id: &str) -> Result<ConnectionTestResult, String> {
    let _operation = crate::operation_lock::OperationLock::acquire("provider-catalog".into())?;
    let connection = read_connections(app)?
        .into_iter()
        .find(|item| item.id == id)
        .ok_or("未找到该连接。")?;
    mark_verified(app, &connection.id, None)?;
    if !connection.enabled {
        return Ok(ConnectionTestResult {
            ok: false,
            message: "该连接已停用。启用后才能测试。".into(),
            verified_at: None,
        });
    }
    if connection.protocol == crate::async_images::WUYIN
        || connection.protocol == crate::wuyin_video::PROTOCOL
        || connection.protocol == crate::async_video::PROTOCOL
        || connection.protocol == crate::bfl_images::PROTOCOL
        || connection.protocol == crate::bfl_flux3::PROTOCOL
        || connection.protocol == crate::volcengine_seedream::PROTOCOL
        || connection.protocol == crate::volcengine_seedance::PROTOCOL
        || connection.protocol == crate::alibaba_wan::PROTOCOL
        || connection.protocol == crate::minimax_h3::PROTOCOL
        || connection.protocol == crate::minimax_hailuo::PROTOCOL
        || connection.protocol == crate::gemini_interactions_image::PROTOCOL
        || connection.protocol == crate::gemini_omni::PROTOCOL
        || connection.protocol == crate::vidu_q3::PROTOCOL
        || connection.protocol == crate::pixverse::PROTOCOL
        || connection.protocol == crate::xai_grok_video::PROTOCOL
        || connection.protocol == "anthropic-messages"
    {
        validate_connection(&connection)?;
        read_api_key(app, &connection.id)?;
        return Ok(ConnectionTestResult {
            ok: true,
            message: "本地配置与凭证存储检查通过；该协议没有无副作用的免费鉴权探测，密钥、模型和额度会在首次执行时验证（按服务商计费）。".into(),
            verified_at: None,
        });
    }
    if !matches!(
        connection.protocol.as_str(),
        "deepseek-chat"
            | "openai-compatible-images"
            | "openai-compatible-vision"
            | "openai-compatible-transcription"
            | "gemini-generate-content"
            | "gemini-video-generation"
            | "toapis-async-images"
            | "toapis-async-video"
    ) {
        return Ok(test_adapter_availability(&connection));
    }

    let api_key = read_api_key(app, &connection.id)?;
    let result = probe_connection(&connection, &api_key);
    if result.ok {
        mark_verified(app, &connection.id, result.verified_at.as_deref())?;
    }
    Ok(result)
}

fn probe_connection(connection: &ProviderConnection, api_key: &str) -> ConnectionTestResult {
    let failed = |message: String| ConnectionTestResult {
        ok: false,
        message,
        verified_at: None,
    };
    let timeout = connection.timeout_ms.unwrap_or(15_000).min(30_000);
    let client = match reqwest::blocking::Client::builder()
        .timeout(Duration::from_millis(timeout))
        .redirect(reqwest::redirect::Policy::none())
        .build()
    {
        Ok(client) => client,
        Err(_) => return failed("无法初始化安全网络客户端。".into()),
    };
    let endpoint = if matches!(
        connection.protocol.as_str(),
        crate::async_images::TOAPIS | crate::toapis_video::PROTOCOL
    ) {
        match crate::async_images::endpoint(&connection.base_url, &connection.protocol, "models") {
            Ok(mut url) => {
                url.query_pairs_mut().append_pair("type", "all");
                url.to_string()
            }
            Err(error) => return failed(error),
        }
    } else {
        format!("{}/models", connection.base_url.trim_end_matches('/'))
    };
    // Gemini's public API does not use Bearer tokens. Sending its key as a
    // bearer credential makes an otherwise valid official connection fail.
    let request = client.get(endpoint);
    let response = if matches!(
        connection.protocol.as_str(),
        "gemini-generate-content" | "gemini-video-generation"
    ) {
        request.header("x-goog-api-key", api_key).send()
    } else {
        request.bearer_auth(api_key).send()
    };
    match response {
        Ok(response) if response.status().is_success() => {
            let validated = crate::provider_response::read_json(response, 2 * 1024 * 1024)
                .and_then(|value| validate_model_catalog(connection, &value));
            match validated {
                Ok(()) => ConnectionTestResult {
                    ok: true,
                    message: "连接及已启用模型已验证；生成效果仍需实际任务验证。".into(),
                    verified_at: Some(now_millis()),
                },
                Err(message) => failed(message),
            }
        }
        Ok(response)
            if response.status() == reqwest::StatusCode::UNAUTHORIZED
                || response.status() == reqwest::StatusCode::FORBIDDEN =>
        {
            ConnectionTestResult {
                ok: false,
                message: "服务拒绝凭证。请检查 API Key、组织/项目权限或服务商策略。".into(),
                verified_at: None,
            }
        }
        Ok(response) if response.status() == reqwest::StatusCode::TOO_MANY_REQUESTS => {
            ConnectionTestResult {
                ok: false,
                message: "服务暂时限流。请稍后再试或降低该连接的并发配置。".into(),
                verified_at: None,
            }
        }
        Ok(_) => ConnectionTestResult {
            ok: false,
            message: "服务未通过基础连接验证。请检查 Base URL、模型服务是否兼容该协议。".into(),
            verified_at: None,
        },
        Err(error) if error.is_timeout() => ConnectionTestResult {
            ok: false,
            message: "连接超时。请检查网络、代理或该服务的超时配置。".into(),
            verified_at: None,
        },
        Err(_) => ConnectionTestResult {
            ok: false,
            message: "无法连接到服务。请检查 Base URL、网络或本机代理。".into(),
            verified_at: None,
        },
    }
}

fn validate_model_catalog(connection: &ProviderConnection, value: &Value) -> Result<(), String> {
    if value.get("success").and_then(Value::as_bool) == Some(false) {
        return Err("服务商模型目录返回业务错误，请检查令牌权限。".into());
    }
    let gemini = matches!(
        connection.protocol.as_str(),
        "gemini-generate-content" | "gemini-video-generation"
    );
    let entries = value
        .get(if gemini { "models" } else { "data" })
        .and_then(Value::as_array)
        .ok_or("服务未返回该协议的模型列表，请检查 Base URL。")?;
    let enabled: Vec<_> = connection
        .model_profiles
        .iter()
        .filter(|model| model.enabled)
        .collect();
    if enabled.is_empty() {
        return Err("请至少启用一个模型后再测试连接。".into());
    }
    for model in enabled {
        let found = entries
            .iter()
            .find(|entry| {
                let id = entry
                    .get(if gemini { "name" } else { "id" })
                    .and_then(Value::as_str);
                id.map(|id| {
                    if gemini {
                        id.strip_prefix("models/").unwrap_or(id)
                    } else {
                        id
                    }
                }) == Some(model.id.as_str())
            })
            .ok_or("模型列表中未找到配置的模型 ID，请检查模型名称与令牌权限。")?;
        let required_method = if connection.protocol == "gemini-video-generation" {
            "predictLongRunning"
        } else {
            "generateContent"
        };
        if gemini
            && !found
                .get("supportedGenerationMethods")
                .and_then(Value::as_array)
                .is_some_and(|methods| {
                    methods
                        .iter()
                        .any(|method| method.as_str() == Some(required_method))
                })
        {
            return Err(format!("所选 Gemini 模型未声明支持 {required_method}。"));
        }
    }
    Ok(())
}

fn test_adapter_availability(connection: &ProviderConnection) -> ConnectionTestResult {
    ConnectionTestResult {
        ok: false,
        message: format!(
            "连接已安全保存，但尚未安装 {} 的运行时 Adapter，因此未发送网络请求。",
            connection.protocol
        ),
        verified_at: None,
    }
}

pub fn validate_queue_target(
    app: &AppHandle,
    connection_id: &str,
    model_id: &str,
    capability: &str,
) -> Result<ProviderConnection, String> {
    validate_id(connection_id)?;
    let connection = read_connections(app)?
        .into_iter()
        .find(|item| item.id == connection_id)
        .ok_or("未找到任务选择的模型连接。")?;
    if !connection.enabled || connection.credential_ref.is_none() {
        return Err("请先启用该模型连接并配置 API Key，再创建任务。".into());
    }
    let model = connection
        .model_profiles
        .iter()
        .find(|model| model.id == model_id)
        .ok_or("任务选择的模型已不存在。")?;
    if !model.enabled || !model.capabilities.iter().any(|item| item == capability) {
        return Err("任务能力不再受所选模型支持，请重新审阅。".into());
    }
    Ok(connection)
}

/// A paid remote task remains queryable after the model catalog changes.
/// The task store separately checks the frozen protocol and endpoint.
pub fn validate_resume_connection(
    app: &AppHandle,
    connection_id: &str,
) -> Result<ProviderConnection, String> {
    validate_id(connection_id)?;
    let connection = read_connections(app)?
        .into_iter()
        .find(|item| item.id == connection_id)
        .ok_or("未找到原任务连接，请恢复原连接后查询。")?;
    if !connection.enabled || connection.credential_ref.is_none() {
        return Err("请启用原任务连接并配置凭证后查询。".into());
    }
    Ok(connection)
}

fn save_secret(app: &AppHandle, id: &str, secret: &str) -> Result<(), String> {
    if secret.trim().is_empty() {
        return Err("API Key 不能为空。若要清除，请使用删除凭证操作。".into());
    }
    let mut secrets = read_secrets(app)?;
    secrets.insert(id.to_string(), secret.to_string());
    write_secrets(app, &secrets)?;
    cache_api_key(id, secret);
    Ok(())
}

fn delete_secret(app: &AppHandle, id: &str) -> Result<(), String> {
    let mut secrets = read_secrets(app)?;
    secrets.remove(id);
    write_secrets(app, &secrets)?;
    forget_cached_api_key(id);
    Ok(())
}

fn api_key_cache() -> &'static Mutex<HashMap<String, String>> {
    API_KEY_CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn cached_api_key(id: &str) -> Option<String> {
    // A poison can only originate from a host panic while the small, infallible
    // map operation is in progress. Continue with the recovered map instead
    // of repeatedly reading the private vault for every task.
    api_key_cache()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .get(id)
        .cloned()
}

fn cache_api_key(id: &str, api_key: &str) {
    api_key_cache()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .insert(id.to_string(), api_key.to_string());
}

fn forget_cached_api_key(id: &str) {
    api_key_cache()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .remove(id);
}

fn metadata_path(app: &AppHandle) -> Result<PathBuf, String> {
    let config_dir = app
        .path()
        .app_config_dir()
        .map_err(|error| error.to_string())?;
    Ok(config_dir.join(CONNECTIONS_FILE))
}

fn secrets_path(app: &AppHandle) -> Result<PathBuf, String> {
    let config_dir = app
        .path()
        .app_config_dir()
        .map_err(|error| error.to_string())?;
    Ok(config_dir.join(SECRETS_FILE))
}

fn credential_ref(id: &str) -> String {
    format!("{CREDENTIAL_REF_PREFIX}{id}")
}

fn read_connections(app: &AppHandle) -> Result<Vec<ProviderConnection>, String> {
    let path = metadata_path(app)?;
    let contents = match fs::read_to_string(&path) {
        Ok(value) => value,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(error) => return Err(format!("读取连接元数据失败：{error}")),
    };
    let mut records: Vec<ProviderConnection> = serde_json::from_str(&contents)
        .map_err(|_| "连接元数据格式无效，未加载任何连接。".to_string())?;
    let secrets = read_secrets(app)?;
    for connection in &mut records {
        // Legacy Keychain references are deliberately not dereferenced: the
        // app-owned vault must never trigger a macOS authorization prompt.
        connection.credential_ref = secrets
            .get(&connection.id)
            .filter(|secret| !secret.trim().is_empty())
            .map(|_| credential_ref(&connection.id));
    }
    records.iter().try_for_each(validate_connection)?;
    Ok(records)
}

fn write_connections(app: &AppHandle, connections: &[ProviderConnection]) -> Result<(), String> {
    let path = metadata_path(app)?;
    let parent = path.parent().ok_or("连接数据目录无效。")?;
    fs::create_dir_all(parent).map_err(|error| format!("创建连接数据目录失败：{error}"))?;
    let bytes = serde_json::to_vec_pretty(connections).map_err(|error| error.to_string())?;
    let temporary = path.with_extension("json.tmp");
    fs::write(&temporary, bytes).map_err(|error| format!("写入连接临时文件失败：{error}"))?;
    fs::rename(&temporary, &path).map_err(|error| format!("原子保存连接元数据失败：{error}"))?;
    Ok(())
}

fn read_secrets(app: &AppHandle) -> Result<HashMap<String, String>, String> {
    let path = secrets_path(app)?;
    let contents = match fs::read_to_string(&path) {
        Ok(value) => value,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(HashMap::new()),
        Err(_) => return Err("读取本机凭据库失败。请检查应用数据目录权限。".into()),
    };
    let secrets: HashMap<String, String> = serde_json::from_str(&contents)
        .map_err(|_| "本机凭据库格式无效。请在设置中重新保存 API Key。".to_string())?;
    if secrets
        .iter()
        .any(|(id, secret)| validate_id(id).is_err() || secret.trim().is_empty())
    {
        return Err("本机凭据库包含无效记录。请在设置中重新保存 API Key。".into());
    }
    Ok(secrets)
}

fn write_secrets(app: &AppHandle, secrets: &HashMap<String, String>) -> Result<(), String> {
    let path = secrets_path(app)?;
    let parent = path.parent().ok_or("凭据数据目录无效。")?;
    fs::create_dir_all(parent).map_err(|_| "创建凭据数据目录失败。".to_string())?;
    restrict_owner_access(parent)?;
    let bytes = serde_json::to_vec(secrets).map_err(|_| "序列化本机凭据库失败。".to_string())?;
    let temporary = path.with_extension("json.tmp");
    write_private_file(&temporary, &bytes)?;
    restrict_owner_access(&temporary)?;
    fs::rename(&temporary, &path).map_err(|_| "原子保存本机凭据库失败。".to_string())?;
    restrict_owner_access(&path)
}

#[cfg(unix)]
fn write_private_file(path: &std::path::Path, bytes: &[u8]) -> Result<(), String> {
    use std::os::unix::fs::OpenOptionsExt;

    let mut file = fs::OpenOptions::new()
        .create(true)
        .truncate(true)
        .write(true)
        .mode(0o600)
        .open(path)
        .map_err(|_| "写入本机凭据库失败。".to_string())?;
    file.write_all(bytes)
        .and_then(|_| file.sync_all())
        .map_err(|_| "写入本机凭据库失败。".to_string())
}

#[cfg(not(unix))]
fn write_private_file(path: &std::path::Path, bytes: &[u8]) -> Result<(), String> {
    fs::write(path, bytes).map_err(|_| "写入本机凭据库失败。".to_string())
}

#[cfg(unix)]
fn restrict_owner_access(path: &std::path::Path) -> Result<(), String> {
    use std::os::unix::fs::PermissionsExt;

    let mode = if path.is_dir() { 0o700 } else { 0o600 };
    fs::set_permissions(path, fs::Permissions::from_mode(mode))
        .map_err(|_| "无法设置本机凭据库的私有文件权限。".to_string())
}

#[cfg(not(unix))]
fn restrict_owner_access(_path: &std::path::Path) -> Result<(), String> {
    Ok(())
}

fn mark_verified(app: &AppHandle, id: &str, verified_at: Option<&str>) -> Result<(), String> {
    let mut connections = read_connections(app)?;
    let connection = connections
        .iter_mut()
        .find(|item| item.id == id)
        .ok_or("未找到该连接。")?;
    connection.last_verified_at = verified_at.map(str::to_string);
    write_connections(app, &connections)
}

fn configuration_changed(
    previous: Option<&ProviderConnection>,
    next: &ProviderConnection,
    secret_changed: bool,
) -> bool {
    let Some(previous) = previous else {
        return true;
    };
    secret_changed
        || previous.protocol != next.protocol
        || previous.base_url != next.base_url
        || previous.model_profiles != next.model_profiles
        || previous.adapter_id != next.adapter_id
        || previous.mapping != next.mapping
}

fn validate_connection(connection: &ProviderConnection) -> Result<(), String> {
    validate_id(&connection.id)?;
    if connection.display_name.trim().is_empty() || connection.display_name.len() > 120 {
        return Err("连接名称必须为 1 至 120 个字符。".into());
    }
    if !safe_base_url(&connection.base_url) {
        return Err("Base URL 仅允许 HTTPS 或 localhost HTTP 地址。".into());
    }
    if !SUPPORTED_PROTOCOLS.contains(&connection.protocol.as_str()) {
        return Err("接入协议无效。".into());
    }
    if connection.model_profiles.is_empty() || connection.model_profiles.len() > 100 {
        return Err("连接必须包含 1 至 100 个模型配置。".into());
    }
    if crate::async_images::supports(&connection.protocol) {
        crate::async_images::endpoint(&connection.base_url, &connection.protocol, "detail")?;
    }
    if connection.protocol == crate::toapis_video::PROTOCOL {
        crate::toapis_video::validate_connection(connection)?;
    }
    if connection.protocol == crate::deepseek_chat::PROTOCOL {
        crate::deepseek_chat::validate_connection(connection)?;
    }
    for profile in &connection.model_profiles {
        if crate::async_images::supports(&connection.protocol) {
            crate::async_images::validate_model(&connection.protocol, &profile.id)?;
            if profile.capabilities.iter().any(|cap| {
                cap != "text-to-image"
                    && !(connection.protocol == crate::async_images::TOAPIS
                        && cap == "image-inpaint")
            }) {
                return Err("该异步图片协议当前不支持所声明的模型能力。".into());
            }
            if connection.protocol == crate::async_images::TOAPIS
                && profile
                    .capabilities
                    .iter()
                    .any(|capability| capability == "image-inpaint")
            {
                crate::async_images::validate_inpaint_model(&profile.id)?;
            }
        }
        if connection.protocol == crate::toapis_video::PROTOCOL
            && profile.capabilities.iter().any(|capability| {
                !matches!(capability.as_str(), "text-to-video" | "image-to-video")
            })
        {
            return Err("ToAPIs 视频协议当前仅支持文生视频或图生视频能力。".into());
        }
        if profile.id.trim().is_empty()
            || profile.id.len() > 200
            || profile.capabilities.is_empty()
            || profile.capabilities.len() > SUPPORTED_CAPABILITIES.len()
            || profile
                .capabilities
                .iter()
                .any(|capability| !SUPPORTED_CAPABILITIES.contains(&capability.as_str()))
        {
            return Err("模型 ID 与能力声明不能为空。".into());
        }
        if profile
            .max_concurrent_tasks
            .is_some_and(|value| value == 0 || value > 16)
        {
            return Err("模型并发任务数必须在 1 到 16 之间。".into());
        }
    }
    if connection
        .timeout_ms
        .is_some_and(|value| !(1_000..=30_000).contains(&value))
    {
        return Err("连接测试超时时间必须在 1 到 30 秒之间。".into());
    }
    if connection
        .max_concurrent_tasks
        .is_some_and(|value| value == 0 || value > 16)
    {
        return Err("并发任务数必须在 1 到 16 之间。".into());
    }
    Ok(())
}

fn validate_id(id: &str) -> Result<(), String> {
    if id.is_empty()
        || id.len() > 128
        || !id
            .chars()
            .all(|char| char.is_ascii_alphanumeric() || char == '-' || char == '_')
    {
        return Err("连接 ID 无效。".into());
    }
    Ok(())
}

fn safe_base_url(value: &str) -> bool {
    let Ok(url) = reqwest::Url::parse(value) else {
        return false;
    };
    if !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return false;
    }
    matches!(
        (url.scheme(), url.host_str()),
        ("https", Some(_)) | ("http", Some("localhost" | "127.0.0.1" | "[::1]" | "::1"))
    )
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

    fn test_connection_config(protocol: &str) -> ProviderConnection {
        ProviderConnection {
            id: "connection_test".into(),
            display_name: "测试连接".into(),
            protocol: protocol.into(),
            base_url: "https://api.example.com/v1".into(),
            model_profiles: vec![ModelProfile {
                id: "test-model".into(),
                display_name: "Test model".into(),
                capabilities: vec!["text-to-image".into()],
                enabled: true,
                parameter_schema: serde_json::json!({}),
                limits: serde_json::json!({}),
                max_concurrent_tasks: Some(1),
            }],
            credential_ref: None,
            enabled: true,
            mapping: None,
            adapter_id: None,
            timeout_ms: Some(1_000),
            max_concurrent_tasks: Some(1),
            last_verified_at: None,
        }
    }

    #[test]
    fn catalog_requires_exact_enabled_model_and_gemini_generation_method() {
        let openai = test_connection_config("openai-compatible-images");
        assert!(validate_model_catalog(
            &openai,
            &serde_json::json!({"data": [{"id": "test-model"}]})
        )
        .is_ok());
        assert!(validate_model_catalog(
            &openai,
            &serde_json::json!({"data": [{"id": "test-model-preview"}]})
        )
        .is_err());
        assert!(validate_model_catalog(&openai, &serde_json::json!({"success": true})).is_err());
        let gemini = test_connection_config("gemini-generate-content");
        assert!(validate_model_catalog(&gemini, &serde_json::json!({"models": [{"name": "models/test-model", "supportedGenerationMethods": ["generateContent"]}]})).is_ok());
        assert!(validate_model_catalog(&gemini, &serde_json::json!({"models": [{"name": "models/test-model", "supportedGenerationMethods": ["embedContent"]}]})).is_err());
        assert!(validate_model_catalog(
            &gemini,
            &serde_json::json!({"data": [{"id": "test-model"}]})
        )
        .is_err());
    }

    #[test]
    fn toapis_inpaint_capability_requires_the_documented_official_model() {
        let mut connection = test_connection_config(crate::async_images::TOAPIS);
        connection.model_profiles[0].id = "gpt-image-2".into();
        connection.model_profiles[0].capabilities = vec!["text-to-image".into()];
        assert!(validate_connection(&connection).is_ok());

        connection.model_profiles[0].capabilities = vec!["image-inpaint".into()];
        assert!(validate_connection(&connection).is_err());

        connection.model_profiles[0].id = crate::async_images::TOAPIS_INPAINT_MODEL.into();
        connection.model_profiles[0].capabilities =
            vec!["text-to-image".into(), "image-inpaint".into()];
        assert!(validate_connection(&connection).is_ok());

        connection.model_profiles[0].id = "gpt-image-2".into();
        assert!(validate_connection(&connection).is_err());
    }

    #[test]
    fn http_probe_rejects_success_html_redirects_and_credential_errors() {
        use std::io::{BufRead, BufReader, Write};
        use std::net::TcpListener;

        for (status, body, expected) in [
            ("200 OK", r#"{"data":[{"id":"test-model"}]}"#, true),
            ("200 OK", "<html>Login required</html>", false),
            ("200 OK", r#"{"data":[{"id":"wrong-model"}]}"#, false),
            ("401 Unauthorized", "private error", false),
            ("429 Too Many Requests", "private error", false),
            ("302 Found", "", false),
        ] {
            let listener = TcpListener::bind("127.0.0.1:0").unwrap();
            let address = listener.local_addr().unwrap();
            let server = std::thread::spawn(move || {
                let (mut stream, _) = listener.accept().unwrap();
                stream
                    .set_read_timeout(Some(Duration::from_secs(3)))
                    .unwrap();
                let mut reader = BufReader::new(stream.try_clone().unwrap());
                let mut request_line = String::new();
                reader.read_line(&mut request_line).unwrap();
                assert!(request_line.starts_with("GET /v1/models "));
                loop {
                    let mut line = String::new();
                    reader.read_line(&mut line).unwrap();
                    if line == "\r\n" || line.is_empty() {
                        break;
                    }
                }
                write!(stream, "HTTP/1.1 {status}\r\nContent-Length: {}\r\nLocation: /login\r\nConnection: close\r\n\r\n{body}", body.len()).unwrap();
            });
            let mut config = test_connection_config("openai-compatible-images");
            config.base_url = format!("http://{address}/v1");
            let result = probe_connection(&config, "local-test-credential");
            server.join().unwrap();
            assert_eq!(result.ok, expected, "status={status}");
            assert_eq!(result.verified_at.is_some(), expected);
            assert!(!result.message.contains("private error"));
        }
    }

    #[test]
    fn rejects_non_local_plain_http() {
        assert!(!safe_base_url("http://example.com"));
        assert!(safe_base_url("https://api.example.com/v1"));
        assert!(safe_base_url("http://127.0.0.1:8080"));
        assert!(safe_base_url("http://[::1]:8080"));
        assert!(!safe_base_url("https://"));
        assert!(!safe_base_url("https://user:secret@api.example.com"));
        assert!(!safe_base_url("http://localhost.evil.example"));
    }

    #[test]
    fn toapis_probe_requests_all_model_types_without_generating() {
        use std::{
            io::{Read, Write},
            net::TcpListener,
            thread,
        };
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let mut config = test_connection_config(crate::toapis_video::PROTOCOL);
        config.model_profiles[0].capabilities = vec!["text-to-video".into()];
        config.base_url = format!("http://{}", listener.local_addr().unwrap());
        let worker = thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            stream
                .set_read_timeout(Some(Duration::from_secs(5)))
                .unwrap();
            let mut request = [0; 4096];
            let count = stream.read(&mut request).unwrap();
            let request = String::from_utf8_lossy(&request[..count]);
            assert!(request.starts_with("GET /v1/models?type=all "));
            let body = r#"{"success":true,"data":[{"id":"test-model"}]}"#;
            write!(stream, "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).unwrap();
        });
        assert!(probe_connection(&config, "test-secret").ok);
        worker.join().unwrap();
        assert!(validate_model_catalog(
            &config,
            &serde_json::json!({"success":false,"data":[{"id":"test-model"}]})
        )
        .is_err());
    }

    #[test]
    fn connection_id_cannot_address_an_arbitrary_vault_entry() {
        assert!(validate_id("connection_7bb7-5c18").is_ok());
        assert!(validate_id("../another-app").is_err());
    }

    #[test]
    fn api_keys_are_reused_only_for_the_current_host_process() {
        let id = "credential_cache_unit_test";
        forget_cached_api_key(id);
        assert_eq!(cached_api_key(id), None);

        cache_api_key(id, "unit-test-secret");
        assert_eq!(cached_api_key(id).as_deref(), Some("unit-test-secret"));

        forget_cached_api_key(id);
        assert_eq!(cached_api_key(id), None);
    }

    #[cfg(unix)]
    #[test]
    fn private_vault_files_are_owner_read_write_only() {
        use std::os::unix::fs::PermissionsExt;

        let directory = std::env::temp_dir().join(format!(
            "canvas-lab-provider-store-test-{}-{}",
            std::process::id(),
            now_millis()
        ));
        fs::create_dir(&directory).unwrap();
        restrict_owner_access(&directory).unwrap();
        let path = directory.join("provider-secrets.json");
        write_private_file(&path, br#"{"connection":"secret"}"#).unwrap();
        restrict_owner_access(&path).unwrap();

        assert_eq!(
            fs::metadata(&directory).unwrap().permissions().mode() & 0o777,
            0o700
        );
        assert_eq!(
            fs::metadata(&path).unwrap().permissions().mode() & 0o777,
            0o600
        );

        fs::remove_file(path).unwrap();
        fs::remove_dir(directory).unwrap();
    }

    #[test]
    fn connection_contract_rejects_unknown_protocols_and_capabilities() {
        let connection = ProviderConnection {
            id: "connection_1".into(),
            display_name: "测试连接".into(),
            protocol: "unknown-protocol".into(),
            base_url: "https://api.example.com/v1".into(),
            model_profiles: vec![ModelProfile {
                id: "model".into(),
                display_name: "Model".into(),
                capabilities: vec!["text-to-image".into()],
                enabled: true,
                parameter_schema: Value::Object(Default::default()),
                limits: Value::Object(Default::default()),
                max_concurrent_tasks: Some(1),
            }],
            credential_ref: None,
            enabled: true,
            mapping: None,
            adapter_id: None,
            timeout_ms: Some(15_000),
            max_concurrent_tasks: Some(1),
            last_verified_at: None,
        };
        assert!(validate_connection(&connection).is_err());
        let mut invalid_capability = connection;
        invalid_capability.protocol = "openai-compatible-images".into();
        invalid_capability.model_profiles[0].capabilities = vec!["arbitrary-execution".into()];
        assert!(validate_connection(&invalid_capability).is_err());
        invalid_capability.model_profiles[0].capabilities = vec!["text-to-image".into()];
        invalid_capability.timeout_ms = Some(30_001);
        assert!(validate_connection(&invalid_capability).is_err());
    }
}
