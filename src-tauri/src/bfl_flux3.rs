//! Official Black Forest Labs FLUX 3 Video adapter.
//!
//! FLUX 3 uses BFL's asynchronous `flux-3-video` endpoint.  A submission
//! returns both an opaque task ID and regional polling URL; both are frozen so
//! a recovered task only polls and never creates a second paid render.

use crate::{
    async_video::{ImageInput, PollResult, VideoOptions},
    provider_store::ProviderConnection,
};
use base64::{engine::general_purpose::STANDARD, Engine as _};
use reqwest::{blocking::Response, StatusCode, Url};
use serde_json::{json, Value};
use std::time::Duration;

pub const PROTOCOL: &str = "bfl-flux3-video";
const MODEL: &str = "flux-3-video";

pub struct Submission {
    pub id: String,
    pub polling_url: String,
}

pub fn submit(
    connection: &ProviderConnection,
    key: &str,
    model: &str,
    prompt: &str,
    mode: &str,
    options: &VideoOptions,
    images: &[ImageInput],
) -> Result<Submission, String> {
    validate_request(model, prompt, mode, options, images)?;
    let value = read_response(
        client(connection)?
            .post(submit_endpoint(&connection.base_url)?)
            .header("x-key", key)
            .json(&payload(prompt, mode, options, images))
            .send()
            .map_err(network_error)?,
    )?;
    let id = value
        .get("id")
        .and_then(Value::as_str)
        .ok_or("BFL FLUX 3 未返回任务 ID；请在服务商控制台核对，避免重复提交。")?;
    let polling_url = value
        .get("polling_url")
        .and_then(Value::as_str)
        .ok_or("BFL FLUX 3 未返回轮询地址；不能安全重构地址或重复提交。")?;
    validate_remote_id(id)?;
    validate_poll_url(polling_url)?;
    Ok(Submission {
        id: id.into(),
        polling_url: polling_url.into(),
    })
}

pub fn poll(
    connection: &ProviderConnection,
    key: &str,
    id: &str,
    polling_url: &str,
) -> Result<PollResult, String> {
    validate_remote_id(id)?;
    let response = client(connection)?
        .get(validate_poll_url(polling_url)?)
        .header("x-key", key)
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
        .is_some_and(|actual| actual != id)
    {
        return Err("BFL FLUX 3 轮询结果的任务 ID 与冻结任务不匹配。".into());
    }
    match value.get("status").and_then(Value::as_str) {
        Some("Pending" | "Reasoning" | "Generating") => Ok(PollResult::Pending(6_000)),
        Some("Ready") => {
            let samples = value
                .pointer("/result/samples")
                .and_then(Value::as_array)
                .ok_or("BFL FLUX 3 已完成任务但未返回视频 samples。")?;
            // Canvas video tasks have one output slot. Refuse rather than
            // silently discarding an unexpected additional paid artifact.
            let [sample] = samples.as_slice() else {
                return Err(
                    "BFL FLUX 3 返回了非单个视频结果；已保留任务 ID 与轮询地址，不能静默丢弃产物。"
                        .into(),
                );
            };
            let url = sample.as_str().ok_or("BFL FLUX 3 返回的视频地址无效。")?;
            Ok(PollResult::Completed(url.into()))
        }
        Some(
            "Error" | "Request Moderated" | "Content Moderated" | "Task not found"
            | "No Card Generated",
        ) => Ok(PollResult::Failed),
        _ => Err("BFL FLUX 3 返回未知任务状态，已保留任务 ID 与轮询地址。".into()),
    }
}

pub fn payload(prompt: &str, mode: &str, options: &VideoOptions, images: &[ImageInput]) -> Value {
    let mut body = serde_json::Map::from_iter([
        (
            "mode".into(),
            json!(if mode == "text-to-video" {
                "t2v"
            } else {
                "i2v"
            }),
        ),
        ("prompt".into(), json!(prompt)),
    ]);
    if let Some(value) = &options.aspect_ratio {
        body.insert("aspect_ratio".into(), json!(value));
    }
    if let Some(value) = options.duration_seconds {
        body.insert("duration".into(), json!(value));
    }
    if let Some(value) = &options.resolution {
        body.insert("resolution".into(), json!(value));
    }
    if let Some(value) = options.generate_audio {
        body.insert("generate_audio".into(), json!(value));
    }
    if mode == "image-to-video" {
        body.insert(
            "keyframes".into(),
            json!([STANDARD.encode(&images[0].bytes)]),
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
        return Err("该 BFL FLUX 3 模型不在当前官方适配器支持列表中。".into());
    }
    if prompt.trim().is_empty() || prompt.chars().count() > 10_000 {
        return Err("BFL FLUX 3 提示词不能为空或超过 10,000 个字符。".into());
    }
    if !matches!(mode, "text-to-video" | "image-to-video") {
        return Err("BFL FLUX 3 生成模式无效。".into());
    }
    if (mode == "text-to-video" && !images.is_empty())
        || (mode == "image-to-video" && images.len() != 1)
    {
        return Err("BFL FLUX 3 图生视频必须且只能有一张输入图；文生视频不能附图。".into());
    }
    if options.camera_motion.is_some() {
        return Err("BFL FLUX 3 公开 API 不接受 cameraMotion。".into());
    }
    if let Some(value) = &options.aspect_ratio {
        if !matches!(
            value.as_str(),
            "21:9" | "2:1" | "16:9" | "4:3" | "1:1" | "3:4" | "9:16" | "9:21" | "auto"
        ) {
            return Err("BFL FLUX 3 的比例参数无效。".into());
        }
    }
    if let Some(value) = options.duration_seconds {
        if !(5..=20).contains(&value) {
            return Err("BFL FLUX 3 时长只能是 5 至 20 秒。".into());
        }
    }
    if let Some(value) = &options.resolution {
        if !matches!(value.as_str(), "hd" | "fhd" | "qhd" | "uhd") {
            return Err("BFL FLUX 3 分辨率仅支持 hd、fhd、qhd 或 uhd。".into());
        }
    }
    for image in images {
        if !matches!(
            image.media_type.as_str(),
            "image/jpeg" | "image/png" | "image/webp"
        ) || image.bytes.is_empty()
        {
            return Err("BFL FLUX 3 输入图必须为有效 JPEG、PNG 或 WebP。".into());
        }
        let decoded =
            image::load_from_memory(&image.bytes).map_err(|_| "BFL FLUX 3 输入图无法解码。")?;
        if decoded.width() < 256 || decoded.height() < 256 {
            return Err("BFL FLUX 3 输入图至少为 256×256 像素。".into());
        }
    }
    Ok(())
}

pub fn validate_remote_id(id: &str) -> Result<(), String> {
    if id.is_empty()
        || id.len() > 200
        || !id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_'))
    {
        return Err("BFL FLUX 3 返回了无效任务 ID。".into());
    }
    Ok(())
}

pub fn validate_poll_url(raw: &str) -> Result<Url, String> {
    let url = Url::parse(raw).map_err(|_| "BFL FLUX 3 返回的轮询地址无效。")?;
    if raw.len() > 8_192
        || url.scheme() != "https"
        || !matches!(
            url.host_str(),
            Some("api.bfl.ai" | "api.eu.bfl.ai" | "api.us.bfl.ai")
        )
        || !matches!(url.path(), "/v1/get_result" | "/v1/get_result/")
        || !url.username().is_empty()
        || url.password().is_some()
        || url.fragment().is_some()
        || url.query_pairs().find(|(key, _)| key != "id").is_some()
        || !url
            .query_pairs()
            .any(|(key, value)| key == "id" && !value.is_empty())
    {
        return Err("BFL FLUX 3 返回的轮询地址不符合官方安全格式。".into());
    }
    Ok(url)
}

fn submit_endpoint(base: &str) -> Result<Url, String> {
    let mut url = checked_base(base)?;
    let mut segments = url
        .path_segments_mut()
        .map_err(|_| "BFL FLUX 3 Base URL 无效。")?;
    segments.pop_if_empty();
    segments.push("v1");
    segments.push(MODEL);
    drop(segments);
    Ok(url)
}

fn checked_base(base: &str) -> Result<Url, String> {
    let url = Url::parse(base).map_err(|_| "BFL FLUX 3 Base URL 无效。")?;
    if url.scheme() != "https"
        || !matches!(
            url.host_str(),
            Some("api.bfl.ai" | "api.eu.bfl.ai" | "api.us.bfl.ai")
        )
        || !matches!(url.path(), "" | "/")
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err("BFL FLUX 3 必须使用官方 HTTPS API 根地址。".into());
    }
    Ok(url)
}

fn client(connection: &ProviderConnection) -> Result<reqwest::blocking::Client, String> {
    if connection.protocol != PROTOCOL {
        return Err("该连接不是 BFL FLUX 3 视频协议。".into());
    }
    reqwest::blocking::Client::builder()
        .connect_timeout(Duration::from_millis(
            connection.timeout_ms.unwrap_or(15_000).min(30_000),
        ))
        .timeout(Duration::from_secs(180))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|_| "无法初始化 BFL FLUX 3 网络客户端。".into())
}

fn read_response(response: Response) -> Result<Value, String> {
    match response.status() {
        status if status.is_success() => {
            crate::provider_response::read_json(response, 2 * 1024 * 1024)
        }
        StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN => {
            Err("BFL FLUX 3 拒绝凭证或模型权限。".into())
        }
        StatusCode::TOO_MANY_REQUESTS => {
            Err("BFL FLUX 3 当前并发已满；本次未创建任务，请稍后重试。".into())
        }
        StatusCode::BAD_REQUEST | StatusCode::UNPROCESSABLE_ENTITY => {
            Err("BFL FLUX 3 拒绝了提示词、图片或生成参数。".into())
        }
        _ => Err("BFL FLUX 3 服务暂不可用。".into()),
    }
}

fn network_error(error: reqwest::Error) -> String {
    if error.is_timeout() {
        "BFL FLUX 3 请求超时；若已提交，请先在服务商控制台核对。".into()
    } else {
        "无法连接 BFL FLUX 3 服务。".into()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn payloads_follow_official_text_and_single_keyframe_shapes() {
        let image = ImageInput {
            media_type: "image/png".into(),
            bytes: vec![1, 2, 3],
        };
        let options = VideoOptions {
            aspect_ratio: Some("16:9".into()),
            duration_seconds: Some(5),
            resolution: Some("hd".into()),
            generate_audio: Some(true),
            ..VideoOptions::default()
        };
        let text = payload("scene", "text-to-video", &options, &[]);
        assert_eq!(text.get("mode").and_then(Value::as_str), Some("t2v"));
        let image = payload("scene", "image-to-video", &options, &[image]);
        assert_eq!(image.get("mode").and_then(Value::as_str), Some("i2v"));
        assert_eq!(
            image.pointer("/keyframes/0").and_then(Value::as_str),
            Some("AQID")
        );
    }
    #[test]
    fn only_official_bfl_paths_are_accepted() {
        assert!(submit_endpoint("https://api.bfl.ai").is_ok());
        assert!(submit_endpoint("https://example.test").is_err());
        assert!(validate_poll_url("https://api.bfl.ai/v1/get_result?id=task_1").is_ok());
        assert!(validate_poll_url("https://api.bfl.ai/v1/other?id=task_1").is_err());
    }
}
