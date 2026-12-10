//! Shared DSH helper protocol and local profile authorization.

use anyhow::{bail, Context, Result};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use serde::{Deserialize, Deserializer, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashSet};
use std::fs;
use std::io::{self, BufRead, Read};
use std::path::{Path, PathBuf};
use uuid::Uuid;

pub(crate) mod bundle;
pub(crate) mod presence;
pub(crate) mod settings;
pub(crate) mod takeover;

pub(crate) const VERSION: u32 = 1;
pub(crate) const MAX_FRAME_BYTES: usize = 64 * 1024;
const MAX_ITEMS: usize = 12;
pub(crate) const SESSION_PREFIX: &str = "dsh:";

#[derive(Deserialize)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub(crate) enum Input {
    Check {
        version: u32,
        profile_dir: String,
    },
    Ask(Ask),
    Watch {
        version: u32,
        profile_dir: String,
        snapshot: presence::Snapshot,
    },
    WatchSnapshot(presence::Snapshot),
    Settings {
        version: u32,
        profile_dir: String,
    },
    SettingsResult(takeover::HostResult),
    Cancel {
        operation_id: Id,
    },
    Delivered {
        operation_id: Id,
    },
}

#[derive(Serialize)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub(crate) enum Output {
    Ready {
        version: u32,
        binding_id: Id,
    },
    Rejected {
        reason: String,
        submitted: bool,
    },
    Accepted {
        operation_id: Id,
        request_id: String,
    },
    Final {
        operation_id: Id,
        status: FinalStatus,
        #[serde(skip_serializing_if = "Option::is_none")]
        reason: Option<&'static str>,
        #[serde(skip_serializing_if = "Option::is_none")]
        answers: Option<Vec<FinalAnswer>>,
    },
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum FinalStatus {
    Answer,
    Cancel,
    Aborted,
    AutoReply,
    Unavailable,
    Unknown,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct FinalAnswer {
    pub question_index: usize,
    pub selected_indices: Vec<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub custom: Option<String>,
}

pub(crate) fn frame(message: &impl Serialize) -> io::Result<Vec<u8>> {
    let mut bytes = serde_json::to_vec(message)?;
    if bytes.len() >= MAX_FRAME_BYTES {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "oversized bridge frame",
        ));
    }
    bytes.push(b'\n');
    Ok(bytes)
}

pub(crate) fn read_frame(reader: &mut impl BufRead) -> io::Result<Option<Input>> {
    let mut bytes = Vec::new();
    let size = reader
        .take(MAX_FRAME_BYTES as u64)
        .read_until(b'\n', &mut bytes)?;
    if size == 0 {
        return Ok(None);
    }
    if bytes.pop() != Some(b'\n') {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "incomplete or oversized bridge frame",
        ));
    }
    serde_json::from_slice(&bytes).map(Some).map_err(Into::into)
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Ask {
    pub operation_id: Id,
    session_id: String,
    session_cwd: String,
    cwd: String,
    pub questions: Vec<Question>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Question {
    id: String,
    question: String,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "present"
    )]
    header: Option<String>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "present"
    )]
    detail: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub options: Vec<QuestionOption>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "present"
    )]
    pub multi_select: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct QuestionOption {
    pub label: String,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "present"
    )]
    description: Option<String>,
}

fn present<'de, D, T>(deserializer: D) -> Result<Option<T>, D::Error>
where
    D: Deserializer<'de>,
    T: Deserialize<'de>,
{
    T::deserialize(deserializer).map(Some)
}

/// Canonical non-nil UUIDs on the helper wire and in the local permission store.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub(crate) struct Id(Uuid);

impl Id {
    pub(crate) fn new() -> Self {
        Self(Uuid::new_v4())
    }
}

impl std::fmt::Display for Id {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        std::fmt::Display::fmt(&self.0, formatter)
    }
}

impl Serialize for Id {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.collect_str(self)
    }
}

impl<'de> Deserialize<'de> for Id {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let value = String::deserialize(deserializer)?;
        let id = Uuid::parse_str(&value).map_err(serde::de::Error::custom)?;
        if id.is_nil() || id.to_string() != value {
            return Err(serde::de::Error::custom("invalid UUID"));
        }
        Ok(Self(id))
    }
}

fn valid_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 1024
        && !id.chars().any(|ch| ch.is_whitespace() || ch.is_control())
}

impl Ask {
    pub(crate) fn validate(&self) -> Result<()> {
        if !valid_id(&self.session_id)
            || !absolute_path(&self.session_cwd)
            || !absolute_path(&self.cwd)
            || self.questions.is_empty()
            || self.questions.len() > MAX_ITEMS
            || serde_json::to_vec(self)?.len() + b"\"type\":\"ask\",\n".len() > MAX_FRAME_BYTES
        {
            bail!("invalid bridge ask");
        }
        let mut ids = HashSet::new();
        let mut mode = None;
        for question in &self.questions {
            if !valid_id(&question.id)
                || !ids.insert(question.id.as_str())
                || !valid_text(&question.question)
                || question
                    .header
                    .as_deref()
                    .is_some_and(|text| !valid_text(text))
                || question
                    .detail
                    .as_deref()
                    .is_some_and(|text| !valid_text(text))
                || question.options.len() > MAX_ITEMS
            {
                bail!("invalid bridge question");
            }
            if !question.options.is_empty() {
                let multi = question.multi_select.unwrap_or(false);
                if mode
                    .replace(multi)
                    .is_some_and(|previous| previous != multi)
                {
                    bail!("mixed bridge selection modes");
                }
            }
            let mut labels = HashSet::new();
            for option in &question.options {
                if option.label.is_empty()
                    || option.label.trim() != option.label
                    || option.label.chars().any(char::is_control)
                    || !labels.insert(option.label.as_str())
                    || option
                        .description
                        .as_deref()
                        .is_some_and(|text| !valid_text(text))
                {
                    bail!("invalid bridge option");
                }
            }
        }
        Ok(())
    }

    /// The daemon constructs the task from validated input. No caller can supply delivery metadata.
    pub(crate) fn task(
        &self,
        permit: &Permit,
        helper_pid: u32,
        lang: crate::i18n::Lang,
    ) -> Result<crate::ipc::TaskRequest> {
        use crate::models::{MessagePrompt, OptionItem, OutputFormat, Question};

        self.validate()?;
        let session_cwd = canonical_directory(&self.session_cwd)?;
        let cwd = canonical_directory(&self.cwd)?;
        let single = self
            .questions
            .iter()
            .find(|q| !q.options.is_empty())
            .is_some_and(|q| !q.multi_select.unwrap_or(false));
        // The plugin sends its final reply excerpt in the dedicated stop confirmation.
        let is_markdown = matches!(self.questions.as_slice(), [question]
            if question.id == "confirm-stop" && question.detail.is_some());
        let questions = self
            .questions
            .iter()
            .map(|q| {
                let mut message = Vec::new();
                if let Some(header) = &q.header {
                    message.push(header.clone());
                }
                message.push(q.question.clone());
                if let Some(detail) = &q.detail {
                    message.push(detail.clone());
                }
                for option in &q.options {
                    if let Some(description) = &option.description {
                        message.push(format!("{}: {description}", option.label));
                    }
                }
                Question::new(
                    message.join("\n\n"),
                    q.options
                        .iter()
                        .map(|option| OptionItem::new(option.label.clone(), false))
                        .collect(),
                )
            })
            .collect();
        Ok(crate::ipc::TaskRequest {
            dsh_origin: Some(Origin {
                binding_id: permit.binding_id,
                epoch: permit.epoch,
                digest: format!("{:x}", Sha256::digest(serde_json::to_vec(self)?)),
            }),
            caller_cwd: Some(cwd),
            native_request_id: None,
            message: MessagePrompt::default(),
            questions,
            is_markdown,
            source: "DeepSeek Harness".into(),
            lang: lang.code().into(),
            project: crate::project::detect_from(Path::new(&session_cwd)),
            select_only: false,
            single,
            output_format: OutputFormat::Json,
            record_history: true,
            stop_confirmation: false,
            agent_kind: Some("dsh".into()),
            agent_session_id: Some(format!(
                "{SESSION_PREFIX}{}:{}",
                permit.binding_id,
                URL_SAFE_NO_PAD.encode(&self.session_id)
            )),
            agent_session_candidate: None,
            mcp_instance_id: None,
            agent_pid: None,
            caller_pid: helper_pid,
            from_mcp: false,
            perf_id: String::new(),
            perf_autodismiss: false,
            whats_next: false,
            r#async: false,
            ask_user_question: false,
            escalate: false,
            escalation_reason: None,
        })
    }
}

pub(crate) fn valid_text(text: &str) -> bool {
    !text.trim().is_empty()
        && !text
            .chars()
            .any(|ch| ch.is_control() && !matches!(ch, '\n' | '\t'))
}

fn absolute_path(value: &str) -> bool {
    !value.chars().any(char::is_control) && Path::new(value).is_absolute()
}

pub(crate) fn canonical_directory(value: &str) -> Result<String> {
    if !absolute_path(value) {
        bail!("an absolute local directory is required");
    }
    let path = Path::new(value).canonicalize()?;
    if !path.is_dir() {
        bail!("an absolute local directory is required");
    }
    let path = path
        .into_os_string()
        .into_string()
        .map_err(|_| anyhow::anyhow!("a UTF-8 directory is required"))?;
    if !absolute_path(&path) {
        bail!("invalid canonical directory");
    }
    Ok(path)
}

// The origin is stored in the recovery task only after the daemon verifies a fresh permission.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Origin {
    pub binding_id: Id,
    pub epoch: Id,
    digest: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Permit {
    pub profile_dir: String,
    pub binding_id: Id,
    pub(crate) epoch: Id,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Binding {
    pub binding_id: Id,
    pub enabled: bool,
    epoch: Id,
}

pub(crate) struct Permissions(PathBuf);

type Bindings = BTreeMap<String, Binding>;

fn require_private(_metadata: &fs::Metadata) -> Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if _metadata.uid() != unsafe { libc::geteuid() } || _metadata.mode() & 0o077 != 0 {
            bail!("bridge permissions must be private to the current user");
        }
    }
    Ok(())
}

impl Permissions {
    pub(crate) fn local() -> Self {
        Self(crate::paths::config_dir().join("state/dsh-bridge"))
    }

    #[cfg(test)]
    pub(crate) fn in_directory(directory: &Path) -> Self {
        Self(directory.join("dsh-bridge"))
    }

    fn require_private_directory(&self) -> Result<()> {
        let metadata = fs::symlink_metadata(&self.0)?;
        if !metadata.is_dir() {
            bail!("invalid bridge permission directory");
        }
        require_private(&metadata)
    }

    fn read(&self) -> Result<Bindings> {
        let path = self.0.join("bindings.json");
        let metadata = match fs::symlink_metadata(&path) {
            Ok(metadata) => metadata,
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(Bindings::new()),
            Err(error) => return Err(error.into()),
        };
        if !metadata.is_file() {
            bail!("invalid bridge permission file");
        }
        self.require_private_directory()?;
        require_private(&metadata)?;
        serde_json::from_slice(&fs::read(path)?).context("invalid bridge permissions")
    }

    pub(crate) fn status(&self, canonical: &str) -> Result<Option<Binding>> {
        Ok(self.read()?.remove(canonical))
    }

    pub(crate) fn set(&self, canonical: &str, enabled: bool) -> Result<Option<Binding>> {
        if !enabled && self.status(canonical)?.is_none() {
            return Ok(None);
        }
        let mut options = fs::DirBuilder::new();
        options.recursive(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            options.mode(0o700);
        }
        options.create(&self.0)?;
        self.require_private_directory()?;
        let _lock = crate::file_lock::FileLock::exclusive(&self.0.join("bindings.lock"))?;
        let mut bindings = self.read()?;
        let binding = bindings
            .entry(canonical.to_string())
            .or_insert_with(|| Binding {
                binding_id: Id::new(),
                enabled: false,
                epoch: Id::new(),
            });
        if binding.enabled == enabled {
            return Ok(Some(binding.clone()));
        }
        binding.enabled = enabled;
        binding.epoch = Id::new();
        let result = binding.clone();
        crate::integrations::hook_edit::atomic_write_private(
            &self.0.join("bindings.json"),
            &serde_json::to_vec(&bindings)?,
        )?;
        Ok(Some(result))
    }

    pub(crate) fn permit(&self, path: &str) -> Result<Option<Permit>> {
        let profile_dir = canonical_directory(path)?;
        Ok(self
            .status(&profile_dir)?
            .filter(|binding| binding.enabled)
            .map(|binding| Permit {
                profile_dir,
                binding_id: binding.binding_id,
                epoch: binding.epoch,
            }))
    }

    pub(crate) fn is_current(&self, permit: &Permit) -> Result<bool> {
        Ok(
            canonical_directory(&permit.profile_dir)? == permit.profile_dir
                && self.matches(permit)?,
        )
    }

    /// Serialize admission with public permission mutations.
    pub(crate) fn admit(&self, permit: &Permit) -> Result<Option<crate::file_lock::FileLock>> {
        if !self.is_current(permit)? {
            return Ok(None);
        }
        let Some(lock) = crate::file_lock::FileLock::try_exclusive(&self.0.join("bindings.lock"))?
        else {
            bail!("bridge permissions are busy");
        };
        Ok(self.matches(permit)?.then_some(lock))
    }

    pub(crate) fn matches(&self, permit: &Permit) -> Result<bool> {
        Ok(self.status(&permit.profile_dir)?.is_some_and(|binding| {
            binding.enabled
                && binding.binding_id == permit.binding_id
                && binding.epoch == permit.epoch
        }))
    }

    pub(crate) fn active_epochs(&self) -> Result<HashSet<(Id, Id)>> {
        Ok(self
            .read()?
            .values()
            .filter(|binding| binding.enabled)
            .map(|binding| (binding.binding_id, binding.epoch))
            .collect())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fixture() -> serde_json::Value {
        serde_json::from_str(include_str!("../../scripts/fixtures/dsh-bridge-v1.json")).unwrap()
    }

    #[test]
    fn reads_shared_v1_ask_and_rejects_ambiguous_input() {
        let fixture = fixture();
        let directory = tempfile::tempdir().unwrap();
        let ask = |mut value: serde_json::Value| {
            value["sessionCwd"] = serde_json::json!(directory.path());
            value["cwd"] = serde_json::json!(directory.path());
            match serde_json::from_value::<Input>(value).unwrap() {
                Input::Ask(ask) => ask,
                _ => panic!("expected ask"),
            }
        };
        assert!(ask(fixture["ask"].clone()).validate().is_ok());
        for label in [" 截图", "日志", "bad\u{7}"] {
            let mut invalid = fixture["ask"].clone();
            invalid["questions"][0]["options"][1]["label"] = label.into();
            assert!(ask(invalid).validate().is_err());
        }
        let mut invalid = fixture["ask"].clone();
        invalid["questions"][1]["options"] = serde_json::json!([{ "label": "one" }]);
        assert!(ask(invalid).validate().is_err());
    }

    #[test]
    fn normalized_task_keeps_the_session_project_and_order_across_cwd_changes() {
        let profile_root = tempfile::tempdir().unwrap();
        let session_root = tempfile::tempdir().unwrap();
        let other_root = tempfile::tempdir().unwrap();
        fs::create_dir(session_root.path().join(".git")).unwrap();
        fs::create_dir(other_root.path().join(".git")).unwrap();
        let session_cwd = session_root.path().join("subdir");
        fs::create_dir(&session_cwd).unwrap();
        let ask = {
            let mut value = fixture()["ask"].clone();
            value["sessionCwd"] = serde_json::json!(session_cwd);
            value["cwd"] = serde_json::json!(other_root.path());
            match serde_json::from_value::<Input>(value).unwrap() {
                Input::Ask(ask) => ask,
                _ => panic!("expected ask"),
            }
        };
        let permissions = Permissions(profile_root.path().join("settings"));
        let profile = canonical_directory(profile_root.path().to_str().unwrap()).unwrap();
        permissions.set(&profile, true).unwrap();
        let permit = permissions.permit(&profile).unwrap().unwrap();
        let task = ask.task(&permit, 42, crate::i18n::Lang::Zh).unwrap();
        assert_eq!(
            task.project,
            crate::project::detect_from(session_root.path())
        );
        assert_eq!(
            task.caller_cwd.as_deref(),
            Some(
                canonical_directory(other_root.path().to_str().unwrap())
                    .unwrap()
                    .as_str()
            )
        );
        assert_eq!(task.caller_pid, 42);
        assert!(!task.single);
        assert!(!task.is_markdown);
        assert!(task.claims_dsh_origin());
        assert_eq!(
            task.agent_session_id.unwrap(),
            format!("dsh:{}:dGVzdC1zZXNzaW9u", permit.binding_id)
        );
        assert_eq!(
            task.questions[0].message,
            "发布\n\n需要哪些内容？\n\n附加说明\n\n日志: 附上运行状态"
        );
        assert_eq!(task.questions[0].predefined_options[1].text, "截图");
    }

    #[test]
    fn stop_confirmation_excerpt_uses_markdown() {
        let directory = tempfile::tempdir().unwrap();
        let profile = canonical_directory(directory.path().to_str().unwrap()).unwrap();
        let permissions = Permissions(directory.path().join("settings"));
        permissions.set(&profile, true).unwrap();
        let permit = permissions.permit(&profile).unwrap().unwrap();
        let excerpt = "## Result\n\n- **Done**\n- `cargo test`";
        let mut value = fixture()["ask"].clone();
        value["sessionCwd"] = serde_json::json!(profile);
        value["cwd"] = serde_json::json!(profile);
        value["questions"] = serde_json::json!([{
            "id": "confirm-stop",
            "question": "The agent is ready to end this turn.",
            "detail": excerpt,
            "options": [{ "label": "Continue conversation" }, { "label": "End conversation" }],
            "multiSelect": false,
        }]);
        let Input::Ask(ask) = serde_json::from_value(value).unwrap() else {
            panic!("expected ask");
        };
        let task = ask.task(&permit, 42, crate::i18n::Lang::En).unwrap();
        assert!(task.is_markdown);
        assert_eq!(
            task.questions[0].message,
            format!("The agent is ready to end this turn.\n\n{excerpt}")
        );
        assert_eq!(
            task.questions[0].predefined_options[1].text,
            "End conversation"
        );
    }

    #[test]
    fn enforces_frame_bound_and_required_newline() {
        let cfg = fixture()["check"].to_string();
        let mut padded = cfg.as_bytes().to_vec();
        padded.resize(MAX_FRAME_BYTES - 1, b' ');
        padded.push(b'\n');
        assert!(matches!(
            read_frame(&mut padded.as_slice()),
            Ok(Some(Input::Check { .. }))
        ));
        padded.insert(0, b' ');
        assert!(read_frame(&mut padded.as_slice()).is_err());
        assert!(read_frame(&mut cfg.as_bytes()).is_err());
    }

    #[test]
    fn read_only_status_and_reenable_preserve_binding_but_revoke_previous_epoch() {
        let root = tempfile::tempdir().unwrap();
        let location = root.path().join("settings");
        let permissions = Permissions(location.clone());
        let profile = canonical_directory(root.path().to_str().unwrap()).unwrap();
        assert!(permissions.status(&profile).unwrap().is_none());
        assert!(!location.exists());
        let first = permissions.set(&profile, true).unwrap().unwrap();
        let permit = permissions.permit(&profile).unwrap().unwrap();
        assert!(permissions.admit(&permit).unwrap().is_some());
        assert_eq!(
            permissions.set(&profile, true).unwrap().unwrap().epoch,
            first.epoch
        );
        assert!(!permissions.set(&profile, false).unwrap().unwrap().enabled);
        let last = permissions.set(&profile, true).unwrap().unwrap();
        assert_eq!(last.binding_id, first.binding_id);
        assert_ne!(last.epoch, first.epoch);
        assert!(permissions.admit(&permit).unwrap().is_none());
    }
}
