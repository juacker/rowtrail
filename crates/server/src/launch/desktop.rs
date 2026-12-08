//! The parts of the freedesktop.org Desktop Entry Specification needed to start a browser
//! with a file: finding the entry, its `Exec` command line and a snap's name.
use super::Piece;
use std::{env, path::PathBuf};

pub struct Entry {
    pub exec: Vec<Vec<Piece>>,
    /// The snap the browser runs in, from snapd's `X-SnapInstanceName` key.
    pub snap: Option<String>,
}

/// The entry file for a desktop file ID, searched in the XDG data directories in order.
pub fn find(id: &str) -> Option<PathBuf> {
    if !id.ends_with(".desktop") || id.contains('/') {
        return None;
    }
    let home = env::var_os("XDG_DATA_HOME")
        .filter(|dir| !dir.is_empty())
        .map(PathBuf::from)
        .or_else(|| env::var_os("HOME").map(|home| PathBuf::from(home).join(".local/share")));
    let system = env::var("XDG_DATA_DIRS")
        .ok()
        .filter(|dirs| !dirs.is_empty())
        .unwrap_or_else(|| "/usr/local/share:/usr/share".to_owned());
    home.into_iter()
        .chain(system.split(':').map(PathBuf::from))
        .map(|dir| dir.join("applications").join(id))
        .find(|path| path.is_file())
}

/// A private-data directory that the snap can read, created if missing: snaps get a private
/// `/tmp`, but can read their own `~/snap/<name>/common`.
pub fn snap_dir(name: &str) -> Result<PathBuf, String> {
    use std::os::unix::fs::DirBuilderExt;
    if name.is_empty()
        || !name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"-_".contains(&b))
    {
        return Err(format!("invalid snap name `{name}`"));
    }
    let home = env::var_os("HOME").ok_or("HOME is not set")?;
    let dir = PathBuf::from(home).join("snap").join(name).join("common");
    std::fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(&dir)
        .map_err(|e| format!("cannot create {}: {e}", dir.display()))?;
    Ok(dir)
}

pub fn parse(contents: &str) -> Result<Entry, String> {
    let (mut exec, mut snap) = (None, None);
    let mut in_entry = false;
    for line in contents.lines() {
        let line = line.trim();
        if line.starts_with('[') {
            in_entry = line == "[Desktop Entry]";
        } else if in_entry && let Some((key, value)) = line.split_once('=') {
            match key.trim_end() {
                "Exec" => exec = Some(value.trim_start().to_owned()),
                "X-SnapInstanceName" => snap = Some(value.trim_start().to_owned()),
                _ => {}
            }
        }
    }
    let exec = exec.ok_or("no Exec command")?;
    let mut argv = Vec::new();
    for arg in split(&unescape(&exec))? {
        if let Some(arg) = field_codes(&arg)? {
            argv.push(arg);
        }
    }
    if !argv
        .iter()
        .flatten()
        .any(|p| matches!(p, Piece::Path | Piece::Uri))
    {
        return Err("the command does not accept a file".to_owned());
    }
    Ok(Entry { exec: argv, snap })
}

/// The escapes of string values, applied before the `Exec` quoting rules.
fn unescape(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    let mut chars = value.chars();
    while let Some(c) = chars.next() {
        if c != '\\' {
            out.push(c);
            continue;
        }
        match chars.next() {
            Some('s') => out.push(' '),
            Some('n') => out.push('\n'),
            Some('t') => out.push('\t'),
            Some('r') => out.push('\r'),
            Some('\\') => out.push('\\'),
            Some(other) => {
                out.push('\\');
                out.push(other);
            }
            None => out.push('\\'),
        }
    }
    out
}

/// Splits `Exec` into arguments: spaces separate them, double quotes group them, and inside
/// quotes a backslash escapes `"`, `` ` ``, `$` and `\`.
fn split(exec: &str) -> Result<Vec<String>, String> {
    let (mut args, mut arg, mut started, mut quoted) = (Vec::new(), String::new(), false, false);
    let mut chars = exec.chars();
    while let Some(c) = chars.next() {
        match c {
            '"' => {
                quoted = !quoted;
                started = true;
            }
            '\\' if quoted => match chars.next() {
                Some(e @ ('"' | '`' | '$' | '\\')) => arg.push(e),
                Some(other) => {
                    arg.push('\\');
                    arg.push(other);
                }
                None => return Err("unterminated quote in Exec".to_owned()),
            },
            ' ' | '\t' if !quoted => {
                if started {
                    args.push(std::mem::take(&mut arg));
                    started = false;
                }
            }
            c => {
                arg.push(c);
                started = true;
            }
        }
    }
    if quoted {
        return Err("unterminated quote in Exec".to_owned());
    }
    if started {
        args.push(arg);
    }
    Ok(args)
}

/// Replaces field codes; `None` drops an argument that is only `%i`, `%c` or `%k`.
fn field_codes(arg: &str) -> Result<Option<Vec<Piece>>, String> {
    if matches!(arg, "%i" | "%c" | "%k") {
        return Ok(None);
    }
    let mut pieces = Vec::new();
    let mut text = String::new();
    let mut chars = arg.chars();
    while let Some(c) = chars.next() {
        if c != '%' {
            text.push(c);
            continue;
        }
        let file = match chars.next() {
            Some('%') => {
                text.push('%');
                continue;
            }
            Some('f' | 'F') => Piece::Path,
            Some('u' | 'U') => Piece::Uri,
            Some('i' | 'c' | 'k' | 'd' | 'D' | 'n' | 'N' | 'v' | 'm') => continue,
            Some(other) => return Err(format!("unknown field code %{other} in Exec")),
            None => return Err("incomplete field code in Exec".to_owned()),
        };
        if !text.is_empty() {
            pieces.push(Piece::Text(std::mem::take(&mut text)));
        }
        pieces.push(file);
    }
    if !text.is_empty() || pieces.is_empty() {
        pieces.push(Piece::Text(text));
    }
    Ok(Some(pieces))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn text(s: &str) -> Vec<Piece> {
        vec![Piece::Text(s.to_owned())]
    }

    #[test]
    fn reads_the_main_entry_of_native_snap_and_flatpak_browsers() {
        let native = parse(
            "[Desktop Entry]\nName=Firefox\nExec=/usr/lib/firefox/firefox %u\n\
             [Desktop Action new-window]\nExec=/usr/lib/firefox/firefox --new-window %u\n",
        )
        .unwrap();
        assert_eq!(
            native.exec,
            [text("/usr/lib/firefox/firefox"), vec![Piece::Uri]]
        );
        assert_eq!(native.snap, None);

        let snap = parse(
            "[Desktop Entry]\nX-SnapInstanceName=firefox\nExec=env BAMF_DESKTOP_FILE_HINT=/var/lib/snapd/desktop/applications/firefox_firefox.desktop /snap/bin/firefox %u\n",
        )
        .unwrap();
        assert_eq!(snap.snap.as_deref(), Some("firefox"));
        assert_eq!(snap.exec.len(), 4);

        let flatpak = parse(
            "[Desktop Entry]\nExec=/usr/bin/flatpak run --branch=stable --file-forwarding org.mozilla.firefox @@u %u @@\n",
        )
        .unwrap();
        assert_eq!(
            flatpak.exec[5..],
            [text("@@u"), vec![Piece::Uri], text("@@")]
        );
    }

    #[test]
    fn applies_string_escapes_quoting_and_field_codes() {
        let entry = parse(
            r#"[Desktop Entry]
Exec = "/opt/My Browser/run" "a\\\\b" "q\\"t" "" 100%% %i --icon=%k --url=%U%f
"#,
        )
        .unwrap();
        assert_eq!(
            entry.exec,
            [
                text("/opt/My Browser/run"),
                text("a\\b"),
                text("q\"t"),
                text(""),
                text("100%"),
                text("--icon="),
                vec![Piece::Text("--url=".into()), Piece::Uri, Piece::Path],
            ]
        );
    }

    #[test]
    fn rejects_entries_it_cannot_start_with_a_file() {
        for (contents, error) in [
            ("[Desktop Entry]\nName=x\n", "no Exec"),
            ("[Other]\nExec=browser %u\n", "no Exec"),
            ("[Desktop Entry]\nExec=browser\n", "does not accept a file"),
            (
                "[Desktop Entry]\nExec=browser %z\n",
                "unknown field code %z",
            ),
            ("[Desktop Entry]\nExec=\"browser %u\n", "unterminated quote"),
        ] {
            let message = parse(contents).err().unwrap();
            assert!(message.contains(error), "{contents:?}: {message}");
        }
    }

    #[test]
    fn rejects_unsafe_desktop_ids_and_snap_names() {
        assert_eq!(find("../x.desktop"), None);
        assert_eq!(find("browser"), None);
        assert!(snap_dir("../x").is_err());
        assert!(snap_dir("").is_err());
    }
}
