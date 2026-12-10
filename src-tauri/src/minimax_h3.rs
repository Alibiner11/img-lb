//! Official MiniMax H3 V2 text-to-video adapter.
//!
//! The public contract also describes image/reference workflows, but this
//! adapter intentionally enables only text-to-video until the exact local
//! Base64 media object is verified from the official schema.

use crate::{
    async_video::{PollResult, VideoOptions},
    provider_store::ProviderConnection,
};
use reqwest::{blocking::Response, StatusCode, Url};
use serde_json::{json, Value};
use std::time::Duration;

pub const PROTOCOL: &str = "minimax-h3-video";
const H3: &str = "MiniMax-H3";
const H3_MAX: &str = "MiniMax-H3-Max";

pub fn submit(
    connection: &ProviderConnection,
    key: &str,
    model: &str,
    prompt: &str,
    mode: &str,
    options: &VideoOptions,
) -> Result<String, String> {
    let body = payload(model, prompt, mode, options)?;
    let value = read_response(
        client(connection)?
            .post(create_endpoint(&connection.base_url)?)
            .bearer_auth(key)
            .json(&body)
            .send()
            .map_err(network_error)?,
    )?;
    let id = value
        .get("task_id")
        .and_then(Value::as_str)
        .ok_or("MiniMax 未返回视频任务 ID；请在控制台核对，避免重复提交。")?;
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
        .bearer_auth(key)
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
        .pointer("/task/id")
        .and_then(Value::as_str)
        .is_some_and(|returned| returned != task_id)
    {
        return Err("MiniMax 轮询结果任务 ID 与冻结任务不匹配。".into());
    }
    match value.pointer("/task/status").and_then(Value::as_str) {
        Some("queued" | "running") => Ok(PollResult::Pending(10_000)),
        Some("succeeded") => {
            let url = value
                .pointer("/task/content/url")
                .and_then(Value::as_str)
                .ok_or("MiniMax 视频任务成功但未返回结果 URL。")?;
            validate_video_url(url)?;
            Ok(PollResult::Completed(url.into()))
        }
        Some("failed" | "cancelled") => Ok(PollResult::Failed),
        _ => Err("MiniMax 返回未知视频任务状态，已保留任务 ID。".into()),
    }
}

pub fn payload(
    model: &str,
    prompt: &str,
    mode: &str,
    options: &VideoOptions,
) -> Result<Value, String> {
    validate_request(model, prompt, mode, options)?;
    Ok(json!({
        "model": model,
        "content": [{ "type": "text", "text": prompt }],
        "resolution": resolution(options.resolution.as_deref().unwrap())?,
        "duration": options.duration_seconds.unwrap(),
        "ratio": options.aspect_ratio.as_deref().unwrap(),
    }))
}

pub fn validate_request(
    model: &str,
    prompt: &str,
    mode: &str,
    options: &VideoOptions,
) -> Result<(), String> {
    if !matches!(model, H3 | H3_MAX) {
        return Err("该 MiniMax 模型不在当前官方适配器支持列表中。".into());
    }
    if mode != "text-to-video" {
        return Err("当前 MiniMax H3 适配器仅支持文生视频。".into());
    }
    if prompt.trim().is_empty() || prompt.chars().count() > 20_000 {
        return Err("MiniMax H3 提示词不能为空或超过 20,000 个字符。".into());
    }
    if options.camera_motion.is_some() || options.generate_audio.is_some() {
        return Err("MiniMax H3 官方 V2 契约当前未映射 Canvas 的镜头或音频开关。".into());
    }
    let resolution = options
        .resolution
        .as_deref()
        .ok_or("MiniMax H3 需要明确选择 768p 或 2k 分辨率。")?;
    if !matches!(resolution, "480p" | "768p" | "2k")
        || (model == H3 && resolution == "480p")
        || (model == H3_MAX && resolution == "2k")
    {
        return Err("该 MiniMax H3 模型不支持所选分辨率。".into());
    }
    let duration = options
        .duration_seconds
        .ok_or("MiniMax H3 需要明确选择 4 至 15 秒的时长。")?;
    let min = if model == H3 { 4 } else { 5 };
    if !(min..=15).contains(&duration) {
        return Err(format!("该 MiniMax H3 模型时长必须在 {min} 至 15 秒。"));
    }
    let ratio = options
        .aspect_ratio
        .as_deref()
        .ok_or("MiniMax H3 文生视频需要明确选择输出比例。")?;
    if !matches!(ratio, "21:9" | "16:9" | "4:3" | "1:1" | "3:4" | "9:16") {
        return Err("MiniMax H3 文生视频比例无效，不能使用 adaptive。".into());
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
        return Err("MiniMax 返回了无效视频任务 ID。".into());
    }
    Ok(())
}

fn resolution(value: &str) -> Result<&'static str, String> {
    match value {
        "480p" => Ok("480P"),
        "768p" => Ok("768P"),
        "2k" => Ok("2K"),
        _ => Err("MiniMax H3 分辨率无效。".into()),
    }
}

fn create_endpoint(base: &str) -> Result<Url, String> {
    endpoint(base, &["v2", "video_generation"])
}

fn query_endpoint(base: &str, task_id: &str) -> Result<Url, String> {
    validate_task_id(task_id)?;
    endpoint(base, &["v2", "query", "video_generation", task_id])
}

fn endpoint(base: &str, extra: &[&str]) -> Result<Url, String> {
    let mut url = checked_base(base)?;
    let mut segments = url
        .path_segments_mut()
        .map_err(|_| "MiniMax 视频 Base URL 无效。")?;
    segments.pop_if_empty();
    for segment in extra {
        segments.push(segment);
    }
    drop(segments);
    Ok(url)
}

fn checked_base(base: &str) -> Result<Url, String> {
    let url = Url::parse(base).map_err(|_| "MiniMax 视频 Base URL 无效。")?;
    if url.scheme() != "https"
        || !matches!(url.host_str(), Some("api.minimax.io" | "api.minimaxi.com"))
        || !matches!(url.path(), "" | "/")
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err("MiniMax H3 必须使用官方 HTTPS API 地址。".into());
    }
    Ok(url)
}

fn validate_video_url(raw: &str) -> Result<(), String> {
    let url = Url::parse(raw).map_err(|_| "MiniMax 返回的视频地址无效。")?;
    if raw.len() > 8_192
        || url.scheme() != "https"
        || url.host_str().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.fragment().is_some()
    {
        return Err("MiniMax 返回的视频地址不安全。".into());
    }
    Ok(())
}

fn client(connection: &ProviderConnection) -> Result<reqwest::blocking::Client, String> {
    if connection.protocol != PROTOCOL {
        return Err("该连接不是 MiniMax H3 视频协议。".into());
    }
    reqwest::blocking::Client::builder()
        .connect_timeout(Duration::from_millis(
            connection.timeout_ms.unwrap_or(15_000).min(30_000),
        ))
        .timeout(Duration::from_secs(180))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|_| "无法初始化 MiniMax 视频网络客户端。".into())
}

fn read_response(response: Response) -> Result<Value, String> {
    match response.status() {
        status if status.is_success() => {
            crate::provider_response::read_json(response, 2 * 1024 * 1024)
        }
        StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN => {
            Err("MiniMax 拒绝凭证或视频模型权限。".into())
        }
        StatusCode::PAYMENT_REQUIRED => Err("MiniMax 账户余额不足，未创建新视频任务。".into()),
        StatusCode::TOO_MANY_REQUESTS => Err("MiniMax 当前限流，请稍后继续查询原任务。".into()),
        StatusCode::BAD_REQUEST | StatusCode::UNPROCESSABLE_ENTITY => {
            Err("MiniMax 拒绝视频提示词或参数。".into())
        }
        _ => Err("MiniMax 视频服务暂不可用。".into()),
    }
}

fn network_error(error: reqwest::Error) -> String {
    if error.is_timeout() {
        "MiniMax 视频请求超时；若已提交，请继续查询原任务。".into()
    } else {
        "无法连接 MiniMax 视频服务。".into()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn builds_only_documented_h3_text_payload() {
        let payload = payload(
            H3,
            "scene",
            "text-to-video",
            &VideoOptions {
                resolution: Some("2k".into()),
                duration_seconds: Some(5),
                aspect_ratio: Some("16:9".into()),
                ..VideoOptions::default()
            },
        )
        .unwrap();
        assert_eq!(
            payload.get("resolution").and_then(Value::as_str),
            Some("2K")
        );
        assert_eq!(
            payload.pointer("/content/0/type").and_then(Value::as_str),
            Some("text")
        );
        assert!(validate_request(H3, "scene", "image-to-video", &VideoOptions::default()).is_err());
    }

    #[test]
    fn accepts_only_official_hosts_and_safe_results() {
        assert!(create_endpoint("https://api.minimax.io").is_ok());
        assert!(query_endpoint("https://api.minimaxi.com", "1234").is_ok());
        assert!(create_endpoint("https://example.com").is_err());
        assert!(validate_video_url("https://cdn.example.com/video.mp4").is_ok());
        assert!(validate_video_url("http://cdn.example.com/video.mp4").is_err());
    }
}
