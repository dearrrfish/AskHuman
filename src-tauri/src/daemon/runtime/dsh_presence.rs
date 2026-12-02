use super::{broadcast_agents_state, ipc, Reader, ServerState, Writer};
use crate::dsh_bridge::presence::{
    authorized_profiles, read_snapshot, ProfileStatus, Reply, Snapshot,
};
use crate::dsh_bridge::{Id, Permissions, Permit};
use std::collections::BTreeMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::sync::oneshot;

const HANDSHAKE: Duration = Duration::from_secs(3);

#[derive(Default)]
pub(super) struct Profiles(Mutex<BTreeMap<String, Entry>>);

struct Entry {
    epoch: Id,
    generation: Id,
    status: ProfileStatus,
    replaced: Option<oneshot::Sender<Reply>>,
}

impl Profiles {
    fn reconcile(entries: &mut BTreeMap<String, Entry>, authorized: Vec<(String, Id, Id)>) -> bool {
        let mut current = BTreeMap::new();
        let mut changed = false;
        for (path, binding_id, epoch) in authorized {
            let entry = match entries.remove(&path) {
                Some(entry) if entry.epoch == epoch && entry.status.binding_id == binding_id => {
                    entry
                }
                removed => {
                    Self::invalidate(removed, Reply::Disconnected);
                    changed = true;
                    Entry {
                        epoch,
                        generation: Id::new(),
                        status: ProfileStatus::disconnected(&path, binding_id),
                        replaced: None,
                    }
                }
            };
            current.insert(path, entry);
        }
        changed |= !entries.is_empty();
        for (_, entry) in std::mem::replace(entries, current) {
            Self::invalidate(Some(entry), Reply::Disconnected);
        }
        changed
    }

    fn invalidate(entry: Option<Entry>, reason: Reply) {
        if let Some(sender) = entry.and_then(|entry| entry.replaced) {
            let _ = sender.send(reason);
        }
    }

    pub(super) fn refresh(&self) -> bool {
        Self::reconcile(&mut self.0.lock().unwrap(), authorized_profiles())
    }

    pub(super) fn snapshot(&self, route_available: bool) -> Vec<ProfileStatus> {
        let entries = self.0.lock().unwrap();
        authorized_profiles()
            .into_iter()
            .map(|(path, binding_id, epoch)| {
                let mut status = entries
                    .get(&path)
                    .filter(|entry| entry.epoch == epoch && entry.status.binding_id == binding_id)
                    .map(|entry| entry.status.clone())
                    .unwrap_or_else(|| ProfileStatus::disconnected(&path, binding_id));
                status.routing_enabled &= route_available;
                status
            })
            .collect()
    }

    fn open(&self, permit: &Permit, snapshot: Snapshot) -> (Id, oneshot::Receiver<Reply>) {
        let generation = Id::new();
        let (replaced, receiver) = oneshot::channel();
        let mut status = ProfileStatus::disconnected(&permit.profile_dir, permit.binding_id);
        status.connected = true;
        status.routing_enabled = snapshot.routing_enabled;
        status.sessions = snapshot.sessions;
        let mut entries = self.0.lock().unwrap();
        let old = entries.insert(
            permit.profile_dir.clone(),
            Entry {
                epoch: permit.epoch,
                generation,
                status,
                replaced: Some(replaced),
            },
        );
        Self::invalidate(old, Reply::Superseded);
        (generation, receiver)
    }

    fn update(&self, permit: &Permit, generation: Id, snapshot: Snapshot) -> bool {
        let mut entries = self.0.lock().unwrap();
        let Some(entry) = entries
            .get_mut(&permit.profile_dir)
            .filter(|entry| entry.generation == generation && entry.status.connected)
        else {
            return false;
        };
        let changed = entry.status.routing_enabled != snapshot.routing_enabled
            || entry.status.sessions != snapshot.sessions;
        entry.status.routing_enabled = snapshot.routing_enabled;
        entry.status.sessions = snapshot.sessions;
        changed
    }

    fn close(&self, permit: &Permit, generation: Id) -> bool {
        let mut entries = self.0.lock().unwrap();
        let Some(entry) = entries
            .get_mut(&permit.profile_dir)
            .filter(|entry| entry.generation == generation && entry.status.connected)
        else {
            return false;
        };
        entry.status.connected = false;
        entry.status.routing_enabled = false;
        entry.replaced = None;
        true
    }
}

pub(super) async fn handle(
    mut reader: Reader,
    mut writer: Writer,
    state: &Arc<ServerState>,
    permit: Permit,
    snapshot: Snapshot,
) {
    let connection = if snapshot.is_valid() {
        Permissions::local()
            .admit(&permit)
            .ok()
            .flatten()
            .map(|_grant| state.dsh_presence.open(&permit, snapshot))
    } else {
        None
    };
    let Some((generation, mut replaced)) = connection else {
        return;
    };
    // The observation link does not keep an otherwise idle daemon or a draining image alive.
    state.active.fetch_sub(1, super::Ordering::SeqCst);
    let writing =
        tokio::time::timeout(HANDSHAKE, ipc::write_msg(&mut writer, &Reply::Watching)).await;
    if matches!(writing, Ok(Ok(()))) {
        broadcast_agents_state(state);
        loop {
            tokio::select! {
                biased;
                reason = &mut replaced => {
                    if let Ok(reason) = reason {
                        let _ = tokio::time::timeout(HANDSHAKE, ipc::write_msg(&mut writer, &reason)).await;
                    }
                    break;
                }
                snapshot = read_snapshot(&mut reader) => {
                    let Ok(Some(snapshot)) = snapshot else { break };
                    if !Permissions::local().matches(&permit).unwrap_or(false) {
                        break;
                    }
                    if state.dsh_presence.update(&permit, generation, snapshot) {
                        broadcast_agents_state(state);
                    }
                }
            }
        }
    }
    if state.dsh_presence.close(&permit, generation) {
        broadcast_agents_state(state);
    }
    state.active.fetch_add(1, super::Ordering::SeqCst);
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::dsh_bridge::presence::{SessionState, SessionStatus};

    #[test]
    fn superseded_generation_cannot_change_or_disconnect_its_replacement() {
        let permit = Permit {
            profile_dir: "/profiles/test".into(),
            binding_id: Id::new(),
            epoch: Id::new(),
        };
        let profiles = Profiles::default();
        let snapshot = |state| Snapshot {
            routing_enabled: true,
            sessions: vec![SessionStatus {
                session_id: "same-session".into(),
                state,
            }],
        };
        let (old, mut replaced) = profiles.open(&permit, snapshot(SessionState::Idle));
        let (new, mut revoked) = profiles.open(&permit, snapshot(SessionState::Running));
        assert!(matches!(replaced.try_recv(), Ok(Reply::Superseded)));
        assert!(!profiles.update(&permit, old, snapshot(SessionState::Idle)));
        assert!(!profiles.close(&permit, old));
        assert!(profiles.update(&permit, new, snapshot(SessionState::Waiting)));
        assert!(Profiles::reconcile(
            &mut profiles.0.lock().unwrap(),
            vec![(permit.profile_dir.clone(), permit.binding_id, Id::new()),]
        ));
        assert!(matches!(revoked.try_recv(), Ok(Reply::Disconnected)));
        assert!(!profiles.close(&permit, new));
        assert!(profiles.0.lock().unwrap()[&permit.profile_dir]
            .status
            .sessions
            .is_empty());
    }
}
