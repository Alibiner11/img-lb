//! Official Google Gemini API adapter for Veo's long-running video jobs.
//!
//! The request, polling, and protected download contract follows Google's
//! public Gemini API. This adapter never targets an aggregator or a third-party
//! desktop application's private routes.

use crate::{
    async_video::{self, ImageInput, PollResult, VideoOptions},
    provider_store::ProviderConnection,
};
use base64::{engine::general_purpose::STANDARD, Engine as _};
use reqwest::{blocking::Response, StatusCode};
use serde_json::{json, Value};
use std::time::Duration;

pub const PROTOCOL: &str = "gemini-video-generation";
const MAX_INPUT_IMAGE_BYTES: usize = 20 * 1024 * 1024;
const SUPPORTED_MODELS: &[&str] = &[
    "veo-3.1-generate-preview",
    "veo-3.1-fast-generate-preview",
    "veo-3.1-lite-generate-preview",
];

pub fn submit(
    connection: &ProviderConnection,
    key: &str,
    model: &str,
    prompt: &str,
    mode: &str,
    options: &VideoOptions,
    images: &[ImageInput],
) -> Result<String, String> {
    validate_request(model, prompt, mode, options, images)?;
    let instance = if mode == "image-to-video" {
        let image = &images[0];
        json!({"prompt": prompt, "image": {"inlineData": {"mimeType": image.media_type, "data": STANDARD.encode(&image.bytes)}}})
    } else {
        json!({"prompt": prompt})
    };
    let mut parameters = serde_json::Map::new();
    parameters.insert("numberOfVideos".into(), json!(1));
    if let Some(value) = &options.aspect_ratio {
        parameters.insert("aspectRatio".into(), json!(value));
    }
    if let Some(value) = &options.resolution {
        parameters.insert("resolution".into(), json!(value));
    }
    if let Some(value) = options.duration_seconds {
        parameters.insert("durationSeconds".into(), json!(value));
    }
    let response = client(connection)?
        .post(model_endpoint(&connection.base_url, model)?)
        .header("x-goog-api-key", key)
        .json(&json!({"instances": [instance], "parameters": parameters}))
        .send()
        .map_err(network_error)?;
    let value = read_response(response)?;
    let id = value
        .get("name")
        .and_then(Value::as_str)
        .ok_or("Google Veo 未返回操作 ID；请先在 Google AI Studio 中核对，避免重复提交。")?;
    validate_operation_id(id)?;
    Ok(id.to_string())
}

pub fn poll(
    connection: &ProviderConnection,
    key: &str,
    operation_id: &str,
) -> Result<PollResult, String> {
    validate_operation_id(operation_id)?;
    let response = client(connection)?
        .get(operation_endpoint(&connection.base_url, operation_id)?)
        .header("x-goog-api-key", key)
        .send()
        .map_err(network_error)?;
    if matches!(
        response.status(),
        StatusCode::TOO_MANY_REQUESTS | StatusCode::SERVICE_UNAVAILABLE
    ) {
        return Ok(PollResult::Pending(10_000));
    }
    let value = read_response(response)?;
    if value.get("done").and_then(Value::as_bool) != Some(true) {
        return Ok(PollResult::Pending(10_000));
    }
    if value.get("error").is_some() {
        return Ok(PollResult::Failed);
    }
    let uri = value
        .pointer("/response/generateVideoResponse/generatedSamples/0/video/uri")
        .and_then(Value::as_str)
        .ok_or("Google Veo 操作已完成，但未返回视频下载地址。")?;
    Ok(PollResult::Completed(uri.into()))
}

pub fn download(url: &str, key: &str) -> Result<(String, Vec<u8>), String> {
    async_video::download_with_api_key(url, Some(key))
}

pub fn validate_request(
    model: &str,
    prompt: &str,
    mode: &str,
    options: &VideoOptions,
    images: &[ImageInput],
) -> Result<(), String> {
    if !SUPPORTED_MODELS.contains(&model) {
        return Err("该 Google Veo 模型不在当前官方适配器支持列表中。".into());
    }
    if prompt.trim().is_empty() || prompt.chars().count() > 1_024 {
        return Err("Google Veo 提示词不能为空或超过 1,024 个字符。".into());
    }
    if !matches!(mode, "text-to-video" | "image-to-video") {
        return Err("Google Veo 生成模式无效。".into());
    }
    if (mode == "text-to-video" && !images.is_empty())
        || (mode == "image-to-video" && images.len() != 1)
    {
        return Err("Google Veo 图生视频必须且只能有一张输入图；文生视频不能附图。".into());
    }
    for image in images {
        if !matches!(
            image.media_type.as_str(),
            "image/jpeg" | "image/png" | "image/webp"
        ) || image.bytes.is_empty()
            || image.bytes.len() > MAX_INPUT_IMAGE_BYTES
        {
            return Err("Google Veo 输入图必须为小于 20 MB 的 JPEG、PNG 或 WebP。".into());
        }
    }
    if options.camera_motion.is_some() || options.generate_audio == Some(false) {
        return Err("Google Veo 官方适配器不接受 cameraMotion，且 Veo 3.1 始终生成音频。".into());
    }
    if let Some(value) = &options.aspect_ratio {
        if !matches!(value.as_str(), "16:9" | "9:16") {
            return Err("Google Veo 仅支持 16:9 或 9:16。".into());
        }
    }
    if let Some(value) = &options.resolution {
        if !matches!(value.as_str(), "720p" | "1080p" | "4k")
            || (value == "4k" && model.contains("lite"))
        {
            return Err("Google Veo 分辨率无效，Lite 不支持 4k。".into());
        }
    }
    if let Some(seconds) = options.duration_seconds {
        if !matches!(seconds, 4 | 6 | 8) {
            return Err("Google Veo 时长只能是 4、6 或 8 秒。".into());
        }
        if matches!(options.resolution.as_deref(), Some("1080p" | "4k")) && seconds != 8 {
            return Err("Google Veo 的 1080p/4k 仅支持 8 秒。".into());
        }
    }
    Ok(())
}

fn client(connection: &ProviderConnection) -> Result<reqwest::blocking::Client, String> {
    if connection.protocol != PROTOCOL {
        return Err("该连接不是 Google Veo 协议。".into());
    }
    reqwest::blocking::Client::builder()
        .connect_timeout(Duration::from_millis(
            connection.timeout_ms.unwrap_or(15_000).min(30_000),
        ))
        .timeout(Duration::from_secs(180))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|_| "无法初始化 Google Veo 网络客户端。".into())
}

fn model_endpoint(base: &str, model: &str) -> Result<reqwest::Url, String> {
    let mut url = checked_base(base)?;
    let mut parts = url
        .path_segments_mut()
        .map_err(|_| "Google Veo 地址无效。")?;
    parts.pop_if_empty();
    parts.push("models");
    parts.push(&format!("{model}:predictLongRunning"));
    drop(parts);
    Ok(url)
}

fn operation_endpoint(base: &str, operation: &str) -> Result<reqwest::Url, String> {
    let mut url = checked_base(base)?;
    validate_operation_id(operation)?;
    let operation = operation
        .strip_prefix("operations/")
        .ok_or("Google Veo 返回了无效操作 ID。")?;
    let mut parts = url
        .path_segments_mut()
        .map_err(|_| "Google Veo 地址无效。")?;
    parts.pop_if_empty();
    parts.push("operations");
    parts.push(operation);
    drop(parts);
    Ok(url)
}

fn checked_base(base: &str) -> Result<reqwest::Url, String> {
    let url = reqwest::Url::parse(base).map_err(|_| "Google Veo Base URL 无效。")?;
    if url.scheme() != "https"
        || url.host_str() != Some("generativelanguage.googleapis.com")
        || !matches!(url.path(), "/v1beta" | "/v1beta/")
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err("Google Veo 必须使用官方 Gemini API HTTPS 地址。".into());
    }
    Ok(url)
}

fn validate_operation_id(id: &str) -> Result<(), String> {
    if !id.starts_with("operations/")
        || id.len() > 220
        || !id[11..]
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
    {
        return Err("Google Veo 返回了无效操作 ID。".into());
    }
    Ok(())
}

fn read_response(response: Response) -> Result<Value, String> {
    match response.status() {
        status if status.is_success() => {
            crate::provider_response::read_json(response, 2 * 1024 * 1024)
        }
        StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN => {
            Err("Google Veo 拒绝凭证或该 API Key 没有模型权限。".into())
        }
        StatusCode::TOO_MANY_REQUESTS => Err("Google Veo 当前限流，请稍后继续查询原任务。".into()),
        StatusCode::BAD_REQUEST | StatusCode::UNPROCESSABLE_ENTITY => {
            Err("Google Veo 拒绝了模型、提示词或生成参数。".into())
        }
        _ => Err("Google Veo 服务暂不可用。".into()),
    }
}
fn network_error(error: reqwest::Error) -> String {
    if error.is_timeout() {
        "Google Veo 请求超时；若已提交，请继续查询原任务。".into()
    } else {
        "无法连接 Google Veo 服务。".into()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_official_veo_models_and_constraints_are_accepted() {
        let options = VideoOptions {
            duration_seconds: Some(8),
            resolution: Some("1080p".into()),
            ..VideoOptions::default()
        };
        assert!(validate_request(
            "veo-3.1-generate-preview",
            "scene",
            "text-to-video",
            &options,
            &[]
        )
        .is_ok());
        assert!(validate_request("veo3", "scene", "text-to-video", &options, &[]).is_err());
        assert!(validate_request(
            "veo-3.1-generate-preview",
            "scene",
            "image-to-video",
            &options,
            &[]
        )
        .is_err());
    }
    #[test]
    fn operation_endpoint_cannot_escape_google_api_path() {
        assert!(operation_endpoint(
            "https://generativelanguage.googleapis.com/v1beta",
            "operations/demo_1"
        )
        .is_ok());
        assert!(operation_endpoint(
            "https://generativelanguage.googleapis.com/v1beta",
            "operations/../secret"
        )
        .is_err());
        assert!(model_endpoint("https://example.com/v1beta", "veo-3.1-generate-preview").is_err());
    }
}
