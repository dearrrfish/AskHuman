//! Export the build's immutable plugin archive for the DSH package manager.

use anyhow::Result;
use sha2::{Digest, Sha256};
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};

pub(super) const VERSION: &str = env!("ASKHUMAN_DSH_BUNDLE_VERSION");
pub(super) const RUNTIME: &str = env!("ASKHUMAN_DSH_BUNDLE_RUNTIME");
const ARCHIVE: &[u8] = include_bytes!(concat!(env!("OUT_DIR"), "/askhuman-dsh.tgz"));

pub(super) fn installed_version(profile: &Path) -> Option<String> {
    const MAX_MANIFEST_BYTES: u64 = 64 * 1024;
    let path = profile.join("node_modules/@askhuman/dsh/package.json");
    if !fs::metadata(&path).is_ok_and(|metadata| metadata.is_file()) {
        return None;
    }
    let mut json = Vec::new();
    fs::File::open(path)
        .ok()?
        .take(MAX_MANIFEST_BYTES + 1)
        .read_to_end(&mut json)
        .ok()?;
    if json.len() as u64 > MAX_MANIFEST_BYTES {
        return None;
    }
    let package: serde_json::Value = serde_json::from_slice(&json).ok()?;
    let version = package["version"].as_str()?;
    (package["name"] == "@askhuman/dsh" && version.len() <= 64).then(|| version.to_owned())
}

pub(crate) fn export() -> Result<PathBuf> {
    export_in(&crate::paths::config_dir().join("dsh-bundles"))
}

fn export_in(dir: &Path) -> Result<PathBuf> {
    let digest = format!("{:x}", Sha256::digest(ARCHIVE));
    let path = dir.join(format!("askhuman-dsh-{VERSION}-{}.tgz", &digest[..16]));
    if !fs::read(&path).is_ok_and(|bytes| bytes == ARCHIVE) {
        crate::integrations::hook_edit::atomic_write_private(&path, ARCHIVE)?;
    }
    Ok(path)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn exports_the_bundled_manifest_at_a_stable_path() {
        let dir = tempfile::tempdir().unwrap();
        let path = export_in(dir.path()).unwrap();
        assert_eq!(export_in(dir.path()).unwrap(), path);
        let archive = fs::File::open(path).unwrap();
        let mut tar = tar::Archive::new(flate2::read::GzDecoder::new(archive));
        let mut paths = Vec::new();
        for entry in tar.entries().unwrap() {
            let entry = entry.unwrap();
            let path = entry.path().unwrap().into_owned();
            if path == Path::new("package/package.json") {
                let manifest: serde_json::Value = serde_json::from_reader(entry).unwrap();
                assert_eq!(manifest["name"], "@askhuman/dsh");
                assert_eq!(manifest["version"], VERSION);
                assert_eq!(manifest["engines"]["dsh"], RUNTIME);
            }
            paths.push(path);
        }
        assert!(paths.contains(&PathBuf::from("package/package.json")));
        assert!(paths.contains(&PathBuf::from("package/cordis.patch.yml")));
        assert!(paths.contains(&PathBuf::from("package/locale/zh.json")));
    }
}
