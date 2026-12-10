//! Official Volcengine Ark adapter for Doubao Seedance video task API.
//!
//! The adapter deliberately offers text-to-video only. Ark image-to-video
//! accepts public URLs or Ark asset IDs; passing Canvas Lab's private project
//! bytes as a fake URL would violate both products' contracts.

use crate::{
    async_video::{PollResult, VideoOptions},
    provider_store::ProviderConnection,
};
use reqwest::{blocking::Response, StatusCode, Url};
use serde_json::{json, Value};
use std::time::Duration;

pub const PROTOCOL: &str = "volcengine-seedance-video";
const SUPPORTED_MODELS: &[&str] = &[
    "doubao-seedance-2-5-260628",
    "doubao-seedance-2-0-260128",
    "doubao-seedance-2-0-fast-260128",
    "doubao-seedance-2-0-mini-260615",
];

pub fn submit(
    connection: &ProviderConnection,
    key: &str,
    model: &str,
    prompt: &str,
    mode: &str,
    options: &VideoOptions,
) -> Result<String, String> {
    validate_request(model, prompt, mode, options)?;
    let mut body = json!({
        "model": model,
        "content": [{"type": "text", "text": prompt}],
    });
    if let Some(ratio) = &options.aspect_ratio {
        body["ratio"] = json!(ratio);
    }
    if let Some(resolution) = &options.resolution {
        body["resolution"] = json!(resolution);
    }
    if let Some(duration) = options.duration_seconds {
        body["duration"] = json!(duration);
    }
    if let Some(generate_audio) = options.generate_audio {
        body["generate_audio"] = json!(generate_audio);
    }
    let value = read_response(
        client(connection)?
            .post(tasks_endpoint(&connection.base_url, None)?)
            .bearer_auth(key)
            .json(&body)
            .send()
            .map_err(network_error)?,
    )?;
    let id = value
        .get("id")
        .and_then(Value::as_str)
        .ok_or("火山方舟未返回视频任务 ID；请在控制台核对，避免重复提交。")?;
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
        .get(tasks_endpoint(&connection.base_url, Some(task_id))?)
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
        .get("id")
        .and_then(Value::as_str)
        .is_some_and(|returned| returned != task_id)
    {
        return Err("火山方舟轮询结果任务 ID 与冻结任务不匹配。".into());
    }
    match value.get("status").and_then(Value::as_str) {
        Some("queued" | "running") => Ok(PollResult::Pending(10_000)),
        Some("succeeded") => {
            let url = value
                .pointer("/content/video_url")
                .and_then(Value::as_str)
                .ok_or("火山方舟视频任务成功但未返回 video_url。")?;
            validate_video_url(url)?;
            Ok(PollResult::Completed(url.into()))
        }
        Some("failed" | "expired") => Ok(PollResult::Failed),
        _ => Err("火山方舟返回未知视频任务状态，已保留任务 ID。".into()),
    }
}

pub fn validate_request(
    model: &str,
    prompt: &str,
    mode: &str,
    options: &VideoOptions,
) -> Result<(), String> {
    if !SUPPORTED_MODELS.contains(&model) {
        return Err("该 Doubao Seedance 模型不在当前官方适配器支持列表中。".into());
    }
    if mode != "text-to-video" {
        return Err("当前 Doubao Seedance 适配器仅支持文生视频。".into());
    }
    if prompt.trim().is_empty() || prompt.chars().count() > 10_000 {
        return Err("Doubao Seedance 提示词不能为空或超过 10,000 个字符。".into());
    }
    if options.camera_motion.is_some() {
        return Err("Doubao Seedance 官方 API 当前不接受 Canvas 的 cameraMotion 参数。".into());
    }
    if let Some(ratio) = &options.aspect_ratio {
        if !matches!(
            ratio.as_str(),
            "16:9" | "9:16" | "1:1" | "3:4" | "4:3" | "adaptive"
        ) {
            return Err("Doubao Seedance 视频比例无效。".into());
        }
    }
    if let Some(resolution) = &options.resolution {
        if !matches!(resolution.as_str(), "480p" | "720p" | "1080p")
            || (model.contains("fast") && resolution == "1080p")
            || (model.contains("mini") && resolution == "1080p")
        {
            return Err("该 Doubao Seedance 模型不支持所选分辨率。".into());
        }
    }
    if let Some(duration) = options.duration_seconds {
        let max = if model.contains("2-5") { 30 } else { 15 };
        if !(4..=max).contains(&duration) {
            return Err(format!("该 Doubao Seedance 模型时长必须在 4 至 {max} 秒。"));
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
        return Err("火山方舟返回了无效视频任务 ID。".into());
    }
    Ok(())
}

fn tasks_endpoint(base: &str, task_id: Option<&str>) -> Result<Url, String> {
    let mut url = checked_base(base)?;
    let mut segments = url
        .path_segments_mut()
        .map_err(|_| "火山方舟视频 Base URL 无效。")?;
    segments.pop_if_empty();
    segments.push("contents");
    segments.push("generations");
    segments.push("tasks");
    if let Some(task_id) = task_id {
        validate_task_id(task_id)?;
        segments.push(task_id);
    }
    drop(segments);
    Ok(url)
}

fn checked_base(base: &str) -> Result<Url, String> {
    let url = Url::parse(base).map_err(|_| "火山方舟视频 Base URL 无效。")?;
    if url.scheme() != "https"
        || url.host_str() != Some("ark.cn-beijing.volces.com")
        || !matches!(url.path(), "/api/v3" | "/api/v3/")
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err("Doubao Seedance 必须使用火山方舟官方 HTTPS API 地址。".into());
    }
    Ok(url)
}

fn validate_video_url(raw: &str) -> Result<(), String> {
    let url = Url::parse(raw).map_err(|_| "火山方舟返回的视频地址无效。")?;
    if raw.len() > 8_192
        || url.scheme() != "https"
        || url.host_str().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.fragment().is_some()
    {
        return Err("火山方舟返回的视频地址不安全。".into());
    }
    Ok(())
}

fn client(connection: &ProviderConnection) -> Result<reqwest::blocking::Client, String> {
    if connection.protocol != PROTOCOL {
        return Err("该连接不是 Doubao Seedance 协议。".into());
    }
    reqwest::blocking::Client::builder()
        .connect_timeout(Duration::from_millis(
            connection.timeout_ms.unwrap_or(15_000).min(30_000),
        ))
        .timeout(Duration::from_secs(180))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|_| "无法初始化火山方舟视频网络客户端。".into())
}

fn read_response(response: Response) -> Result<Value, String> {
    match response.status() {
        status if status.is_success() => {
            crate::provider_response::read_json(response, 2 * 1024 * 1024)
        }
        StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN => {
            Err("火山方舟拒绝凭证或视频模型权限。".into())
        }
        StatusCode::TOO_MANY_REQUESTS => Err("火山方舟当前限流，请稍后继续查询原任务。".into()),
        StatusCode::BAD_REQUEST | StatusCode::UNPROCESSABLE_ENTITY => {
            Err("火山方舟拒绝视频提示词或参数。".into())
        }
        _ => Err("火山方舟视频服务暂不可用。".into()),
    }
}

fn network_error(error: reqwest::Error) -> String {
    if error.is_timeout() {
        "火山方舟视频请求超时；若已提交，请继续查询原任务。".into()
    } else {
        "无法连接火山方舟视频服务。".into()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_current_models_and_per_model_duration_bounds() {
        let options = VideoOptions {
            duration_seconds: Some(30),
            resolution: Some("1080p".into()),
            ..VideoOptions::default()
        };
        assert!(validate_request(
            "doubao-seedance-2-5-260628",
            "scene",
            "text-to-video",
            &options
        )
        .is_ok());
        assert!(validate_request(
            "doubao-seedance-2-0-fast-260128",
            "scene",
            "text-to-video",
            &options
        )
        .is_err());
        assert!(
            validate_request("doubao-seedance-2-5", "scene", "text-to-video", &options).is_err()
        );
    }

    #[test]
    fn only_official_task_paths_and_https_results_are_accepted() {
        assert!(
            tasks_endpoint("https://ark.cn-beijing.volces.com/api/v3", Some("cgt_123")).is_ok()
        );
        assert!(tasks_endpoint("https://example.com/api/v3", None).is_err());
        assert!(validate_video_url("https://example.com/video.mp4").is_ok());
        assert!(validate_video_url("http://example.com/video.mp4").is_err());
    }
}
