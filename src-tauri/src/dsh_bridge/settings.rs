//! Local profile selection and the desktop Settings projection of DSH presence.

use super::{absolute_path, bundle, canonical_directory, presence, Binding, Bindings, Permissions};
use crate::ipc::StatusInfo;
use anyhow::{bail, Result};
use serde::Serialize;
use std::collections::BTreeSet;
use std::path::Path;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Snapshot {
    profiles: BTreeSet<String>,
    selected: Option<Profile>,
    bundle_version: &'static str,
    bundle_runtime: &'static str,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Profile {
    profile_dir: String,
    directory_available: bool,
    authorized: bool,
    connection: Connection,
    takeover: Takeover,
    installed_bundle_version: Option<String>,
}

#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
enum Connection {
    Unknown,
    Disconnected,
    Connected,
}

#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
enum Takeover {
    Unknown,
    Unavailable,
    Available,
}

fn discover_profiles(home: &Path) -> impl Iterator<Item = String> {
    std::fs::read_dir(home.join("profiles"))
        .into_iter()
        .flatten()
        .filter_map(Result::ok)
        .map(|entry| entry.path())
        .filter(|path| path.join("package.json").is_file())
        .filter_map(|path| canonical_directory(path.to_str()?).ok())
}

fn resolve_profile(path: &str, bindings: &Bindings) -> Result<(String, bool, Option<Binding>)> {
    if let Some(binding) = bindings.get(path).filter(|_| absolute_path(path)) {
        // Keep an existing permission addressable for revocation when its directory disappears
        // or becomes a symlink. Never redirect that stored permission to a different directory.
        let available = canonical_directory(path).is_ok_and(|canonical| canonical == path);
        return Ok((path.to_owned(), available, Some(binding.clone())));
    }
    let canonical = canonical_directory(path)?;
    let binding = bindings.get(&canonical).cloned();
    Ok((canonical, true, binding))
}

async fn profile(
    profile_dir: String,
    directory_available: bool,
    binding: Option<Binding>,
) -> Profile {
    let status = crate::client::request_status().await;
    let (connection, takeover) =
        live_status(status.as_ref(), binding.as_ref(), directory_available);
    let installed_bundle_version = if directory_available {
        let path = profile_dir.clone();
        tokio::task::spawn_blocking(move || bundle::installed_version(Path::new(&path)))
            .await
            .ok()
            .flatten()
    } else {
        None
    };
    Profile {
        profile_dir,
        directory_available,
        authorized: binding.is_some_and(|binding| binding.enabled),
        connection,
        takeover,
        installed_bundle_version,
    }
}

fn live_status(
    status: Option<&StatusInfo>,
    binding: Option<&Binding>,
    directory_available: bool,
) -> (Connection, Takeover) {
    let authorized = binding.filter(|binding| binding.enabled);
    let Some(status) = status.filter(|status| status.dsh_watch_version == presence::VERSION) else {
        let takeover = if authorized.is_some() && directory_available {
            Takeover::Unknown
        } else {
            Takeover::Unavailable
        };
        return (Connection::Unknown, takeover);
    };
    let live = authorized.and_then(|binding| {
        status
            .dsh_profiles
            .iter()
            .find(|row| row.binding_id == binding.binding_id && row.connected)
    });
    let Some(live) = live else {
        return (Connection::Disconnected, Takeover::Unavailable);
    };
    let takeover = if live.routing_enabled
        && directory_available
        && !status.draining
        && status.dsh_bridge_version == super::VERSION
    {
        Takeover::Available
    } else {
        Takeover::Unavailable
    };
    (Connection::Connected, takeover)
}

pub(crate) async fn status(profile_dir: Option<String>) -> Result<Snapshot, String> {
    let (mut profiles, selection) = tokio::task::spawn_blocking(move || {
        let bindings = Permissions::local().read()?;
        let mut profiles = BTreeSet::new();
        profiles.extend(bindings.keys().filter(|path| absolute_path(path)).cloned());
        profiles.extend(discover_profiles(
            &crate::paths::integration_home().join(".dsh"),
        ));
        if let Some(home) =
            std::env::var_os("DSH_HOME").filter(|path| Path::new(path).is_absolute())
        {
            profiles.extend(discover_profiles(Path::new(&home)));
        }
        let selection = profile_dir
            .map(|path| resolve_profile(&path, &bindings))
            .transpose()?;
        Ok::<_, anyhow::Error>((profiles, selection))
    })
    .await
    .map_err(|error| error.to_string())?
    .map_err(|error| format!("{error:#}"))?;

    let selected = match selection {
        Some((path, available, binding)) => {
            profiles.insert(path.clone());
            Some(profile(path, available, binding).await)
        }
        None => None,
    };
    Ok(Snapshot {
        profiles,
        selected,
        bundle_version: bundle::VERSION,
        bundle_runtime: bundle::RUNTIME,
    })
}

pub(crate) async fn set_authorized(
    profile_dir: String,
    authorized: bool,
) -> Result<Profile, String> {
    crate::development::routing::require_config_writes()?;
    let (profile_dir, available, binding) = tokio::task::spawn_blocking(move || {
        let permissions = Permissions::local();
        let (path, available, _) = resolve_profile(&profile_dir, &permissions.read()?)?;
        if authorized && (!available || path != profile_dir) {
            bail!("the profile directory changed; select it again before granting access");
        }
        let binding = permissions.set(&path, authorized)?;
        Ok::<_, anyhow::Error>((path, available, binding))
    })
    .await
    .map_err(|error| error.to_string())?
    .map_err(|error| format!("{error:#}"))?;
    Ok(profile(profile_dir, available, binding).await)
}

pub(crate) async fn takeover(
    profile_dir: String,
    change: Option<serde_json::Value>,
    catalog: Option<serde_json::Value>,
) -> super::takeover::Reply {
    use super::takeover::{DesktopRequest, Error};

    if change.is_some() && crate::development::routing::require_config_writes().is_err() {
        return Err(Error::NotAuthorized);
    }
    if change.is_some() && catalog.is_some() {
        return Err(Error::InvalidConfig);
    }
    let change = change
        .map(serde_json::from_value)
        .transpose()
        .map_err(|_| Error::InvalidConfig)?;
    let catalog = catalog
        .map(serde_json::from_value)
        .transpose()
        .map_err(|_| Error::InvalidConfig)?;
    let permit = tokio::task::spawn_blocking(move || {
        let permissions = Permissions::local();
        let bindings = permissions.read().ok()?;
        let (path, available, _) = resolve_profile(&profile_dir, &bindings).ok()?;
        let permit = permissions.permit(&path).ok()??;
        (available && permit.profile_dir == path).then_some(permit)
    })
    .await
    .map_err(|_| Error::HostUnavailable)?
    .ok_or(Error::NotAuthorized)?;
    let writing = change.is_some();
    let result = crate::client::dsh_bridge::settings_takeover(DesktopRequest {
        permit: permit.clone(),
        change,
        catalog,
    })
    .await;
    if !Permissions::local().is_current(&permit).unwrap_or(false) {
        return Err(
            if writing && matches!(result, Ok(_) | Err(Error::Uncertain)) {
                Error::Uncertain
            } else {
                Error::NotAuthorized
            },
        );
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::dsh_bridge::Id;

    #[test]
    fn only_a_compatible_connected_routing_profile_is_available_for_takeover() {
        use Connection::{Connected, Disconnected, Unknown};
        use Takeover::{Available, Unavailable};

        let binding = Binding {
            binding_id: Id::new(),
            enabled: true,
            epoch: Id::new(),
        };
        let mut daemon: StatusInfo = serde_json::from_value(serde_json::json!({
            "pid": 7, "version": "0.18.3", "protocolVersion": 6,
            "uptimeSecs": 1, "socket": "test", "activeRequests": 0
        }))
        .unwrap();
        let status = |daemon: &StatusInfo| live_status(Some(daemon), Some(&binding), true);
        assert_eq!(
            live_status(None, Some(&binding), true),
            (Unknown, Takeover::Unknown)
        );
        assert_eq!(status(&daemon), (Unknown, Takeover::Unknown));
        daemon.dsh_watch_version = presence::VERSION;
        assert_eq!(status(&daemon), (Disconnected, Unavailable));
        daemon
            .dsh_profiles
            .push(presence::ProfileStatus::disconnected(
                "/test",
                binding.binding_id,
            ));
        assert_eq!(status(&daemon), (Disconnected, Unavailable));
        daemon.dsh_profiles[0].connected = true;
        assert_eq!(status(&daemon), (Connected, Unavailable));
        daemon.dsh_profiles[0].routing_enabled = true;
        assert_eq!(status(&daemon), (Connected, Unavailable));
        daemon.dsh_bridge_version = crate::dsh_bridge::VERSION;
        assert_eq!(status(&daemon), (Connected, Available));
        assert_eq!(
            live_status(Some(&daemon), Some(&binding), false),
            (Connected, Unavailable)
        );
        assert_eq!(
            live_status(Some(&daemon), None, true),
            (Disconnected, Unavailable)
        );
        daemon.draining = true;
        assert_eq!(status(&daemon), (Connected, Unavailable));
    }

    #[test]
    fn known_profiles_include_initialized_directories_and_removed_bindings_remain_addressable() {
        let temp = tempfile::tempdir().unwrap();
        let profiles = temp.path().join("profiles");
        let web = profiles.join("web");
        std::fs::create_dir_all(&web).unwrap();
        std::fs::create_dir(profiles.join("uninitialized")).unwrap();
        std::fs::write(web.join("package.json"), "{}").unwrap();
        let canonical = canonical_directory(web.to_str().unwrap()).unwrap();
        assert_eq!(
            discover_profiles(temp.path()).collect::<Vec<_>>(),
            [canonical]
        );

        let permissions = Permissions(temp.path().join("permissions"));
        let removed = temp.path().canonicalize().unwrap().join("removed");
        let path = removed.to_str().unwrap();
        let granted = permissions.set(path, true).unwrap().unwrap();
        let (resolved, available, binding) =
            resolve_profile(path, &permissions.read().unwrap()).unwrap();
        assert_eq!(resolved, path);
        assert!(!available);
        assert_eq!(binding.unwrap().binding_id, granted.binding_id);
        assert!(!permissions.set(&resolved, false).unwrap().unwrap().enabled);
        assert!(resolve_profile("relative", &permissions.read().unwrap()).is_err());
    }
}
