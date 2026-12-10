//! Official Black Forest Labs FLUX asynchronous image adapter.
//!
//! BFL returns an opaque polling URL and explicitly requires consumers to use
//! it rather than reconstruct a regional result endpoint. The URL is checked
//! and persisted with the remote id so recovery can poll without re-submitting.

use crate::{
    async_images::{ImageOptions, PollResult},
    provider_store::ProviderConnection,
};
use reqwest::{blocking::Response, StatusCode, Url};
use serde_json::{json, Value};
use std::time::Duration;

pub const PROTOCOL: &str = "bfl-flux-images";
const SUPPORTED_MODELS: &[&str] = &["flux-2-pro", "flux-kontext-pro", "flux-kontext-max"];

pub struct Submission {
    pub id: String,
    pub polling_url: String,
}

pub fn submit(
    connection: &ProviderConnection,
    key: &str,
    model: &str,
    prompt: &str,
    options: &ImageOptions,
) -> Result<Submission, String> {
    validate_request(model, prompt, options)?;
    let mut body = json!({"prompt": prompt});
    if let Some(size) = &options.size {
        let (width, height) = parse_size(size)?;
        body["width"] = json!(width);
        body["height"] = json!(height);
    }
    let value = read_response(
        client(connection)?
            .post(submit_url(&connection.base_url, model)?)
            .header("x-key", key)
            .json(&body)
            .send()
            .map_err(network_error)?,
    )?;
    let id = value
        .get("id")
        .and_then(Value::as_str)
        .ok_or("BFL 未返回任务 ID；请在服务商控制台核对，避免重复提交。")?;
    let polling_url = value
        .get("polling_url")
        .and_then(Value::as_str)
        .ok_or("BFL 未返回轮询地址；不能安全重构地址或重复提交。")?;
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
    let url = validate_poll_url(polling_url)?;
    let response = client(connection)?
        .get(url)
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
        .is_some_and(|returned| returned != id)
    {
        return Err("BFL 轮询结果的任务 ID 与冻结任务不匹配。".into());
    }
    match value.get("status").and_then(Value::as_str) {
        Some("Pending" | "Reasoning" | "Generating") => Ok(PollResult::Pending(6_000)),
        Some("Ready") => {
            let url = value
                .pointer("/result/sample")
                .and_then(Value::as_str)
                .ok_or("BFL 已完成任务但未返回图片地址。")?;
            // Reuse the exact public-URL and bounded-image download controls.
            // `download` validates it before requesting it.
            Ok(PollResult::Completed(url.into()))
        }
        Some("Error" | "Failed" | "Request Moderated" | "Content Moderated" | "Task not found") => {
            Ok(PollResult::Failed)
        }
        _ => Err("BFL 返回未知任务状态，已保留任务 ID 与轮询地址。".into()),
    }
}

pub fn validate_request(model: &str, prompt: &str, options: &ImageOptions) -> Result<(), String> {
    if !SUPPORTED_MODELS.contains(&model) {
        return Err("该 BFL FLUX 模型不在当前官方适配器支持列表中。".into());
    }
    if prompt.trim().is_empty() || prompt.chars().count() > 10_000 {
        return Err("BFL FLUX 提示词不能为空或超过 10,000 个字符。".into());
    }
    if options.resolution.is_some()
        || options.quality.is_some()
        || options.background.is_some()
        || !options.reference_urls.is_empty()
    {
        return Err(
            "当前 BFL FLUX 适配器仅接受可选像素 size；不接受质量、背景或参考图 URL。".into(),
        );
    }
    if let Some(size) = &options.size {
        parse_size(size)?;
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
        return Err("BFL 返回了无效任务 ID。".into());
    }
    Ok(())
}

pub fn validate_poll_url(raw: &str) -> Result<Url, String> {
    let url = Url::parse(raw).map_err(|_| "BFL 返回的轮询地址无效。")?;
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
        return Err("BFL 返回的轮询地址不符合官方安全格式。".into());
    }
    Ok(url)
}

fn submit_url(base: &str, model: &str) -> Result<Url, String> {
    let mut url = checked_base(base)?;
    let mut segments = url.path_segments_mut().map_err(|_| "BFL Base URL 无效。")?;
    segments.pop_if_empty();
    segments.push("v1");
    segments.push(model);
    drop(segments);
    Ok(url)
}

fn checked_base(base: &str) -> Result<Url, String> {
    let url = Url::parse(base).map_err(|_| "BFL Base URL 无效。")?;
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
        return Err("BFL 必须使用官方 HTTPS API 根地址。".into());
    }
    Ok(url)
}

fn parse_size(value: &str) -> Result<(u32, u32), String> {
    let (width, height) = value
        .split_once('x')
        .ok_or("BFL size 应为如 1024x1024 的像素尺寸。")?;
    let width = width.parse::<u32>().map_err(|_| "BFL size 宽度无效。")?;
    let height = height.parse::<u32>().map_err(|_| "BFL size 高度无效。")?;
    if width == 0
        || height == 0
        || width % 16 != 0
        || height % 16 != 0
        || u64::from(width) * u64::from(height) > 4_000_000
    {
        return Err("BFL size 必须为 16 的倍数且总像素不超过 4 MP。".into());
    }
    Ok((width, height))
}

fn client(connection: &ProviderConnection) -> Result<reqwest::blocking::Client, String> {
    if connection.protocol != PROTOCOL {
        return Err("该连接不是 BFL FLUX 协议。".into());
    }
    reqwest::blocking::Client::builder()
        .connect_timeout(Duration::from_millis(
            connection.timeout_ms.unwrap_or(15_000).min(30_000),
        ))
        .timeout(Duration::from_secs(180))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|_| "无法初始化 BFL 网络客户端。".into())
}
fn read_response(response: Response) -> Result<Value, String> {
    match response.status() {
        status if status.is_success() => {
            crate::provider_response::read_json(response, 2 * 1024 * 1024)
        }
        StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN => Err("BFL 拒绝凭证或模型权限。".into()),
        StatusCode::TOO_MANY_REQUESTS => Err("BFL 当前限流，请稍后继续查询原任务。".into()),
        StatusCode::BAD_REQUEST | StatusCode::UNPROCESSABLE_ENTITY => {
            Err("BFL 拒绝提示词或图片参数。".into())
        }
        _ => Err("BFL 服务暂不可用。".into()),
    }
}
fn network_error(error: reqwest::Error) -> String {
    if error.is_timeout() {
        "BFL 请求超时；若已提交，请继续查询原任务。".into()
    } else {
        "无法连接 BFL 服务。".into()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_supported_models_and_bounded_sizes_are_accepted() {
        let options = ImageOptions {
            size: Some("1024x1024".into()),
            ..ImageOptions::default()
        };
        assert!(validate_request("flux-2-pro", "sunset", &options).is_ok());
        assert!(validate_request(
            "flux-2-pro",
            "sunset",
            &ImageOptions {
                size: Some("1001x1001".into()),
                ..ImageOptions::default()
            }
        )
        .is_err());
        assert!(validate_request("flux-not-official", "sunset", &options).is_err());
    }
    #[test]
    fn opaque_polling_urls_are_limited_to_bfl_get_result() {
        assert!(validate_poll_url("https://api.bfl.ai/v1/get_result?id=task_1").is_ok());
        assert!(validate_poll_url("https://api.bfl.ai/v1/other?id=task_1").is_err());
        assert!(validate_poll_url("https://localhost/v1/get_result?id=task_1").is_err());
    }
}
