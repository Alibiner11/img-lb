//! Official MiniMax legacy Hailuo video adapter.
//!
//! Hailuo uses the V1 contract, which is intentionally separate from the H3
//! V2 API: a completed task returns a `file_id`, then a second authenticated
//! request yields the signed HTTPS download URL.

use crate::{
    async_video::{ImageInput, PollResult, VideoOptions},
    provider_store::ProviderConnection,
};
use base64::{engine::general_purpose::STANDARD, Engine as _};
use reqwest::{blocking::Response, StatusCode, Url};
use serde_json::{json, Value};
use std::time::Duration;

pub const PROTOCOL: &str = "minimax-hailuo-video";
const HAILUO_23: &str = "MiniMax-Hailuo-2.3";
const HAILUO_23_FAST: &str = "MiniMax-Hailuo-2.3-Fast";
const MAX_IMAGE_BYTES: usize = 20 * 1024 * 1024;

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
    let value = successful_response(read_response(
        client(connection)?
            .post(create_endpoint(&connection.base_url)?)
            .bearer_auth(key)
            .json(&body)
            .send()
            .map_err(network_error)?,
    )?)?;
    let id = value
        .get("task_id")
        .and_then(Value::as_str)
        .ok_or("MiniMax Hailuo 未返回视频任务 ID；请在控制台核对，避免重复提交。")?;
    validate_numeric_id(id, "视频任务")?;
    Ok(id.into())
}

pub fn poll(
    connection: &ProviderConnection,
    key: &str,
    task_id: &str,
) -> Result<PollResult, String> {
    validate_numeric_id(task_id, "视频任务")?;
    let response = client(connection)?
        .get(query_endpoint(&connection.base_url, task_id)?)
        .bearer_auth(key)
        .send()
        .map_err(network_error)?;
    if matches!(
        response.status(),
        StatusCode::TOO_MANY_REQUESTS | StatusCode::SERVICE_UNAVAILABLE
    ) {
        return Ok(PollResult::Pending(10_000));
    }
    let value = successful_response(read_response(response)?)?;
    if value
        .get("task_id")
        .and_then(Value::as_str)
        .is_some_and(|returned| returned != task_id)
    {
        return Err("MiniMax Hailuo 轮询结果任务 ID 与冻结任务不匹配。".into());
    }
    match value.get("status").and_then(Value::as_str) {
        Some("Preparing" | "Queueing" | "Processing") => Ok(PollResult::Pending(10_000)),
        Some("Fail") => Ok(PollResult::Failed),
        Some("Success") => {
            let file_id = value
                .get("file_id")
                .and_then(Value::as_str)
                .ok_or("MiniMax Hailuo 视频任务成功但未返回文件 ID。")?;
            validate_numeric_id(file_id, "视频文件")?;
            let file = successful_response(read_response(
                client(connection)?
                    .get(file_endpoint(&connection.base_url, file_id)?)
                    .bearer_auth(key)
                    .send()
                    .map_err(network_error)?,
            )?)?;
            let returned_file_id = file
                .pointer("/file/file_id")
                .and_then(Value::as_str)
                .ok_or("MiniMax Hailuo 文件查询未返回文件 ID。")?;
            if returned_file_id != file_id {
                return Err("MiniMax Hailuo 文件查询结果与任务文件 ID 不匹配。".into());
            }
            let url = file
                .pointer("/file/download_url")
                .and_then(Value::as_str)
                .ok_or("MiniMax Hailuo 成功任务未返回视频下载地址。")?;
            validate_video_url(url)?;
            Ok(PollResult::Completed(url.into()))
        }
        _ => Err("MiniMax Hailuo 返回未知视频任务状态，已保留任务 ID。".into()),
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
        "duration": options.duration_seconds.unwrap(),
        "resolution": resolution(options.resolution.as_deref().unwrap())?,
    });
    if mode == "image-to-video" {
        let image = &images[0];
        if image.bytes.is_empty() {
            return Err("MiniMax Hailuo 图生视频输入图片不能为空。".into());
        }
        body["first_frame_image"] = json!(format!(
            "data:{};base64,{}",
            image.media_type,
            STANDARD.encode(&image.bytes)
        ));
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
    if !matches!(model, HAILUO_23 | HAILUO_23_FAST) {
        return Err("该 MiniMax Hailuo 模型不在当前官方适配器支持列表中。".into());
    }
    if !matches!(mode, "text-to-video" | "image-to-video") {
        return Err("MiniMax Hailuo 视频模式无效。".into());
    }
    if model == HAILUO_23_FAST && mode != "image-to-video" {
        return Err("MiniMax Hailuo 2.3 Fast 的官方文档仅列出图生视频能力。".into());
    }
    if prompt.trim().is_empty() || prompt.chars().count() > 2_000 {
        return Err("MiniMax Hailuo 提示词不能为空或超过 2,000 个字符。".into());
    }
    if options.aspect_ratio.is_some()
        || options.camera_motion.is_some()
        || options.generate_audio.is_some()
    {
        return Err(
            "MiniMax Hailuo V1 不接受 Canvas 的比例、镜头或音频参数；镜头控制请写入提示词。".into(),
        );
    }
    let duration = options
        .duration_seconds
        .ok_or("MiniMax Hailuo 需要明确选择 6 或 10 秒时长。")?;
    let resolution = options
        .resolution
        .as_deref()
        .ok_or("MiniMax Hailuo 需要明确选择 768p 或 1080p 分辨率。")?;
    if !matches!(resolution, "768p" | "1080p")
        || !matches!((duration, resolution), (6, "768p" | "1080p") | (10, "768p"))
    {
        return Err("MiniMax Hailuo 2.3 仅支持 6 秒 768p/1080p 或 10 秒 768p。".into());
    }
    match mode {
        "text-to-video" if images.is_empty() => Ok(()),
        "text-to-video" => Err("MiniMax Hailuo 文生视频不能携带画布图片。".into()),
        "image-to-video" if images.len() == 1 => validate_image(&images[0]),
        "image-to-video" => Err("MiniMax Hailuo 图生视频需要恰好一张画布图片。".into()),
        _ => unreachable!("mode is checked above"),
    }
}

fn validate_image(image: &ImageInput) -> Result<(), String> {
    if !matches!(
        image.media_type.as_str(),
        "image/jpeg" | "image/png" | "image/webp"
    ) {
        return Err("MiniMax Hailuo 图生视频仅接受 JPEG、PNG 或 WebP 图片。".into());
    }
    // Queue validation intentionally carries no pixels; the same validation
    // runs immediately before the remote request is created.
    if image.bytes.is_empty() {
        return Ok(());
    }
    if image.bytes.len() >= MAX_IMAGE_BYTES {
        return Err("MiniMax Hailuo 图生视频输入图片必须小于 20 MB。".into());
    }
    let decoded = image::load_from_memory(&image.bytes)
        .map_err(|_| "MiniMax Hailuo 图生视频输入不是可解码的图片。")?;
    let (width, height) = (decoded.width(), decoded.height());
    let short_edge = width.min(height);
    let ratio = width as f64 / height as f64;
    if short_edge <= 300 || !(0.4..=2.5).contains(&ratio) {
        return Err(
            "MiniMax Hailuo 图生视频图片短边须大于 300px，比例须在 2:5 至 5:2 之间。".into(),
        );
    }
    Ok(())
}

fn resolution(value: &str) -> Result<&'static str, String> {
    match value {
        "768p" => Ok("768P"),
        "1080p" => Ok("1080P"),
        _ => Err("MiniMax Hailuo 分辨率无效。".into()),
    }
}

fn validate_numeric_id(id: &str, label: &str) -> Result<(), String> {
    if id.is_empty() || id.len() > 32 || !id.bytes().all(|byte| byte.is_ascii_digit()) {
        return Err(format!("MiniMax Hailuo 返回了无效{label} ID。"));
    }
    Ok(())
}

fn create_endpoint(base: &str) -> Result<Url, String> {
    endpoint(base, &["v1", "video_generation"])
}

fn query_endpoint(base: &str, task_id: &str) -> Result<Url, String> {
    validate_numeric_id(task_id, "视频任务")?;
    endpoint_with_query(
        base,
        &["v1", "query", "video_generation"],
        "task_id",
        task_id,
    )
}

fn file_endpoint(base: &str, file_id: &str) -> Result<Url, String> {
    validate_numeric_id(file_id, "视频文件")?;
    endpoint_with_query(base, &["v1", "files", "retrieve"], "file_id", file_id)
}

fn endpoint(base: &str, parts: &[&str]) -> Result<Url, String> {
    endpoint_with_query(base, parts, "", "")
}

fn endpoint_with_query(base: &str, parts: &[&str], key: &str, value: &str) -> Result<Url, String> {
    let mut url = checked_base(base)?;
    {
        let mut segments = url
            .path_segments_mut()
            .map_err(|_| "MiniMax Hailuo 视频 Base URL 无效。")?;
        segments.pop_if_empty();
        for part in parts {
            segments.push(part);
        }
    }
    if !key.is_empty() {
        url.query_pairs_mut().append_pair(key, value);
    }
    Ok(url)
}

fn checked_base(base: &str) -> Result<Url, String> {
    let url = Url::parse(base).map_err(|_| "MiniMax Hailuo 视频 Base URL 无效。")?;
    if url.scheme() != "https"
        || url.host_str() != Some("api.minimax.io")
        || !matches!(url.path(), "" | "/")
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err("MiniMax Hailuo 必须使用官方 HTTPS API 地址。".into());
    }
    Ok(url)
}

fn validate_video_url(raw: &str) -> Result<(), String> {
    let url = Url::parse(raw).map_err(|_| "MiniMax Hailuo 返回的视频地址无效。")?;
    if raw.len() > 8_192
        || url.scheme() != "https"
        || url.host_str().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.fragment().is_some()
    {
        return Err("MiniMax Hailuo 返回的视频地址不安全。".into());
    }
    Ok(())
}

fn client(connection: &ProviderConnection) -> Result<reqwest::blocking::Client, String> {
    if connection.protocol != PROTOCOL {
        return Err("该连接不是 MiniMax Hailuo 视频协议。".into());
    }
    reqwest::blocking::Client::builder()
        .connect_timeout(Duration::from_millis(
            connection.timeout_ms.unwrap_or(15_000).min(30_000),
        ))
        .timeout(Duration::from_secs(180))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|_| "无法初始化 MiniMax Hailuo 视频网络客户端。".into())
}

fn read_response(response: Response) -> Result<Value, String> {
    match response.status() {
        status if status.is_success() => {
            crate::provider_response::read_json(response, 2 * 1024 * 1024)
        }
        StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN => {
            Err("MiniMax Hailuo 拒绝凭证或视频模型权限。".into())
        }
        StatusCode::PAYMENT_REQUIRED => {
            Err("MiniMax Hailuo 账户余额不足，未创建新视频任务。".into())
        }
        StatusCode::TOO_MANY_REQUESTS => {
            Err("MiniMax Hailuo 当前限流，请稍后继续查询原任务。".into())
        }
        StatusCode::BAD_REQUEST | StatusCode::UNPROCESSABLE_ENTITY => {
            Err("MiniMax Hailuo 拒绝视频提示词或参数。".into())
        }
        _ => Err("MiniMax Hailuo 视频服务暂不可用。".into()),
    }
}

fn successful_response(value: Value) -> Result<Value, String> {
    match value
        .pointer("/base_resp/status_code")
        .and_then(Value::as_i64)
    {
        Some(0) | None => Ok(value),
        Some(_) => Err(value
            .pointer("/base_resp/status_msg")
            .and_then(Value::as_str)
            .filter(|message| !message.trim().is_empty())
            .map(|message| format!("MiniMax Hailuo 请求被拒绝：{message}"))
            .unwrap_or_else(|| "MiniMax Hailuo 请求返回业务错误。".into())),
    }
}

fn network_error(error: reqwest::Error) -> String {
    if error.is_timeout() {
        "MiniMax Hailuo 视频请求超时；若已提交，请继续查询原任务。".into()
    } else {
        "无法连接 MiniMax Hailuo 视频服务。".into()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn options(duration: u16, resolution: &str) -> VideoOptions {
        VideoOptions {
            duration_seconds: Some(duration),
            resolution: Some(resolution.into()),
            ..VideoOptions::default()
        }
    }

    #[test]
    fn creates_documented_hailuo_text_request() {
        let body = payload(
            HAILUO_23,
            "scene",
            "text-to-video",
            &options(6, "1080p"),
            &[],
        )
        .unwrap();
        assert_eq!(body.get("model").and_then(Value::as_str), Some(HAILUO_23));
        assert_eq!(
            body.get("resolution").and_then(Value::as_str),
            Some("1080P")
        );
        assert!(body.get("first_frame_image").is_none());
        assert!(validate_request(
            HAILUO_23_FAST,
            "scene",
            "text-to-video",
            &options(6, "768p"),
            &[]
        )
        .is_err());
    }

    #[test]
    fn creates_private_data_url_for_documented_image_mode() {
        let image = ImageInput {
            media_type: "image/png".into(),
            bytes: Vec::new(),
        };
        assert!(validate_request(
            HAILUO_23_FAST,
            "scene",
            "image-to-video",
            &options(10, "768p"),
            &[image]
        )
        .is_ok());
        assert!(validate_request(
            HAILUO_23,
            "scene",
            "image-to-video",
            &options(10, "1080p"),
            &[ImageInput {
                media_type: "image/png".into(),
                bytes: Vec::new()
            }]
        )
        .is_err());
    }

    #[test]
    fn constrains_official_endpoints_and_downloads() {
        assert_eq!(
            query_endpoint("https://api.minimax.io", "123")
                .unwrap()
                .as_str(),
            "https://api.minimax.io/v1/query/video_generation?task_id=123"
        );
        assert_eq!(
            file_endpoint("https://api.minimax.io", "456")
                .unwrap()
                .as_str(),
            "https://api.minimax.io/v1/files/retrieve?file_id=456"
        );
        assert!(create_endpoint("https://example.com").is_err());
        assert!(validate_video_url("https://cdn.example.com/video.mp4").is_ok());
        assert!(validate_video_url("http://cdn.example.com/video.mp4").is_err());
    }
}
