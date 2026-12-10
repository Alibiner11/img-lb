//! Narrow adapter for DeepSeek's documented Chat Completions API.
//!
//! This is deliberately not a generic OpenAI-compatible text adapter.  The
//! fixed authority and model allow-list ensure a saved DeepSeek connection
//! cannot be redirected to an arbitrary host while still being labelled as an
//! official integration.

use crate::{provider_response, provider_store::ProviderConnection};
use base64::{engine::general_purpose::STANDARD, Engine as _};
use reqwest::{blocking::Client, redirect::Policy, Url};
use serde_json::json;
use std::time::Duration;

pub const PROTOCOL: &str = "deepseek-chat";
const OFFICIAL_BASE_URL: &str = "https://api.deepseek.com";
const MODELS: &[&str] = &["deepseek-flash", "deepseek-v4-pro"];
const MAX_RESPONSE_BYTES: usize = 2 * 1024 * 1024;
const MAX_OUTPUT_CHARS: usize = 100_000;
// The documented request body limit is 48 MiB.  Keep the raw image below 30
// MiB so base64 expansion and the surrounding JSON remain safely below it.
const MAX_IMAGE_BYTES: usize = 30 * 1024 * 1024;
const VISION_CAPABILITIES: &[&str] = &["image-to-text", "ocr", "prompt-extraction"];

pub fn validate_connection(connection: &ProviderConnection) -> Result<(), String> {
    if connection.protocol != PROTOCOL {
        return Err("DeepSeek 连接协议无效。".into());
    }
    let url = Url::parse(connection.base_url.trim_end_matches('/'))
        .map_err(|_| "DeepSeek Base URL 无效。".to_string())?;
    if url.as_str().trim_end_matches('/') != OFFICIAL_BASE_URL
        || url.scheme() != "https"
        || url.host_str() != Some("api.deepseek.com")
        || url.path() != "/"
        || url.query().is_some()
        || url.fragment().is_some()
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return Err("DeepSeek 仅允许官方 Base URL：https://api.deepseek.com。".into());
    }
    for model in &connection.model_profiles {
        if !MODELS.contains(&model.id.as_str()) {
            return Err("DeepSeek 仅支持官方 deepseek-flash 或 deepseek-v4-pro 模型 ID。".into());
        }
        if model.capabilities.is_empty()
            || model.capabilities.iter().any(|capability| {
                capability != "text-to-text"
                    && !(model.id == "deepseek-flash"
                        && VISION_CAPABILITIES.contains(&capability.as_str()))
            })
        {
            return Err("DeepSeek Flash 仅支持文案与视觉理解能力；V4 Pro 仅支持文案生成。".into());
        }
    }
    Ok(())
}

pub fn generate(
    connection: &ProviderConnection,
    api_key: &str,
    model: &str,
    prompt: &str,
    mode: &str,
) -> Result<String, String> {
    validate_connection(connection)?;
    if !MODELS.contains(&model) {
        return Err("DeepSeek 模型 ID 不受此 Adapter 支持。".into());
    }
    if !matches!(mode, "创作" | "改写" | "翻译") || prompt.trim().is_empty() {
        return Err("文案任务的模式或提示词无效。".into());
    }
    send_payload(
        connection,
        api_key,
        build_payload(model, prompt, mode)?,
        "文案",
    )
}

/// Executes DeepSeek Flash image understanding using the documented
/// `image_url` message content. DeepSeek's official model catalogue currently
/// only declares text output, so this deliberately cannot generate an image.
pub fn analyze_image(
    connection: &ProviderConnection,
    api_key: &str,
    model: &str,
    prompt: &str,
    language: &str,
    media_type: &str,
    bytes: &[u8],
) -> Result<String, String> {
    validate_connection(connection)?;
    if model != "deepseek-flash" {
        return Err("DeepSeek 视觉理解仅支持 deepseek-flash。".into());
    }
    if prompt.trim().is_empty() || !matches!(language, "简体中文" | "English") {
        return Err("视觉任务的提示词或输出语言无效。".into());
    }
    if !matches!(
        media_type,
        "image/jpeg" | "image/png" | "image/gif" | "image/webp"
    ) {
        return Err("DeepSeek 视觉理解仅接受 JPEG、PNG、GIF 或 WebP 图片。".into());
    }
    if bytes.len() > MAX_IMAGE_BYTES {
        return Err("图片超过 DeepSeek 视觉请求的本地安全上限。".into());
    }
    let detected_media_type = crate::async_images::image_media_type(bytes)?;
    if detected_media_type != media_type {
        return Err("图片内容与声明的媒体类型不一致。".into());
    }
    send_payload(
        connection,
        api_key,
        build_vision_payload(model, prompt, language, media_type, bytes),
        "视觉",
    )
}

fn send_payload(
    connection: &ProviderConnection,
    api_key: &str,
    payload: serde_json::Value,
    task_kind: &str,
) -> Result<String, String> {
    let endpoint = format!("{OFFICIAL_BASE_URL}/chat/completions");
    let client = Client::builder()
        .connect_timeout(Duration::from_millis(
            connection.timeout_ms.unwrap_or(15_000).min(30_000),
        ))
        .timeout(Duration::from_secs(120))
        .redirect(Policy::none())
        .build()
        .map_err(|_| "无法初始化 DeepSeek 安全网络客户端。".to_string())?;
    let response = client
        .post(endpoint)
        .bearer_auth(api_key)
        .json(&payload)
        .send()
        .map_err(|error| {
            if error.is_timeout() {
                format!("DeepSeek {task_kind}请求超时；请检查网络或稍后重试。")
            } else {
                "无法连接到 DeepSeek 服务；请检查网络或代理。".to_string()
            }
        })?;
    if response.status() == reqwest::StatusCode::UNAUTHORIZED
        || response.status() == reqwest::StatusCode::FORBIDDEN
    {
        return Err("DeepSeek 拒绝凭证。请检查 API Key 与账户权限。".into());
    }
    if response.status() == reqwest::StatusCode::TOO_MANY_REQUESTS {
        return Err("DeepSeek 当前限流；请稍后再试。".into());
    }
    if !response.status().is_success() {
        return Err(format!(
            "DeepSeek 未完成{task_kind}请求；请在服务商控制台核对请求记录。"
        ));
    }
    let value = provider_response::read_json(response, MAX_RESPONSE_BYTES)?;
    let content = value
        .pointer("/choices/0/message/content")
        .and_then(|value| value.as_str())
        .filter(|value| !value.trim().is_empty())
        .ok_or_else(|| format!("DeepSeek 未返回可用的{task_kind}文本。"))?;
    if content.chars().count() > MAX_OUTPUT_CHARS {
        return Err(format!("DeepSeek 返回的{task_kind}文本超过本地安全上限。"));
    }
    Ok(content.to_string())
}

fn build_vision_payload(
    model: &str,
    prompt: &str,
    language: &str,
    media_type: &str,
    bytes: &[u8],
) -> serde_json::Value {
    json!({
        "model": model,
        "messages": [
            { "role": "system", "content": "你是专业的视觉分析助手。严格根据可见图像内容作答，不臆测不可见事实。" },
            { "role": "user", "content": [
                { "type": "text", "text": format!("{prompt}\n请使用 {language} 输出。") },
                { "type": "image_url", "image_url": { "url": format!("data:{media_type};base64,{}", STANDARD.encode(bytes)), "detail": "original" } }
            ] }
        ],
        "thinking": { "type": "disabled" },
        "reasoning_effort": "none",
        "stream": false,
        "max_tokens": 8192,
    })
}

fn build_payload(model: &str, prompt: &str, mode: &str) -> Result<serde_json::Value, String> {
    let instructions = match mode {
        "创作" => "根据用户要求完成内容创作。",
        "改写" => "根据用户要求改写内容，保留未要求改变的事实与约束。",
        "翻译" => "根据用户要求翻译内容，保持原意、语气与必要的格式。",
        _ => return Err("文案任务的模式无效。".into()),
    };
    Ok(json!({
        "model": model,
        "messages": [
            { "role": "system", "content": format!("你是专业的内容创作助手。{instructions}只输出最终成稿，不解释推理过程。") },
            { "role": "user", "content": prompt },
        ],
        "thinking": { "type": "disabled" },
        "reasoning_effort": "none",
        "stream": false,
        "max_tokens": 8192,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn connection() -> ProviderConnection {
        ProviderConnection {
            id: "deepseek".into(),
            display_name: "DeepSeek".into(),
            protocol: PROTOCOL.into(),
            base_url: OFFICIAL_BASE_URL.into(),
            model_profiles: vec![crate::provider_store::ModelProfile {
                id: "deepseek-flash".into(),
                display_name: "DeepSeek Flash".into(),
                capabilities: vec!["text-to-text".into()],
                enabled: true,
                parameter_schema: json!({}),
                limits: json!({}),
                max_concurrent_tasks: Some(1),
            }],
            credential_ref: Some("local-vault:provider/deepseek".into()),
            enabled: true,
            mapping: None,
            adapter_id: None,
            timeout_ms: Some(15_000),
            max_concurrent_tasks: Some(1),
            last_verified_at: None,
        }
    }

    #[test]
    fn only_official_authority_models_and_supported_capabilities_are_accepted() {
        assert!(validate_connection(&connection()).is_ok());
        assert!(validate_connection(&ProviderConnection {
            base_url: "https://proxy.example.com".into(),
            ..connection()
        })
        .is_err());
        let mut vision = connection();
        vision.model_profiles[0].capabilities = vec!["image-to-text".into(), "ocr".into()];
        assert!(validate_connection(&vision).is_ok());
        vision.model_profiles[0].id = "deepseek-v4-pro".into();
        assert!(validate_connection(&vision).is_err());
        assert!(validate_connection(&ProviderConnection {
            model_profiles: vec![crate::provider_store::ModelProfile {
                id: "arbitrary-model".into(),
                ..connection().model_profiles[0].clone()
            }],
            ..connection()
        })
        .is_err());
    }

    #[test]
    fn payload_uses_documented_chat_fields_and_disables_thinking_for_copywriting() {
        let payload = build_payload("deepseek-flash", "写一条广告语", "创作").unwrap();
        assert_eq!(payload["model"], "deepseek-flash");
        assert_eq!(payload["messages"][1]["content"], "写一条广告语");
        assert_eq!(payload["thinking"]["type"], "disabled");
        assert_eq!(payload["reasoning_effort"], "none");
        assert_eq!(payload["stream"], false);
        assert!(build_payload("deepseek-flash", "x", "unknown").is_err());
    }

    #[test]
    fn vision_payload_uses_documented_image_url_content_for_flash() {
        let payload = build_vision_payload(
            "deepseek-flash",
            "描述画面",
            "中文",
            "image/png",
            &[1, 2, 3],
        );
        assert_eq!(payload["messages"][1]["content"][0]["type"], "text");
        assert_eq!(payload["messages"][1]["content"][1]["type"], "image_url");
        assert_eq!(
            payload["messages"][1]["content"][1]["image_url"]["detail"],
            "original"
        );
        assert!(payload["messages"][1]["content"][1]["image_url"]["url"]
            .as_str()
            .is_some_and(|url| url.starts_with("data:image/png;base64,")));
    }
}
