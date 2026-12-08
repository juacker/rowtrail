//! Opens the default web browser on the session link without putting the token in any
//! process's arguments, where other local users can read it. The browser gets the path of an
//! owner-only HTML file that redirects to the link.
//!
//! The browser is resolved as the handler for `http` URLs, not for `.html` files, which can be
//! an editor. Windows has no automatic launch: creating an owner-only file there needs an
//! explicit ACL, so the user opens the printed link.
#[cfg(all(unix, not(target_os = "macos")))]
mod desktop;

use std::{
    sync::{Arc, Mutex, MutexGuard, PoisonError},
    thread,
};
use tempfile::TempDir;

/// The launch in progress. Dropping it deletes the redirect file.
pub struct Launch {
    slot: Arc<Mutex<Slot>>,
}

#[cfg_attr(windows, allow(dead_code))]
enum Slot {
    Pending,
    /// Held only to be dropped, which deletes the directory.
    Open(#[allow(dead_code)] TempDir),
    Closed,
}

fn lock(slot: &Mutex<Slot>) -> MutexGuard<'_, Slot> {
    slot.lock().unwrap_or_else(PoisonError::into_inner)
}

impl Drop for Launch {
    fn drop(&mut self) {
        *lock(&self.slot) = Slot::Closed;
    }
}

/// Opens the browser on `link` in the background, so a slow or stuck launch never delays the
/// server. Keep the result alive while the server runs: the browser may read the file late.
pub fn open_browser(link: &str) -> Launch {
    if cfg!(windows) {
        eprintln!(
            "rowtrail: automatic browser launch is not available on Windows; open the link above yourself"
        );
        return Launch {
            slot: Arc::new(Mutex::new(Slot::Closed)),
        };
    }
    println!("Opening your default browser. If Rowtrail does not load, open the link above.");
    let slot = Arc::new(Mutex::new(Slot::Pending));
    let shared = Arc::clone(&slot);
    let link = link.to_owned();
    thread::spawn(move || {
        if let Err(reason) = launch(&link, &shared) {
            *lock(&shared) = Slot::Closed;
            eprintln!(
                "rowtrail: could not open the browser ({reason}); open the link above yourself"
            );
        }
    });
    Launch { slot }
}

#[cfg(windows)]
fn launch(_link: &str, _slot: &Mutex<Slot>) -> Result<(), String> {
    unreachable!("open_browser returns first on Windows")
}

#[cfg(unix)]
fn launch(link: &str, slot: &Mutex<Slot>) -> Result<(), String> {
    use std::{
        fs,
        io::Write,
        os::unix::{
            fs::{OpenOptionsExt, PermissionsExt},
            process::CommandExt,
        },
        process::{Command, Stdio},
    };

    let browser = default_browser()?;
    let dir = tempfile::Builder::new()
        .prefix("rowtrail-")
        // tempfile otherwise leaves directories at 0o777 minus the umask.
        .permissions(fs::Permissions::from_mode(0o700))
        .tempdir_in(&browser.parent)
        .map_err(|e| format!("cannot create a private directory: {e}"))?;
    let file = dir.path().join("open.html");
    fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(&file)
        .and_then(|mut f| f.write_all(page(link).as_bytes()))
        .map_err(|e| format!("cannot write the redirect file: {e}"))?;
    {
        let mut slot = lock(slot);
        if matches!(*slot, Slot::Closed) {
            return Ok(());
        }
        *slot = Slot::Open(dir);
    }
    let mut argv = browser.argv.iter().map(|arg| expand(arg, &file));
    let program = argv.next().ok_or("the browser has no command")?;
    let status = Command::new(program)
        .args(argv)
        .env_remove("ROWTRAIL_DEV_TOKEN")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        // Keeps Ctrl+C in the terminal from also stopping a browser started here.
        .process_group(0)
        .spawn()
        .map_err(|e| format!("cannot start the browser: {e}"))?
        .wait()
        .map_err(|e| format!("cannot wait for the browser: {e}"))?;
    if status.success() {
        Ok(())
    } else {
        Err(format!("the browser launch ended with {status}"))
    }
}

/// One piece of a browser command-line argument.
#[cfg(unix)]
#[derive(Debug, PartialEq)]
enum Piece {
    Text(String),
    /// The redirect file's path.
    #[cfg_attr(target_os = "macos", allow(dead_code))]
    Path,
    /// The redirect file as a `file://` URL.
    #[cfg_attr(target_os = "macos", allow(dead_code))]
    Uri,
}

#[cfg(unix)]
struct Browser {
    /// The program and its arguments.
    argv: Vec<Vec<Piece>>,
    /// Where the redirect file's private directory goes: somewhere the browser can read.
    parent: std::path::PathBuf,
}

#[cfg(unix)]
fn expand(arg: &[Piece], file: &std::path::Path) -> std::ffi::OsString {
    use std::os::unix::ffi::OsStrExt;
    let mut out = std::ffi::OsString::new();
    for piece in arg {
        match piece {
            Piece::Text(text) => out.push(text),
            Piece::Path => out.push(file),
            Piece::Uri => {
                out.push("file://");
                for &b in file.as_os_str().as_bytes() {
                    if b.is_ascii_alphanumeric() || b"-._~/".contains(&b) {
                        out.push(char::from(b).to_string());
                    } else {
                        out.push(format!("%{b:02X}"));
                    }
                }
            }
        }
    }
    out
}

/// The application macOS opens `http` URLs with.
#[cfg(target_os = "macos")]
fn default_browser() -> Result<Browser, String> {
    const SCRIPT: &str = "ObjC.import('AppKit'); $.NSWorkspace.sharedWorkspace\
        .URLForApplicationToOpenURL($.NSURL.URLWithString('http://127.0.0.1/')).path.js";
    let output = std::process::Command::new("osascript")
        .args(["-l", "JavaScript", "-e", SCRIPT])
        .stdin(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .output()
        .map_err(|e| format!("cannot run osascript: {e}"))?;
    let app = String::from_utf8(output.stdout).unwrap_or_default();
    let app = app.trim_end_matches('\n');
    if !output.status.success() || app.is_empty() {
        return Err("cannot find the default web browser".to_owned());
    }
    let text = |s: &str| vec![Piece::Text(s.to_owned())];
    Ok(Browser {
        argv: vec![text("open"), text("-a"), text(app), vec![Piece::Path]],
        parent: std::env::temp_dir(),
    })
}

/// The desktop entry `xdg-settings` names as the default web browser.
#[cfg(all(unix, not(target_os = "macos")))]
fn default_browser() -> Result<Browser, String> {
    let output = std::process::Command::new("xdg-settings")
        .args(["get", "default-web-browser"])
        .env_remove("ROWTRAIL_DEV_TOKEN")
        .stdin(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .output()
        .map_err(|e| format!("cannot run xdg-settings: {e}"))?;
    let id = String::from_utf8(output.stdout).unwrap_or_default();
    let id = id.trim();
    if !output.status.success() || id.is_empty() {
        return Err("no default web browser is set".to_owned());
    }
    let path = desktop::find(id).ok_or_else(|| format!("cannot find {id}"))?;
    let contents = std::fs::read_to_string(&path).map_err(|e| format!("cannot read {id}: {e}"))?;
    let entry = desktop::parse(&contents).map_err(|e| format!("{id}: {e}"))?;
    let parent = match entry.snap {
        Some(name) => desktop::snap_dir(&name)?,
        None => std::env::temp_dir(),
    };
    Ok(Browser {
        argv: entry.exec,
        parent,
    })
}

#[cfg(unix)]
fn page(link: &str) -> String {
    let link = escape(link);
    format!(
        "<!DOCTYPE html>\n<html><head><meta charset=\"utf-8\">\
         <meta http-equiv=\"refresh\" content=\"0;url={link}\"><title>Rowtrail</title></head>\
         <body><a href=\"{link}\">Open Rowtrail</a></body></html>\n"
    )
}

#[cfg(unix)]
fn escape(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for c in text.chars() {
        match c {
            '&' => out.push_str("&amp;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&#39;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            c => out.push(c),
        }
    }
    out
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    #[test]
    fn the_page_redirects_to_the_escaped_link() {
        let html = page("http://127.0.0.1:1/#token=a&b\"c<d>'e");
        let escaped = "http://127.0.0.1:1/#token=a&amp;b&quot;c&lt;d&gt;&#39;e";
        assert!(
            html.contains(&format!("content=\"0;url={escaped}\"")),
            "{html}"
        );
        assert!(html.contains(&format!("href=\"{escaped}\"")), "{html}");
    }

    #[test]
    fn expands_the_file_as_a_path_or_an_encoded_url() {
        let file = std::path::Path::new("/tmp/a b%/open.html");
        let arg = [Piece::Text("--url=".into()), Piece::Uri];
        assert_eq!(expand(&arg, file), "--url=file:///tmp/a%20b%25/open.html");
        assert_eq!(expand(&[Piece::Path], file), "/tmp/a b%/open.html");
    }
}
