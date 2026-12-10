//! Official Wuyin / 速创 Wan 3.0 asynchronous video adapter.
//!
//! This is intentionally separate from the generic async-video contract:
//! Wuyin submits to a model-specific endpoint, uses a raw Authorization
//! header, and exposes task state through the shared `/api/async/detail` API.

use crate::{async_video::PollResult, provider_store::ProviderConnection};
use reqwest::blocking::{Client, RequestBuilder, Response};
use serde_json::{json, Value};
use std::time::Duration;

pub const PROTOCOL: &str = "wuyin-async-video";
pub const WAN_3_MODEL: &str = "wan-3.0";

pub fn payload(
    model: &str,
    prompt: &str,
    mode: &str,
    options: &crate::async_video::VideoOptions,
) -> Result<Value, String> {
    if model != WAN_3_MODEL {
        return Err("无音科技视频当前仅适配官方文档 77 的 Wan 3.0。".into());
    }
    if mode != "text-to-video" {
        return Err("无音科技 Wan 3.0 图生视频需要公开 HTTPS 图片 URL；当前画布私有图片上传协议尚未由官方文档提供。".into());
    }
    if prompt.trim().is_empty() || prompt.chars().count() > 10_000 {
        return Err("视频提示词不能为空或超过 10,000 个字符。".into());
    }
    if options.resolution.is_some() || options.camera_motion.is_some() {
        return Err("无音科技 Wan 3.0 未声明 resolution 或 cameraMotion 参数。".into());
    }
    if let Some(ratio) = &options.aspect_ratio {
        if !["16:9", "9:16"].contains(&ratio.as_str()) {
            return Err("无音科技 Wan 3.0 比例只能为 16:9 或 9:16。".into());
        }
    }
    if let Some(duration) = options.duration_seconds {
        if !(4..=30).contains(&duration) {
            return Err("无音科技 Wan 3.0 时长必须为 4 至 30 秒。".into());
        }
    }
    let mut body = json!({ "prompt": prompt });
    if let Some(ratio) = &options.aspect_ratio {
        body["ratio"] = json!(ratio);
    }
    if let Some(duration) = options.duration_seconds {
        body["duration"] = json!(duration.to_string());
    }
    if let Some(generate_audio) = options.generate_audio {
        body["generate_audio"] = json!(generate_audio);
    }
    Ok(body)
}

pub fn submit(connection: &ProviderConnection, key: &str, body: &Value) -> Result<String, String> {
    let value = read_response(send(
        authorize(
            client()?.post(endpoint(&connection.base_url, "video_wan_3.0")?),
            key,
        )
        .json(body),
    )?)?;
    success(&value)?;
    let id = value
        .pointer("/data/id")
        .and_then(Value::as_str)
        .ok_or("无音科技没有返回视频任务 ID；请检查控制台，避免重复生成。")?;
    validate_remote_id(id)?;
    Ok(id.to_string())
}

pub fn poll(connection: &ProviderConnection, key: &str, id: &str) -> Result<PollResult, String> {
    validate_remote_id(id)?;
    let mut url = endpoint(&connection.base_url, "detail")?;
    url.query_pairs_mut().append_pair("id", id);
    let response = send(authorize(client()?.get(url), key))?;
    if matches!(response.status().as_u16(), 429 | 503) {
        let delay = response
            .headers()
            .get(reqwest::header::RETRY_AFTER)
            .and_then(|value| value.to_str().ok())
            .and_then(|value| value.parse::<u64>().ok())
            .unwrap_or(30)
            .saturating_mul(1_000)
            .max(6_000);
        return Ok(PollResult::Pending(delay));
    }
    let value = read_response(response)?;
    success(&value)?;
    match value.pointer("/data/status").and_then(Value::as_i64) {
        Some(0 | 1) => Ok(PollResult::Pending(6_000)),
        Some(3) => Ok(PollResult::Failed),
        Some(2) => {
            let url = [
                "/data/result/0/url",
                "/data/result/0",
                "/data/result/url",
                "/data/result",
                "/data/video_url",
                "/data/url",
            ]
            .iter()
            .find_map(|path| value.pointer(path).and_then(Value::as_str))
            .ok_or("无音科技视频任务已完成，但未返回可下载的视频 URL。")?;
            validate_public_url(url)?;
            Ok(PollResult::Completed(url.to_string()))
        }
        _ => Err("无音科技返回未知视频任务状态，已保留任务 ID。".into()),
    }
}

fn endpoint(base: &str, suffix: &str) -> Result<reqwest::Url, String> {
    let mut url = reqwest::Url::parse(base).map_err(|_| "无音科技服务地址无效。")?;
    if !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err("无音科技服务地址不能包含凭证、查询参数或片段。".into());
    }
    let path = url.path().trim_end_matches('/');
    let prefix = match path {
        "" => "/api/async".to_string(),
        "/api" => "/api/async".to_string(),
        _ if path.ends_with("/api/async/video_wan_3.0") => {
            path.trim_end_matches("/video_wan_3.0").to_string()
        }
        _ if path.ends_with("/api/async") => path.to_string(),
        _ => return Err("无音科技 Base URL 应为站点根地址或 /api/async 前缀。".into()),
    };
    url.set_path(&format!("{prefix}/{suffix}"));
    Ok(url)
}

fn client() -> Result<Client, String> {
    Client::builder()
        .connect_timeout(Duration::from_secs(15))
        .timeout(Duration::from_secs(180))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|_| "无法初始化无音科技视频客户端。".into())
}

fn authorize(request: RequestBuilder, key: &str) -> RequestBuilder {
    request
        .header(reqwest::header::AUTHORIZATION, key)
        .header(reqwest::header::CONTENT_TYPE, "application/json")
}

fn send(request: RequestBuilder) -> Result<Response, String> {
    request
        .send()
        .map_err(|_| "无音科技视频连接中断或超时；提交不会自动重试，请检查服务商任务记录。".into())
}

fn read_response(response: Response) -> Result<Value, String> {
    match response.status().as_u16() {
        200..=299 => crate::provider_response::read_json(response, 2 * 1024 * 1024),
        401 | 403 => Err("无音科技拒绝凭证，请检查 API Key 与模型权限。".into()),
        429 => Err("无音科技暂时限流，请稍后查询原任务。".into()),
        400 | 422 => Err("无音科技拒绝视频参数，请检查比例、时长与提示词。".into()),
        _ => Err("无音科技视频服务暂不可用或接口地址不兼容。".into()),
    }
}

fn success(value: &Value) -> Result<(), String> {
    match value.get("code").and_then(Value::as_i64) {
        Some(200) => Ok(()),
        Some(401 | 403) => Err("无音科技拒绝凭证，请检查 API Key 与接口权限。".into()),
        Some(429) => Err("无音科技暂时限流，请稍后查询原任务。".into()),
        _ => Err("无音科技返回业务错误，请检查控制台余额、权限和任务记录。".into()),
    }
}

fn validate_remote_id(id: &str) -> Result<(), String> {
    if id.is_empty()
        || id.len() > 200
        || !id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_'))
    {
        return Err("无音科技返回了无效的视频任务 ID。".into());
    }
    Ok(())
}

fn validate_public_url(value: &str) -> Result<(), String> {
    let url = reqwest::Url::parse(value).map_err(|_| "无音科技视频 URL 无效。")?;
    if url.scheme() != "https"
        || url.host_str().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return Err("无音科技视频结果必须是无内嵌凭证的 HTTPS URL。".into());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn wan_payload_preserves_only_documented_controls() {
        let body = payload(
            WAN_3_MODEL,
            "雨夜街道",
            "text-to-video",
            &crate::async_video::VideoOptions {
                aspect_ratio: Some("9:16".into()),
                duration_seconds: Some(8),
                generate_audio: Some(true),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(
            body,
            json!({"prompt":"雨夜街道","ratio":"9:16","duration":"8","generate_audio":true})
        );
        assert!(payload(WAN_3_MODEL, "test", "image-to-video", &Default::default()).is_err());
        assert!(payload(
            WAN_3_MODEL,
            "test",
            "text-to-video",
            &crate::async_video::VideoOptions {
                duration_seconds: Some(3),
                ..Default::default()
            }
        )
        .is_err());
    }

    #[test]
    fn endpoint_accepts_root_prefix_or_model_path() {
        for base in [
            "https://api.wuyinkeji.com",
            "https://api.wuyinkeji.com/api/async",
            "https://api.wuyinkeji.com/api/async/video_wan_3.0",
        ] {
            assert_eq!(
                endpoint(base, "detail").unwrap().path(),
                "/api/async/detail"
            );
        }
    }
}
