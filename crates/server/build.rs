//! Embeds the production web UI from `web/dist` (or `ROWTRAIL_WEB_DIST`) into the binary.
//! Without a built UI, the server serves a placeholder page instead.
use std::{
    env, fs,
    path::{Path, PathBuf},
};

fn files(dir: &Path, out: &mut Vec<PathBuf>) {
    let mut entries: Vec<_> = fs::read_dir(dir)
        .unwrap_or_else(|e| panic!("cannot read {}: {e}", dir.display()))
        .map(|entry| entry.expect("readable directory entry").path())
        .collect();
    entries.sort();
    for path in entries {
        if path.is_dir() {
            files(&path, out);
        } else {
            out.push(path);
        }
    }
}

fn main() {
    println!("cargo::rerun-if-env-changed=ROWTRAIL_WEB_DIST");
    let manifest = PathBuf::from(env::var_os("CARGO_MANIFEST_DIR").unwrap());
    let dist = env::var_os("ROWTRAIL_WEB_DIST")
        .map(PathBuf::from)
        .unwrap_or_else(|| manifest.join("../../web/dist"));
    // Cargo reruns this script when the directory's contents change, and on every build while
    // it does not exist, so building the UI later replaces the placeholder.
    println!("cargo::rerun-if-changed={}", dist.display());
    let mut table = String::from("&[\n");
    if dist.join("index.html").is_file() {
        let dist = dist.canonicalize().expect("canonical web dist path");
        let mut paths = Vec::new();
        files(&dist, &mut paths);
        for path in paths {
            let route = path
                .strip_prefix(&dist)
                .unwrap()
                .to_str()
                .unwrap_or_else(|| panic!("non-UTF-8 asset path {}", path.display()))
                .replace('\\', "/");
            table += &format!("    ({route:?}, include_bytes!({:?})),\n", path);
        }
    } else {
        println!(
            "cargo::warning=web UI not embedded: {} has no index.html; serving a placeholder",
            dist.display()
        );
    }
    table += "]\n";
    let out = PathBuf::from(env::var_os("OUT_DIR").unwrap()).join("assets.rs");
    fs::write(out, table).unwrap();
}
