//! Compiled adapter capability catalog.
//!
//! This catalog gates only local queue freezing. It does not grant renderer
//! code a way to execute provider requests or load third-party adapter code.

const QUEUE_CAPABILITIES: &[(&str, &[&str])] = &[
    (
        "deepseek-chat",
        &["text-to-text", "image-to-text", "ocr", "prompt-extraction"],
    ),
    ("wuyin-async-images", &["text-to-image"]),
    ("wuyin-async-video", &["text-to-video"]),
    ("toapis-async-images", &["text-to-image", "image-inpaint"]),
    ("toapis-async-video", &["text-to-video", "image-to-video"]),
    (
        "gemini-generate-content",
        &["text-to-image", "image-to-text", "ocr", "prompt-extraction"],
    ),
    (
        "anthropic-messages",
        &["image-to-text", "ocr", "prompt-extraction"],
    ),
    (
        "openai-compatible-images",
        &["text-to-image", "image-inpaint"],
    ),
    ("async-video-task", &["text-to-video", "image-to-video"]),
    (
        "gemini-video-generation",
        &["text-to-video", "image-to-video"],
    ),
    ("gemini-interactions-image", &["text-to-image"]),
    ("gemini-omni-video", &["text-to-video", "image-to-video"]),
    ("bfl-flux-images", &["text-to-image"]),
    ("bfl-flux3-video", &["text-to-video", "image-to-video"]),
    ("volcengine-seedream-images", &["text-to-image"]),
    ("volcengine-seedance-video", &["text-to-video"]),
    ("alibaba-wan-video", &["text-to-video", "image-to-video"]),
    ("minimax-h3-video", &["text-to-video"]),
    ("minimax-hailuo-video", &["text-to-video", "image-to-video"]),
    ("vidu-q3-video", &["text-to-video", "image-to-video"]),
    ("pixverse-video", &["text-to-video", "image-to-video"]),
    ("xai-grok-video", &["text-to-video", "image-to-video"]),
    (
        "openai-compatible-vision",
        &["image-to-text", "ocr", "prompt-extraction"],
    ),
];

pub fn supports_queue(protocol: &str, capability: &str) -> bool {
    QUEUE_CAPABILITIES
        .iter()
        .any(|(supported_protocol, capabilities)| {
            protocol == *supported_protocol && capabilities.contains(&capability)
        })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_compiled_protocol_capabilities_can_enter_the_local_queue() {
        assert!(supports_queue("deepseek-chat", "text-to-text"));
        assert!(supports_queue("deepseek-chat", "ocr"));
        assert!(supports_queue("openai-compatible-vision", "image-to-text"));
        assert!(supports_queue("openai-compatible-images", "text-to-image"));
        assert!(supports_queue("openai-compatible-images", "image-inpaint"));
        assert!(supports_queue("toapis-async-images", "image-inpaint"));
        assert!(supports_queue("gemini-generate-content", "ocr"));
        assert!(supports_queue("anthropic-messages", "prompt-extraction"));
        assert!(!supports_queue("custom-mapping", "image-to-text"));
        assert!(!supports_queue(
            "openai-compatible-images",
            "image-to-video"
        ));
    }
}
