//! Opens the default web browser on the session link without putting the token in any
//! process's arguments, where other local users can read it. The browser gets the path of a
//! private HTML file that redirects to the link.
//!
//! The browser is the handler for `http` URLs, not for `.html` files, which can be an editor.
//! When the browser or a private place for the file cannot be established, the user opens the
//! printed link instead.
#[cfg(all(unix, not(target_os = "macos")))]
mod desktop;
#[cfg(any(windows, test))]
mod windows;

use std::{
    ffi::OsStr,
    fs,
    io::Write,
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::{Arc, Mutex, MutexGuard, PoisonError},
    thread,
};
use tempfile::TempDir;

/// A command for a program run during the launch, without the development token in its
/// environment and with no input or error output.
pub fn command(program: impl AsRef<OsStr>) -> Command {
    let mut command = Command::new(program);
    command
        .env_remove("ROWTRAIL_DEV_TOKEN")
        .stdin(Stdio::null())
        .stderr(Stdio::null());
    command
}

/// The launch in progress. Dropping it deletes the redirect file, after waiting for a file
/// being created.
pub struct Launch {
    slot: Arc<Mutex<Slot>>,
}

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

/// Runs `create` while holding the slot, so a stop waits for the file and then deletes it.
/// Returns `None` without creating anything when the launch was already stopped.
fn publish(
    slot: &Mutex<Slot>,
    create: impl FnOnce() -> Result<(TempDir, PathBuf), String>,
) -> Result<Option<PathBuf>, String> {
    let mut slot = lock(slot);
    if matches!(*slot, Slot::Closed) {
        return Ok(None);
    }
    let (dir, file) = create()?;
    *slot = Slot::Open(dir);
    Ok(Some(file))
}

/// A new directory in `parent` holding the redirect file, both readable only by this user.
/// On Windows they inherit the ACL of `parent`, which must be verified private first.
fn redirect(parent: &Path, link: &str) -> Result<(TempDir, PathBuf), String> {
    let mut dir = tempfile::Builder::new();
    dir.prefix("rowtrail-");
    // tempfile otherwise leaves directories at 0o777 minus the umask.
    #[cfg(unix)]
    dir.permissions(std::os::unix::fs::PermissionsExt::from_mode(0o700));
    let dir = dir
        .tempdir_in(parent)
        .map_err(|e| format!("cannot create a private directory: {e}"))?;
    let file = dir.path().join("open.html");
    let mut options = fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    options
        .open(&file)
        .and_then(|mut f| f.write_all(page(link).as_bytes()))
        .map_err(|e| format!("cannot write the redirect file: {e}"))?;
    Ok((dir, file))
}

#[cfg(windows)]
fn launch(link: &str, slot: &Mutex<Slot>) -> Result<(), String> {
    // The browser command is started by `webbrowser` and inherits this environment.
    if std::env::var_os("ROWTRAIL_DEV_TOKEN").is_some() {
        return Err("it is not opened automatically while ROWTRAIL_DEV_TOKEN is set".to_owned());
    }
    let parent = std::env::temp_dir();
    windows::verify_private(&parent)?;
    let Some(file) = publish(slot, || redirect(&parent, link))? else {
        return Ok(());
    };
    let file = file
        .to_str()
        .ok_or("the redirect path is not valid Unicode")?;
    // Resolves the `http` handler with `AssocQueryStringW` and starts it with the file.
    webbrowser::open(file).map_err(|e| format!("cannot start the browser: {e}"))
}

#[cfg(unix)]
fn launch(link: &str, slot: &Mutex<Slot>) -> Result<(), String> {
    use std::{
        os::unix::process::CommandExt,
        time::{Duration, Instant},
    };
    /// A launcher that fails does so within moments. A browser started here runs on, and its
    /// exit hours later says nothing about the launch.
    const LAUNCH_WINDOW: Duration = Duration::from_secs(5);

    let browser = default_browser()?;
    let Some(file) = publish(slot, || redirect(&browser.parent, link))? else {
        return Ok(());
    };
    let mut argv = browser.argv.iter().map(|arg| expand(arg, &file));
    let program = argv.next().ok_or("the browser has no command")?;
    let mut child = command(program)
        .args(argv)
        .stdout(Stdio::null())
        // Keeps Ctrl+C in the terminal from also stopping a browser started here.
        .process_group(0)
        .spawn()
        .map_err(|e| format!("cannot start the browser: {e}"))?;
    let deadline = Instant::now() + LAUNCH_WINDOW;
    while Instant::now() < deadline {
        match child.try_wait() {
            Ok(None) => thread::sleep(Duration::from_millis(50)),
            Ok(Some(status)) if status.success() => return Ok(()),
            Ok(Some(status)) => return Err(format!("the browser launch ended with {status}")),
            Err(e) => return Err(format!("cannot wait for the browser: {e}")),
        }
    }
    let _ = child.wait();
    Ok(())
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
    let output = command("osascript")
        .args(["-l", "JavaScript", "-e", SCRIPT])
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

/// The desktop entry associated with `http` URLs, by the user's `mimeapps.list` or by the
/// entry's own `MimeType`. Unlike `xdg-settings`, `xdg-mime` does not let `BROWSER` or the
/// `.html` handler stand in for it.
#[cfg(all(unix, not(target_os = "macos")))]
fn default_browser() -> Result<Browser, String> {
    let output = command("xdg-mime")
        .args(["query", "default", "x-scheme-handler/http"])
        .output()
        .map_err(|e| format!("cannot run xdg-mime: {e}"))?;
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

fn page(link: &str) -> String {
    let link = escape(link);
    format!(
        "<!DOCTYPE html>\n<html><head><meta charset=\"utf-8\">\
         <meta http-equiv=\"refresh\" content=\"0;url={link}\"><title>Rowtrail</title></head>\
         <body><a href=\"{link}\">Open Rowtrail</a></body></html>\n"
    )
}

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

#[cfg(test)]
mod tests {
    use super::*;
    use std::{sync::mpsc, time::Duration};

    #[test]
    fn a_stop_waits_for_the_file_being_created_and_deletes_it() {
        let launch = open_closed_slot();
        let slot = Arc::clone(&launch.slot);
        let parent = tempfile::tempdir().unwrap();
        let (creating, release) = (mpsc::channel(), mpsc::channel::<()>());
        let worker = {
            let parent = parent.path().to_owned();
            thread::spawn(move || {
                publish(&slot, || {
                    creating.0.send(()).unwrap();
                    release.1.recv().unwrap();
                    redirect(&parent, "http://127.0.0.1:1/#token=t")
                })
            })
        };
        creating.1.recv().unwrap();
        let (stopped_tx, stopped) = mpsc::channel();
        thread::spawn(move || {
            drop(launch);
            stopped_tx.send(()).unwrap();
        });
        assert!(stopped.recv_timeout(Duration::from_millis(200)).is_err());
        release.0.send(()).unwrap();
        stopped.recv_timeout(Duration::from_secs(10)).unwrap();
        assert!(worker.join().unwrap().unwrap().is_some());
        assert_eq!(fs::read_dir(parent.path()).unwrap().count(), 0);
    }

    #[test]
    fn a_launch_after_the_stop_creates_nothing() {
        let launch = open_closed_slot();
        let slot = Arc::clone(&launch.slot);
        drop(launch);
        assert_eq!(
            publish(&slot, || panic!("created after the stop")),
            Ok(None)
        );
    }

    fn open_closed_slot() -> Launch {
        Launch {
            slot: Arc::new(Mutex::new(Slot::Pending)),
        }
    }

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

    #[cfg(unix)]
    #[test]
    fn expands_the_file_as_a_path_or_an_encoded_url() {
        let file = std::path::Path::new("/tmp/a b%/open.html");
        let arg = [Piece::Text("--url=".into()), Piece::Uri];
        assert_eq!(expand(&arg, file), "--url=file:///tmp/a%20b%25/open.html");
        assert_eq!(expand(&[Piece::Path], file), "/tmp/a b%/open.html");
    }
}
