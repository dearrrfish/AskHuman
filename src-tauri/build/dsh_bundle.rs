//! Package the same allowlist the DSH bundle declares for npm.

use flate2::{Compression, GzBuilder};
use std::fs::{self, File};
use std::path::{Component, Path};

pub fn write(out: &Path, source: &Path) -> Result<(), Box<dyn std::error::Error>> {
    let manifest_path = source.join("package.json");
    println!("cargo:rerun-if-changed={}", manifest_path.display());
    let manifest: serde_json::Value = serde_json::from_slice(&fs::read(&manifest_path)?)?;
    assert_eq!(manifest["name"], "@askhuman/dsh");
    let version = manifest["version"]
        .as_str()
        .ok_or("missing bundle version")?;
    let runtime = manifest["engines"]["dsh"]
        .as_str()
        .ok_or("missing DSH version requirement")?;
    println!("cargo:rustc-env=ASKHUMAN_DSH_BUNDLE_VERSION={version}");
    println!("cargo:rustc-env=ASKHUMAN_DSH_BUNDLE_RUNTIME={runtime}");

    let mut paths = vec![source.join("package.json")];
    for item in manifest["files"]
        .as_array()
        .ok_or("missing bundle file list")?
    {
        let item = item.as_str().ok_or("invalid bundle path")?;
        let relative = Path::new(item);
        assert!(relative
            .components()
            .all(|part| matches!(part, Component::Normal(_))));
        if let Some(directory) = item.strip_suffix("/*.json") {
            let directory = source.join(directory);
            println!("cargo:rerun-if-changed={}", directory.display());
            for entry in fs::read_dir(&directory)? {
                let path = entry?.path();
                if path.extension().is_some_and(|ext| ext == "json") {
                    paths.push(path);
                }
            }
        } else {
            paths.push(source.join(relative));
        }
    }
    paths.sort();
    paths.dedup();
    let gzip = GzBuilder::new().mtime(0).write(
        File::create(out.join("askhuman-dsh.tgz"))?,
        Compression::default(),
    );
    let mut archive = tar::Builder::new(gzip);
    for path in paths {
        println!("cargo:rerun-if-changed={}", path.display());
        let data = fs::read(&path)?;
        let mut header = tar::Header::new_ustar();
        header.set_mode(0o644);
        header.set_size(data.len() as u64);
        archive.append_data(
            &mut header,
            Path::new("package").join(path.strip_prefix(source)?),
            data.as_slice(),
        )?;
    }
    archive.into_inner()?.finish()?;
    Ok(())
}
