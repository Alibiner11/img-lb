//! Official Volcengine Ark adapter for current Doubao Seedream image models.
//!
//! Ark's Image generation API is synchronous: the completed response returns
//! a short-lived output URL. It is immediately fetched through the shared
//! bounded downloader, never exposed as an application asset URL.

use crate::{async_images::ImageOptions, provider_store::ProviderConnection};
use reqwest::{blocking::Response, StatusCode, Url};
use serde_json::{json, Value};
use std::time::Duration;

pub const PROTOCOL: &str = "volcengine-seedream-images";
const SUPPORTED_MODELS: &[&str] = &[
    "doubao-seedream-5-0-pro-260628",
    "doubao-seedream-5-0-flash-260915",
];

pub fn generate(
    connection: &ProviderConnection,
    key: &str,
    model: &str,
    prompt: &str,
    options: &ImageOptions,
) -> Result<String, String> {
    validate_request(model, prompt, options)?;
    let mut body = json!({
        "model": model,
        "prompt": prompt,
        "response_format": "url",
    });
    if let Some(size) = &options.size {
        body["size"] = json!(size);
    }
    let response = client(connection)?
        .post(endpoint(&connection.base_url)?)
        .bearer_auth(key)
        .json(&body)
        .send()
        .map_err(network_error)?;
    parse_response(read_response(response)?)
}

pub fn validate_request(model: &str, prompt: &str, options: &ImageOptions) -> Result<(), String> {
    if !SUPPORTED_MODELS.contains(&model) {
        return Err("该 Doubao Seedream 模型不在当前官方适配器支持列表中。".into());
    }
    if prompt.trim().is_empty() || prompt.chars().count() > 10_000 {
        return Err("Doubao Seedream 提示词不能为空或超过 10,000 个字符。".into());
    }
    if options.resolution.is_some()
        || options.quality.is_some()
        || options.background.is_some()
        || !options.reference_urls.is_empty()
    {
        return Err(
            "当前 Doubao Seedream 适配器只接受可选 size；不接受质量、背景或参考图 URL。".into(),
        );
    }
    if let Some(size) = &options.size {
        if !matches!(size.as_str(), "1K" | "2K" | "3K" | "4K") {
            return Err("Doubao Seedream size 只能为 1K、2K、3K 或 4K。".into());
        }
    }
    Ok(())
}

pub fn parse_response(value: Value) -> Result<String, String> {
    let url = value
        .pointer("/data/0/url")
        .and_then(Value::as_str)
        .ok_or("Doubao Seedream 未返回图片 URL。")?;
    validate_result_url(url)?;
    Ok(url.into())
}

fn endpoint(base: &str) -> Result<Url, String> {
    let mut url = checked_base(base)?;
    let mut segments = url
        .path_segments_mut()
        .map_err(|_| "火山方舟 Base URL 无效。")?;
    segments.pop_if_empty();
    segments.push("images");
    segments.push("generations");
    drop(segments);
    Ok(url)
}

fn checked_base(base: &str) -> Result<Url, String> {
    let url = Url::parse(base).map_err(|_| "火山方舟 Base URL 无效。")?;
    if url.scheme() != "https"
        || url.host_str() != Some("ark.cn-beijing.volces.com")
        || !matches!(url.path(), "/api/v3" | "/api/v3/")
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err("Doubao Seedream 必须使用火山方舟官方 HTTPS API 地址。".into());
    }
    Ok(url)
}

fn validate_result_url(raw: &str) -> Result<(), String> {
    let url = Url::parse(raw).map_err(|_| "Doubao Seedream 返回的图片地址无效。")?;
    if raw.len() > 8_192
        || url.scheme() != "https"
        || url.host_str().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.fragment().is_some()
    {
        return Err("Doubao Seedream 返回的图片地址不安全。".into());
    }
    Ok(())
}

fn client(connection: &ProviderConnection) -> Result<reqwest::blocking::Client, String> {
    if connection.protocol != PROTOCOL {
        return Err("该连接不是 Doubao Seedream 协议。".into());
    }
    reqwest::blocking::Client::builder()
        .connect_timeout(Duration::from_millis(
            connection.timeout_ms.unwrap_or(15_000).min(30_000),
        ))
        .timeout(Duration::from_secs(180))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|_| "无法初始化火山方舟网络客户端。".into())
}

fn read_response(response: Response) -> Result<Value, String> {
    match response.status() {
        status if status.is_success() => {
            crate::provider_response::read_json(response, 2 * 1024 * 1024)
        }
        StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN => {
            Err("火山方舟拒绝凭证或模型权限。".into())
        }
        StatusCode::TOO_MANY_REQUESTS => Err("火山方舟当前限流，请稍后再试。".into()),
        StatusCode::BAD_REQUEST | StatusCode::UNPROCESSABLE_ENTITY => {
            Err("火山方舟拒绝提示词或图片参数。".into())
        }
        _ => Err("火山方舟图片服务暂不可用。".into()),
    }
}

fn network_error(error: reqwest::Error) -> String {
    if error.is_timeout() {
        "火山方舟图片请求超时；请在控制台确认扣费后再决定是否重试。".into()
    } else {
        "无法连接火山方舟图片服务。".into()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_current_models_and_documented_size_values() {
        let options = ImageOptions {
            size: Some("2K".into()),
            ..ImageOptions::default()
        };
        assert!(validate_request("doubao-seedream-5-0-pro-260628", "scene", &options).is_ok());
        assert!(validate_request("doubao-seedream-4-0", "scene", &options).is_err());
        assert!(validate_request(
            "doubao-seedream-5-0-pro-260628",
            "scene",
            &ImageOptions {
                size: Some("1024x1024".into()),
                ..ImageOptions::default()
            }
        )
        .is_err());
    }

    #[test]
    fn response_requires_one_https_image_url() {
        assert!(parse_response(json!({"data":[{"url":"https://example.com/image.png"}]})).is_ok());
        assert!(parse_response(json!({"data":[{"url":"http://example.com/image.png"}]})).is_err());
        assert!(parse_response(json!({"data":[]})).is_err());
    }
}
