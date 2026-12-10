//! Nonblocking exclusion for host operations sharing one mutable record.

use std::collections::HashSet;
use std::sync::{Mutex, OnceLock};

fn active() -> &'static Mutex<HashSet<String>> {
    static ACTIVE: OnceLock<Mutex<HashSet<String>>> = OnceLock::new();
    ACTIVE.get_or_init(|| Mutex::new(HashSet::new()))
}

pub struct OperationLock(String);

impl OperationLock {
    pub fn acquire(key: String) -> Result<Self, String> {
        Self::try_acquire(key)?
            .ok_or_else(|| "该任务或连接正在处理中，请等待当前操作完成。".to_string())
    }

    /// Attempts to acquire a short host-side critical section without turning
    /// normal queue contention into an execution failure.
    pub fn try_acquire(key: String) -> Result<Option<Self>, String> {
        let mut active = active()
            .lock()
            .map_err(|_| "操作状态不可用，请重启应用。")?;
        if !active.insert(key.clone()) {
            return Ok(None);
        }
        Ok(Some(Self(key)))
    }
}

impl Drop for OperationLock {
    fn drop(&mut self) {
        if let Ok(mut active) = active().lock() {
            active.remove(&self.0);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn excludes_competing_operation_until_owner_finishes() {
        let first = OperationLock::acquire("test:duplicate-task".into()).unwrap();
        assert!(OperationLock::acquire("test:duplicate-task".into()).is_err());
        assert!(OperationLock::acquire("test:independent-task".into()).is_ok());
        drop(first);
        assert!(OperationLock::acquire("test:duplicate-task".into()).is_ok());
    }
}
