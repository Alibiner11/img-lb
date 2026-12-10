//! Google Gemini Interactions API adapter for current Nano Banana image models.

use crate::provider_store::ProviderConnection;
use base64::{engine::general_purpose::STANDARD, Engine as _};
use reqwest::{blocking::Response, StatusCode, Url};
use serde_json::{json, Value};
use std::time::Duration;

pub const PROTOCOL: &str = "gemini-interactions-image";
const MODELS: &[&str] = &[
    "gemini-nano-banana-2.1",
    "gemini-3.1-flash-lite-image",
    "gemini-3-pro-image",
];
const MAX_BASE64_CHARS: usize = 40 * 1024 * 1024;

pub fn generate(
    connection: &ProviderConnection,
    key: &str,
    model: &str,
    prompt: &str,
) -> Result<(String, Vec<u8>), String> {
    validate_request(model, prompt)?;
    let value = read_response(
        client(connection)?
            .post(endpoint(&connection.base_url)?)
            .header("x-goog-api-key", key)
            .json(&payload(model, prompt))
            .send()
            .map_err(network_error)?,
    )?;
    extract_image(&value)
}

pub fn payload(model: &str, prompt: &str) -> Value {
    json!({
        "model": model,
        "input": [{ "type": "text", "text": prompt }],
        "response_format": { "type": "image", "delivery": "inline", "mime_type": "image/jpeg" },
    })
}

pub fn validate_request(model: &str, prompt: &str) -> Result<(), String> {
    if !MODELS.contains(&model) {
        return Err("该 Nano Banana 模型不在当前官方适配器支持列表中。".into());
    }
    if prompt.trim().is_empty() || prompt.chars().count() > 100_000 {
        return Err("Nano Banana 提示词不能为空或超过 100,000 个字符。".into());
    }
    Ok(())
}

fn extract_image(value: &Value) -> Result<(String, Vec<u8>), String> {
    let image = value
        .get("output_image")
        .and_then(Value::as_object)
        .ok_or("Nano Banana 未返回 output_image。")?;
    let media_type = image
        .get("mime_type")
        .and_then(Value::as_str)
        .filter(|value| matches!(*value, "image/jpeg" | "image/png" | "image/webp"))
        .ok_or("Nano Banana 返回了不受支持的图片类型。")?;
    let encoded = image
        .get("data")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty() && value.len() <= MAX_BASE64_CHARS)
        .ok_or("Nano Banana 未返回有效的内联图片数据。")?;
    let bytes = STANDARD
        .decode(encoded)
        .map_err(|_| "Nano Banana 图片数据不是有效 Base64。")?;
    if bytes.is_empty() {
        return Err("Nano Banana 返回了空图片。".into());
    }
    Ok((media_type.into(), bytes))
}

fn endpoint(base: &str) -> Result<Url, String> {
    let mut url = checked_base(base)?;
    url.path_segments_mut()
        .map_err(|_| "Nano Banana Base URL 无效。")?
        .pop_if_empty()
        .push("interactions");
    Ok(url)
}

fn checked_base(base: &str) -> Result<Url, String> {
    let url = Url::parse(base).map_err(|_| "Nano Banana Base URL 无效。")?;
    if url.scheme() != "https"
        || url.host_str() != Some("generativelanguage.googleapis.com")
        || !matches!(url.path(), "/v1beta" | "/v1beta/")
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err("Nano Banana 必须使用官方 Gemini v1beta HTTPS API 地址。".into());
    }
    Ok(url)
}

fn client(connection: &ProviderConnection) -> Result<reqwest::blocking::Client, String> {
    if connection.protocol != PROTOCOL {
        return Err("该连接不是 Nano Banana Interactions 协议。".into());
    }
    reqwest::blocking::Client::builder()
        .connect_timeout(Duration::from_millis(
            connection.timeout_ms.unwrap_or(15_000).min(30_000),
        ))
        .timeout(Duration::from_secs(180))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|_| "无法初始化 Nano Banana 网络客户端。".into())
}

fn read_response(response: Response) -> Result<Value, String> {
    match response.status() {
        status if status.is_success() => {
            crate::provider_response::read_json(response, MAX_BASE64_CHARS)
        }
        StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN => {
            Err("Nano Banana 拒绝 API Key 或模型权限。".into())
        }
        StatusCode::TOO_MANY_REQUESTS => Err("Nano Banana 当前限流，请稍后再试。".into()),
        StatusCode::BAD_REQUEST | StatusCode::UNPROCESSABLE_ENTITY => {
            Err("Nano Banana 拒绝图片生成参数。".into())
        }
        _ => Err("Nano Banana 图片服务暂不可用。".into()),
    }
}

fn network_error(error: reqwest::Error) -> String {
    if error.is_timeout() {
        "Nano Banana 图片请求超时。".into()
    } else {
        "无法连接 Nano Banana 图片服务。".into()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn builds_official_interactions_payload_and_limits_output() {
        let body = payload("gemini-nano-banana-2.1", "banana");
        assert_eq!(body["input"][0]["type"], "text");
        assert_eq!(body["response_format"]["delivery"], "inline");
        assert!(validate_request("imagen-4.0-generate-001", "banana").is_err());
    }

    #[test]
    fn only_uses_official_endpoint_and_inline_image() {
        assert_eq!(
            endpoint("https://generativelanguage.googleapis.com/v1beta")
                .unwrap()
                .as_str(),
            "https://generativelanguage.googleapis.com/v1beta/interactions"
        );
        assert!(endpoint("https://example.com/v1beta").is_err());
        let (type_, bytes) =
            extract_image(&json!({"output_image":{"mime_type":"image/jpeg","data":"AQI="}}))
                .unwrap();
        assert_eq!(type_, "image/jpeg");
        assert_eq!(bytes, vec![1, 2]);
    }
}
