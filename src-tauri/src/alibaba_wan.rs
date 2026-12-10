//! Official Alibaba Cloud Model Studio adapter for Wan video tasks.
//!
//! Wan video generation is asynchronous.  A submitted `task_id` remains the
//! sole authority for recovery and polling; this adapter never recreates a
//! task after the task ID has been persisted.

use crate::{
    async_video::{ImageInput, PollResult, VideoOptions},
    provider_store::ProviderConnection,
};
use base64::{engine::general_purpose::STANDARD, Engine as _};
use reqwest::{blocking::Response, StatusCode, Url};
use serde_json::{json, Map, Value};
use std::time::Duration;

pub const PROTOCOL: &str = "alibaba-wan-video";
const WAN_3: &str = "wan3.0-video";
const WAN_26_T2V: &str = "wan2.6-t2v";
const WAN_26_I2V: &str = "wan2.6-i2v-flash";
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
    let value = read_response(
        client(connection)?
            .post(video_endpoint(&connection.base_url, None)?)
            .bearer_auth(key)
            .header("X-DashScope-Async", "enable")
            .json(&body)
            .send()
            .map_err(network_error)?,
    )?;
    let id = value
        .pointer("/output/task_id")
        .and_then(Value::as_str)
        .ok_or("通义万相未返回视频任务 ID；请在控制台核对，避免重复提交。")?;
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
        .get(video_endpoint(&connection.base_url, Some(task_id))?)
        .bearer_auth(key)
        .send()
        .map_err(network_error)?;
    if matches!(
        response.status(),
        StatusCode::TOO_MANY_REQUESTS | StatusCode::SERVICE_UNAVAILABLE
    ) {
        return Ok(PollResult::Pending(15_000));
    }
    let value = read_response(response)?;
    if value
        .pointer("/output/task_id")
        .and_then(Value::as_str)
        .is_some_and(|returned| returned != task_id)
    {
        return Err("通义万相轮询结果任务 ID 与冻结任务不匹配。".into());
    }
    match value.pointer("/output/task_status").and_then(Value::as_str) {
        Some("PENDING" | "RUNNING") => Ok(PollResult::Pending(15_000)),
        Some("SUCCEEDED") => {
            let url = value
                .pointer("/output/video_url")
                .and_then(Value::as_str)
                .ok_or("通义万相视频任务成功但未返回 video_url。")?;
            validate_video_url(url)?;
            Ok(PollResult::Completed(url.into()))
        }
        Some("FAILED" | "CANCELED" | "UNKNOWN") => Ok(PollResult::Failed),
        _ => Err("通义万相返回未知视频任务状态，已保留任务 ID。".into()),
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
    let mut input = json!({ "prompt": prompt });
    if mode == "image-to-video" {
        let image = &images[0];
        let data_url = data_url(image)?;
        if model == WAN_3 {
            input["media"] = json!([{ "type": "first_frame", "url": data_url }]);
        } else {
            input["img_url"] = json!(data_url);
        }
    }
    let parameters = if model == WAN_3 {
        modern_parameters(options)?
    } else {
        legacy_parameters(model, options)?
    };
    Ok(json!({ "model": model, "input": input, "parameters": parameters }))
}

pub fn validate_request(
    model: &str,
    prompt: &str,
    mode: &str,
    options: &VideoOptions,
    images: &[ImageInput],
) -> Result<(), String> {
    if !matches!(model, WAN_3 | WAN_26_T2V | WAN_26_I2V) {
        return Err("该通义万相模型不在当前官方适配器支持列表中。".into());
    }
    if !matches!(mode, "text-to-video" | "image-to-video") {
        return Err("通义万相视频模式无效。".into());
    }
    let expects_image = model == WAN_26_I2V || (model == WAN_3 && mode == "image-to-video");
    if expects_image != (mode == "image-to-video") {
        return Err("所选通义万相模型与视频模式不匹配。".into());
    }
    if expects_image && images.len() != 1 {
        return Err("该通义万相图生视频模型需要恰好一张画布图片。".into());
    }
    if !expects_image && !images.is_empty() {
        return Err("该通义万相文生视频模型不接受画布图片。".into());
    }
    let max_prompt = if model == WAN_3 { 20_000 } else { 1_500 };
    if prompt.trim().is_empty() || prompt.chars().count() > max_prompt {
        return Err(format!(
            "通义万相提示词不能为空或超过 {max_prompt} 个字符。"
        ));
    }
    if options.camera_motion.is_some() {
        return Err("通义万相官方 API 当前不接受 Canvas 的 cameraMotion 参数。".into());
    }
    if let Some(resolution) = &options.resolution {
        let allowed = if model == WAN_3 {
            matches!(resolution.as_str(), "480p" | "720p" | "1080p")
        } else {
            matches!(resolution.as_str(), "720p" | "1080p")
        };
        if !allowed {
            return Err("该通义万相模型不支持所选分辨率。".into());
        }
    }
    if let Some(ratio) = &options.aspect_ratio {
        let allowed = if model == WAN_3 {
            matches!(
                ratio.as_str(),
                "adaptive" | "21:9" | "16:9" | "4:3" | "1:1" | "3:4" | "9:16"
            )
        } else {
            matches!(ratio.as_str(), "16:9" | "9:16" | "1:1" | "4:3" | "3:4")
        };
        if !allowed {
            return Err("该通义万相模型不支持所选视频比例。".into());
        }
    }
    if let Some(duration) = options.duration_seconds {
        let max = if model == WAN_3 { 30 } else { 15 };
        if !(2..=max).contains(&duration) {
            return Err(format!("该通义万相模型时长必须在 2 至 {max} 秒。"));
        }
    }
    if options.generate_audio.is_some() && model == WAN_26_T2V {
        return Err("通义万相 wan2.6-t2v 的当前官方契约未映射 Canvas 音频开关。".into());
    }
    if let Some(image) = images.first() {
        if image.bytes.len() > MAX_IMAGE_BYTES
            || !matches!(
                image.media_type.as_str(),
                "image/jpeg" | "image/png" | "image/webp"
            )
        {
            return Err("通义万相图生视频仅接受不超过 20 MB 的 JPEG、PNG 或 WebP 图片。".into());
        }
    }
    Ok(())
}

pub fn validate_task_id(id: &str) -> Result<(), String> {
    if id.is_empty()
        || id.len() > 200
        || !id
            .chars()
            .all(|char| char.is_ascii_alphanumeric() || matches!(char, '-' | '_'))
    {
        return Err("通义万相返回了无效视频任务 ID。".into());
    }
    Ok(())
}

fn modern_parameters(options: &VideoOptions) -> Result<Value, String> {
    let mut parameters = Map::new();
    if let Some(resolution) = &options.resolution {
        parameters.insert("resolution".into(), json!(resolution.to_uppercase()));
    }
    if let Some(ratio) = &options.aspect_ratio {
        parameters.insert("ratio".into(), json!(ratio));
    }
    if let Some(duration) = options.duration_seconds {
        parameters.insert("duration".into(), json!(duration));
    }
    if let Some(audio) = options.generate_audio {
        parameters.insert("audio".into(), json!(audio));
    }
    Ok(Value::Object(parameters))
}

fn legacy_parameters(model: &str, options: &VideoOptions) -> Result<Value, String> {
    let mut parameters = Map::new();
    if options.resolution.is_some() || options.aspect_ratio.is_some() {
        let resolution = options.resolution.as_deref().unwrap_or("1080p");
        let ratio = options.aspect_ratio.as_deref().unwrap_or("16:9");
        parameters.insert("size".into(), json!(legacy_size(resolution, ratio)?));
    }
    if let Some(duration) = options.duration_seconds {
        parameters.insert("duration".into(), json!(duration));
    }
    if let Some(audio) = options.generate_audio {
        if model != WAN_26_I2V {
            return Err("该通义万相模型未映射音频开关。".into());
        }
        parameters.insert("audio".into(), json!(audio));
    }
    Ok(Value::Object(parameters))
}

fn legacy_size(resolution: &str, ratio: &str) -> Result<&'static str, String> {
    match (resolution, ratio) {
        ("720p", "16:9") => Ok("1280*720"),
        ("720p", "9:16") => Ok("720*1280"),
        ("720p", "1:1") => Ok("960*960"),
        ("720p", "4:3") => Ok("1088*832"),
        ("720p", "3:4") => Ok("832*1088"),
        ("1080p", "16:9") => Ok("1920*1080"),
        ("1080p", "9:16") => Ok("1080*1920"),
        ("1080p", "1:1") => Ok("1440*1440"),
        ("1080p", "4:3") => Ok("1632*1248"),
        ("1080p", "3:4") => Ok("1248*1632"),
        _ => Err("通义万相分辨率与比例组合无效。".into()),
    }
}

fn data_url(image: &ImageInput) -> Result<String, String> {
    if image.bytes.len() > MAX_IMAGE_BYTES {
        return Err("通义万相图生视频输入图片超过 20 MB。".into());
    }
    Ok(format!(
        "data:{};base64,{}",
        image.media_type,
        STANDARD.encode(&image.bytes)
    ))
}

fn video_endpoint(base: &str, task_id: Option<&str>) -> Result<Url, String> {
    let mut url = checked_base(base)?;
    let mut segments = url
        .path_segments_mut()
        .map_err(|_| "通义万相视频 Base URL 无效。")?;
    segments.pop_if_empty();
    if let Some(task_id) = task_id {
        validate_task_id(task_id)?;
        segments.push("tasks");
        segments.push(task_id);
    } else {
        segments.push("services");
        segments.push("aigc");
        segments.push("video-generation");
        segments.push("video-synthesis");
    }
    drop(segments);
    Ok(url)
}

fn checked_base(base: &str) -> Result<Url, String> {
    let url = Url::parse(base).map_err(|_| "通义万相视频 Base URL 无效。")?;
    let host = url.host_str().unwrap_or_default();
    let official_host = matches!(
        host,
        "dashscope.aliyuncs.com" | "dashscope-intl.aliyuncs.com"
    ) || [
        ".cn-beijing.maas.aliyuncs.com",
        ".ap-southeast-1.maas.aliyuncs.com",
        ".ap-northeast-1.maas.aliyuncs.com",
        ".eu-central-1.maas.aliyuncs.com",
        ".us-east-1.maas.aliyuncs.com",
        ".cn-hongkong.maas.aliyuncs.com",
    ]
    .iter()
    .any(|suffix| host.ends_with(suffix) && host.len() > suffix.len());
    if url.scheme() != "https"
        || !official_host
        || !matches!(url.path(), "/api/v1" | "/api/v1/")
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err("通义万相必须使用阿里云百炼官方 HTTPS API 地址。".into());
    }
    Ok(url)
}

fn validate_video_url(raw: &str) -> Result<(), String> {
    let url = Url::parse(raw).map_err(|_| "通义万相返回的视频地址无效。")?;
    if raw.len() > 8_192
        || url.scheme() != "https"
        || url.host_str().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.fragment().is_some()
    {
        return Err("通义万相返回的视频地址不安全。".into());
    }
    Ok(())
}

fn client(connection: &ProviderConnection) -> Result<reqwest::blocking::Client, String> {
    if connection.protocol != PROTOCOL {
        return Err("该连接不是通义万相视频协议。".into());
    }
    reqwest::blocking::Client::builder()
        .connect_timeout(Duration::from_millis(
            connection.timeout_ms.unwrap_or(15_000).min(30_000),
        ))
        .timeout(Duration::from_secs(180))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|_| "无法初始化通义万相视频网络客户端。".into())
}

fn read_response(response: Response) -> Result<Value, String> {
    match response.status() {
        status if status.is_success() => {
            crate::provider_response::read_json(response, 2 * 1024 * 1024)
        }
        StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN => {
            Err("通义万相拒绝凭证或视频模型权限。".into())
        }
        StatusCode::TOO_MANY_REQUESTS => Err("通义万相当前限流，请稍后继续查询原任务。".into()),
        StatusCode::BAD_REQUEST | StatusCode::UNPROCESSABLE_ENTITY => {
            Err("通义万相拒绝视频提示词、素材或参数。".into())
        }
        _ => Err("通义万相视频服务暂不可用。".into()),
    }
}

fn network_error(error: reqwest::Error) -> String {
    if error.is_timeout() {
        "通义万相视频请求超时；若已提交，请继续查询原任务。".into()
    } else {
        "无法连接通义万相视频服务。".into()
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
    fn builds_official_wan3_and_wan26_payloads() {
        let wan3 = payload(
            WAN_3,
            "scene",
            "image-to-video",
            &VideoOptions {
                resolution: Some("480p".into()),
                aspect_ratio: Some("adaptive".into()),
                duration_seconds: Some(5),
                generate_audio: Some(false),
                ..VideoOptions::default()
            },
            &[image()],
        )
        .unwrap();
        assert_eq!(
            wan3.pointer("/input/media/0/type").and_then(Value::as_str),
            Some("first_frame")
        );
        assert_eq!(
            wan3.pointer("/parameters/resolution")
                .and_then(Value::as_str),
            Some("480P")
        );
        let wan26 = payload(
            WAN_26_T2V,
            "scene",
            "text-to-video",
            &VideoOptions {
                resolution: Some("720p".into()),
                aspect_ratio: Some("16:9".into()),
                ..VideoOptions::default()
            },
            &[],
        )
        .unwrap();
        assert_eq!(
            wan26.pointer("/parameters/size").and_then(Value::as_str),
            Some("1280*720")
        );
    }

    #[test]
    fn rejects_invalid_mode_or_unofficial_endpoint() {
        assert!(validate_request(
            WAN_26_I2V,
            "scene",
            "text-to-video",
            &VideoOptions::default(),
            &[]
        )
        .is_err());
        assert!(video_endpoint(
            "https://workspace.cn-beijing.maas.aliyuncs.com/api/v1",
            None
        )
        .is_ok());
        assert!(video_endpoint("https://example.com/api/v1", None).is_err());
        assert!(validate_video_url("https://example.com/video.mp4").is_ok());
        assert!(validate_video_url("http://example.com/video.mp4").is_err());
    }
}
