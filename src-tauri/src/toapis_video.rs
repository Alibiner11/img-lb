//! Adapter for ToAPIs' documented asynchronous video API.
//!
//! ToAPIs shares an endpoint with several video model families, but it does
//! not accept the generic adapter's data-URL image payload and it returns the
//! completed asset at `result.data[0].url`. Keeping this contract separate
//! avoids accidentally treating an arbitrary OpenAI-like service as ToAPIs.

use crate::{
    async_video::{self, ImageInput, PollResult, VideoOptions},
    provider_store::ProviderConnection,
};
use reqwest::{blocking::Response, StatusCode};
use serde_json::{json, Map, Value};
use std::time::Duration;

pub const PROTOCOL: &str = "toapis-async-video";
const SORA_VVIP: &str = "sora-2-vvip";
// ToAPIs' Veo 3.1 Official model IDs are case-sensitive and include the
// `-official` suffix. Keep this list separate because Veo uses `size` for
// aspect ratio and nests the audio switch in metadata, unlike the shared
// Seedance/Sora shape.
const VEO31_MODELS: &[&str] = &[
    "Veo3.1-fast-official",
    "Veo3.1-quality-official",
    "Veo3.1-lite-official",
];
const SEEDANCE2_MODELS: &[&str] = &["seedance-2", "seedance-2-fast", "seedance-2-mini"];

pub fn validate_connection(connection: &ProviderConnection) -> Result<(), String> {
    if connection.protocol != PROTOCOL {
        return Err("该连接不是 ToAPIs 视频协议。".into());
    }
    endpoint(&connection.base_url, None).map(|_| ())
}

pub fn validate_request(
    model: &str,
    prompt: &str,
    mode: &str,
    options: &VideoOptions,
    images: &[ImageInput],
) -> Result<(), String> {
    async_video::validate_request(model, prompt, mode, options)?;
    if mode == "text-to-video" && !images.is_empty() {
        return Err("文生视频不能携带图片输入。".into());
    }
    if mode == "image-to-video" && images.len() != 1 {
        return Err("ToAPIs 图生视频必须且只能携带一张项目图片。".into());
    }
    for image in images {
        if !matches!(
            image.media_type.as_str(),
            "image/jpeg" | "image/png" | "image/webp"
        ) || image.bytes.is_empty()
            || image.bytes.len() > crate::async_images::MAX_UPLOAD_IMAGE_BYTES
        {
            return Err("ToAPIs 图生视频输入必须是小于 10 MB 的 JPEG、PNG 或 WebP 图片。".into());
        }
    }

    // These values are explicit in the public Sora/Veo/Seedance docs. Other catalogued
    // ToAPIs model IDs retain the common model/prompt/duration/aspect_ratio
    // contract, but never receive unmapped UI fields.
    if model == SORA_VVIP {
        if options
            .duration_seconds
            .is_some_and(|duration| !matches!(duration, 4 | 8 | 12))
        {
            return Err("sora-2-vvip 仅支持 4、8 或 12 秒时长。".into());
        }
        validate_ratio(options, &["16:9", "9:16"])?;
        reject_unmapped_options(options, "sora-2-vvip")?;
    } else if VEO31_MODELS.contains(&model) {
        if options
            .duration_seconds
            .is_some_and(|duration| !matches!(duration, 4 | 6 | 8))
        {
            return Err("Veo3.1 Official 仅支持 4、6 或 8 秒时长。".into());
        }
        validate_ratio(options, &["16:9", "9:16"])?;
        if let Some(resolution) = &options.resolution {
            if !matches!(
                resolution.to_ascii_lowercase().as_str(),
                "720p" | "1080p" | "4k"
            ) {
                return Err("Veo3.1 分辨率仅支持 720p、1080p 或 4k。".into());
            }
        }
        if options.camera_motion.is_some() {
            return Err("ToAPIs Veo3.1 Official 文档未声明独立镜头运动字段；请在提示词中描述运镜并移除该选项。".into());
        }
    } else if SEEDANCE2_MODELS.contains(&model) {
        if options
            .duration_seconds
            .is_some_and(|duration| !(4..=15).contains(&duration))
        {
            return Err("Seedance 2 系列仅支持 4 至 15 秒时长；留空可使用模型默认时长。".into());
        }
        validate_ratio(
            options,
            &["21:9", "16:9", "4:3", "1:1", "3:4", "9:16", "adaptive"],
        )?;
        if let Some(resolution) = &options.resolution {
            let allowed = match model {
                "seedance-2" => &["480p", "720p", "1080p", "4k"][..],
                "seedance-2-fast" | "seedance-2-mini" => &["480p", "720p"][..],
                _ => unreachable!("checked against SEEDANCE2_MODELS"),
            };
            if !allowed.contains(&resolution.to_ascii_lowercase().as_str()) {
                return Err(format!("{model} 分辨率仅支持 {}。", allowed.join("、")));
            }
        }
        if options.camera_motion.is_some() {
            return Err(
                "Seedance 2 文档未声明独立镜头运动字段；请在提示词中描述运镜并移除该选项。".into(),
            );
        }
    } else if options.camera_motion.is_some() || options.generate_audio.is_some() {
        return Err("该 ToAPIs 视频模型未声明镜头运动或音频开关字段；请移除这些选项。".into());
    } else if options.resolution.is_some() {
        return Err(
            "该 ToAPIs 视频模型的分辨率字段未在通用契约中声明；请使用模型默认分辨率。".into(),
        );
    }
    Ok(())
}

pub fn submit(
    connection: &ProviderConnection,
    key: &str,
    model: &str,
    prompt: &str,
    mode: &str,
    options: &VideoOptions,
    images: &[ImageInput],
) -> Result<String, String> {
    validate_request(model, prompt, mode, options, images)?;
    let image_urls = images
        .iter()
        .map(|image| {
            crate::async_images::upload_reference(
                connection,
                key,
                &image.media_type,
                image.bytes.clone(),
            )
        })
        .collect::<Result<Vec<_>, _>>()?;

    let body = payload(model, prompt, options, &image_urls)?;
    let response = client(connection)?
        .post(endpoint(&connection.base_url, None)?)
        .bearer_auth(key)
        .json(&body)
        .send()
        .map_err(network_error)?;
    let value = read_response(response)?;
    let id = value
        .get("id")
        .or_else(|| value.pointer("/task/id"))
        .and_then(Value::as_str)
        .ok_or("ToAPIs 未返回视频任务 ID；请检查服务商控制台，避免重复提交。")?;
    async_video::validate_remote_id(id)?;
    Ok(id.into())
}

fn payload(
    model: &str,
    prompt: &str,
    options: &VideoOptions,
    image_urls: &[String],
) -> Result<Value, String> {
    let mut body = Map::new();
    body.insert("model".into(), json!(model));
    body.insert("prompt".into(), json!(prompt));
    if let Some(duration) = options.duration_seconds {
        body.insert("duration".into(), json!(duration));
    }
    if let Some(aspect_ratio) = &options.aspect_ratio {
        body.insert("aspect_ratio".into(), json!(aspect_ratio));
    }
    if SEEDANCE2_MODELS.contains(&model) && !image_urls.is_empty() {
        body.insert(
            "image_with_roles".into(),
            json!(image_urls
                .iter()
                .map(|url| json!({ "url": url, "role": "first_frame" }))
                .collect::<Vec<_>>()),
        );
    } else if !image_urls.is_empty() {
        body.insert("image_urls".into(), json!(image_urls));
    }
    if VEO31_MODELS.contains(&model) {
        if let Some(aspect_ratio) = &options.aspect_ratio {
            body.remove("aspect_ratio");
            body.insert("size".into(), json!(aspect_ratio));
        }
        if let Some(resolution) = &options.resolution {
            body.insert("resolution".into(), json!(resolution.to_ascii_lowercase()));
        }
        if let Some(generate_audio) = options.generate_audio {
            body.insert(
                "metadata".into(),
                json!({ "generateAudio": generate_audio }),
            );
        }
    }
    if SEEDANCE2_MODELS.contains(&model) {
        if let Some(resolution) = &options.resolution {
            body.insert("resolution".into(), json!(resolution.to_ascii_lowercase()));
        }
        if let Some(generate_audio) = options.generate_audio {
            body.insert("generate_audio".into(), json!(generate_audio));
        }
    }
    Ok(Value::Object(body))
}

pub fn poll(connection: &ProviderConnection, key: &str, id: &str) -> Result<PollResult, String> {
    async_video::validate_remote_id(id)?;
    let response = client(connection)?
        .get(endpoint(&connection.base_url, Some(id))?)
        .bearer_auth(key)
        .send()
        .map_err(network_error)?;
    if matches!(
        response.status(),
        StatusCode::TOO_MANY_REQUESTS | StatusCode::SERVICE_UNAVAILABLE
    ) {
        return Ok(PollResult::Pending(retry_after(&response)));
    }
    let value = read_response(response)?;
    match value.get("status").and_then(Value::as_str) {
        Some("queued" | "in_progress" | "running") => Ok(PollResult::Pending(6_000)),
        Some("failed" | "cancelled") => Ok(PollResult::Failed),
        Some("completed") => value
            .pointer("/result/data/0/url")
            .and_then(Value::as_str)
            .filter(|url| !url.trim().is_empty())
            .map(|url| PollResult::Completed(url.into()))
            .ok_or("ToAPIs 视频任务已完成，但未返回 result.data[0].url。".into()),
        _ => Err("ToAPIs 返回未知视频任务状态；任务 ID 已保留，可在服务商控制台核对。".into()),
    }
}

fn validate_ratio(options: &VideoOptions, allowed: &[&str]) -> Result<(), String> {
    if options
        .aspect_ratio
        .as_deref()
        .is_some_and(|ratio| !allowed.contains(&ratio))
    {
        return Err(format!("该模型仅支持画面比例：{}。", allowed.join("、")));
    }
    Ok(())
}

fn reject_unmapped_options(options: &VideoOptions, model: &str) -> Result<(), String> {
    if options.resolution.is_some()
        || options.camera_motion.is_some()
        || options.generate_audio.is_some()
    {
        return Err(format!(
            "{model} 文档未声明分辨率、镜头运动或音频开关字段；请移除这些选项。"
        ));
    }
    Ok(())
}

fn endpoint(base_url: &str, id: Option<&str>) -> Result<reqwest::Url, String> {
    let mut url =
        crate::async_images::endpoint(base_url, crate::async_images::TOAPIS, "videos/generations")?;
    if let Some(id) = id {
        let mut segments = url
            .path_segments_mut()
            .map_err(|_| "ToAPIs 视频地址无法追加任务路径。")?;
        segments.push(id);
    }
    Ok(url)
}

fn client(connection: &ProviderConnection) -> Result<reqwest::blocking::Client, String> {
    validate_connection(connection)?;
    reqwest::blocking::Client::builder()
        .connect_timeout(Duration::from_millis(
            connection.timeout_ms.unwrap_or(15_000).min(30_000),
        ))
        .timeout(Duration::from_secs(180))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|_| "无法初始化 ToAPIs 视频网络客户端。".into())
}

fn read_response(response: Response) -> Result<Value, String> {
    match response.status() {
        status if status.is_success() => {
            crate::provider_response::read_json(response, 2 * 1024 * 1024)
        }
        StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN => {
            Err("ToAPIs 拒绝凭证，请检查 API Key 与视频模型权限。".into())
        }
        StatusCode::TOO_MANY_REQUESTS => Err("ToAPIs 视频服务限流，请稍后继续查询原任务。".into()),
        StatusCode::BAD_REQUEST | StatusCode::UNPROCESSABLE_ENTITY => {
            Err("ToAPIs 拒绝视频参数，请检查模型支持的时长、比例、分辨率及输入图片。".into())
        }
        _ => Err("ToAPIs 视频服务暂不可用。".into()),
    }
}

fn retry_after(response: &Response) -> u64 {
    response
        .headers()
        .get(reqwest::header::RETRY_AFTER)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.parse::<u64>().ok())
        .unwrap_or(30)
        .saturating_mul(1_000)
        .max(6_000)
}

fn network_error(error: reqwest::Error) -> String {
    if error.is_timeout() {
        "ToAPIs 视频请求超时；若已开始生成，请先在服务商控制台确认任务。".into()
    } else {
        "无法连接 ToAPIs 视频服务。".into()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn documented_model_constraints_are_not_silently_substituted() {
        let options = VideoOptions {
            duration_seconds: Some(8),
            aspect_ratio: Some("16:9".into()),
            ..VideoOptions::default()
        };
        assert!(
            validate_request(SORA_VVIP, "animate a dog", "text-to-video", &options, &[]).is_ok()
        );
        assert!(validate_request(
            SORA_VVIP,
            "animate a dog",
            "text-to-video",
            &VideoOptions {
                duration_seconds: Some(10),
                ..options.clone()
            },
            &[]
        )
        .is_err());
        assert!(validate_request(
            "Veo3.1-fast-official",
            "animate a dog",
            "text-to-video",
            &VideoOptions {
                duration_seconds: Some(6),
                resolution: Some("1080p".into()),
                ..options
            },
            &[]
        )
        .is_ok());
    }

    #[test]
    fn veo31_uses_its_documented_model_ids_and_wire_fields() {
        let options = VideoOptions {
            aspect_ratio: Some("16:9".into()),
            resolution: Some("1080p".into()),
            duration_seconds: Some(6),
            generate_audio: Some(true),
            ..VideoOptions::default()
        };
        assert!(validate_request(
            "Veo3.1-quality-official",
            "animate a dog",
            "text-to-video",
            &options,
            &[]
        )
        .is_ok());
        let body = payload("Veo3.1-quality-official", "animate a dog", &options, &[]).unwrap();
        assert_eq!(body.pointer("/size").and_then(Value::as_str), Some("16:9"));
        assert_eq!(
            body.pointer("/resolution").and_then(Value::as_str),
            Some("1080p")
        );
        assert_eq!(
            body.pointer("/metadata/generateAudio")
                .and_then(Value::as_bool),
            Some(true)
        );
        assert!(body.get("aspect_ratio").is_none());
    }

    #[test]
    fn image_to_video_requires_one_supported_uploadable_image() {
        let image = ImageInput {
            media_type: "image/png".into(),
            bytes: vec![1],
        };
        assert!(validate_request(
            SORA_VVIP,
            "animate this frame",
            "image-to-video",
            &VideoOptions::default(),
            &[image]
        )
        .is_ok());
        assert!(validate_request(
            SORA_VVIP,
            "animate this frame",
            "image-to-video",
            &VideoOptions::default(),
            &[]
        )
        .is_err());
    }

    #[test]
    fn seedance2_uses_documented_top_level_controls_and_first_frame_role() {
        let options = VideoOptions {
            aspect_ratio: Some("16:9".into()),
            resolution: Some("720p".into()),
            duration_seconds: Some(5),
            generate_audio: Some(false),
            ..VideoOptions::default()
        };
        let image = ImageInput {
            media_type: "image/png".into(),
            bytes: vec![1],
        };
        assert!(validate_request(
            "seedance-2",
            "animate this",
            "image-to-video",
            &options,
            &[image]
        )
        .is_ok());
        let body = payload(
            "seedance-2",
            "animate this",
            &options,
            &["https://files.toapis.com/frame.png".into()],
        )
        .unwrap();
        assert_eq!(
            body.pointer("/resolution").and_then(Value::as_str),
            Some("720p")
        );
        assert_eq!(
            body.pointer("/generate_audio").and_then(Value::as_bool),
            Some(false)
        );
        assert_eq!(
            body.pointer("/image_with_roles/0/role")
                .and_then(Value::as_str),
            Some("first_frame")
        );
        assert!(body.get("image_urls").is_none());
    }

    #[test]
    fn parses_documented_completed_result_location() {
        let url = "https://files.toapis.com/video/result.mp4";
        let value = json!({"status":"completed","result":{"data":[{"url":url}]}});
        assert_eq!(
            value.pointer("/result/data/0/url").and_then(Value::as_str),
            Some(url)
        );
    }
}
