//! Official PixVerse V6 video adapter.
//!
//! PixVerse requires a project image to be uploaded first and addressed by an
//! `img_id`; it does not document a Base64 image field on the video endpoint.
//! Keeping that two-step flow in the native host prevents private project
//! assets from being exposed through renderer-visible URLs.

use crate::{
    async_video::{ImageInput, PollResult, VideoOptions},
    provider_store::ProviderConnection,
};
use reqwest::{
    blocking::{multipart, Response},
    StatusCode, Url,
};
use serde_json::{json, Value};
use std::time::Duration;
use uuid::Uuid;

pub const PROTOCOL: &str = "pixverse-video";
const MODEL: &str = "v6";
const MAX_IMAGE_BYTES: usize = 20 * 1024 * 1024;
const MAX_IMAGE_DIMENSION: u32 = 10_000;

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
    let image_id = if mode == "image-to-video" {
        Some(upload_image(connection, key, &images[0])?)
    } else {
        None
    };
    let body = payload(model, prompt, mode, options, image_id)?;
    let value = read_response(
        client(connection)?
            .post(create_endpoint(&connection.base_url, mode)?)
            .header("API-KEY", key)
            .header("Ai-trace-id", trace_id())
            .json(&body)
            .send()
            .map_err(network_error)?,
    )?;
    let id = successful_response(&value)?
        .get("video_id")
        .and_then(Value::as_i64)
        .ok_or("PixVerse 未返回视频任务 ID；请在控制台核对，避免重复提交。")?;
    if id <= 0 {
        return Err("PixVerse 返回了无效视频任务 ID。".into());
    }
    Ok(id.to_string())
}

pub fn poll(
    connection: &ProviderConnection,
    key: &str,
    task_id: &str,
) -> Result<PollResult, String> {
    let id = validate_task_id(task_id)?;
    let response = client(connection)?
        .get(query_endpoint(&connection.base_url, id)?)
        .header("API-KEY", key)
        .header("Ai-trace-id", trace_id())
        .send()
        .map_err(network_error)?;
    if matches!(
        response.status(),
        StatusCode::TOO_MANY_REQUESTS | StatusCode::SERVICE_UNAVAILABLE
    ) {
        return Ok(PollResult::Pending(10_000));
    }
    let value = read_response(response)?;
    let result = successful_response(&value)?;
    match result.get("status").and_then(Value::as_i64) {
        Some(5) => Ok(PollResult::Pending(10_000)),
        Some(1) => {
            let url = result
                .get("url")
                .and_then(Value::as_str)
                .ok_or("PixVerse 视频任务成功但未返回结果 URL。")?;
            validate_video_url(url)?;
            Ok(PollResult::Completed(url.into()))
        }
        Some(7 | 8) => Ok(PollResult::Failed),
        _ => Err("PixVerse 返回未知视频任务状态，已保留任务 ID。".into()),
    }
}

pub fn payload(
    model: &str,
    prompt: &str,
    mode: &str,
    options: &VideoOptions,
    image_id: Option<i64>,
) -> Result<Value, String> {
    validate_options(model, prompt, mode, options)?;
    let mut body = json!({
        "model": model,
        "prompt": prompt,
        "duration": options.duration_seconds.unwrap_or(5),
        "quality": options.resolution.as_deref().unwrap_or("720p"),
    });
    if let Some(audio) = options.generate_audio {
        body["generate_audio_switch"] = json!(audio);
    }
    if mode == "text-to-video" {
        body["aspect_ratio"] = json!(options.aspect_ratio.as_deref().unwrap_or("16:9"));
    } else {
        body["img_id"] = json!(image_id.ok_or("PixVerse 图生视频缺少已上传图片 ID。")?);
    }
    Ok(body)
}

pub fn validate_request(
    model: &str,
    prompt: &str,
    mode: &str,
    options: &VideoOptions,
    images: &[ImageInput],
) -> Result<(), String> {
    validate_options(model, prompt, mode, options)?;
    match mode {
        "text-to-video" if images.is_empty() => Ok(()),
        "text-to-video" => Err("PixVerse 文生视频不能携带画布图片。".into()),
        "image-to-video" if images.len() == 1 => validate_image(&images[0]),
        "image-to-video" => Err("PixVerse 图生视频需要恰好一张画布图片。".into()),
        _ => unreachable!("validate_options checks mode"),
    }
}

fn validate_options(
    model: &str,
    prompt: &str,
    mode: &str,
    options: &VideoOptions,
) -> Result<(), String> {
    if model != MODEL {
        return Err("该 PixVerse 模型不在当前官方适配器支持列表中。".into());
    }
    if !matches!(mode, "text-to-video" | "image-to-video") {
        return Err("PixVerse 视频模式无效。".into());
    }
    if prompt.trim().is_empty() || prompt.chars().count() > 5_000 {
        return Err("PixVerse V6 提示词不能为空或超过 5,000 个字符。".into());
    }
    if options.camera_motion.is_some() {
        return Err("PixVerse V6 官方 API 当前不接受 Canvas 的 cameraMotion 参数。".into());
    }
    if let Some(duration) = options.duration_seconds {
        if !(1..=15).contains(&duration) {
            return Err("PixVerse V6 视频时长必须在 1 至 15 秒。".into());
        }
    }
    if let Some(resolution) = &options.resolution {
        if !matches!(resolution.as_str(), "360p" | "540p" | "720p" | "1080p") {
            return Err("PixVerse V6 分辨率必须是 360p、540p、720p 或 1080p。".into());
        }
    }
    if let Some(ratio) = &options.aspect_ratio {
        if mode == "image-to-video" {
            return Err("PixVerse 图生视频由首帧决定比例；请在画布中选择“自适应”。".into());
        }
        if !matches!(
            ratio.as_str(),
            "16:9" | "4:3" | "1:1" | "3:4" | "9:16" | "2:3" | "3:2" | "21:9"
        ) {
            return Err("PixVerse V6 文生视频比例无效。".into());
        }
    }
    Ok(())
}

fn validate_image(image: &ImageInput) -> Result<(), String> {
    if !matches!(
        image.media_type.as_str(),
        "image/jpeg" | "image/png" | "image/webp"
    ) {
        return Err("PixVerse 图生视频仅接受 JPEG、PNG 或 WebP 图片。".into());
    }
    // Queue validation intentionally has no bytes. The exact pixel/size check
    // is repeated immediately before the native upload creates remote state.
    if image.bytes.is_empty() {
        return Ok(());
    }
    if image.bytes.len() > MAX_IMAGE_BYTES {
        return Err("PixVerse 图生视频输入图片不得超过 20 MB。".into());
    }
    let decoded = image::load_from_memory(&image.bytes)
        .map_err(|_| "PixVerse 图生视频输入不是可解码的图片。")?;
    let (width, height) = (decoded.width(), decoded.height());
    if width > MAX_IMAGE_DIMENSION || height > MAX_IMAGE_DIMENSION {
        return Err("PixVerse 图生视频输入图片任一边不得超过 10,000 像素。".into());
    }
    Ok(())
}

fn upload_image(
    connection: &ProviderConnection,
    key: &str,
    image: &ImageInput,
) -> Result<i64, String> {
    validate_image(image)?;
    if image.bytes.is_empty() {
        return Err("PixVerse 图生视频输入图片不能为空。".into());
    }
    let extension = match image.media_type.as_str() {
        "image/jpeg" => "jpg",
        "image/png" => "png",
        "image/webp" => "webp",
        _ => return Err("PixVerse 图生视频图片类型无效。".into()),
    };
    let part = multipart::Part::bytes(image.bytes.clone())
        .file_name(format!("canvas-input.{extension}"))
        .mime_str(&image.media_type)
        .map_err(|_| "无法构建 PixVerse 图片上传请求。")?;
    let value = read_response(
        client(connection)?
            .post(upload_endpoint(&connection.base_url)?)
            .header("API-KEY", key)
            .header("Ai-trace-id", trace_id())
            .multipart(multipart::Form::new().part("image", part))
            .send()
            .map_err(network_error)?,
    )?;
    let id = successful_response(&value)?
        .get("img_id")
        .and_then(Value::as_i64)
        .ok_or("PixVerse 图片上传未返回 img_id；不会继续创建视频任务。")?;
    if id <= 0 {
        return Err("PixVerse 图片上传返回了无效 img_id。".into());
    }
    Ok(id)
}

fn successful_response(value: &Value) -> Result<&Value, String> {
    match value.get("ErrCode").and_then(Value::as_i64) {
        Some(0) => value
            .get("Resp")
            .ok_or("PixVerse 成功响应缺少 Resp。".into()),
        Some(_) => Err(value
            .get("ErrMsg")
            .and_then(Value::as_str)
            .filter(|message| !message.trim().is_empty())
            .map(|message| format!("PixVerse 请求被拒绝：{message}"))
            .unwrap_or_else(|| "PixVerse 请求返回业务错误。".into())),
        None => Err("PixVerse 响应缺少 ErrCode。".into()),
    }
}

fn trace_id() -> String {
    Uuid::new_v4().to_string()
}

fn validate_task_id(id: &str) -> Result<i64, String> {
    let parsed = id
        .parse::<i64>()
        .map_err(|_| "PixVerse 视频任务 ID 无效。")?;
    if parsed <= 0 || id.len() > 20 {
        return Err("PixVerse 视频任务 ID 无效。".into());
    }
    Ok(parsed)
}

fn create_endpoint(base: &str, mode: &str) -> Result<Url, String> {
    let leaf = match mode {
        "text-to-video" => "text",
        "image-to-video" => "img",
        _ => return Err("PixVerse 视频模式无效。".into()),
    };
    endpoint(base, &["openapi", "v2", "video", leaf, "generate"])
}
fn upload_endpoint(base: &str) -> Result<Url, String> {
    endpoint(base, &["openapi", "v2", "image", "upload"])
}
fn query_endpoint(base: &str, id: i64) -> Result<Url, String> {
    endpoint(base, &["openapi", "v2", "video", "result", &id.to_string()])
}
fn endpoint(base: &str, parts: &[&str]) -> Result<Url, String> {
    let mut url = checked_base(base)?;
    let mut segments = url
        .path_segments_mut()
        .map_err(|_| "PixVerse 视频 Base URL 无效。")?;
    segments.pop_if_empty();
    for part in parts {
        segments.push(part);
    }
    drop(segments);
    Ok(url)
}
fn checked_base(base: &str) -> Result<Url, String> {
    let url = Url::parse(base).map_err(|_| "PixVerse 视频 Base URL 无效。")?;
    if url.scheme() != "https"
        || url.host_str() != Some("app-api.pixverse.ai")
        || !matches!(url.path(), "" | "/")
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err("PixVerse V6 必须使用官方 HTTPS API 地址。".into());
    }
    Ok(url)
}
fn validate_video_url(raw: &str) -> Result<(), String> {
    let url = Url::parse(raw).map_err(|_| "PixVerse 返回的视频地址无效。")?;
    if raw.len() > 8_192
        || url.scheme() != "https"
        || url.host_str().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.fragment().is_some()
    {
        return Err("PixVerse 返回的视频地址不安全。".into());
    }
    Ok(())
}
fn client(connection: &ProviderConnection) -> Result<reqwest::blocking::Client, String> {
    if connection.protocol != PROTOCOL {
        return Err("该连接不是 PixVerse 视频协议。".into());
    }
    reqwest::blocking::Client::builder()
        .connect_timeout(Duration::from_millis(
            connection.timeout_ms.unwrap_or(15_000).min(30_000),
        ))
        .timeout(Duration::from_secs(180))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|_| "无法初始化 PixVerse 视频网络客户端。".into())
}
fn read_response(response: Response) -> Result<Value, String> {
    match response.status() {
        status if status.is_success() => {
            crate::provider_response::read_json(response, 2 * 1024 * 1024)
        }
        StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN => {
            Err("PixVerse 拒绝凭证或视频模型权限。".into())
        }
        StatusCode::PAYMENT_REQUIRED => Err("PixVerse 账户余额不足，未创建新视频任务。".into()),
        StatusCode::TOO_MANY_REQUESTS => Err("PixVerse 当前限流，请稍后继续查询原任务。".into()),
        StatusCode::BAD_REQUEST | StatusCode::UNPROCESSABLE_ENTITY => {
            Err("PixVerse 拒绝视频提示词、素材或参数。".into())
        }
        _ => Err("PixVerse 视频服务暂不可用。".into()),
    }
}
fn network_error(error: reqwest::Error) -> String {
    if error.is_timeout() {
        "PixVerse 视频请求超时；若已提交，请继续查询原任务。".into()
    } else {
        "无法连接 PixVerse 视频服务。".into()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn image() -> ImageInput {
        ImageInput {
            media_type: "image/png".into(),
            bytes: Vec::new(),
        }
    }
    #[test]
    fn builds_only_documented_v6_payloads() {
        let text = payload(
            MODEL,
            "scene",
            "text-to-video",
            &VideoOptions {
                duration_seconds: Some(5),
                resolution: Some("720p".into()),
                aspect_ratio: Some("16:9".into()),
                ..VideoOptions::default()
            },
            None,
        )
        .unwrap();
        assert_eq!(text.get("model").and_then(Value::as_str), Some("v6"));
        assert_eq!(
            text.get("aspect_ratio").and_then(Value::as_str),
            Some("16:9")
        );
        let image_payload = payload(
            MODEL,
            "scene",
            "image-to-video",
            &VideoOptions::default(),
            Some(42),
        )
        .unwrap();
        assert_eq!(
            image_payload.get("img_id").and_then(Value::as_i64),
            Some(42)
        );
        assert!(image_payload.get("aspect_ratio").is_none());
        assert!(validate_request(
            MODEL,
            "scene",
            "image-to-video",
            &VideoOptions::default(),
            &[image()]
        )
        .is_ok());
    }
    #[test]
    fn accepts_only_official_hosts_and_safe_results() {
        assert!(create_endpoint("https://app-api.pixverse.ai", "text-to-video").is_ok());
        assert!(upload_endpoint("https://example.com").is_err());
        assert!(query_endpoint("https://app-api.pixverse.ai", 123).is_ok());
        assert!(validate_video_url("https://media.pixverse.ai/video.mp4").is_ok());
        assert!(validate_video_url("http://media.pixverse.ai/video.mp4").is_err());
    }
}
