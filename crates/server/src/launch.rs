//! Opens the default browser on the session link without putting the token in any process's
//! arguments, where other local users can read it. The opener gets the path of an owner-only
//! HTML file that redirects to the link.
use std::{
    fs,
    io::{self, Write},
    path::PathBuf,
    process::{Command, Stdio},
    thread,
};
use tempfile::TempDir;

/// The redirect file and its private directory, deleted on drop.
pub struct Redirect {
    dir: TempDir,
}

impl Redirect {
    fn path(&self) -> PathBuf {
        self.dir.path().join("open.html")
    }
}

/// Opens the browser on `link`. Keep the result alive while the server runs: the browser
/// may read the file late, for example while it starts up.
pub fn open_browser(link: &str) -> Option<Redirect> {
    let redirect = match write_redirect(link) {
        Ok(redirect) => redirect,
        Err(e) => {
            eprintln!(
                "rowtrail: could not prepare the browser launch ({e}); open the link above yourself"
            );
            return None;
        }
    };
    let mut command = opener();
    let spawned = command
        .arg(redirect.path())
        .env_remove("ROWTRAIL_DEV_TOKEN")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn();
    match spawned {
        Ok(mut child) => {
            // Some openers run until the browser exits, so wait off the main path.
            thread::spawn(move || match child.wait() {
                Ok(status) if status.success() || cfg!(windows) => {}
                Ok(status) => eprintln!(
                    "rowtrail: could not open a browser (opener {status}); open the link above yourself"
                ),
                Err(e) => eprintln!(
                    "rowtrail: could not open a browser ({e}); open the link above yourself"
                ),
            });
        }
        Err(e) => {
            eprintln!("rowtrail: could not open a browser ({e}); open the link above yourself")
        }
    }
    Some(redirect)
}

fn opener() -> Command {
    if cfg!(target_os = "macos") {
        Command::new("open")
    } else if cfg!(windows) {
        // Explorer opens the file with the `.html` handler without `cmd` parsing the path.
        // It exits with 1 even on success, so its status is ignored.
        Command::new("explorer.exe")
    } else {
        Command::new("xdg-open")
    }
}

fn write_redirect(link: &str) -> io::Result<Redirect> {
    let mut builder = tempfile::Builder::new();
    builder.prefix("rowtrail-");
    // Owner-only on Unix; tempfile otherwise leaves directories at 0o777 minus the umask.
    // Windows has no mode bits: the per-user temp directory's permissions apply.
    #[cfg(unix)]
    builder.permissions(std::os::unix::fs::PermissionsExt::from_mode(0o700));
    let redirect = Redirect {
        dir: builder.tempdir()?,
    };
    let mut options = fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    options
        .open(redirect.path())?
        .write_all(page(link).as_bytes())?;
    Ok(redirect)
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
    fn the_redirect_is_owner_only_and_removed_on_drop() {
        use std::{os::unix::fs::PermissionsExt, path::Path};
        let redirect = write_redirect("http://127.0.0.1:1/#token=secret").unwrap();
        let file = redirect.path();
        let dir = file.parent().unwrap().to_owned();
        let mode = |p: &Path| fs::metadata(p).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode(&dir), 0o700);
        assert_eq!(mode(&file), 0o600);
        assert!(fs::read_to_string(&file).unwrap().contains("#token=secret"));
        assert!(!file.to_string_lossy().contains("secret"));
        drop(redirect);
        assert!(!dir.exists());
    }
}
