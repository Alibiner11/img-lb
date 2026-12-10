//! Explicit BYO asynchronous-video protocol.
//!
//! Canvas Lab deliberately does not emulate any third-party application's
//! private API.  A configured `async-video-task` connection speaks this small,
//! documented contract instead:
//!
//! - `POST {baseUrl}/videos/generations` accepts the frozen JSON payload and
//!   returns `{ "id": "..." }`.
//! - `GET {baseUrl}/videos/generations/{id}` returns `queued`, `in_progress`,
//!   `completed`, `failed`, or `cancelled`; completed responses expose an HTTPS
//!   URL at `output.url`, `video_url`, `result.url`, or `url`.
//!
//! Image inputs are included as base64 data URLs in the initial request so a
//! provider can implement image-to-video without making a renderer-visible
//! upload step.  The host validates every response before it becomes a local
//! project asset.

use crate::provider_store::ProviderConnection;
use base64::{engine::general_purpose::STANDARD, Engine as _};
use reqwest::{blocking::Response, StatusCode};
use serde_json::{json, Value};
use std::{
    io::Read,
    net::{IpAddr, ToSocketAddrs},
    time::Duration,
};

pub const PROTOCOL: &str = "async-video-task";
pub const MAX_VIDEO_BYTES: usize = 100 * 1024 * 1024;
const MAX_INPUT_IMAGE_BYTES: usize = 20 * 1024 * 1024;

#[derive(Clone, Debug, Default, serde::Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VideoOptions {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub aspect_ratio: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub resolution: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub duration_seconds: Option<u16>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub camera_motion: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub generate_audio: Option<bool>,
}

#[derive(Clone, Debug)]
pub struct ImageInput {
    pub media_type: String,
    pub bytes: Vec<u8>,
}

#[derive(Debug, PartialEq)]
pub enum PollResult {
    Pending(u64),
    Completed(String),
    Failed,
}

pub fn payload(
    model: &str,
    prompt: &str,
    mode: &str,
    options: &VideoOptions,
    images: &[ImageInput],
) -> Result<Value, String> {
    validate_request(model, prompt, mode, options)?;
    if mode == "text-to-video" && !images.is_empty() {
        return Err("文生视频不能携带图片输入。".into());
    }
    if mode == "image-to-video" && images.len() != 1 {
        return Err("图生视频必须且只能携带一张项目图片。".into());
    }
    let encoded_images = images
        .iter()
        .map(|image| {
            if !matches!(
                image.media_type.as_str(),
                "image/jpeg" | "image/png" | "image/webp" | "image/gif"
            ) || image.bytes.is_empty()
                || image.bytes.len() > MAX_INPUT_IMAGE_BYTES
            {
                return Err("图生视频输入必须是小于 20 MB 的有效项目图片。".to_string());
            }
            Ok(json!({
                "media_type": image.media_type,
                "data_url": format!("data:{};base64,{}", image.media_type, STANDARD.encode(&image.bytes)),
            }))
        })
        .collect::<Result<Vec<_>, _>>()?;
    Ok(json!({
        "model": model,
        "prompt": prompt,
        "mode": mode,
        "aspect_ratio": options.aspect_ratio,
        "resolution": options.resolution,
        "duration_seconds": options.duration_seconds,
        "camera_motion": options.camera_motion,
        "generate_audio": options.generate_audio,
        "images": encoded_images,
    }))
}

pub fn validate_request(
    model: &str,
    prompt: &str,
    mode: &str,
    options: &VideoOptions,
) -> Result<(), String> {
    if !matches!(mode, "text-to-video" | "image-to-video") {
        return Err("视频生成模式无效。".into());
    }
    if model.trim().is_empty() || model.chars().count() > 200 {
        return Err("视频模型 ID 无效。".into());
    }
    if prompt.trim().is_empty() || prompt.chars().count() > 10_000 {
        return Err("视频提示词不能为空或超过 10,000 个字符。".into());
    }
    if let Some(duration) = options.duration_seconds {
        if !(1..=120).contains(&duration) {
            return Err("视频时长必须在 1 至 120 秒之间。".into());
        }
    }
    for value in [
        &options.aspect_ratio,
        &options.resolution,
        &options.camera_motion,
    ]
    .into_iter()
    .flatten()
    {
        if value.trim().is_empty() || value.chars().count() > 120 {
            return Err("视频参数格式无效。".into());
        }
    }
    Ok(())
}

pub fn submit(connection: &ProviderConnection, key: &str, body: &Value) -> Result<String, String> {
    let response = client(connection)?
        .post(endpoint(&connection.base_url, None)?)
        .bearer_auth(key)
        .json(body)
        .send()
        .map_err(network_error)?;
    let value = read_response(response)?;
    let id = value
        .get("id")
        .or_else(|| value.pointer("/task/id"))
        .and_then(Value::as_str)
        .ok_or("视频服务没有返回任务 ID；请检查服务商控制台，避免重复提交。")?;
    validate_remote_id(id)?;
    Ok(id.to_string())
}

pub fn poll(connection: &ProviderConnection, key: &str, id: &str) -> Result<PollResult, String> {
    validate_remote_id(id)?;
    let response = client(connection)?
        .get(endpoint(&connection.base_url, Some(id))?)
        .bearer_auth(key)
        .send()
        .map_err(network_error)?;
    if matches!(
        response.status(),
        StatusCode::TOO_MANY_REQUESTS | StatusCode::SERVICE_UNAVAILABLE
    ) {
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
    match value.get("status").and_then(Value::as_str) {
        Some("queued" | "in_progress" | "running") => Ok(PollResult::Pending(6_000)),
        Some("failed" | "cancelled") => Ok(PollResult::Failed),
        Some("completed") => {
            let url = ["/output/url", "/video_url", "/result/url", "/url"]
                .iter()
                .find_map(|path| value.pointer(path).and_then(Value::as_str))
                .ok_or("视频任务已完成，但服务没有返回视频 URL。")?;
            public_url(url)?;
            Ok(PollResult::Completed(url.to_string()))
        }
        _ => Err("视频服务返回未知任务状态；任务 ID 已保留，可在服务商控制台核对。".into()),
    }
}

pub fn download(url: &str) -> Result<(String, Vec<u8>), String> {
    download_with_api_key(url, None)
}

/// Keeps the same SSRF and redirect pinning guarantees for providers whose
/// result URL requires the API key on every hop (for example Google Veo).
pub fn download_with_api_key(
    url: &str,
    api_key: Option<&str>,
) -> Result<(String, Vec<u8>), String> {
    let mut url = public_url(url)?;
    // A result URL is provider controlled. Resolve and pin every hop so it
    // cannot use DNS rebinding or redirects to access the local network.
    let mut redirects = 0;
    let response = loop {
        let host = url.host_str().ok_or("视频下载地址无效。")?;
        let addresses: Vec<_> = (
            host.trim_matches(['[', ']']),
            url.port_or_known_default().unwrap_or(443),
        )
            .to_socket_addrs()
            .map_err(|_| "无法解析视频下载服务地址。")?
            .collect();
        if addresses.is_empty() || addresses.iter().any(|address| !is_public_ip(address.ip())) {
            return Err("视频下载地址不能指向本机或私有网络。".into());
        }
        let client = reqwest::blocking::Client::builder()
            .connect_timeout(Duration::from_secs(15))
            .timeout(Duration::from_secs(180))
            .redirect(reqwest::redirect::Policy::none())
            .resolve_to_addrs(host, &addresses)
            .build()
            .map_err(|_| "无法初始化视频下载客户端。".to_string())?;
        let request = client.get(url.clone());
        let response = if let Some(api_key) = api_key {
            request.header("x-goog-api-key", api_key).send()
        } else {
            request.send()
        }
        .map_err(network_error)?;
        if response.status().is_redirection() {
            if redirects >= 3 {
                return Err("视频下载重定向次数过多。".into());
            }
            let location = response
                .headers()
                .get(reqwest::header::LOCATION)
                .and_then(|value| value.to_str().ok())
                .ok_or("视频下载重定向地址无效。")?;
            url = public_url(
                url.join(location)
                    .map_err(|_| "视频下载重定向地址无效。")?
                    .as_str(),
            )?;
            redirects += 1;
            continue;
        }
        break response;
    };
    if !response.status().is_success() {
        return Err("视频结果下载失败；请在服务商控制台检查任务输出。".into());
    }
    if response
        .content_length()
        .is_some_and(|length| length > MAX_VIDEO_BYTES as u64)
    {
        return Err("视频结果超过 100 MB 项目安全上限。".into());
    }
    let declared = response
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.split(';').next())
        .map(str::trim)
        .unwrap_or("")
        .to_string();
    let mut bytes = Vec::new();
    response
        .take(MAX_VIDEO_BYTES as u64 + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| "读取视频结果失败。")?;
    if bytes.len() > MAX_VIDEO_BYTES {
        return Err("视频结果超过 100 MB 项目安全上限。".into());
    }
    let media_type = validate_generated_video(&bytes)?;
    if !declared.is_empty() && declared != media_type {
        return Err("视频下载声明的类型与实际内容不一致。".into());
    }
    Ok((media_type.to_string(), bytes))
}

pub fn validate_generated_video(bytes: &[u8]) -> Result<&'static str, String> {
    if bytes.len() < 12 || bytes.len() > MAX_VIDEO_BYTES || &bytes[4..8] != b"ftyp" {
        return Err("服务商返回的不是有效 MP4/MOV 视频。".into());
    }
    match &bytes[8..12] {
        b"qt  " => Ok("video/quicktime"),
        _ => Ok("video/mp4"),
    }
}

fn endpoint(base_url: &str, task_id: Option<&str>) -> Result<reqwest::Url, String> {
    let mut url = reqwest::Url::parse(base_url).map_err(|_| "异步视频服务地址无效。")?;
    if !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err("异步视频服务地址不能包含凭证、查询参数或片段。".into());
    }
    let mut segments = url
        .path_segments_mut()
        .map_err(|_| "异步视频服务地址无法追加任务路径。")?;
    segments.pop_if_empty();
    segments.push("videos");
    segments.push("generations");
    if let Some(id) = task_id {
        segments.push(id);
    }
    drop(segments);
    Ok(url)
}

fn client(connection: &ProviderConnection) -> Result<reqwest::blocking::Client, String> {
    if connection.protocol != PROTOCOL {
        return Err("该连接不是异步视频任务协议。".into());
    }
    reqwest::blocking::Client::builder()
        .connect_timeout(Duration::from_millis(
            connection.timeout_ms.unwrap_or(15_000).min(30_000),
        ))
        .timeout(Duration::from_secs(180))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|_| "无法初始化视频网络客户端。".to_string())
}

fn read_response(response: Response) -> Result<Value, String> {
    match response.status() {
        status if status.is_success() => {
            crate::provider_response::read_json(response, 2 * 1024 * 1024)
        }
        StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN => {
            Err("视频服务拒绝凭证，请检查 API Key 与模型权限。".into())
        }
        StatusCode::TOO_MANY_REQUESTS => Err("视频服务限流，请稍后继续查询原任务。".into()),
        StatusCode::BAD_REQUEST | StatusCode::UNPROCESSABLE_ENTITY => {
            Err("视频服务拒绝参数，请检查模型支持的时长、比例、镜头或输入图片。".into())
        }
        _ => Err("视频服务暂不可用或未实现 Canvas Lab 异步视频协议。".into()),
    }
}

fn network_error(error: reqwest::Error) -> String {
    if error.is_timeout() {
        "视频请求超时；若已开始生成，请在服务商控制台确认后再重试。".into()
    } else {
        "无法连接视频服务。".into()
    }
}

fn public_url(raw: &str) -> Result<reqwest::Url, String> {
    let url = reqwest::Url::parse(raw).map_err(|_| "视频 URL 无效。")?;
    if raw.len() > 8_192
        || url.scheme() != "https"
        || url.host_str().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.fragment().is_some()
    {
        return Err("视频结果必须是无内嵌凭证的 HTTPS URL。".into());
    }
    if url.host_str().is_some_and(|host| {
        host == "localhost"
            || host.ends_with(".localhost")
            || host.ends_with(".local")
            || host
                .trim_matches(['[', ']'])
                .parse::<IpAddr>()
                .is_ok_and(|ip| !is_public_ip(ip))
    }) {
        return Err("视频结果不能指向本机。".into());
    }
    Ok(url)
}

fn is_public_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(ip) => {
            let [a, b, _, _] = ip.octets();
            !ip.is_private()
                && !ip.is_loopback()
                && !ip.is_link_local()
                && !ip.is_broadcast()
                && !ip.is_documentation()
                && a != 0
                && a < 224
                && !(a == 100 && (64..=127).contains(&b))
                && !(a == 198 && (18..=19).contains(&b))
                && !(a == 192 && b == 0)
        }
        IpAddr::V6(ip) => ip
            .to_ipv4_mapped()
            .map(|ip| is_public_ip(IpAddr::V4(ip)))
            .unwrap_or_else(|| {
                ip.segments()[0] & 0xe000 == 0x2000
                    && !(ip.segments()[0] == 0x2001 && ip.segments()[1] == 0xdb8)
            }),
    }
}

pub fn validate_remote_id(id: &str) -> Result<(), String> {
    if id.is_empty()
        || id.len() > 200
        || !id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_'))
    {
        return Err("视频服务返回了无效的任务 ID。".into());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn payload_enforces_video_mode_and_frozen_input_shape() {
        let options = VideoOptions {
            duration_seconds: Some(5),
            ..VideoOptions::default()
        };
        assert!(payload(
            "model",
            "a camera pushes in",
            "text-to-video",
            &options,
            &[]
        )
        .is_ok());
        assert!(payload("model", "animate", "image-to-video", &options, &[]).is_err());
        assert!(payload(
            "model",
            "animate",
            "text-to-video",
            &options,
            &[ImageInput {
                media_type: "image/png".into(),
                bytes: vec![1]
            }]
        )
        .is_err());
    }

    #[test]
    fn mp4_and_mov_are_checked_from_bytes_not_filename() {
        assert_eq!(
            validate_generated_video(b"\0\0\0\x18ftypisom....").unwrap(),
            "video/mp4"
        );
        assert_eq!(
            validate_generated_video(b"\0\0\0\x18ftypqt  ....").unwrap(),
            "video/quicktime"
        );
        assert!(validate_generated_video(b"not a video").is_err());
    }

    #[test]
    fn video_result_urls_cannot_target_local_networks() {
        for url in [
            "https://localhost/output.mp4",
            "https://127.0.0.1/output.mp4",
            "https://10.0.0.1/output.mp4",
            "https://[::1]/output.mp4",
        ] {
            assert!(public_url(url).is_err(), "{url}");
        }
        assert!(public_url("https://example.com/output.mp4").is_ok());
    }
}
