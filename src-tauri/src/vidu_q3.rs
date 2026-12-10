//! Official Vidu Q3 adapter.  Vidu explicitly permits Base64 data URLs for
//! its image-to-video endpoint, so project-private pixels never need a public
//! upload step.

use crate::{
    async_video::{ImageInput, PollResult, VideoOptions},
    provider_store::ProviderConnection,
};
use base64::{engine::general_purpose::STANDARD, Engine as _};
use reqwest::{blocking::Response, StatusCode, Url};
use serde_json::{json, Value};
use std::time::Duration;

pub const PROTOCOL: &str = "vidu-q3-video";
const MODELS: &[&str] = &["viduq3-pro", "viduq3-turbo", "viduq3-pro-fast"];
const MAX_IMAGE_BYTES: usize = 10 * 1024 * 1024;

pub fn submit(
    connection: &ProviderConnection,
    key: &str,
    model: &str,
    prompt: &str,
    mode: &str,
    options: &VideoOptions,
    images: &[ImageInput],
) -> Result<String, String> {
    let body = payload(model, prompt, mode, options, images)?;
    let value = read_response(
        client(connection)?
            .post(create_endpoint(&connection.base_url, mode)?)
            .header("Authorization", format!("Token {key}"))
            .json(&body)
            .send()
            .map_err(network_error)?,
    )?;
    let id = value
        .get("task_id")
        .and_then(Value::as_str)
        .ok_or("Vidu 未返回视频任务 ID；请在控制台核对，避免重复提交。")?;
    validate_task_id(id)?;
    Ok(id.into())
}

pub fn poll(
    connection: &ProviderConnection,
    key: &str,
    task_id: &str,
) -> Result<PollResult, String> {
    validate_task_id(task_id)?;
    let response = client(connection)?
        .get(query_endpoint(&connection.base_url, task_id)?)
        .header("Authorization", format!("Token {key}"))
        .send()
        .map_err(network_error)?;
    if matches!(
        response.status(),
        StatusCode::TOO_MANY_REQUESTS | StatusCode::SERVICE_UNAVAILABLE
    ) {
        return Ok(PollResult::Pending(10_000));
    }
    let value = read_response(response)?;
    if value
        .get("id")
        .and_then(Value::as_str)
        .is_some_and(|id| id != task_id)
    {
        return Err("Vidu 轮询结果任务 ID 与冻结任务不匹配。".into());
    }
    match value.get("state").and_then(Value::as_str) {
        Some("created" | "queueing" | "processing") => Ok(PollResult::Pending(10_000)),
        Some("success") => {
            let url = value
                .pointer("/creations/0/url")
                .and_then(Value::as_str)
                .ok_or("Vidu 视频任务成功但未返回生成结果 URL。")?;
            validate_video_url(url)?;
            Ok(PollResult::Completed(url.into()))
        }
        Some("failed") => Ok(PollResult::Failed),
        _ => Err("Vidu 返回未知视频任务状态，已保留任务 ID。".into()),
    }
}

pub fn payload(
    model: &str,
    prompt: &str,
    mode: &str,
    options: &VideoOptions,
    images: &[ImageInput],
) -> Result<Value, String> {
    validate_request(model, prompt, mode, options, images)?;
    let mut body = json!({
        "model": model,
        "prompt": prompt,
        "duration": options.duration_seconds.unwrap_or(5),
        "resolution": options.resolution.as_deref().unwrap_or("720p"),
    });
    if let Some(audio) = options.generate_audio {
        body["audio"] = json!(audio);
    }
    if mode == "text-to-video" {
        body["aspect_ratio"] = json!(options.aspect_ratio.as_deref().unwrap_or("16:9"));
    } else {
        let image = &images[0];
        if image.bytes.is_empty() {
            return Err("Vidu 图生视频输入图片不能为空。".into());
        }
        body["images"] = json!([format!(
            "data:{};base64,{}",
            image.media_type,
            STANDARD.encode(&image.bytes)
        )]);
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
    if !MODELS.contains(&model) {
        return Err("该 Vidu Q3 模型不在当前官方适配器支持列表中。".into());
    }
    if !matches!(mode, "text-to-video" | "image-to-video") {
        return Err("Vidu 视频模式无效。".into());
    }
    if prompt.trim().is_empty() || prompt.chars().count() > 20_000 {
        return Err("Vidu Q3 提示词不能为空或超过 20,000 个字符。".into());
    }
    if options.camera_motion.is_some() {
        return Err("Vidu Q3 官方 API 当前不接受 Canvas 的 cameraMotion 参数。".into());
    }
    if mode == "text-to-video" && !images.is_empty() {
        return Err("Vidu 文生视频不能携带画布图片。".into());
    }
    if mode == "image-to-video" && images.len() != 1 {
        return Err("Vidu 图生视频需要恰好一张画布图片。".into());
    }
    if let Some(duration) = options.duration_seconds {
        if !(1..=16).contains(&duration) {
            return Err("Vidu Q3 视频时长必须在 1 至 16 秒。".into());
        }
    }
    if let Some(resolution) = &options.resolution {
        if !matches!(resolution.as_str(), "540p" | "720p" | "1080p")
            || (model == "viduq3-pro-fast" && resolution == "540p")
        {
            return Err("该 Vidu Q3 模型不支持所选分辨率。".into());
        }
    }
    if let Some(ratio) = &options.aspect_ratio {
        if mode == "image-to-video" {
            return Err("Vidu 图生视频由首帧决定比例；请在画布中选择“自适应”。".into());
        }
        if !matches!(ratio.as_str(), "16:9" | "9:16" | "3:4" | "4:3" | "1:1") {
            return Err("Vidu Q3 文生视频比例无效。".into());
        }
    }
    if let Some(image) = images.first() {
        if image.bytes.len() > MAX_IMAGE_BYTES
            || !matches!(
                image.media_type.as_str(),
                "image/jpeg" | "image/png" | "image/webp"
            )
        {
            return Err("Vidu 图生视频仅接受不超过 10 MB 的 JPEG、PNG 或 WebP 图片。".into());
        }
    }
    Ok(())
}

pub fn validate_task_id(id: &str) -> Result<(), String> {
    if id.is_empty()
        || id.len() > 200
        || !id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_'))
    {
        return Err("Vidu 返回了无效视频任务 ID。".into());
    }
    Ok(())
}

fn create_endpoint(base: &str, mode: &str) -> Result<Url, String> {
    let leaf = match mode {
        "text-to-video" => "text2video",
        "image-to-video" => "img2video",
        _ => return Err("Vidu 视频模式无效。".into()),
    };
    endpoint(base, &["ent", "v2", leaf])
}
fn query_endpoint(base: &str, id: &str) -> Result<Url, String> {
    validate_task_id(id)?;
    endpoint(base, &["ent", "v2", "tasks", id, "creations"])
}
fn endpoint(base: &str, parts: &[&str]) -> Result<Url, String> {
    let mut url = checked_base(base)?;
    let mut segments = url
        .path_segments_mut()
        .map_err(|_| "Vidu 视频 Base URL 无效。")?;
    segments.pop_if_empty();
    for part in parts {
        segments.push(part);
    }
    drop(segments);
    Ok(url)
}
fn checked_base(base: &str) -> Result<Url, String> {
    let url = Url::parse(base).map_err(|_| "Vidu 视频 Base URL 无效。")?;
    if url.scheme() != "https"
        || url.host_str() != Some("api.vidu.com")
        || !matches!(url.path(), "" | "/")
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err("Vidu Q3 必须使用官方 HTTPS API 地址。".into());
    }
    Ok(url)
}
fn validate_video_url(raw: &str) -> Result<(), String> {
    let url = Url::parse(raw).map_err(|_| "Vidu 返回的视频地址无效。")?;
    if raw.len() > 8_192
        || url.scheme() != "https"
        || url.host_str().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.fragment().is_some()
    {
        return Err("Vidu 返回的视频地址不安全。".into());
    }
    Ok(())
}
fn client(connection: &ProviderConnection) -> Result<reqwest::blocking::Client, String> {
    if connection.protocol != PROTOCOL {
        return Err("该连接不是 Vidu Q3 视频协议。".into());
    }
    reqwest::blocking::Client::builder()
        .connect_timeout(Duration::from_millis(
            connection.timeout_ms.unwrap_or(15_000).min(30_000),
        ))
        .timeout(Duration::from_secs(180))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|_| "无法初始化 Vidu 视频网络客户端。".into())
}
fn read_response(response: Response) -> Result<Value, String> {
    match response.status() {
        status if status.is_success() => {
            crate::provider_response::read_json(response, 2 * 1024 * 1024)
        }
        StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN => {
            Err("Vidu 拒绝凭证或视频模型权限。".into())
        }
        StatusCode::TOO_MANY_REQUESTS => Err("Vidu 当前限流，请稍后继续查询原任务。".into()),
        StatusCode::BAD_REQUEST | StatusCode::UNPROCESSABLE_ENTITY => {
            Err("Vidu 拒绝视频提示词、素材或参数。".into())
        }
        _ => Err("Vidu 视频服务暂不可用。".into()),
    }
}
fn network_error(error: reqwest::Error) -> String {
    if error.is_timeout() {
        "Vidu 视频请求超时；若已提交，请继续查询原任务。".into()
    } else {
        "无法连接 Vidu 视频服务。".into()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn image() -> ImageInput {
        ImageInput {
            media_type: "image/png".into(),
            bytes: vec![1, 2, 3],
        }
    }
    #[test]
    fn builds_documented_text_and_private_image_payloads() {
        let text = payload(
            "viduq3-pro",
            "scene",
            "text-to-video",
            &VideoOptions {
                duration_seconds: Some(5),
                aspect_ratio: Some("16:9".into()),
                resolution: Some("720p".into()),
                ..VideoOptions::default()
            },
            &[],
        )
        .unwrap();
        assert_eq!(
            text.get("model").and_then(Value::as_str),
            Some("viduq3-pro")
        );
        let image = payload(
            "viduq3-pro",
            "scene",
            "image-to-video",
            &VideoOptions::default(),
            &[image()],
        )
        .unwrap();
        assert!(image
            .pointer("/images/0")
            .and_then(Value::as_str)
            .unwrap()
            .starts_with("data:image/png;base64,"));
    }
    #[test]
    fn limits_hosts_and_result_urls() {
        assert!(create_endpoint("https://api.vidu.com", "text-to-video").is_ok());
        assert!(query_endpoint("https://example.com", "task_1").is_err());
        assert!(validate_video_url("https://cdn.example.com/video.mp4").is_ok());
        assert!(validate_video_url("http://cdn.example.com/video.mp4").is_err());
    }
}
