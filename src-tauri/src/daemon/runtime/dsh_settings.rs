use super::{Ordering, Reader, ServerState, Writer};
use crate::dsh_bridge::takeover::{
    DesktopRequest, Error, Frames, HostFrame, HostResult, LinkVersion, Reply, Role,
    HANDSHAKE_TIMEOUT, REQUEST_TIMEOUT,
};
use crate::dsh_bridge::{self, Id, Permissions, Permit};
use std::collections::{HashMap, HashSet};
use std::future::{poll_fn, Future};
use std::pin::pin;
use std::sync::{atomic::AtomicBool, Arc, Mutex};
use std::task::Poll;
use tokio::io::AsyncWriteExt;
use tokio::sync::{mpsc, oneshot};
use tokio::time::{timeout, timeout_at, Instant};

#[derive(Default)]
pub(super) struct Connections(Mutex<HashMap<String, Entry>>);

struct Entry {
    permit: Permit,
    generation: Id,
    version: LinkVersion,
    jobs: mpsc::Sender<Job>,
    _lifetime: oneshot::Sender<()>,
}

struct Job {
    request_id: Id,
    frame: Vec<u8>,
    writing: bool,
    deadline: Instant,
    dispatch_started: Arc<AtomicBool>,
    reply: oneshot::Sender<Reply>,
}

impl Connections {
    fn open(
        &self,
        permit: &Permit,
        version: LinkVersion,
    ) -> (Id, mpsc::Receiver<Job>, oneshot::Receiver<()>) {
        let generation = Id::new();
        let (jobs, pending) = mpsc::channel(1);
        let (lifetime, replaced) = oneshot::channel();
        self.0.lock().unwrap().insert(
            permit.profile_dir.clone(),
            Entry {
                permit: permit.clone(),
                generation,
                version,
                jobs,
                _lifetime: lifetime,
            },
        );
        (generation, pending, replaced)
    }

    fn close(&self, permit: &Permit, generation: Id) {
        let mut entries = self.0.lock().unwrap();
        if entries
            .get(&permit.profile_dir)
            .is_some_and(|entry| entry.generation == generation)
        {
            entries.remove(&permit.profile_dir);
        }
    }

    pub(super) fn refresh(&self) {
        let mut entries = self.0.lock().unwrap();
        if entries.is_empty() {
            return;
        }
        let authorized: HashSet<_> = dsh_bridge::presence::authorized_profiles()
            .into_iter()
            .collect();
        entries.retain(|path, entry| {
            authorized.contains(&(path.clone(), entry.permit.binding_id, entry.permit.epoch))
        });
    }

    fn queue(&self, permit: &Permit, required: LinkVersion, job: Job) -> Result<Id, Error> {
        let entries = self.0.lock().unwrap();
        let entry = entries
            .get(&permit.profile_dir)
            .filter(|entry| entry.permit == *permit)
            .ok_or(Error::HostUnavailable)?;
        if entry.version < required {
            return Err(Error::Unsupported);
        }
        entry
            .jobs
            .try_send(job)
            .map_err(|_| Error::HostUnavailable)?;
        Ok(entry.generation)
    }

    fn current(&self, permit: &Permit, generation: Id) -> bool {
        self.0
            .lock()
            .unwrap()
            .get(&permit.profile_dir)
            .is_some_and(|entry| entry.generation == generation)
    }

    async fn request(
        &self,
        permissions: &Permissions,
        version: LinkVersion,
        request: DesktopRequest,
    ) -> Reply {
        check_permission(permissions, &request.permit)?;
        let required = request.required_version()?;
        if version < required {
            return Err(Error::Unsupported);
        }
        let DesktopRequest {
            permit,
            change,
            catalog,
        } = request;
        let request_id = Id::new();
        let writing = change.is_some();
        let frame = dsh_bridge::frame(&HostFrame::SettingsRequest {
            request_id,
            change,
            catalog,
        })
        .map_err(|_| Error::InvalidConfig)?;
        let (reply, result) = oneshot::channel();
        let deadline = Instant::now() + REQUEST_TIMEOUT;
        let dispatch_started = Arc::new(AtomicBool::new(false));
        let generation = self.queue(
            &permit,
            required,
            Job {
                request_id,
                frame,
                writing,
                deadline,
                dispatch_started: dispatch_started.clone(),
                reply,
            },
        )?;
        let response = timeout_at(deadline, result).await;
        let may_have_saved = writing && dispatch_started.load(Ordering::SeqCst);
        let interrupted = Error::interrupted(may_have_saved);
        if check_permission(permissions, &permit).is_err() {
            return Err(if may_have_saved {
                Error::Uncertain
            } else {
                Error::NotAuthorized
            });
        }
        if !self.current(&permit, generation) {
            return Err(interrupted);
        }
        let reply = response
            .ok()
            .and_then(Result::ok)
            .unwrap_or(Err(interrupted));
        if required == LinkVersion::V1 {
            reply.map(crate::dsh_bridge::takeover::Snapshot::without_catalog)
        } else {
            reply
        }
    }

    async fn send_to_host(
        &self,
        permissions: &Permissions,
        permit: &Permit,
        generation: Id,
        writer: &mut Writer,
        frame: &[u8],
        job: Option<&Job>,
    ) -> Result<(), Error> {
        let mut write = pin!(async {
            writer.write_all(frame).await?;
            writer.flush().await
        });
        poll_fn(|cx| {
            // A blocked socket must recheck both fences before it can finish a partial frame.
            // Neither permission mutations nor profile replacement wait on socket backpressure.
            let _grant = match permissions.admit(permit) {
                Ok(Some(grant)) => grant,
                Ok(None) => return Poll::Ready(Err(Error::NotAuthorized)),
                Err(_) => {
                    return Poll::Ready(Err(check_permission(permissions, permit)
                        .err()
                        .unwrap_or(Error::HostUnavailable)))
                }
            };
            let entries = self.0.lock().unwrap();
            if !entries
                .get(&permit.profile_dir)
                .is_some_and(|entry| entry.generation == generation)
            {
                return Poll::Ready(Err(Error::HostUnavailable));
            }
            if let Some(job) = job {
                job.dispatch_started.store(true, Ordering::SeqCst);
                if Instant::now() >= job.deadline || job.reply.is_closed() {
                    return Poll::Ready(Err(Error::HostUnavailable));
                }
            }
            write.as_mut().poll(cx).map_err(|_| Error::HostUnavailable)
        })
        .await
    }
}

fn check_permission(permissions: &Permissions, permit: &Permit) -> Result<(), Error> {
    if permissions.is_current(permit).unwrap_or(false) {
        Ok(())
    } else {
        Err(Error::NotAuthorized)
    }
}

fn accepting(state: &ServerState) -> bool {
    !state.draining.load(Ordering::SeqCst) && !state.closing.load(Ordering::SeqCst)
}

async fn send(writer: &mut Writer, value: &impl serde::Serialize) -> std::io::Result<()> {
    let frame = dsh_bridge::frame(value)?;
    writer.write_all(&frame).await?;
    writer.flush().await
}

pub(super) async fn handle(
    reader: Reader,
    mut writer: Writer,
    state: &ServerState,
    role: Role,
    version: LinkVersion,
) {
    let mut reader = Frames::new(reader);
    let permissions = Permissions::local();
    match role {
        Role::Host => {
            if let Ok(Ok(Some(permit))) = timeout(HANDSHAKE_TIMEOUT, reader.read::<Permit>()).await
            {
                host(reader, writer, state, &permissions, &permit, version).await;
            }
        }
        Role::Desktop => {
            let request = timeout(HANDSHAKE_TIMEOUT, reader.read::<DesktopRequest>()).await;
            let result = match request {
                Ok(Ok(Some(request))) if accepting(state) => {
                    // The GUI checks this too, but the daemon is the last gate before forwarding.
                    if request.change.is_some()
                        && crate::development::routing::require_config_writes().is_err()
                    {
                        Err(Error::NotAuthorized)
                    } else {
                        state
                            .dsh_settings
                            .request(&permissions, version, request)
                            .await
                    }
                }
                Ok(Ok(None)) => return,
                Ok(Ok(Some(_))) | Err(_) => Err(Error::HostUnavailable),
                Ok(Err(_)) => Err(Error::InvalidConfig),
            };
            let _ = timeout(HANDSHAKE_TIMEOUT, send(&mut writer, &result)).await;
        }
    }
}

async fn host(
    mut reader: Frames<Reader>,
    mut writer: Writer,
    state: &ServerState,
    permissions: &Permissions,
    permit: &Permit,
    version: LinkVersion,
) {
    let links = &state.dsh_settings;
    let admission = match permissions.admit(permit) {
        Ok(Some(grant)) if accepting(state) => {
            let opened = links.open(permit, version);
            drop(grant);
            Ok(opened)
        }
        Ok(None) => Err(Error::NotAuthorized),
        _ => Err(Error::HostUnavailable),
    };
    let (generation, mut pending, mut replaced) = match admission {
        Ok(opened) => opened,
        Err(reason) => {
            let rejection = HostFrame::Rejected {
                reason,
                submitted: false,
            };
            let _ = timeout(HANDSHAKE_TIMEOUT, send(&mut writer, &rejection)).await;
            return;
        }
    };

    let connection = async {
        let ready = dsh_bridge::frame(&HostFrame::SettingsReady)
            .expect("ready fits the settings frame limit");
        timeout(
            HANDSHAKE_TIMEOUT,
            links.send_to_host(permissions, permit, generation, &mut writer, &ready, None),
        )
        .await
        .ok()?
        .ok()?;
        loop {
            let job = tokio::select! {
                biased;
                stale = reader.read::<HostResult>() => {
                    // A result may arrive after its request timed out. UUIDs are never reused.
                    let _ = stale.ok()??.into_reply()?;
                    continue;
                }
                job = pending.recv() => job?,
            };
            if job.reply.is_closed() || Instant::now() >= job.deadline {
                continue;
            }
            if !accepting(state) {
                let _ = job.reply.send(Err(Error::HostUnavailable));
                continue;
            }
            let interrupted = Error::interrupted(job.writing);
            let write_deadline = job.deadline.min(Instant::now() + HANDSHAKE_TIMEOUT);
            let sent = timeout_at(
                write_deadline,
                links.send_to_host(
                    permissions,
                    permit,
                    generation,
                    &mut writer,
                    &job.frame,
                    Some(&job),
                ),
            )
            .await;
            match sent {
                Ok(Ok(())) => {}
                Ok(Err(Error::NotAuthorized)) => {
                    let _ = job.reply.send(Err(Error::NotAuthorized));
                    break;
                }
                _ => {
                    let _ = job.reply.send(Err(interrupted));
                    break;
                }
            }
            match timeout_at(job.deadline, read_result(&mut reader, job.request_id)).await {
                Ok(Some(result)) => {
                    let _ = job.reply.send(result);
                }
                Ok(None) => break,
                Err(_) => {
                    let _ = job.reply.send(Err(interrupted));
                }
            }
        }
        Some(())
    };
    tokio::select! {
        biased;
        _ = &mut replaced => {}
        _ = connection => {}
    }
    links.close(permit, generation);
}

async fn read_result(reader: &mut Frames<Reader>, request_id: Id) -> Option<Reply> {
    loop {
        let received = reader.read::<HostResult>().await.ok()??;
        let id = received.request_id;
        let reply = received.into_reply()?;
        if id == request_id {
            return Some(reply);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::dsh_bridge::takeover::{Catalog, Change, Config, Snapshot};
    use serde_json::{json, Value};
    use tokio::io::{duplex, split, BufReader, DuplexStream, ReadHalf, WriteHalf};

    struct Host {
        events: Frames<BufReader<ReadHalf<DuplexStream>>>,
        replies: WriteHalf<DuplexStream>,
        task: tokio::task::JoinHandle<()>,
    }

    impl Host {
        async fn connect(
            state: &Arc<ServerState>,
            permissions: &Arc<Permissions>,
            permit: &Permit,
            version: LinkVersion,
        ) -> Self {
            let (daemon, helper) = duplex(4096);
            let (reader, writer) = split(daemon);
            let (reader_to_helper, replies) = split(helper);
            let reader: Reader = Box::new(BufReader::new(reader));
            let state = state.clone();
            let permissions = permissions.clone();
            let permit = permit.clone();
            let task = tokio::spawn(async move {
                host(
                    Frames::new(reader),
                    Box::new(writer),
                    &state,
                    &permissions,
                    &permit,
                    version,
                )
                .await;
            });
            let mut events = Frames::new(BufReader::new(reader_to_helper));
            assert_eq!(
                events.read::<Value>().await.unwrap(),
                Some(json!({"type": "settingsReady"}))
            );
            Self {
                events,
                replies,
                task,
            }
        }

        async fn request(&mut self, writing: bool) -> Id {
            let frame = self.events.read::<Value>().await.unwrap().unwrap();
            let request_id = serde_json::from_value(frame["requestId"].clone()).unwrap();
            assert_eq!(
                frame,
                json!({
                    "type": "settingsRequest", "requestId": request_id,
                    "change": writing.then(|| Change { revision: "opaque-revision".into(), config: config() }),
                })
            );
            request_id
        }

        async fn reply(&mut self, request_id: Id, revision: &str) {
            self.reply_snapshot(
                request_id,
                Snapshot {
                    revision: revision.into(),
                    config: config(),
                    sessions: vec![],
                    next_cursor: None,
                },
            )
            .await;
        }

        async fn reply_snapshot(&mut self, request_id: Id, snapshot: Snapshot) {
            let response = HostResult {
                request_id,
                snapshot: Some(snapshot),
                error: None,
            };
            self.replies
                .write_all(&dsh_bridge::frame(&response).unwrap())
                .await
                .unwrap();
        }
    }

    fn config() -> Config {
        Config {
            enabled: true,
            session_ids: Some(vec![]),
            confirm_stop: false,
        }
    }

    fn authorized(permissions: &Permissions, path: &std::path::Path) -> Permit {
        std::fs::create_dir(path).unwrap();
        let path = dsh_bridge::canonical_directory(path.to_str().unwrap()).unwrap();
        permissions.set(&path, true).unwrap();
        permissions.permit(&path).unwrap().unwrap()
    }

    fn request(permit: &Permit, writing: bool) -> DesktopRequest {
        DesktopRequest {
            permit: permit.clone(),
            change: writing.then(|| Change {
                revision: "opaque-revision".into(),
                config: config(),
            }),
            catalog: None,
        }
    }

    #[tokio::test]
    async fn daemon_accepts_both_roles_and_versions_after_status_on_the_same_socket() {
        use super::super::{control_loop, Control};
        use crate::ipc::{self, ClientMsg, ServerMsg};

        let root = tempfile::tempdir().unwrap();
        let state = super::super::test_state(root.path());
        for (negotiate, role, requested) in [
            (false, Role::Host, LinkVersion::V2),
            (true, Role::Host, LinkVersion::V1),
            (true, Role::Host, LinkVersion::V2),
            (false, Role::Desktop, LinkVersion::V1),
            (true, Role::Desktop, LinkVersion::V1),
            (true, Role::Desktop, LinkVersion::V2),
        ] {
            let (daemon, client) = duplex(64 * 1024);
            let (daemon_reader, daemon_writer) = split(daemon);
            let mut reader: Reader = Box::new(BufReader::new(daemon_reader));
            let mut writer: Writer = Box::new(daemon_writer);
            let (client_reader, mut client_writer) = split(client);
            let client = async {
                if negotiate {
                    ipc::write_msg(&mut client_writer, &ClientMsg::Status)
                        .await
                        .unwrap();
                    let mut client_reader = BufReader::new(client_reader);
                    let Some(ServerMsg::Status(status)) =
                        ipc::read_msg(&mut client_reader).await.unwrap()
                    else {
                        panic!("missing Status reply");
                    };
                    assert_eq!(status.dsh_settings_version, 1);
                    assert_eq!(status.dsh_settings_catalog_version, 1);
                }
                ipc::write_msg(
                    &mut client_writer,
                    &ClientMsg::DshSettings {
                        role,
                        version: requested as u32,
                    },
                )
                .await
                .unwrap();
            };
            let (control, ()) =
                tokio::join!(control_loop(&mut reader, &mut writer, &state), client);
            match (negotiate, control) {
                (false, Control::PassiveClosed) => {}
                (true, Control::DshSettings(accepted_role, version)) => {
                    assert_eq!(accepted_role, role);
                    assert_eq!(version, requested);
                }
                _ => panic!("unexpected Settings admission"),
            }
        }
    }

    #[tokio::test(start_paused = true)]
    async fn catalog_reaches_only_v2_hosts_and_legacy_reads_keep_the_wire_shape() {
        let root = tempfile::tempdir().unwrap();
        let permissions = Arc::new(Permissions::in_directory(root.path()));
        let state = super::super::test_state(root.path());
        state.draining.store(false, Ordering::SeqCst);
        let permit = authorized(&permissions, &root.path().join("profile"));
        let catalog_request = |writing| {
            let mut request = request(&permit, writing);
            request.catalog = Some(Catalog {
                query: "".into(),
                cursor: Some("opaque:2".into()),
                session_ids: Some(vec![]),
            });
            request
        };
        let links = &state.dsh_settings;
        let mut old = Host::connect(&state, &permissions, &permit, LinkVersion::V1).await;
        assert_eq!(
            links
                .request(&permissions, LinkVersion::V2, catalog_request(false))
                .await
                .unwrap_err(),
            Error::Unsupported,
        );
        assert!(timeout(
            std::time::Duration::from_millis(1),
            old.events.read::<Value>()
        )
        .await
        .is_err());
        let legacy_read = links.request(&permissions, LinkVersion::V1, request(&permit, false));
        let legacy_host = async {
            let id = old.request(false).await;
            old.reply(id, "v1-host").await;
        };
        let (reply, ()) = tokio::join!(legacy_read, legacy_host);
        assert_eq!(reply.unwrap().revision, "v1-host");

        let mut new = Host::connect(&state, &permissions, &permit, LinkVersion::V2).await;
        old.task.await.unwrap();
        for (version, writing, expected) in [
            (LinkVersion::V1, false, Error::Unsupported),
            (LinkVersion::V2, true, Error::InvalidConfig),
        ] {
            assert_eq!(
                links
                    .request(&permissions, version, catalog_request(writing))
                    .await
                    .unwrap_err(),
                expected,
            );
        }
        let snapshot = json!({
            "revision": "v2-host", "config": config(), "nextCursor": "opaque:3",
            "sessions": [{"sessionId": "one", "title": "Title", "workspace": "Workspace",
                "workspaceId": "ws", "workspacePath": "/workspace"}],
        });
        let legacy_read = links.request(&permissions, LinkVersion::V1, request(&permit, false));
        let v2_host = async {
            let id = new.request(false).await;
            new.reply_snapshot(id, serde_json::from_value(snapshot.clone()).unwrap())
                .await;
        };
        let (reply, ()) = tokio::join!(legacy_read, v2_host);
        assert_eq!(
            serde_json::to_value(reply.unwrap()).unwrap(),
            json!({
                "revision": "v2-host", "config": config(),
                "sessions": [{"sessionId": "one", "title": "Title", "workspace": "Workspace"}],
            })
        );

        let paged_read = links.request(&permissions, LinkVersion::V2, catalog_request(false));
        let v2_host = async {
            let frame = new.events.read::<Value>().await.unwrap().unwrap();
            let id: Id = serde_json::from_value(frame["requestId"].clone()).unwrap();
            assert_eq!(
                frame,
                json!({
                    "type": "settingsRequest", "requestId": id, "change": null,
                    "catalog": {"query": "", "cursor": "opaque:2", "sessionIds": []},
                })
            );
            new.reply_snapshot(id, serde_json::from_value(snapshot.clone()).unwrap())
                .await;
        };
        let (reply, ()) = tokio::join!(paged_read, v2_host);
        assert_eq!(serde_json::to_value(reply.unwrap()).unwrap(), snapshot);
    }

    #[tokio::test(start_paused = true)]
    async fn replacement_is_profile_local_and_cannot_receive_an_old_pending_request() {
        let root = tempfile::tempdir().unwrap();
        let permissions = Arc::new(Permissions::in_directory(root.path()));
        let state = super::super::test_state(root.path());
        state.draining.store(false, Ordering::SeqCst);
        let a = authorized(&permissions, &root.path().join("a"));
        let b = authorized(&permissions, &root.path().join("b"));
        let mut old = Host::connect(&state, &permissions, &a, LinkVersion::V1).await;
        let mut other = Host::connect(&state, &permissions, &b, LinkVersion::V1).await;
        let caller = state
            .dsh_settings
            .request(&permissions, LinkVersion::V1, request(&a, true));
        let replacements = async {
            old.request(true).await;
            let new = Host::connect(&state, &permissions, &a, LinkVersion::V1).await;
            old.task.await.unwrap();
            new
        };
        let (result, mut new) = tokio::join!(caller, replacements);
        assert_eq!(result.unwrap_err(), Error::Uncertain);

        let caller = state
            .dsh_settings
            .request(&permissions, LinkVersion::V1, request(&a, false));
        let another = state
            .dsh_settings
            .request(&permissions, LinkVersion::V1, request(&b, false));
        let responses = async {
            let from_a = new.request(false).await;
            let from_b = other.request(false).await;
            new.reply(from_b, "wrong-link").await;
            new.reply(from_a, "new-a").await;
            other.reply(from_b, "still-b").await;
        };
        let (a_result, b_result, ()) = tokio::join!(caller, another, responses);
        assert_eq!(a_result.unwrap().revision, "new-a");
        assert_eq!(b_result.unwrap().revision, "still-b");
    }

    #[tokio::test(start_paused = true)]
    async fn revoked_generation_is_rejected_before_dispatch_and_after_the_host_replies() {
        let root = tempfile::tempdir().unwrap();
        let permissions = Arc::new(Permissions::in_directory(root.path()));
        let state = super::super::test_state(root.path());
        state.draining.store(false, Ordering::SeqCst);
        let permit = authorized(&permissions, &root.path().join("profile"));
        let mut current = Host::connect(&state, &permissions, &permit, LinkVersion::V1).await;
        let mut wrong = permit.clone();
        wrong.epoch = Id::new();
        assert_eq!(
            state
                .dsh_settings
                .request(&permissions, LinkVersion::V1, request(&wrong, false))
                .await
                .unwrap_err(),
            Error::NotAuthorized
        );
        let caller =
            state
                .dsh_settings
                .request(&permissions, LinkVersion::V1, request(&permit, true));
        let revoke = async {
            let id = current.request(true).await;
            permissions.set(&permit.profile_dir, false).unwrap();
            permissions.set(&permit.profile_dir, true).unwrap();
            current.reply(id, "revoked").await;
        };
        let (result, ()) = tokio::join!(caller, revoke);
        assert_eq!(result.unwrap_err(), Error::Uncertain);
        let new_permit = permissions.permit(&permit.profile_dir).unwrap().unwrap();
        assert_eq!(
            state
                .dsh_settings
                .request(&permissions, LinkVersion::V1, request(&new_permit, false))
                .await
                .unwrap_err(),
            Error::HostUnavailable
        );
    }

    #[tokio::test(start_paused = true)]
    async fn timeout_does_not_retry_a_write_and_the_same_link_accepts_a_later_read() {
        let root = tempfile::tempdir().unwrap();
        let permissions = Arc::new(Permissions::in_directory(root.path()));
        let state = super::super::test_state(root.path());
        state.draining.store(false, Ordering::SeqCst);
        let permit = authorized(&permissions, &root.path().join("profile"));
        let mut current = Host::connect(&state, &permissions, &permit, LinkVersion::V1).await;
        let caller =
            state
                .dsh_settings
                .request(&permissions, LinkVersion::V1, request(&permit, true));
        let (result, expired) = tokio::join!(caller, current.request(true));
        assert_eq!(result.unwrap_err(), Error::Uncertain);
        current.reply(expired, "stale-write").await;
        let caller =
            state
                .dsh_settings
                .request(&permissions, LinkVersion::V1, request(&permit, false));
        let followup = async {
            let id = current.request(false).await;
            assert_ne!(id, expired);
            current.reply(id, "actual-revision").await;
        };
        let (result, ()) = tokio::join!(caller, followup);
        assert_eq!(result.unwrap().revision, "actual-revision");
    }
}
