//! DSH recovery exchanges never use a fingerprint-bearing Hello.

use super::*;
use crate::daemon::recovery::{Call, ClientOperation, Event, VERSION as RECOVERY_VERSION};
use crate::dsh_bridge::{Ask, Permit, VERSION};
use tokio::io::AsyncWriteExt;

const PREFLIGHT: Duration = Duration::from_secs(4);
const RECONNECT: Duration = Duration::from_secs(12);
const RECEIPT: Duration = Duration::from_secs(3);

pub(crate) struct Connection {
    reader: Reader,
    writer: OwnedWriteHalf,
}

#[derive(Clone, Copy)]
enum ConnectError {
    Absent,
    Unavailable,
    Unsupported,
    Draining,
}

impl ConnectError {
    fn reason(self) -> &'static str {
        match self {
            Self::Absent | Self::Unavailable => "daemonUnavailable",
            Self::Unsupported => "unsupportedDaemon",
            Self::Draining => "daemonUpdating",
        }
    }
}

pub(crate) async fn watch_connection(
    permit: Permit,
    snapshot: crate::dsh_bridge::presence::Snapshot,
) -> Result<(Reader, OwnedWriteHalf), &'static str> {
    tokio::time::timeout(PREFLIGHT, async {
        let (mut reader, mut writer) = connect_split_unchecked()
            .await
            .map_err(|_| "daemonUnavailable")?;
        ipc::write_msg(&mut writer, &ClientMsg::Status)
            .await
            .map_err(|_| "daemonUnavailable")?;
        let status = read_status_response(&mut reader)
            .await
            .map_err(|_| "daemonUnavailable")?;
        validate_fixture_peer(&status).map_err(|_| "daemonUnavailable")?;
        let version = crate::dsh_bridge::presence::VERSION;
        if status.dsh_watch_version != version {
            return Err("unsupportedDaemon");
        }
        if status.draining {
            return Err("daemonUpdating");
        }
        ipc::write_msg(
            &mut writer,
            &ClientMsg::DshWatch {
                version,
                permit,
                snapshot,
            },
        )
        .await
        .map_err(|_| "daemonUnavailable")?;
        Ok((reader, writer))
    })
    .await
    .unwrap_or(Err("daemonUnavailable"))
}

impl Connection {
    pub(crate) async fn preflight() -> Result<Self, &'static str> {
        let result = tokio::time::timeout(PREFLIGHT, async {
            match Self::connect().await {
                Err(ConnectError::Absent) => {}
                result => return result,
            }
            let _spawn_guard = acquire_spawn_lock()
                .await
                .ok_or(ConnectError::Unavailable)?;
            match Self::connect().await {
                Err(ConnectError::Absent) => {}
                result => return result,
            }
            spawn::spawn_detached(spawn::SpawnPolicy::ReuseAlive)
                .await
                .map_err(|_| ConnectError::Unavailable)?;
            loop {
                match Self::connect().await {
                    Err(ConnectError::Absent | ConnectError::Draining) => {
                        tokio::time::sleep(Duration::from_millis(50)).await;
                    }
                    result => return result,
                }
            }
        })
        .await;
        result
            .unwrap_or(Err(ConnectError::Unavailable))
            .map_err(ConnectError::reason)
    }

    async fn connect() -> Result<Self, ConnectError> {
        let (mut reader, mut writer) = connect_split_unchecked().await.map_err(|error| {
            if diagnostics::is_not_running(&error) {
                ConnectError::Absent
            } else {
                ConnectError::Unavailable
            }
        })?;
        ipc::write_msg(&mut writer, &ClientMsg::Status)
            .await
            .map_err(|_| ConnectError::Unavailable)?;
        let status = read_status_response(&mut reader)
            .await
            .map_err(|_| ConnectError::Unavailable)?;
        validate_fixture_peer(&status).map_err(|_| ConnectError::Unavailable)?;
        if status.dsh_bridge_version != VERSION || status.recovery_version != RECOVERY_VERSION {
            return Err(ConnectError::Unsupported);
        }
        if status.draining {
            return Err(ConnectError::Draining);
        }
        // Status and the extension must use the same socket. A replacement may be older.
        Ok(Self { reader, writer })
    }

    async fn write(&mut self, operation: ClientOperation) -> std::io::Result<()> {
        recovery::write_operation(&mut self.writer, operation).await
    }

    async fn read(&mut self) -> Option<Event> {
        match ipc::read_msg::<_, ServerMsg>(&mut self.reader)
            .await
            .ok()??
        {
            ServerMsg::Recovery {
                version: RECOVERY_VERSION,
                event,
            } => serde_json::from_value(event).ok(),
            _ => None,
        }
    }

    /// From the first possible IPC write onward only this Call can be reconciled.
    pub(crate) async fn submit(
        mut self,
        call: &Call,
        permit: Permit,
        ask: &Ask,
        mut accept: impl FnMut(&str) -> bool,
    ) -> Option<Event> {
        let operation = recovery::operation_message(ClientOperation::DshSubmit {
            call: call.clone(),
            permit,
            ask: Box::new(ask.clone()),
        });
        let mut frame = match operation.and_then(|message| Ok(serde_json::to_vec(&message)?)) {
            Ok(frame) => frame,
            Err(_) => {
                return Some(Event::DshRejected {
                    reason: "invalidAsk".into(),
                })
            }
        };
        frame.push(b'\n');
        let deadline = tokio::time::Instant::now() + RECEIPT;
        // `write` is cancellation-safe. Until it writes any bytes, fallback cannot duplicate a card.
        let sent = match tokio::time::timeout_at(deadline, self.writer.write(&frame)).await {
            Ok(Ok(sent)) if sent > 0 => sent,
            _ => {
                return Some(Event::DshRejected {
                    reason: "daemonUnavailable".into(),
                })
            }
        };
        let mut event = tokio::time::timeout_at(deadline, async {
            self.writer.write_all(&frame[sent..]).await.ok()?;
            self.writer.flush().await.ok()?;
            self.read().await
        })
        .await
        .ok()
        .flatten();
        let mut accepted = false;
        let mut reconciling = None;
        loop {
            match event {
                Some(Event::Accepted { request_id }) if request_id == call.id => {
                    if !accepted && !accept(&request_id) {
                        return None;
                    }
                    accepted = true;
                    reconciling = None;
                }
                Some(Event::Final { .. }) => {
                    if !accepted && !accept(&call.id) {
                        return None;
                    }
                    return event;
                }
                Some(Event::DshRejected { .. }) if !accepted && reconciling.is_none() => {
                    return event
                }
                _ => {
                    let deadline =
                        *reconciling.get_or_insert_with(|| tokio::time::Instant::now() + RECONNECT);
                    let reconnect = tokio::time::timeout_at(deadline, async {
                        loop {
                            let retry = tokio::time::timeout(RECEIPT, async {
                                let mut connection = Self::connect().await?;
                                connection
                                    .write(ClientOperation::Resume { call: call.clone() })
                                    .await
                                    .map_err(|_| ConnectError::Unavailable)?;
                                match connection.read().await {
                                    Some(
                                        event @ (Event::Accepted { .. } | Event::Final { .. }),
                                    ) => Ok((connection, event)),
                                    _ => Err(ConnectError::Unavailable),
                                }
                            })
                            .await;
                            match retry {
                                Ok(Ok(ready)) => return Some(ready),
                                Ok(Err(ConnectError::Unsupported)) => return None,
                                _ => tokio::time::sleep(Duration::from_millis(150)).await,
                            }
                        }
                    })
                    .await
                    .ok()
                    .flatten();
                    let (connection, recovered) = reconnect?;
                    self = connection;
                    event = Some(recovered);
                    continue;
                }
            }
            // A live, accepted call can wait indefinitely for the human.
            event = self.read().await;
        }
    }
}

pub(crate) async fn acknowledge(call: &Call, cancel: bool) -> bool {
    let operation = if cancel {
        ClientOperation::Cancel { call: call.clone() }
    } else {
        ClientOperation::Delivered { call: call.clone() }
    };
    let result = tokio::time::timeout(RECEIPT, async {
        let mut connection = Connection::connect().await.ok()?;
        connection.write(operation).await.ok()?;
        connection.read().await
    })
    .await
    .ok()
    .flatten();
    matches!(result, Some(Event::Updated))
}
