//! Command entry points for the profile binding and the managed stdio helper.

use crate::client::dsh_bridge::{self as client, Connection};
use crate::daemon::recovery::{Call, Event, Outcome};
use crate::dsh_bridge::{
    self, canonical_directory, takeover, FinalAnswer, FinalStatus, Id, Input, Output, Permissions,
    VERSION,
};
use anyhow::{bail, Result};
use serde::Deserialize;
use std::collections::HashSet;
use std::io::{self, Write};
use std::time::Duration;
use tokio::sync::mpsc;

const HOST_RECEIPT: Duration = Duration::from_secs(5);

pub(super) fn manage(args: &[String], lang: crate::i18n::Lang) -> Result<()> {
    if args.is_empty()
        || matches!(args, [flag] if matches!(flag.as_str(), "help" | "--help" | "-h"))
    {
        super::print_line(&format!(
            "{} dsh enable|status|disable --profile-dir <absolute-dir>",
            super::help::program_name()
        ));
        super::print_line(match lang {
            crate::i18n::Lang::En => "Authorize a local DeepSeek Harness profile. If Away or Mute supplies an automatic reply, DSH reports a paused question.",
            crate::i18n::Lang::Zh => "授权本机 DeepSeek Harness 配置目录。离开或静音产生自动答复时，DSH 会提示问题已暂停。",
        });
        return Ok(());
    }
    let [action, flag, directory] = args else {
        bail!("usage: AskHuman dsh enable|status|disable --profile-dir <absolute-dir>");
    };
    if flag != "--profile-dir" || !matches!(action.as_str(), "enable" | "status" | "disable") {
        bail!("usage: AskHuman dsh enable|status|disable --profile-dir <absolute-dir>");
    }
    let canonical = canonical_directory(directory)?;
    let permissions = Permissions::local();
    let binding = if action == "status" {
        permissions.status(&canonical)?
    } else {
        crate::development::routing::require_config_writes().map_err(anyhow::Error::msg)?;
        permissions.set(&canonical, action == "enable")?
    };
    let mut status = serde_json::json!({
        "version": VERSION,
        "enabled": binding.as_ref().is_some_and(|binding| binding.enabled),
    });
    if let Some(binding) = binding {
        status["bindingId"] = serde_json::json!(binding.binding_id);
    }
    super::print_line(&status.to_string());
    Ok(())
}

pub(super) fn run() -> Result<()> {
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()?;
    let (send, receive) = mpsc::channel(2);
    // A synchronous pipe reader can remain blocked while the helper exits after a daemon result.
    // Tokio's blocking stdin would instead keep runtime shutdown waiting for the Host to close it.
    std::thread::spawn(move || {
        let mut reader = io::stdin().lock();
        loop {
            let frame = dsh_bridge::read_frame(&mut reader);
            let done = !matches!(frame, Ok(Some(_)));
            if send.blocking_send(frame).is_err() || done {
                break;
            }
        }
    });
    runtime.block_on(serve(receive));
    Ok(())
}

async fn serve(mut receive: mpsc::Receiver<io::Result<Option<Input>>>) {
    let check = tokio::time::timeout(HOST_RECEIPT, receive.recv()).await;
    let (version, profile_dir) = match check {
        Ok(Some(Ok(Some(Input::Check {
            version,
            profile_dir,
        })))) => (version, profile_dir),
        Ok(Some(Ok(Some(Input::Watch {
            version,
            profile_dir,
            snapshot,
        })))) => {
            watch_presence(version, profile_dir, snapshot, receive).await;
            return;
        }
        Ok(Some(Ok(Some(Input::Settings {
            version,
            profile_dir,
        })))) => {
            serve_settings(version, profile_dir, receive).await;
            return;
        }
        _ => {
            reject("invalidCheck");
            return;
        }
    };
    if version != VERSION {
        reject("unsupportedVersion");
        return;
    }
    let permit = match Permissions::local().permit(&profile_dir) {
        Ok(Some(permit)) => permit,
        Ok(None) => {
            reject("profileDisabled");
            return;
        }
        Err(_) => {
            reject("invalidProfile");
            return;
        }
    };
    let connection = match Connection::preflight().await {
        Ok(connection) => connection,
        Err(reason) => {
            reject(reason);
            return;
        }
    };
    if emit(&Output::Ready {
        version: VERSION,
        binding_id: permit.binding_id,
    })
    .is_err()
    {
        return;
    }
    let ask = match tokio::time::timeout(HOST_RECEIPT, receive.recv()).await {
        Ok(Some(Ok(Some(Input::Ask(ask))))) if ask.validate().is_ok() => ask,
        Ok(Some(Ok(Some(Input::Cancel { operation_id })))) => {
            let _ = emit(&terminal(operation_id, FinalStatus::Aborted, None));
            return;
        }
        Ok(None | Some(Ok(None))) => return,
        _ => {
            reject("invalidAsk");
            return;
        }
    };
    let operation_id = ask.operation_id;
    let call = Call::new();
    let result = tokio::select! {
        biased;
        command = receive.recv() => {
            let cancelled = cancel(&call).await;
            if matches!(command, Some(Ok(Some(Input::Cancel { operation_id: id }))) if id == operation_id) {
                let status = if cancelled { FinalStatus::Aborted } else { FinalStatus::Unknown };
                let _ = emit(&terminal(operation_id, status, None));
            }
            return;
        }
        result = connection.submit(&call, permit, &ask, |request_id| emit(&Output::Accepted {
            operation_id,
            request_id: request_id.to_string(),
        }).is_ok()) => result,
    };
    let outcome = match result {
        Some(Event::DshRejected { reason }) => {
            reject(&reason);
            return;
        }
        Some(Event::Final { outcome }) => outcome,
        _ => {
            cancel(&call).await;
            let _ = emit(&terminal(operation_id, FinalStatus::Unknown, None));
            return;
        }
    };
    let result = finish(&ask, outcome);
    let bytes = dsh_bridge::frame(&result).unwrap_or_else(|_| {
        dsh_bridge::frame(&terminal(
            operation_id,
            FinalStatus::Unavailable,
            Some("answerTooLarge"),
        ))
        .expect("a fixed terminal frame fits")
    });
    if write(&bytes).is_err() {
        cancel(&call).await;
        return;
    }
    match tokio::time::timeout(HOST_RECEIPT, receive.recv()).await {
        Ok(Some(Ok(Some(Input::Delivered { operation_id: id })))) if id == operation_id => {
            client::acknowledge(&call, false).await;
        }
        Ok(Some(Ok(Some(Input::Cancel { operation_id: id })))) if id == operation_id => {
            let status = if cancel(&call).await {
                FinalStatus::Aborted
            } else {
                FinalStatus::Unknown
            };
            let _ = emit(&terminal(operation_id, status, None));
        }
        _ => {
            cancel(&call).await;
        }
    }
}

async fn watch_presence(
    version: u32,
    profile_dir: String,
    snapshot: dsh_bridge::presence::Snapshot,
    mut receive: mpsc::Receiver<io::Result<Option<Input>>>,
) {
    use crate::dsh_bridge::presence::{Reply, VERSION};
    use crate::ipc::{self, MessageReader};

    if version != VERSION || !snapshot.is_valid() {
        reject("unsupportedVersion");
        return;
    }
    let permit = match Permissions::local().permit(&profile_dir) {
        Ok(Some(permit)) => permit,
        Ok(None) => return reject("profileDisabled"),
        Err(_) => return reject("invalidProfile"),
    };
    let (reader, mut writer) = match client::watch_connection(permit, snapshot).await {
        Ok(connection) => connection,
        Err(reason) => return reject(reason),
    };
    let mut reader = MessageReader::new(reader);
    loop {
        tokio::select! {
            biased;
            reply = reader.read::<Reply>() => {
                let Ok(Some(reply)) = reply else { break };
                let done = !matches!(reply, Reply::Watching);
                let mut bytes = serde_json::to_vec(&reply).expect("a fixed watch reply serializes");
                bytes.push(b'\n');
                if write(&bytes).is_err() || done {
                    break;
                }
            }
            frame = receive.recv() => {
                let Some(Ok(Some(Input::WatchSnapshot(snapshot)))) = frame else { break };
                if !snapshot.is_valid() || !matches!(
                    tokio::time::timeout(HOST_RECEIPT, ipc::write_msg(&mut writer, &snapshot)).await,
                    Ok(Ok(()))
                ) {
                    break;
                }
            }
        }
    }
}

async fn serve_settings(
    version: u32,
    profile_dir: String,
    mut receive: mpsc::Receiver<io::Result<Option<Input>>>,
) {
    use takeover::{Error, HostFrame, LinkVersion, Role};
    use tokio::io::AsyncWriteExt;

    let permissions = Permissions::local();
    let Some(requested) = LinkVersion::from_wire(version) else {
        return reject(Error::Unsupported.as_str());
    };
    let Ok(Some(permit)) = permissions.permit(&profile_dir) else {
        return reject(Error::NotAuthorized.as_str());
    };
    let (mut reader, mut writer, version) =
        match client::settings_connection(Role::Host, requested).await {
            Ok(connection) => connection,
            Err(error) => return reject(error.as_str()),
        };
    let Ok(frame) = dsh_bridge::frame(&permit) else {
        return reject(Error::NotAuthorized.as_str());
    };
    let ready = tokio::time::timeout(takeover::HANDSHAKE_TIMEOUT, async {
        writer.write_all(&frame).await?;
        writer.flush().await?;
        reader.read::<HostFrame>().await
    });
    match ready.await {
        Ok(Ok(Some(HostFrame::SettingsReady))) => {}
        Ok(Ok(Some(HostFrame::Rejected { reason, .. }))) => return reject(reason.as_str()),
        _ => return reject(Error::HostUnavailable.as_str()),
    }
    if !permissions.is_current(&permit).unwrap_or(false) {
        return reject(Error::NotAuthorized.as_str());
    }
    if write_settings_frame(&HostFrame::SettingsReady).is_err() {
        return;
    }

    loop {
        tokio::select! {
            biased;
            request = reader.read::<HostFrame>() => {
                let Ok(Some(frame)) = request else { break };
                let HostFrame::SettingsRequest { catalog, .. } = &frame else { break };
                if !permissions.is_current(&permit).unwrap_or(false)
                    || (catalog.is_some() && version == LinkVersion::V1)
                    || write_settings_frame(&frame).is_err()
                {
                    break;
                }
            }
            response = receive.recv() => {
                let Some(Ok(Some(Input::SettingsResult(result)))) = response else { break };
                if !permissions.is_current(&permit).unwrap_or(false) {
                    break;
                }
                let Ok(frame) = dsh_bridge::frame(&result) else { break };
                let sent = tokio::time::timeout(takeover::HANDSHAKE_TIMEOUT, async {
                    writer.write_all(&frame).await?;
                    writer.flush().await
                }).await;
                if !matches!(sent, Ok(Ok(()))) {
                    break;
                }
            }
        }
    }
}

fn write_settings_frame(frame: &takeover::HostFrame) -> io::Result<()> {
    write(&dsh_bridge::frame(frame)?)
}

async fn cancel(call: &Call) -> bool {
    // Persist first so a cancellation racing daemon replacement can still be consumed there.
    let persisted = call.persist_cancellation().is_ok();
    if client::acknowledge(call, true).await {
        call.forget_cancellation();
        return true;
    }
    persisted
}

fn reject(reason: &str) {
    let _ = emit(&Output::Rejected {
        reason: reason.into(),
        submitted: false,
    });
}

fn emit(output: &Output) -> io::Result<()> {
    write(&dsh_bridge::frame(output)?)
}

fn write(bytes: &[u8]) -> io::Result<()> {
    let mut out = io::stdout().lock();
    out.write_all(bytes)?;
    out.flush()
}

fn terminal(operation_id: Id, status: FinalStatus, reason: Option<&'static str>) -> Output {
    Output::Final {
        operation_id,
        status,
        reason,
        answers: None,
    }
}

#[derive(Deserialize)]
struct RenderedReply {
    action: String,
    channel: String,
    #[serde(default)]
    answers: Vec<RenderedAnswer>,
    #[serde(default)]
    user_annotations: Vec<serde_json::Value>,
    #[serde(default)]
    user_interjections: Vec<serde_json::Value>,
    directive: Option<serde_json::Value>,
}

#[derive(Deserialize)]
struct RenderedAnswer {
    question_index: usize,
    #[serde(default)]
    selected_indices: Vec<usize>,
    #[serde(default)]
    selected_options: Vec<String>,
    user_input: Option<String>,
    #[serde(default)]
    files: Vec<String>,
    #[serde(default)]
    todo_ids: Vec<String>,
}

fn finish(ask: &dsh_bridge::Ask, outcome: Outcome) -> Output {
    let final_only = |status, reason| terminal(ask.operation_id, status, reason);
    let reply = match outcome {
        Outcome::Cancelled => return final_only(FinalStatus::Aborted, None),
        Outcome::Ask(outcome) if outcome.exit_code != 0 => {
            return final_only(FinalStatus::Unavailable, Some("noAnswerChannel"));
        }
        Outcome::Ask(outcome) => serde_json::from_str::<RenderedReply>(&outcome.stdout).ok(),
        _ => None,
    };
    let invalid = || final_only(FinalStatus::Unknown, Some("invalidDaemonResult"));
    let Some(reply) = reply else {
        return invalid();
    };
    match reply.action.as_str() {
        "cancel" if reply.answers.is_empty() => final_only(FinalStatus::Cancel, None),
        "auto_reply" if reply.answers.is_empty() => match reply.channel.as_str() {
            "away" => final_only(FinalStatus::AutoReply, Some("away")),
            "mute" => final_only(FinalStatus::AutoReply, Some("mute")),
            _ => invalid(),
        },
        "answer"
            if reply.user_annotations.is_empty()
                && reply.user_interjections.is_empty()
                && reply.directive.is_none() =>
        {
            let mut seen = HashSet::new();
            let mut answers = Vec::new();
            for answer in reply.answers {
                let Some(question) = ask.questions.get(answer.question_index) else {
                    return invalid();
                };
                let mut indices = HashSet::new();
                if !seen.insert(answer.question_index)
                    || !answer.files.is_empty()
                    || !answer.todo_ids.is_empty()
                    || answer.selected_indices.len() != answer.selected_options.len()
                    || answer
                        .selected_indices
                        .iter()
                        .zip(answer.selected_options)
                        .any(|(&index, label)| {
                            !indices.insert(index)
                                || question
                                    .options
                                    .get(index)
                                    .is_none_or(|option| option.label != label)
                        })
                    || answer
                        .user_input
                        .as_deref()
                        .is_some_and(|text| !dsh_bridge::valid_text(text))
                    || (indices.is_empty() && answer.user_input.is_none())
                    || (!question.multi_select.unwrap_or(false)
                        && indices.len() + usize::from(answer.user_input.is_some()) > 1)
                {
                    return invalid();
                }
                answers.push(FinalAnswer {
                    question_index: answer.question_index,
                    selected_indices: answer.selected_indices,
                    custom: answer.user_input,
                });
            }
            Output::Final {
                operation_id: ask.operation_id,
                status: FinalStatus::Answer,
                reason: None,
                answers: Some(answers),
            }
        }
        _ => invalid(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{json, Value};

    #[test]
    fn emits_the_shared_terminal_shapes_without_promoting_an_automatic_reply() {
        let fixture: Value =
            serde_json::from_str(include_str!("../../../scripts/fixtures/dsh-bridge-v1.json"))
                .unwrap();
        let Input::Ask(ask) = serde_json::from_value::<Input>(fixture["ask"].clone()).unwrap()
        else {
            panic!("expected ask");
        };
        let output = |value: Value| {
            let rendered = Outcome::Ask(crate::app::RenderOutcome {
                stdout: value.to_string(),
                stderr: None,
                exit_code: 0,
            });
            serde_json::to_value(finish(&ask, rendered)).unwrap()
        };
        assert_eq!(
            output(json!({"action":"auto_reply","channel":"mute","status":"guidance"})),
            fixture["autoReply"]
        );
        assert_eq!(
            output(json!({"action":"auto_reply","channel":"away","status":"guidance"}))["reason"],
            "away"
        );
        assert_eq!(
            output(json!({"action":"cancel","channel":"popup"})),
            fixture["humanCancel"]
        );
        assert_eq!(
            output(json!({
                "action":"answer","channel":"popup","answers":[{
                    "question_index":0,"selected_indices":[1],"selected_options":["截图"],"user_input":"补充文字"
                }]
            })),
            fixture["answer"]
        );
        assert_eq!(
            output(json!({
                "action":"answer","channel":"popup","answers":[{
                    "question_index":0,"selected_indices":[1],"selected_options":["日志"]
                }]
            }))["status"],
            "unknown"
        );
    }
}
