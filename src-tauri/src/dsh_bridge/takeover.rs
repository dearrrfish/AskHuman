//! Wire types for the independent desktop-to-DSH settings exchange.

use super::{Id, Permit, MAX_FRAME_BYTES};
use serde::{de::DeserializeOwned, Deserialize, Deserializer, Serialize};
use std::io;
use std::time::Duration;
use tokio::io::{AsyncBufRead, AsyncBufReadExt};

pub(crate) const VERSION: u32 = 1;
pub(crate) const CATALOG_VERSION: u32 = 1;
pub(crate) const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(3);
pub(crate) const REQUEST_TIMEOUT: Duration = Duration::from_secs(8);

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
#[repr(u32)]
pub(crate) enum LinkVersion {
    V1 = VERSION,
    V2 = 2,
}

impl LinkVersion {
    pub(crate) fn from_wire(version: u32) -> Option<Self> {
        match version {
            VERSION => Some(Self::V1),
            2 => Some(Self::V2),
            _ => None,
        }
    }

    pub(crate) fn advertised(settings: u32, catalog: u32) -> Option<Self> {
        if settings != VERSION {
            return None;
        }
        Some(if catalog == CATALOG_VERSION {
            Self::V2
        } else {
            Self::V1
        })
    }
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum Role {
    Host,
    Desktop,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Change {
    pub revision: String,
    pub config: Config,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Config {
    pub enabled: bool,
    #[serde(deserialize_with = "required_session_ids")]
    pub session_ids: Option<Vec<String>>,
    pub confirm_stop: bool,
}

fn required_session_ids<'de, D: Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<Vec<String>>, D::Error> {
    Option::deserialize(deserializer)
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Snapshot {
    pub revision: String,
    pub config: Config,
    pub sessions: Vec<Session>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub next_cursor: Option<String>,
}

impl Snapshot {
    pub(crate) fn without_catalog(mut self) -> Self {
        self.next_cursor = None;
        for session in &mut self.sessions {
            session.workspace_id = None;
            session.workspace_path = None;
        }
        self
    }
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Session {
    pub session_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub workspace: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub workspace_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub workspace_path: Option<String>,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Catalog {
    pub query: String,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "super::present"
    )]
    pub cursor: Option<String>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "super::present"
    )]
    pub session_ids: Option<Vec<String>>,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct DesktopRequest {
    pub permit: Permit,
    pub change: Option<Change>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "super::present"
    )]
    pub catalog: Option<Catalog>,
}

impl DesktopRequest {
    pub(crate) fn required_version(&self) -> Result<LinkVersion, Error> {
        match (self.change.is_some(), self.catalog.is_some()) {
            (true, true) => Err(Error::InvalidConfig),
            (false, true) => Ok(LinkVersion::V2),
            (_, false) => Ok(LinkVersion::V1),
        }
    }
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub(crate) enum HostFrame {
    SettingsReady,
    SettingsRequest {
        request_id: Id,
        change: Option<Change>,
        #[serde(
            default,
            skip_serializing_if = "Option::is_none",
            deserialize_with = "super::present"
        )]
        catalog: Option<Catalog>,
    },
    Rejected {
        reason: Error,
        submitted: bool,
    },
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct HostResult {
    pub request_id: Id,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "super::present"
    )]
    pub snapshot: Option<Snapshot>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "super::present"
    )]
    pub error: Option<HostError>,
}

impl HostResult {
    pub(crate) fn into_reply(self) -> Option<Reply> {
        match (self.snapshot, self.error) {
            (Some(snapshot), None) => Some(Ok(snapshot)),
            (None, Some(error)) => Some(Err(error.into())),
            _ => None,
        }
    }
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum HostError {
    Conflict,
    InvalidConfig,
    SaveFailed,
    HostUnavailable,
}

impl From<HostError> for Error {
    fn from(value: HostError) -> Self {
        match value {
            HostError::Conflict => Self::Conflict,
            HostError::InvalidConfig => Self::InvalidConfig,
            HostError::SaveFailed => Self::SaveFailed,
            HostError::HostUnavailable => Self::HostUnavailable,
        }
    }
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) enum Error {
    NotAuthorized,
    HostUnavailable,
    Unsupported,
    Conflict,
    InvalidConfig,
    SaveFailed,
    Uncertain,
}

impl Error {
    pub(crate) fn as_str(self) -> &'static str {
        match self {
            Self::NotAuthorized => "notAuthorized",
            Self::HostUnavailable => "hostUnavailable",
            Self::Unsupported => "unsupported",
            Self::Conflict => "conflict",
            Self::InvalidConfig => "invalidConfig",
            Self::SaveFailed => "saveFailed",
            Self::Uncertain => "uncertain",
        }
    }

    pub(crate) fn interrupted(writing: bool) -> Self {
        if writing {
            Self::Uncertain
        } else {
            Self::HostUnavailable
        }
    }
}

pub(crate) type Reply = Result<Snapshot, Error>;

/// The JSON line is bounded and partial bytes survive a cancelled read.
pub(crate) struct Frames<R> {
    reader: R,
    bytes: Vec<u8>,
}

impl<R: AsyncBufRead + Unpin> Frames<R> {
    pub(crate) fn new(reader: R) -> Self {
        Self {
            reader,
            bytes: Vec::new(),
        }
    }

    pub(crate) async fn read<T: DeserializeOwned>(&mut self) -> io::Result<Option<T>> {
        loop {
            let chunk = self.reader.fill_buf().await?;
            if chunk.is_empty() && self.bytes.is_empty() {
                return Ok(None);
            }
            let end = chunk.iter().position(|byte| *byte == b'\n');
            let used = end.map_or(chunk.len(), |index| index + 1);
            let size = self.bytes.len() + used;
            if used == 0 || size > MAX_FRAME_BYTES || (size == MAX_FRAME_BYTES && end.is_none()) {
                return Err(io::ErrorKind::InvalidData.into());
            }
            self.bytes.extend_from_slice(&chunk[..used]);
            self.reader.consume(used);
            if end.is_some() {
                let frame = serde_json::from_slice(&self.bytes)
                    .map(Some)
                    .map_err(Into::into);
                self.bytes.clear();
                return frame;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{json, Value};
    use tokio::io::{duplex, AsyncWriteExt, BufReader};

    #[test]
    fn settings_v1_wire_keeps_opaque_revisions_and_distinguishes_all_from_zero() {
        let config = |session_ids: Value| json!({"enabled": true, "sessionIds": session_ids, "confirmStop": false});
        let request_id = Id::new();
        for (session_ids, expected) in [(Value::Null, None), (json!([]), Some(Vec::new()))] {
            let change = json!({"revision": "random-世:17", "config": config(session_ids)});
            let parsed: Change = serde_json::from_value(change.clone()).unwrap();
            assert_eq!(parsed.config.session_ids, expected);
            let frame = HostFrame::SettingsRequest {
                request_id,
                change: Some(parsed),
                catalog: None,
            };
            assert_eq!(
                serde_json::to_value(frame).unwrap(),
                json!({
                    "type": "settingsRequest", "requestId": request_id, "change": change,
                })
            );
        }
        assert!(serde_json::from_value::<Change>(
            json!({"revision": 17, "config": config(Value::Null)})
        )
        .is_err());
        assert!(
            serde_json::from_value::<Config>(json!({"enabled": true, "confirmStop": false}))
                .is_err()
        );
        assert!(serde_json::from_value::<Config>(json!({"enabled": true, "sessionIds": null, "confirmStop": false, "getExecutable": "other"})).is_err());

        let frame = json!({
            "type": "settingsResult", "requestId": request_id,
            "snapshot": {"revision": "nonce:18", "config": config(json!([])), "sessions": [{"sessionId": "one"}]},
        });
        let input: super::super::Input = serde_json::from_value(frame.clone()).unwrap();
        let super::super::Input::SettingsResult(result) = input else {
            panic!("expected settings response")
        };
        let reply = result.into_reply().unwrap();
        assert_eq!(reply.as_ref().unwrap().config.session_ids, Some(vec![]));
        assert_eq!(
            serde_json::to_value(reply).unwrap(),
            json!({"Ok": frame["snapshot"]})
        );
        let mut invalid = frame;
        invalid["error"] = json!("conflict");
        let input: super::super::Input = serde_json::from_value(invalid).unwrap();
        let super::super::Input::SettingsResult(result) = input else {
            panic!("expected settings response")
        };
        assert!(result.into_reply().is_none());
    }

    #[test]
    fn catalog_round_trip_preserves_explicit_empty_ids() {
        let permit = json!({"profileDir": "/test", "bindingId": Id::new(), "epoch": Id::new()});
        let legacy = json!({"permit": permit, "change": null});
        let request: DesktopRequest = serde_json::from_value(legacy.clone()).unwrap();
        assert_eq!(serde_json::to_value(request).unwrap(), legacy);
        for (catalog, expected) in [
            (json!({"query": ""}), None),
            (json!({"query": "", "sessionIds": []}), Some(vec![])),
            (
                json!({"query": "text", "cursor": "opaque:2", "sessionIds": ["one"]}),
                Some(vec!["one".to_owned()]),
            ),
        ] {
            let desktop = json!({"permit": permit, "change": null, "catalog": catalog});
            let request: DesktopRequest = serde_json::from_value(desktop.clone()).unwrap();
            assert_eq!(request.catalog.as_ref().unwrap().session_ids, expected);
            assert_eq!(serde_json::to_value(&request).unwrap(), desktop);
            let request_id = Id::new();
            let frame = HostFrame::SettingsRequest {
                request_id,
                change: request.change,
                catalog: request.catalog,
            };
            assert_eq!(
                serde_json::to_value(frame).unwrap(),
                json!({
                    "type": "settingsRequest", "requestId": request_id, "change": null,
                    "catalog": catalog,
                })
            );
        }
        for invalid in [
            json!({"sessionIds": []}),
            json!({"query": "", "sessionIds": null}),
        ] {
            assert!(serde_json::from_value::<Catalog>(invalid).is_err());
        }
    }

    #[tokio::test(start_paused = true)]
    async fn bounded_reader_recovers_from_a_cancelled_partial_frame() {
        let (mut writer, reader) = duplex(64);
        let mut reader = Frames::new(BufReader::new(reader));
        writer.write_all(b"{\"title\":\"\xe4").await.unwrap();
        assert!(
            tokio::time::timeout(Duration::from_millis(1), reader.read::<Value>())
                .await
                .is_err()
        );
        writer.write_all(b"\xb8\xad\"}\n").await.unwrap();
        assert_eq!(
            reader.read::<Value>().await.unwrap(),
            Some(json!({"title": "中"}))
        );
    }

    #[tokio::test]
    async fn bounded_reader_rejects_oversize_and_unterminated_frames() {
        let frame = format!("\"{}\"\n", "x".repeat(MAX_FRAME_BYTES - 3));
        let mut reader = Frames::new(BufReader::new(frame.as_bytes()));
        assert_eq!(
            reader.read::<String>().await.unwrap().unwrap().len(),
            MAX_FRAME_BYTES - 3
        );
        let mut reader = Frames::new(BufReader::new(&frame.as_bytes()[..frame.len() - 1]));
        assert!(reader.read::<String>().await.is_err());
        let oversized = vec![b'x'; MAX_FRAME_BYTES];
        let mut reader = Frames::new(BufReader::new(oversized.as_slice()));
        assert_eq!(
            reader.read::<String>().await.unwrap_err().kind(),
            io::ErrorKind::InvalidData
        );
    }
}
