//! Native adapters for the documented ToAPIs and Wuyin image task protocols.
//! Submissions are never retried automatically. Polling and downloads carry no
//! provider-controlled endpoints or response bodies into renderer diagnostics.

use crate::provider_store::ProviderConnection;
use reqwest::blocking::{Client, RequestBuilder, Response};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::net::{IpAddr, ToSocketAddrs};
use std::{
    io::{Cursor, Read},
    time::Duration,
};

pub const WUYIN: &str = "wuyin-async-images";
pub const TOAPIS: &str = "toapis-async-images";
pub const WUYIN_MODEL: &str = "gpt-image-2.5-flare";
pub const WUYIN_GPT_IMAGE_25: &str = "gpt-image-2.5";
pub const WUYIN_SUNBURST_MODEL: &str = "gpt-image-2.5-sunburst";
pub const TOAPIS_INPAINT_MODEL: &str = "gpt-image-2-official";
pub const MAX_UPLOAD_IMAGE_BYTES: usize = 10 * 1024 * 1024;
const MAX_IMAGE_BYTES: usize = 30 * 1024 * 1024;
// A provider response may be compressed far below its decoded size.  This is
// intentionally separate from the upload limit: it bounds the one decoded
// frame we inspect before persisting a generated result.
const MAX_GENERATED_IMAGE_PIXELS: u64 = 64 * 1024 * 1024;

#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ImageOptions {
    pub size: Option<String>,
    pub resolution: Option<String>,
    pub quality: Option<String>,
    pub background: Option<String>,
    pub mask_url: Option<String>,
    #[serde(default)]
    pub reference_urls: Vec<String>,
}

impl ImageOptions {
    pub fn is_empty(&self) -> bool {
        self == &Self::default()
    }
}

pub fn supports(protocol: &str) -> bool {
    matches!(protocol, WUYIN | TOAPIS)
}

pub fn validate_options(options: &ImageOptions) -> Result<(), String> {
    for value in [
        &options.size,
        &options.resolution,
        &options.quality,
        &options.background,
    ]
    .into_iter()
    .flatten()
    {
        if value.is_empty() || value.len() > 40 {
            return Err("图片参数格式无效。".into());
        }
    }
    if options.reference_urls.len() > 6 {
        return Err("最多允许 6 张参考图。".into());
    }
    for url in &options.reference_urls {
        public_url(url)?;
        if url.contains(',') {
            return Err("参考图地址中的逗号请使用 %2C 编码。".into());
        }
    }
    if let Some(mask_url) = &options.mask_url {
        public_url(mask_url)?;
    }
    Ok(())
}

#[derive(Clone, Copy)]
struct WuyinModelSpec {
    endpoint: &'static str,
    sizes: &'static [&'static str],
    qualities: &'static [&'static str],
    supports_background: bool,
    supports_mask: bool,
}

const WUYIN_1K_SIZES: &[&str] = &[
    "1024*1024",
    "1280*720",
    "720*1280",
    "1152*864",
    "864*1152",
    "1536*1024",
    "1024*1536",
    "1120*896",
    "896*1120",
    "1456*624",
    "624*1456",
    "688*2048",
    "2048*688",
    "1536*768",
    "768*1536",
];
const WUYIN_MULTI_RESOLUTION_SIZES: &[&str] = &[
    "1024*1024",
    "2048*2048",
    "2880*2880",
    "1280*720",
    "2048*1152",
    "3840*2160",
    "720*1280",
    "1152*2048",
    "2160*3840",
    "1152*864",
    "2304*1728",
    "3264*2448",
    "864*1152",
    "1728*2304",
    "2448*3264",
    "1536*1024",
    "2048*1360",
    "3504*2336",
    "1024*1536",
    "1360*2048",
    "2336*3504",
    "1120*896",
    "2240*1792",
    "3200*2560",
    "896*1120",
    "1792*2240",
    "2560*3200",
    "1456*624",
    "2912*1248",
    "3840*1648",
    "624*1456",
    "1248*2912",
    "1648*3840",
    "688*2048",
    "1280*3840",
    "2048*688",
    "3840*1280",
    "1536*768",
    "3072*1536",
    "3840*1920",
    "768*1536",
    "1536*3072",
    "1920*3840",
];

fn wuyin_model(model: &str) -> Result<WuyinModelSpec, String> {
    match model {
        WUYIN_GPT_IMAGE_25 => Ok(WuyinModelSpec {
            endpoint: "image_gpt_2.5",
            sizes: WUYIN_1K_SIZES,
            qualities: &[],
            supports_background: false,
            supports_mask: false,
        }),
        WUYIN_MODEL => Ok(WuyinModelSpec {
            endpoint: "image_gpt_2.5_flare",
            sizes: WUYIN_MULTI_RESOLUTION_SIZES,
            qualities: &["low", "medium", "high"],
            supports_background: true,
            supports_mask: true,
        }),
        WUYIN_SUNBURST_MODEL => Ok(WuyinModelSpec {
            endpoint: "image_gpt_2.5_sunburst",
            sizes: WUYIN_MULTI_RESOLUTION_SIZES,
            qualities: &["low", "medium", "high", "xhigh", "max"],
            supports_background: true,
            supports_mask: true,
        }),
        _ => Err(
            "无音科技仅适配 GPT-Image-2.5、GPT-Image-2.5-flare 与 GPT-Image-2.5-sunburst。".into(),
        ),
    }
}

pub fn validate_model(protocol: &str, model: &str) -> Result<(), String> {
    if protocol == WUYIN {
        wuyin_model(model)?;
    }
    Ok(())
}

pub fn validate_inpaint_model(model: &str) -> Result<(), String> {
    if model != TOAPIS_INPAINT_MODEL {
        return Err("ToAPIs 局部重绘当前仅适配 gpt-image-2-official 模型。".into());
    }
    Ok(())
}

pub fn validate_upload_image_bytes(bytes: &[u8]) -> Result<(), String> {
    if bytes.is_empty() || bytes.len() > MAX_UPLOAD_IMAGE_BYTES {
        return Err("ToAPIs 上传图片不能为空且不能超过 10 MB。".into());
    }
    Ok(())
}

pub fn payload(
    protocol: &str,
    model: &str,
    prompt: &str,
    options: &ImageOptions,
    references: &[String],
) -> Result<Value, String> {
    validate_model(protocol, model)?;
    validate_options(options)?;
    if references.len() > 6 {
        return Err("最多允许 6 张参考图。".into());
    }
    let mut body = json!({ "prompt": prompt });
    if protocol == WUYIN {
        let spec = wuyin_model(model)?;
        // The official API writes dimensions with `*`.  Accept the previous
        // UI's `x` spelling only as input compatibility, never on the wire.
        let size = options
            .size
            .as_deref()
            .unwrap_or("1024*1024")
            .replace('x', "*");
        if !spec.sizes.contains(&size.as_str()) || options.resolution.is_some() {
            return Err("无音科技请使用文档中的像素尺寸，不单独传 resolution。".into());
        }
        if options.quality.is_some() && spec.qualities.is_empty() {
            return Err("所选无音科技模型未声明 quality 参数。".into());
        }
        body["aspectRatio"] = json!(size);
        if !spec.qualities.is_empty() {
            let quality = options.quality.as_deref().unwrap_or("medium");
            if !spec.qualities.contains(&quality) {
                return Err("所选无音科技模型不支持该质量等级。".into());
            }
            body["quality"] = json!(quality);
        }
        if !references.is_empty() {
            body["urls"] = json!(references.join(","));
        }
        if let Some(mask_url) = &options.mask_url {
            if !spec.supports_mask {
                return Err("所选无音科技模型未声明 mask 参数。".into());
            }
            body["mask"] = json!(mask_url);
        }
        if let Some(background) = &options.background {
            if !spec.supports_background {
                return Err("所选无音科技模型未声明 background 参数。".into());
            }
            if !["auto", "transparent"].contains(&background.as_str()) {
                return Err("背景参数无效。".into());
            }
            body["background"] = json!(background);
        }
    } else if protocol == TOAPIS {
        body["model"] = json!(model);
        body["n"] = json!(1);
        body["response_format"] = json!("url");
        // Omit unspecified model-specific fields so provider defaults remain usable.
        if let Some(size) = &options.size {
            body["size"] = json!(size);
        }
        if let Some(resolution) = &options.resolution {
            body["resolution"] = json!(resolution);
        }
        if let Some(quality) = &options.quality {
            body["quality"] = json!(quality);
        }
        if !references.is_empty() {
            body["reference_images"] = json!(references);
        }
    } else {
        return Err("未安装该异步图片 Adapter。".into());
    }
    if protocol != WUYIN {
        if let Some(background) = &options.background {
            if !["auto", "transparent"].contains(&background.as_str()) {
                return Err("背景参数无效。".into());
            }
            if background == "transparent" {
                body["background"] = json!(background);
            }
        }
    }
    Ok(body)
}

/// ToAPIs' official image channel uses the same asynchronous generations
/// lifecycle for edits.  The source and transparent mask are uploaded first,
/// then referenced by durable URLs rather than embedded in the JSON body.
pub fn inpaint_payload(
    model: &str,
    prompt: &str,
    source_url: &str,
    mask_url: &str,
) -> Result<Value, String> {
    validate_inpaint_model(model)?;
    if prompt.trim().is_empty() {
        return Err("ToAPIs 局部重绘需要模型和提示词。".into());
    }
    public_url(source_url)?;
    public_url(mask_url)?;
    Ok(json!({
        "model": model,
        "prompt": prompt,
        "n": 1,
        "image_urls": [source_url],
        "mask_url": mask_url,
    }))
}

/// Accept root or documented API prefix; never duplicate /v1 or /api/async.
pub fn endpoint(base: &str, protocol: &str, suffix: &str) -> Result<reqwest::Url, String> {
    let mut url = reqwest::Url::parse(base).map_err(|_| "服务地址无效。")?;
    if !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err("服务地址不能包含凭证、查询参数或片段。".into());
    }
    let path = url.path().trim_end_matches('/');
    let prefix = if protocol == WUYIN {
        match path {
            "" => "/api/async".to_string(),
            "/api" => "/api/async".to_string(),
            _ if [
                "image_gpt_2.5",
                "image_gpt_2.5_flare",
                "image_gpt_2.5_sunburst",
            ]
            .iter()
            .any(|endpoint| path.ends_with(&format!("/{endpoint}"))) =>
            {
                path.rsplit_once('/')
                    .map(|(prefix, _)| prefix.to_string())
                    .ok_or("无音科技 Base URL 无效。")?
            }
            _ if path.ends_with("/api/async") => path.to_string(),
            _ => return Err("无音科技 Base URL 应为站点根地址或 /api/async 前缀。".into()),
        }
    } else {
        match path {
            "" => "/v1".to_string(),
            _ if path.ends_with("/v1") => path.to_string(),
            _ => return Err("ToAPIs Base URL 应为站点根地址或 /v1 前缀。".into()),
        }
    };
    url.set_path(&format!("{prefix}/{suffix}"));
    Ok(url)
}

fn client() -> Result<Client, String> {
    Client::builder()
        .connect_timeout(Duration::from_secs(15))
        .timeout(Duration::from_secs(120))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|_| "无法初始化图片服务客户端。".into())
}

fn authorize(request: RequestBuilder, protocol: &str, key: &str) -> RequestBuilder {
    if protocol == WUYIN {
        request
            .header(reqwest::header::AUTHORIZATION, key)
            .header(reqwest::header::CONTENT_TYPE, "application/json")
    } else {
        request.bearer_auth(key)
    }
}

fn send(request: RequestBuilder) -> Result<Response, String> {
    request
        .send()
        .map_err(|_| "图片服务连接中断或超时；提交操作不会自动重试，请检查服务商任务记录。".into())
}

fn read_response(response: Response) -> Result<Value, String> {
    match response.status().as_u16() {
        200..=299 => crate::provider_response::read_json(response, 2 * 1024 * 1024),
        401 | 403 => Err("图片服务拒绝凭证，请检查 API Key 与模型权限。".into()),
        429 => Err("图片服务限流，请稍后再试。".into()),
        400 | 422 => Err("图片服务拒绝参数，请对照所选模型文档检查尺寸、质量与参考图。".into()),
        _ => Err("图片服务暂不可用或接口地址不兼容。".into()),
    }
}

fn wuyin_success(value: &Value) -> Result<(), String> {
    match value.get("code").and_then(Value::as_i64) {
        Some(200) => Ok(()),
        Some(401 | 403) => Err("无音科技拒绝凭证，请检查 API Key 与接口权限。".into()),
        Some(429) => Err("无音科技暂时限流，请稍后查询。".into()),
        _ => Err("无音科技返回业务错误，请检查控制台中的余额、权限和任务记录。".into()),
    }
}

pub fn validate_remote_id(id: &str) -> Result<(), String> {
    if id.is_empty()
        || id.len() > 200
        || !id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_'))
    {
        return Err("图片服务返回了无效的任务 ID。".into());
    }
    Ok(())
}

pub fn submit(
    connection: &ProviderConnection,
    key: &str,
    model: &str,
    body: &Value,
) -> Result<String, String> {
    let suffix = if connection.protocol == WUYIN {
        wuyin_model(model)?.endpoint
    } else {
        "images/generations"
    };
    let url = endpoint(&connection.base_url, &connection.protocol, suffix)?;
    let value = read_response(send(
        authorize(client()?.post(url), &connection.protocol, key).json(body),
    )?)?;
    if connection.protocol == WUYIN {
        wuyin_success(&value)?;
    }
    let id = value
        .pointer(if connection.protocol == WUYIN {
            "/data/id"
        } else {
            "/id"
        })
        .and_then(Value::as_str)
        .ok_or("图片服务没有返回任务 ID；请检查控制台，避免重复生成。")?;
    validate_remote_id(id)?;
    Ok(id.to_string())
}

#[derive(Debug, PartialEq)]
pub enum PollResult {
    Pending(u64),
    Completed(String),
    Failed,
}

pub fn parse_poll(protocol: &str, value: &Value) -> Result<PollResult, String> {
    let completed = if protocol == WUYIN {
        wuyin_success(value)?;
        match value.pointer("/data/status").and_then(Value::as_i64) {
            Some(0 | 1) => false,
            Some(2) => true,
            Some(3) => return Ok(PollResult::Failed),
            _ => return Err("无音科技返回未知任务状态，已保留任务 ID。".into()),
        }
    } else {
        match value.get("status").and_then(Value::as_str) {
            Some("queued" | "in_progress") => false,
            Some("completed") => true,
            Some("failed" | "cancelled") => return Ok(PollResult::Failed),
            _ => return Err("ToAPIs 返回未知任务状态，已保留任务 ID。".into()),
        }
    };
    if !completed {
        return Ok(PollResult::Pending(6_000));
    }
    // Wuyin's public detail page omits its output schema. These explicit
    // result variants are defensive compatibility, not recursive URL scraping.
    let paths: &[&str] = if protocol == WUYIN {
        &[
            "/data/result/0/url",
            "/data/result/0",
            "/data/result/url",
            "/data/result",
            "/data/url",
            "/data/image_url",
        ]
    } else {
        &["/result/data/0/url", "/url"]
    };
    let url = paths
        .iter()
        .find_map(|path| value.pointer(path).and_then(Value::as_str))
        .ok_or(
            "图片任务已完成，但返回的图片字段未匹配；已保留任务 ID，请联系服务商确认结果格式。",
        )?;
    public_url(url)?;
    Ok(PollResult::Completed(url.to_string()))
}

pub fn poll(connection: &ProviderConnection, key: &str, id: &str) -> Result<PollResult, String> {
    validate_remote_id(id)?;
    let mut url = endpoint(
        &connection.base_url,
        &connection.protocol,
        if connection.protocol == WUYIN {
            "detail"
        } else {
            "images/generations"
        },
    )?;
    if connection.protocol == WUYIN {
        url.query_pairs_mut().append_pair("id", id);
    } else {
        url.path_segments_mut()
            .map_err(|_| "任务查询地址无效。")?
            .push(id);
    }
    let response = send(authorize(client()?.get(url), &connection.protocol, key))?;
    if matches!(response.status().as_u16(), 429 | 503) {
        // Return the server's delay to the persisted scheduler, never POST again.
        let delay = response
            .headers()
            .get(reqwest::header::RETRY_AFTER)
            .and_then(|v| v.to_str().ok())
            .and_then(|v| v.parse::<u64>().ok())
            .unwrap_or(30)
            .saturating_mul(1_000)
            .max(6_000);
        return Ok(PollResult::Pending(delay));
    }
    let value = read_response(response)?;
    parse_poll(&connection.protocol, &value)
}

pub fn upload_reference(
    connection: &ProviderConnection,
    key: &str,
    media_type: &str,
    bytes: Vec<u8>,
) -> Result<String, String> {
    if !matches!(connection.protocol.as_str(), TOAPIS | "toapis-async-video") {
        return Err("该图片服务未声明本地参考图上传协议。".into());
    }
    validate_upload_image_bytes(&bytes)?;
    let part = reqwest::blocking::multipart::Part::bytes(bytes)
        .file_name("reference")
        .mime_str(media_type)
        .map_err(|_| "参考图类型无效。")?;
    let form = reqwest::blocking::multipart::Form::new().part("file", part);
    let url = endpoint(&connection.base_url, TOAPIS, "uploads/images")?;
    let value = read_response(send(client()?.post(url).bearer_auth(key).multipart(form))?)?;
    if value.get("success").and_then(Value::as_bool) != Some(true) {
        return Err("ToAPIs 参考图上传失败，请检查格式及大小。".into());
    }
    let url = value
        .pointer("/data/url")
        .and_then(Value::as_str)
        .ok_or("上传服务未返回图片地址。")?;
    public_url(url)?;
    Ok(url.into())
}

fn public_url(raw: &str) -> Result<reqwest::Url, String> {
    let url = reqwest::Url::parse(raw).map_err(|_| "图片地址无效。")?;
    if raw.len() > 8_192
        || url.scheme() != "https"
        || url.host_str().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.fragment().is_some()
    {
        return Err("图片地址必须为无内嵌凭证的 HTTPS URL。".into());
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
        return Err("图片地址不能指向本机。".into());
    }
    Ok(url)
}

pub fn download(url: &str) -> Result<(String, Vec<u8>), String> {
    let mut url = public_url(url)?;
    // No default Authorization headers; credentials must never reach a CDN.
    let mut redirects = 0;
    let response = loop {
        let host = url.host_str().ok_or("图片下载地址无效。")?;
        let addresses: Vec<_> = (
            host.trim_matches(['[', ']']),
            url.port_or_known_default().unwrap_or(443),
        )
            .to_socket_addrs()
            .map_err(|_| "无法解析图片下载服务地址。")?
            .collect();
        if addresses.is_empty() || addresses.iter().any(|address| !is_public_ip(address.ip())) {
            return Err("图片下载地址不能指向本机或私有网络。".into());
        }
        // Pin the checked DNS result for this request to avoid a second lookup.
        let download_client = Client::builder()
            .connect_timeout(Duration::from_secs(15))
            .timeout(Duration::from_secs(120))
            .redirect(reqwest::redirect::Policy::none())
            .resolve_to_addrs(host, &addresses)
            .build()
            .map_err(|_| "无法初始化图片下载客户端。")?;
        let response = send(download_client.get(url.clone()))?;
        if response.status().is_redirection() {
            if redirects >= 3 {
                return Err("图片下载重定向次数过多。".into());
            }
            let location = response
                .headers()
                .get(reqwest::header::LOCATION)
                .and_then(|v| v.to_str().ok())
                .ok_or("图片下载重定向地址无效。")?;
            url = public_url(
                url.join(location)
                    .map_err(|_| "图片下载重定向地址无效。")?
                    .as_str(),
            )?;
            redirects += 1;
            continue;
        }
        break response;
    };
    if !response.status().is_success() {
        return Err("生成图片下载失败；可继续查询原任务重试下载。".into());
    }
    if response
        .content_length()
        .is_some_and(|size| size > MAX_IMAGE_BYTES as u64)
    {
        return Err("生成图片超过 30 MB 上限。".into());
    }
    let mut bytes = Vec::new();
    response
        .take(MAX_IMAGE_BYTES as u64 + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| "读取生成图片失败。")?;
    if bytes.len() > MAX_IMAGE_BYTES {
        return Err("生成图片超过 30 MB 上限。".into());
    }
    let media_type = validate_generated_image(&bytes)?;
    Ok((media_type.into(), bytes))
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

pub fn image_media_type(bytes: &[u8]) -> Result<&'static str, String> {
    if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        Ok("image/png")
    } else if bytes.starts_with(&[0xff, 0xd8, 0xff]) {
        Ok("image/jpeg")
    } else if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        Ok("image/gif")
    } else if bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP") {
        Ok("image/webp")
    } else {
        Err("下载内容不是受支持的图片，未保存为作品。".into())
    }
}

/// Validates bytes received from a provider before they are allowed to become
/// a completed task output. `image_media_type` is deliberately only a fast
/// signature check because it is also used by metadata validation; provider
/// output needs stronger, bounded validation so a truncated PNG with a valid
/// header is never written as a finished work.
pub fn validate_generated_image(bytes: &[u8]) -> Result<&'static str, String> {
    let media_type = image_media_type(bytes)?;
    let format = match media_type {
        "image/png" => image::ImageFormat::Png,
        "image/jpeg" => image::ImageFormat::Jpeg,
        "image/gif" => image::ImageFormat::Gif,
        "image/webp" => image::ImageFormat::WebP,
        _ => return Err("下载内容不是受支持的图片，未保存为作品。".into()),
    };
    let mut reader = image::ImageReader::with_format(Cursor::new(bytes), format);
    let mut limits = image::Limits::default();
    limits.max_image_width = Some(16_384);
    limits.max_image_height = Some(16_384);
    // Decoders may temporarily need the decoded frame, but provider bytes must
    // never reserve unbounded memory before becoming a private asset.
    limits.max_alloc = Some(256 * 1024 * 1024);
    reader.limits(limits);
    let decoded = reader
        .decode()
        .map_err(|_| "图片服务返回的图片无法完整解码。")?;
    let pixels = u64::from(decoded.width()).saturating_mul(u64::from(decoded.height()));
    if decoded.width() == 0 || decoded.height() == 0 || pixels > MAX_GENERATED_IMAGE_PIXELS {
        return Err("图片服务返回的图片尺寸无效或超过安全上限。".into());
    }
    Ok(media_type)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{io::Write, net::TcpListener, thread};

    fn valid_png() -> Vec<u8> {
        let mut bytes = Vec::new();
        let mut encoder = png::Encoder::new(&mut bytes, 1, 1);
        encoder.set_color(png::ColorType::Rgba);
        encoder.set_depth(png::BitDepth::Eight);
        encoder
            .write_header()
            .unwrap()
            .write_image_data(&[12, 34, 56, 255])
            .unwrap();
        bytes
    }

    fn connection(base: &str, protocol: &str) -> ProviderConnection {
        serde_json::from_value(json!({
            "id":"test-provider", "displayName":"test", "protocol":protocol,
            "baseUrl":base, "modelProfiles":[], "enabled":true
        }))
        .unwrap()
    }

    /// Scripted local provider; reads full JSON/multipart requests, closes each
    /// response, and captures request bytes without contacting a paid service.
    fn server(
        responses: Vec<(u16, &'static str, &'static str)>,
    ) -> (String, thread::JoinHandle<Vec<String>>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let worker = thread::spawn(move || {
            let mut requests = Vec::new();
            for (status, extra_headers, body) in responses {
                let (mut stream, _) = listener.accept().unwrap();
                stream
                    .set_read_timeout(Some(Duration::from_secs(5)))
                    .unwrap();
                let mut bytes = Vec::new();
                let mut buffer = [0u8; 4096];
                loop {
                    let count = stream.read(&mut buffer).unwrap();
                    assert!(count > 0);
                    bytes.extend_from_slice(&buffer[..count]);
                    if let Some(end) = bytes.windows(4).position(|window| window == b"\r\n\r\n") {
                        let headers = String::from_utf8_lossy(&bytes[..end]).to_ascii_lowercase();
                        let length = headers
                            .lines()
                            .find_map(|line| {
                                line.strip_prefix("content-length:")
                                    .and_then(|v| v.trim().parse::<usize>().ok())
                            })
                            .unwrap_or(0);
                        if bytes.len() >= end + 4 + length {
                            break;
                        }
                    }
                }
                requests.push(String::from_utf8_lossy(&bytes).into_owned());
                write!(stream, "HTTP/1.1 {status} Test\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n{extra_headers}\r\n{body}", body.len()).unwrap();
            }
            requests
        });
        (base, worker)
    }

    #[test]
    fn provider_payloads_use_distinct_parameter_contracts() {
        let refs = vec![
            "https://example.com/a.png".into(),
            "https://example.com/b.png".into(),
        ];
        let opts = ImageOptions {
            size: Some("1280x720".into()),
            quality: Some("high".into()),
            background: Some("transparent".into()),
            ..Default::default()
        };
        let wuyin = payload(WUYIN, WUYIN_MODEL, "test", &opts, &refs).unwrap();
        assert_eq!(
            wuyin,
            json!({"prompt":"test", "aspectRatio":"1280*720", "quality":"high", "background":"transparent", "urls":"https://example.com/a.png,https://example.com/b.png"})
        );
        assert!(payload(
            WUYIN,
            WUYIN_MODEL,
            "test",
            &ImageOptions {
                size: Some("16:9".into()),
                ..Default::default()
            },
            &[]
        )
        .is_err());
        assert!(payload(WUYIN, "unimplemented-model", "test", &opts, &[]).is_err());
        let standard = payload(
            WUYIN,
            WUYIN_GPT_IMAGE_25,
            "test",
            &ImageOptions {
                size: Some("1280x720".into()),
                ..Default::default()
            },
            &refs,
        )
        .unwrap();
        assert_eq!(standard["aspectRatio"], "1280*720");
        assert!(standard.get("quality").is_none());
        assert!(payload(
            WUYIN,
            WUYIN_GPT_IMAGE_25,
            "test",
            &ImageOptions {
                quality: Some("high".into()),
                ..Default::default()
            },
            &[],
        )
        .is_err());
        let sunburst = payload(
            WUYIN,
            WUYIN_SUNBURST_MODEL,
            "test",
            &ImageOptions {
                size: Some("2048*1152".into()),
                quality: Some("max".into()),
                mask_url: Some("https://example.com/mask.png".into()),
                ..Default::default()
            },
            &[],
        )
        .unwrap();
        assert_eq!(sunburst["quality"], "max");
        assert_eq!(sunburst["mask"], "https://example.com/mask.png");
        let toapis = payload(
            TOAPIS,
            "gpt-image-2",
            "test",
            &ImageOptions {
                size: Some("16:9".into()),
                resolution: Some("2k".into()),
                ..Default::default()
            },
            &refs,
        )
        .unwrap();
        assert_eq!(toapis["reference_images"], json!(refs));
        assert_eq!(toapis["size"], "16:9");
        assert_eq!(toapis["resolution"], "2k");
        assert_eq!(toapis["n"], 1);
        assert!(toapis.get("aspectRatio").is_none());
        assert!(toapis.get("quality").is_none());
    }

    #[test]
    fn toapis_upload_submit_and_poll_follow_documented_http_protocol() {
        let (base, worker) = server(vec![
            (
                200,
                "",
                r#"{"success":true,"data":{"url":"https://files.toapis.com/uploads/ref.png"}}"#,
            ),
            (200, "", r#"{"id":"task_img_123","status":"queued"}"#),
            (200, "", r#"{"id":"task_img_123","status":"in_progress"}"#),
            (
                200,
                "",
                r#"{"id":"task_img_123","status":"completed","result":{"type":"image","data":[{"url":"https://files.toapis.com/generated/result.png"}]}}"#,
            ),
        ]);
        let connection = connection(&base, TOAPIS);
        let url = upload_reference(
            &connection,
            "test-secret",
            "image/png",
            b"test-image".to_vec(),
        )
        .unwrap();
        let body = payload(
            TOAPIS,
            "gpt-image-2",
            "test prompt",
            &ImageOptions::default(),
            &[url],
        )
        .unwrap();
        let id = submit(&connection, "test-secret", "gpt-image-2", &body).unwrap();
        assert_eq!(
            poll(&connection, "test-secret", &id).unwrap(),
            PollResult::Pending(6000)
        );
        assert_eq!(
            poll(&connection, "test-secret", &id).unwrap(),
            PollResult::Completed("https://files.toapis.com/generated/result.png".into())
        );
        let requests = worker.join().unwrap();
        assert!(requests[0].starts_with("POST /v1/uploads/images "));
        assert!(requests[0].contains("name=\"file\""));
        assert!(requests[0].contains("test-image"));
        assert!(requests[1].starts_with("POST /v1/images/generations "));
        assert!(requests[1]
            .contains("\"reference_images\":[\"https://files.toapis.com/uploads/ref.png\"]"));
        for request in &requests {
            assert!(request
                .to_ascii_lowercase()
                .contains("authorization: bearer test-secret"));
        }
        for request in &requests[2..] {
            assert!(request.starts_with("GET /v1/images/generations/task_img_123 "));
        }
    }

    #[test]
    fn toapis_inpaint_uploads_source_and_mask_then_uses_async_generation() {
        let (base, worker) = server(vec![
            (
                200,
                "",
                r#"{"success":true,"data":{"url":"https://files.toapis.com/uploads/source.png"}}"#,
            ),
            (
                200,
                "",
                r#"{"success":true,"data":{"url":"https://files.toapis.com/uploads/mask.png"}}"#,
            ),
            (200, "", r#"{"id":"task_img_edit_123","status":"queued"}"#),
            (
                200,
                "",
                r#"{"id":"task_img_edit_123","status":"completed","result":{"data":[{"url":"https://files.toapis.com/generated/edit.png"}]}}"#,
            ),
        ]);
        let connection = connection(&base, TOAPIS);
        let source_url = upload_reference(
            &connection,
            "test-secret",
            "image/png",
            b"source-image".to_vec(),
        )
        .unwrap();
        let mask_url = upload_reference(
            &connection,
            "test-secret",
            "image/png",
            b"transparent-mask".to_vec(),
        )
        .unwrap();
        let body = inpaint_payload(
            "gpt-image-2-official",
            "only replace the selected sky",
            &source_url,
            &mask_url,
        )
        .unwrap();
        assert_eq!(body["image_urls"], json!([source_url]));
        assert_eq!(body["mask_url"], mask_url);
        assert!(body.get("reference_images").is_none());
        assert!(body.get("response_format").is_none());
        let id = submit(&connection, "test-secret", "gpt-image-2-official", &body).unwrap();
        assert_eq!(
            poll(&connection, "test-secret", &id).unwrap(),
            PollResult::Completed("https://files.toapis.com/generated/edit.png".into())
        );
        let requests = worker.join().unwrap();
        assert_eq!(requests.len(), 4);
        assert!(requests[0].starts_with("POST /v1/uploads/images "));
        assert!(requests[0].contains("source-image"));
        assert!(requests[1].starts_with("POST /v1/uploads/images "));
        assert!(requests[1].contains("transparent-mask"));
        assert!(requests[2].starts_with("POST /v1/images/generations "));
        assert!(requests[2]
            .contains("\"image_urls\":[\"https://files.toapis.com/uploads/source.png\"]"));
        assert!(requests[2].contains("\"mask_url\":\"https://files.toapis.com/uploads/mask.png\""));
        assert!(requests[3].starts_with("GET /v1/images/generations/task_img_edit_123 "));
    }

    #[test]
    fn toapis_inpaint_rejects_unadapted_models_and_invalid_upload_sizes() {
        assert!(inpaint_payload(
            "gpt-image-2",
            "replace the selected sky",
            "https://files.toapis.com/uploads/source.png",
            "https://files.toapis.com/uploads/mask.png",
        )
        .is_err());
        assert!(validate_upload_image_bytes(&[]).is_err());
        assert!(validate_upload_image_bytes(&vec![0; MAX_UPLOAD_IMAGE_BYTES + 1]).is_err());
        assert!(validate_upload_image_bytes(&vec![0; MAX_UPLOAD_IMAGE_BYTES]).is_ok());
    }

    #[test]
    fn wuyin_submit_and_query_use_raw_authorization_and_business_status() {
        let (base, worker) = server(vec![
            (200, "", r#"{"code":200,"data":{"id":"image_123"}}"#),
            (200, "", r#"{"code":200,"data":{"status":1}}"#),
            (
                200,
                "",
                r#"{"code":200,"data":{"status":2,"result":["https://example.com/result.png"]}}"#,
            ),
        ]);
        let connection = connection(&base, WUYIN);
        let id = submit(
            &connection,
            "test-secret",
            WUYIN_MODEL,
            &payload(WUYIN, WUYIN_MODEL, "test", &ImageOptions::default(), &[]).unwrap(),
        )
        .unwrap();
        assert_eq!(
            poll(&connection, "test-secret", &id).unwrap(),
            PollResult::Pending(6000)
        );
        assert!(matches!(
            poll(&connection, "test-secret", &id).unwrap(),
            PollResult::Completed(_)
        ));
        let requests = worker.join().unwrap();
        assert!(requests[0].starts_with("POST /api/async/image_gpt_2.5_flare "));
        assert!(requests[1].starts_with("GET /api/async/detail?id=image_123 "));
        for request in requests {
            assert!(request
                .to_ascii_lowercase()
                .contains("authorization: test-secret"));
            assert!(!request.contains("Bearer"));
            assert!(!request.lines().next().unwrap().contains("test-secret"));
        }
    }

    #[test]
    fn wuyin_submission_endpoint_tracks_the_frozen_model() {
        let (base, worker) = server(vec![(200, "", r#"{"code":200,"data":{"id":"image_456"}}"#)]);
        let connection = connection(&base, WUYIN);
        let body = payload(
            WUYIN,
            WUYIN_SUNBURST_MODEL,
            "test",
            &ImageOptions::default(),
            &[],
        )
        .unwrap();
        assert_eq!(
            submit(&connection, "test-secret", WUYIN_SUNBURST_MODEL, &body).unwrap(),
            "image_456"
        );
        let requests = worker.join().unwrap();
        assert!(requests[0].starts_with("POST /api/async/image_gpt_2.5_sunburst "));
        assert!(requests[0]
            .to_ascii_lowercase()
            .contains("content-type: application/json"));
    }

    #[test]
    fn throttled_queries_return_server_delay_without_resubmission() {
        let (base, worker) = server(vec![(429, "Retry-After: 90\r\n", "{}"), (503, "", "{}")]);
        let config = connection(&base, TOAPIS);
        assert_eq!(
            poll(&config, "test-secret", "task_123").unwrap(),
            PollResult::Pending(90_000)
        );
        assert_eq!(
            poll(&config, "test-secret", "task_123").unwrap(),
            PollResult::Pending(30_000)
        );
        assert!(worker
            .join()
            .unwrap()
            .iter()
            .all(|request| request.starts_with("GET ")));
    }

    #[test]
    fn business_failures_unknown_states_and_missing_outputs_never_look_completed() {
        assert_eq!(
            parse_poll(WUYIN, &json!({"code":200,"data":{"status":3}})).unwrap(),
            PollResult::Failed
        );
        assert_eq!(
            parse_poll(TOAPIS, &json!({"status":"failed"})).unwrap(),
            PollResult::Failed
        );
        for value in [
            json!({"code":401,"msg":"private response"}),
            json!({"code":200,"data":{"status":7}}),
            json!({"code":200,"data":{"status":2}}),
        ] {
            let error = parse_poll(WUYIN, &value).unwrap_err();
            assert!(!error.contains("private response"));
        }
        assert!(parse_poll(TOAPIS, &json!({"status":"completed","result":{"data":[]}})).is_err());
        assert!(parse_poll(TOAPIS, &json!({"url":"https://example.com/a.png"})).is_err());
    }

    #[test]
    fn failed_submissions_do_not_expose_response_bodies_or_retry() {
        for (status, body) in [
            (200, "<html>private response</html>"),
            (401, "private response"),
            (429, "private response"),
            (302, "private response"),
        ] {
            let (base, worker) = server(vec![(status, "", body)]);
            let error = submit(
                &connection(&base, TOAPIS),
                "test-secret",
                "gpt-image-2",
                &json!({}),
            )
            .unwrap_err();
            assert!(!error.contains("private response"));
            assert!(!error.contains("test-secret"));
            assert_eq!(worker.join().unwrap().len(), 1);
        }
    }

    #[test]
    fn public_asset_urls_cannot_resolve_to_private_network_addresses() {
        for value in [
            "127.0.0.1",
            "10.0.0.1",
            "192.168.1.1",
            "169.254.169.254",
            "0.0.0.0",
            "100.64.1.1",
            "::1",
            "::ffff:127.0.0.1",
            "fc00::1",
            "fe80::1",
        ] {
            assert!(!is_public_ip(value.parse().unwrap()));
        }
        assert!(is_public_ip("8.8.8.8".parse().unwrap()));
        assert!(public_url("https://127.0.0.1/secret").is_err());
        assert!(public_url("https://2130706433/secret").is_err());
    }

    #[test]
    fn endpoint_prefixes_task_ids_and_asset_content_are_validated() {
        for base in [
            "https://toapis.cn",
            "https://toapis.com/v1",
            "https://toapis.cn/v1/",
        ] {
            assert_eq!(
                endpoint(base, TOAPIS, "images/generations").unwrap().path(),
                "/v1/images/generations"
            );
        }
        for base in [
            "https://api.wuyinkeji.com",
            "https://api.wuyinkeji.com/api/async",
            "https://api.wuyinkeji.com/api/async/image_gpt_2.5_flare",
            "https://api.wuyinkeji.com/api/async/image_gpt_2.5",
            "https://api.wuyinkeji.com/api/async/image_gpt_2.5_sunburst",
        ] {
            assert_eq!(
                endpoint(base, WUYIN, "detail").unwrap().path(),
                "/api/async/detail"
            );
        }
        for id in ["../task", "a?key=secret", "", "a/b"] {
            assert!(validate_remote_id(id).is_err());
        }
        for url in [
            "file:///tmp/a.png",
            "http://example.com/a.png",
            "https://user:secret@example.com/a.png",
            "https://localhost/a.png",
        ] {
            assert!(public_url(url).is_err());
        }
        assert!(image_media_type(b"<html>login</html>").is_err());
        assert!(image_media_type(b"{\"error\":true}").is_err());
        assert_eq!(
            image_media_type(b"\x89PNG\r\n\x1a\nimage").unwrap(),
            "image/png"
        );
        assert_eq!(
            image_media_type(b"RIFF1234WEBPimage").unwrap(),
            "image/webp"
        );
        assert!(validate_generated_image(b"\x89PNG\r\n\x1a\n").is_err());
        assert_eq!(validate_generated_image(&valid_png()).unwrap(), "image/png");
    }
}
