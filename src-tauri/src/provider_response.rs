//! Bounded, redacted decoding of untrusted provider responses.

use std::io::Read;

pub fn read_json(reader: impl Read, limit: usize) -> Result<serde_json::Value, String> {
    let mut bytes = Vec::new();
    reader
        .take(limit as u64 + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| "读取服务响应失败。".to_string())?;
    if bytes.len() > limit {
        return Err("服务响应超过大小上限。".into());
    }
    serde_json::from_slice(&bytes).map_err(|_| "服务返回了无效的 JSON 响应。".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn limits_streamed_bodies_and_never_echoes_invalid_response_content() {
        assert!(read_json(&b"{}"[..], 2).is_ok());
        assert!(read_json(&b"{} "[..], 2).is_err());
        let error = read_json(&b"<html>private-provider-content</html>"[..], 100).unwrap_err();
        assert!(!error.contains("private-provider-content"));
    }
}
