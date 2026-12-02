//! Versioned, read-only DSH status carried on a private daemon connection.

use super::{absolute_path, Id, Permissions, MAX_FRAME_BYTES};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::io;
use std::path::Path;
use tokio::io::{AsyncBufRead, AsyncBufReadExt, AsyncReadExt};

pub(crate) const VERSION: u32 = 1;
const MAX_SESSIONS: usize = 64;

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) enum SessionState {
    Running,
    Waiting,
    Idle,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct SessionStatus {
    pub session_id: String,
    pub state: SessionState,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Snapshot {
    pub routing_enabled: bool,
    pub sessions: Vec<SessionStatus>,
}

impl Snapshot {
    pub(crate) fn is_valid(&self) -> bool {
        let mut seen = HashSet::new();
        self.sessions.len() <= MAX_SESSIONS
            && self.sessions.iter().all(|session| {
                super::valid_id(&session.session_id) && seen.insert(&session.session_id)
            })
    }
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ProfileStatus {
    pub binding_id: Id,
    pub profile_name: String,
    pub connected: bool,
    pub routing_enabled: bool,
    pub sessions: Vec<SessionStatus>,
}

impl ProfileStatus {
    pub(crate) fn disconnected(path: &str, binding_id: Id) -> Self {
        let profile_name = if absolute_path(path) {
            Path::new(path).file_name().and_then(|name| name.to_str())
        } else {
            None
        };
        Self {
            binding_id,
            profile_name: profile_name.unwrap_or("DSH").to_owned(),
            connected: false,
            routing_enabled: false,
            sessions: Vec::new(),
        }
    }
}

pub(crate) fn authorized_profiles() -> Vec<(String, Id, Id)> {
    Permissions::local()
        .read()
        .unwrap_or_default()
        .into_iter()
        .filter(|(_, binding)| binding.enabled)
        .map(|(path, binding)| (path, binding.binding_id, binding.epoch))
        .collect()
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub(crate) enum Reply {
    Watching,
    Superseded,
    Disconnected,
}

pub(crate) async fn read_snapshot(
    reader: &mut (impl AsyncBufRead + Unpin),
) -> io::Result<Option<Snapshot>> {
    let mut bytes = Vec::new();
    let size = reader
        .take(MAX_FRAME_BYTES as u64)
        .read_until(b'\n', &mut bytes)
        .await?;
    if size == 0 {
        return Ok(None);
    }
    if bytes.pop() != Some(b'\n') {
        return Err(io::ErrorKind::InvalidData.into());
    }
    let snapshot: Snapshot = serde_json::from_slice(&bytes)?;
    if !snapshot.is_valid() {
        return Err(io::ErrorKind::InvalidData.into());
    }
    Ok(Some(snapshot))
}
