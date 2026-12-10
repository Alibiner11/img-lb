//! Official Google Gemini Interactions adapter for Gemini Omni Flash video.
//!
//! The Interactions REST API exposes generated video in `steps`, rather than
//! the SDK-only `output_video` convenience field.  We ask for URI delivery so
//! large videos are not buffered in JSON.  The returned Gemini Files URI is
//! frozen in the task snapshot, then polled and downloaded through the same
//! public-network safeguards as the other video adapters.

use crate::{
    async_video::{self, ImageInput, PollResult, VideoOptions},
    provider_store::ProviderConnection,
};
use base64::{engine::general_purpose::STANDARD, Engine as _};
use reqwest::{blocking::Response, StatusCode, Url};
use serde_json::{json, Value};
use std::time::Duration;

pub const PROTOCOL: &str = "gemini-omni-video";
const MODEL: &str = "gemini-omni-1.1-flash";
const MAX_INPUT_IMAGE_BYTES: usize = 20 * 1024 * 1024;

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
    let value = read_response(
        client(connection)?
            .post(interactions_endpoint(&connection.base_url)?)
            .header("x-goog-api-key", key)
            .json(&payload(model, prompt, mode, options, images))
            .send()
            .map_err(network_error)?,
    )?;
    output_uri(&value)
}

pub fn poll(connection: &ProviderConnection, key: &str, uri: &str) -> Result<PollResult, String> {
    let file_id = file_id(uri)?;
    let response = client(connection)?
        .get(file_endpoint(&connection.base_url, &file_id)?)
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
    match value.get("state").and_then(Value::as_str) {
        Some("ACTIVE") => Ok(PollResult::Completed(uri.into())),
        Some("FAILED") => Ok(PollResult::Failed),
        Some("PROCESSING" | "STATE_UNSPECIFIED") | None => Ok(PollResult::Pending(6_000)),
        _ => Err(
            "Google Omni Flash 返回未知 Files 状态；文件 URI 已保留，可在 Google AI Studio 核对。"
                .into(),
        ),
    }
}

pub fn download(uri: &str, key: &str) -> Result<(String, Vec<u8>), String> {
    async_video::download_with_api_key(download_endpoint(uri)?.as_str(), Some(key))
}

pub fn payload(
    model: &str,
    prompt: &str,
    mode: &str,
    options: &VideoOptions,
    images: &[ImageInput],
) -> Value {
    let input = if mode == "image-to-video" {
        json!([
            {
                "type": "image",
                "data": STANDARD.encode(&images[0].bytes),
                "mime_type": images[0].media_type,
            },
            { "type": "text", "text": prompt },
        ])
    } else {
        json!(prompt)
    };
    let mut response_format = serde_json::Map::from_iter([
        ("type".into(), json!("video")),
        ("delivery".into(), json!("uri")),
    ]);
    if let Some(value) = &options.aspect_ratio {
        response_format.insert("aspect_ratio".into(), json!(value));
    }
    if let Some(value) = &options.resolution {
        response_format.insert("resolution".into(), json!(value));
    }
    let mut body = serde_json::Map::from_iter([
        ("model".into(), json!(model)),
        ("input".into(), input),
        ("response_format".into(), Value::Object(response_format)),
    ]);
    if mode == "image-to-video" {
        body.insert(
            "generation_config".into(),
            json!({ "video_config": { "task": "image_to_video" } }),
        );
    }
    Value::Object(body)
}

pub fn validate_request(
    model: &str,
    prompt: &str,
    mode: &str,
    options: &VideoOptions,
    images: &[ImageInput],
) -> Result<(), String> {
    if model != MODEL {
        return Err("该 Google Omni Flash 模型不在当前官方适配器支持列表中。".into());
    }
    if prompt.trim().is_empty() || prompt.chars().count() > 100_000 {
        return Err("Google Omni Flash 提示词不能为空或超过 100,000 个字符。".into());
    }
    if !matches!(mode, "text-to-video" | "image-to-video") {
        return Err("Google Omni Flash 生成模式无效。".into());
    }
    if (mode == "text-to-video" && !images.is_empty())
        || (mode == "image-to-video" && images.len() != 1)
    {
        return Err("Google Omni Flash 图生视频必须且只能有一张输入图；文生视频不能附图。".into());
    }
    for image in images {
        if !matches!(
            image.media_type.as_str(),
            "image/jpeg" | "image/png" | "image/webp"
        ) || image.bytes.is_empty()
            || image.bytes.len() > MAX_INPUT_IMAGE_BYTES
        {
            return Err("Google Omni Flash 输入图必须为小于 20 MB 的 JPEG、PNG 或 WebP。".into());
        }
    }
    if options.duration_seconds.is_some()
        || options.camera_motion.is_some()
        || options.generate_audio.is_some()
    {
        return Err("Google Omni Flash 当前公开 REST 合同不接受时长、镜头或音频开关。".into());
    }
    if let Some(value) = &options.aspect_ratio {
        if !matches!(value.as_str(), "16:9" | "9:16") {
            return Err("Google Omni Flash 仅支持 16:9 或 9:16。".into());
        }
    }
    if let Some(value) = &options.resolution {
        if !matches!(value.as_str(), "360p" | "720p" | "1080p" | "4k") {
            return Err("Google Omni Flash 分辨率仅支持 360p、720p、1080p 或 4k。".into());
        }
    }
    Ok(())
}

fn output_uri(value: &Value) -> Result<String, String> {
    let uri = value
        .get("steps")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter(|step| step.get("type").and_then(Value::as_str) == Some("model_output"))
        .filter_map(|step| step.get("content").and_then(Value::as_array))
        .flatten()
        .find(|content| content.get("type").and_then(Value::as_str) == Some("video"))
        .and_then(|content| content.get("uri").and_then(Value::as_str))
        .ok_or("Google Omni Flash 未在 REST steps 中返回视频 Files URI。")?;
    let _ = file_id(uri)?;
    Ok(uri.into())
}

fn interactions_endpoint(base: &str) -> Result<Url, String> {
    let mut url = checked_base(base)?;
    url.path_segments_mut()
        .map_err(|_| "Google Omni Flash 地址无效。")?
        .pop_if_empty()
        .push("interactions");
    Ok(url)
}

fn file_endpoint(base: &str, file_id: &str) -> Result<Url, String> {
    validate_file_id(file_id)?;
    let mut url = checked_base(base)?;
    let mut parts = url
        .path_segments_mut()
        .map_err(|_| "Google Omni Flash 地址无效。")?;
    parts.pop_if_empty();
    parts.push("files");
    parts.push(file_id);
    drop(parts);
    Ok(url)
}

fn download_endpoint(uri: &str) -> Result<Url, String> {
    let id = file_id(uri)?;
    let mut url = Url::parse("https://generativelanguage.googleapis.com/v1beta")
        .map_err(|_| "Google Omni Flash 下载地址无效。")?;
    let mut parts = url
        .path_segments_mut()
        .map_err(|_| "Google Omni Flash 下载地址无效。")?;
    parts.pop_if_empty();
    parts.push("files");
    parts.push(&format!("{id}:download"));
    drop(parts);
    url.query_pairs_mut().append_pair("alt", "media");
    Ok(url)
}

fn file_id(uri: &str) -> Result<String, String> {
    let url = Url::parse(uri).map_err(|_| "Google Omni Flash 返回了无效的视频 Files URI。")?;
    if url.scheme() != "https"
        || url.host_str() != Some("generativelanguage.googleapis.com")
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err("Google Omni Flash 视频 Files URI 必须指向官方 Gemini HTTPS API。".into());
    }
    let mut parts = url
        .path_segments()
        .ok_or("Google Omni Flash Files URI 无效。")?;
    if parts.next() != Some("v1beta") || parts.next() != Some("files") {
        return Err("Google Omni Flash Files URI 必须使用官方 v1beta/files 路径。".into());
    }
    let id = parts
        .next()
        .ok_or("Google Omni Flash Files URI 缺少有效文件 ID。")?;
    if parts.next().is_some() {
        return Err("Google Omni Flash Files URI 包含意外路径。".into());
    }
    validate_file_id(id)?;
    Ok(id.into())
}

fn validate_file_id(id: &str) -> Result<(), String> {
    if id.is_empty()
        || id.len() > 220
        || !id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_'))
    {
        return Err("Google Omni Flash 返回了无效的文件 ID。".into());
    }
    Ok(())
}

fn checked_base(base: &str) -> Result<Url, String> {
    let url = Url::parse(base).map_err(|_| "Google Omni Flash Base URL 无效。")?;
    if url.scheme() != "https"
        || url.host_str() != Some("generativelanguage.googleapis.com")
        || !matches!(url.path(), "/v1beta" | "/v1beta/")
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err("Google Omni Flash 必须使用官方 Gemini v1beta HTTPS API 地址。".into());
    }
    Ok(url)
}

fn client(connection: &ProviderConnection) -> Result<reqwest::blocking::Client, String> {
    if connection.protocol != PROTOCOL {
        return Err("该连接不是 Google Omni Flash 协议。".into());
    }
    reqwest::blocking::Client::builder()
        .connect_timeout(Duration::from_millis(
            connection.timeout_ms.unwrap_or(15_000).min(30_000),
        ))
        .timeout(Duration::from_secs(180))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|_| "无法初始化 Google Omni Flash 网络客户端。".into())
}

fn read_response(response: Response) -> Result<Value, String> {
    match response.status() {
        status if status.is_success() => {
            crate::provider_response::read_json(response, 2 * 1024 * 1024)
        }
        StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN => {
            Err("Google Omni Flash 拒绝凭证或该 API Key 没有模型权限。".into())
        }
        StatusCode::TOO_MANY_REQUESTS | StatusCode::SERVICE_UNAVAILABLE => {
            Err("Google Omni Flash 当前限流或不可用，请稍后再试。".into())
        }
        StatusCode::BAD_REQUEST | StatusCode::UNPROCESSABLE_ENTITY => {
            Err("Google Omni Flash 拒绝了模型、提示词或生成参数。".into())
        }
        _ => Err("Google Omni Flash 服务暂不可用。".into()),
    }
}

fn network_error(error: reqwest::Error) -> String {
    if error.is_timeout() {
        "Google Omni Flash 提交超时；服务商可能已接收请求，请先在 Google AI Studio 核对再重试。"
            .into()
    } else {
        "无法连接 Google Omni Flash 服务。".into()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn image_to_video_payload_uses_the_documented_interactions_shape() {
        let image = ImageInput {
            media_type: "image/png".into(),
            bytes: vec![1, 2, 3],
        };
        let value = payload(
            MODEL,
            "make it move",
            "image-to-video",
            &VideoOptions::default(),
            &[image],
        );
        assert_eq!(
            value.pointer("/input/0/type").and_then(Value::as_str),
            Some("image")
        );
        assert_eq!(
            value.pointer("/input/1/text").and_then(Value::as_str),
            Some("make it move")
        );
        assert_eq!(
            value
                .pointer("/generation_config/video_config/task")
                .and_then(Value::as_str),
            Some("image_to_video")
        );
        assert_eq!(
            value
                .pointer("/response_format/delivery")
                .and_then(Value::as_str),
            Some("uri")
        );
    }

    #[test]
    fn accepts_only_official_file_uri_and_models() {
        assert_eq!(
            file_id("https://generativelanguage.googleapis.com/v1beta/files/abc_123").unwrap(),
            "abc_123"
        );
        assert!(file_id("https://example.test/v1beta/files/abc").is_err());
        assert!(validate_request(
            "gemini-omni-flash",
            "scene",
            "text-to-video",
            &VideoOptions::default(),
            &[]
        )
        .is_err());
        assert!(file_endpoint(
            "https://generativelanguage.googleapis.com/v1beta",
            "../private"
        )
        .is_err());
        assert_eq!(
            download_endpoint("https://generativelanguage.googleapis.com/v1beta/files/abc_123")
                .unwrap()
                .as_str(),
            "https://generativelanguage.googleapis.com/v1beta/files/abc_123:download?alt=media"
        );
    }

    #[test]
    fn extracts_only_rest_steps_video_uri() {
        let value = json!({"steps": [{"type": "model_output", "content": [{"type": "video", "mime_type": "video/mp4", "uri": "https://generativelanguage.googleapis.com/v1beta/files/demo"}]}]});
        assert_eq!(
            output_uri(&value).unwrap(),
            "https://generativelanguage.googleapis.com/v1beta/files/demo"
        );
        assert!(output_uri(&json!({"output_video": {"uri": "https://generativelanguage.googleapis.com/v1beta/files/demo"}})).is_err());
    }
}
