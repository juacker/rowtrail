//! The parts of the freedesktop.org Desktop Entry Specification needed to start a browser
//! with a file: finding the entry, its `Exec` command line and a snap's name.
use super::{Piece, command};
use std::{
    env,
    path::{Path, PathBuf},
};

pub struct Entry {
    pub exec: Vec<Vec<Piece>>,
    /// The snap the browser runs in, from snapd's `X-SnapInstanceName` key.
    pub snap: Option<String>,
}

const HTTP: &str = "x-scheme-handler/http";
const NO_DEFAULT: &str = "no default web browser is set";
const UNAVAILABLE: &str = "cannot determine the default web browser";

/// Generic xdg-mime queries can select explicitly removed associations. Only use the
/// current desktop's own facility before handing a browser the private redirect.
pub fn http_handler() -> Result<PathBuf, String> {
    let desktop = env::var("XDG_CURRENT_DESKTOP").unwrap_or_default();
    // Xfce's WebBrowser preference identifies a helper with its own commands.
    // Even a helper sharing a GIO application's name can launch a different browser.
    if desktop
        .split(':')
        .any(|name| name.eq_ignore_ascii_case("xfce"))
        || (desktop.is_empty()
            && matches!(
                env::var("DESKTOP_SESSION").as_deref(),
                Ok("xfce" | "xfce4" | "Xfce Session")
            ))
    {
        return Err("cannot verify the Xfce preferred WebBrowser".into());
    }
    let desktop = match desktop.as_str() {
        "" if env::var_os("KDE_FULL_SESSION").is_some()
            || env::var_os("KDE_SESSION_VERSION").is_some() =>
        {
            "KDE"
        }
        "" if env::var_os("LXQT_SESSION_CONFIG").is_some() => "LXQt",
        // An unlabeled graphical session can still use Xfce's preferred helper.
        "" if env::var_os("DISPLAY").is_some() || env::var_os("WAYLAND_DISPLAY").is_some() => {
            return Err(UNAVAILABLE.into());
        }
        "" => "X-Generic",
        named => named,
    };
    for name in desktop.split(':') {
        let id = match name.to_ascii_lowercase().as_str() {
            "gnome" | "gnome-classic" | "gnome-flashback" | "cinnamon" | "x-cinnamon" | "mate"
            | "lxde" | "x-generic" => {
                let output = query("gio", &["mime", HTTP])?;
                let first = output.lines().next().unwrap_or_default();
                if first == "No default applications for “x-scheme-handler/http”" {
                    return Err(NO_DEFAULT.to_owned());
                }
                first
                    .strip_prefix("Default application for “x-scheme-handler/http”: ")
                    .map(str::to_owned)
                    .ok_or(UNAVAILABLE)?
            }
            "lxqt" => query("qtxdg-mat", &["defapp", HTTP])?.trim_end().to_owned(),
            "kde" => return kde_http_handler(),
            _ => continue,
        };
        if id.is_empty() {
            return Err(NO_DEFAULT.to_owned());
        }
        return find(&id);
    }
    Err(UNAVAILABLE.to_owned())
}

fn query(program: &str, args: &[&str]) -> Result<String, String> {
    let output = command(program)
        .env("LC_ALL", "C.UTF-8")
        .env("LANGUAGE", "C")
        .args(args)
        .output()
        .map_err(|e| format!("{UNAVAILABLE} ({program}: {e})"))?;
    if !output.status.success() {
        return Err(format!("{UNAVAILABLE} ({program}: {})", output.status));
    }
    String::from_utf8(output.stdout)
        .map_err(|_| format!("{UNAVAILABLE} (invalid {program} output)"))
}

fn kde_http_handler() -> Result<PathBuf, String> {
    if env::var("KDE_SESSION_VERSION").as_deref() != Ok("5") {
        return Err(UNAVAILABLE.to_owned());
    }
    let output = query(
        "ktraderclient5",
        &[
            "--mimetype",
            HTTP,
            "--servicetype",
            "Application",
            "--constraint",
            "[AllowAsDefault] == TRUE",
            "--short",
        ],
    )?;
    let mut lines = output.lines().skip_while(|line| !line.starts_with("got "));
    let count = lines
        .next()
        .and_then(|line| line.strip_prefix("got ")?.strip_suffix(" offers."))
        .and_then(|count| count.parse::<usize>().ok())
        .ok_or(UNAVAILABLE)?;
    if count == 0 {
        return Err(NO_DEFAULT.to_owned());
    }
    // The KDE trader returns offers in preference order. Use exactly its first path.
    let path = lines
        .next()
        .filter(|path| path.ends_with(".desktop"))
        .ok_or(UNAVAILABLE)?;
    if lines.count() != count - 1 {
        return Err(UNAVAILABLE.to_owned());
    }
    let path = PathBuf::from(path);
    path.is_absolute()
        .then_some(path)
        .ok_or_else(|| UNAVAILABLE.to_owned())
}

// GIO and qtxdg-mat print an ID, which can correspond to several filenames.
// A resolver may skip an earlier entry (for example, because of TryExec).
fn find(id: &str) -> Result<PathBuf, String> {
    if !id.ends_with(".desktop") || id.contains('/') {
        return Err("invalid desktop file ID".into());
    }
    let home = env::var_os("XDG_DATA_HOME")
        .filter(|dir| !dir.is_empty())
        .map(PathBuf::from)
        .or_else(|| env::var_os("HOME").map(|home| PathBuf::from(home).join(".local/share")))
        .ok_or(UNAVAILABLE)?;
    let system = env::var_os("XDG_DATA_DIRS")
        .filter(|dirs| !dirs.is_empty())
        .unwrap_or_else(|| "/usr/local/share:/usr/share".into());
    let mut found = None;
    for dir in std::iter::once(home).chain(env::split_paths(&system)) {
        if !dir.is_absolute() {
            return Err(UNAVAILABLE.into());
        }
        lookup(&dir.join("applications"), id, &mut found)?;
    }
    found.ok_or_else(|| format!("cannot find {id}"))
}

/// A desktop file ID is the entry's path below `applications`, with `/` replaced by `-`.
fn lookup(dir: &Path, id: &str, found: &mut Option<PathBuf>) -> Result<(), String> {
    fn metadata(path: &Path) -> Result<Option<std::fs::Metadata>, String> {
        match std::fs::metadata(path) {
            Ok(value) => Ok(Some(value)),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(e) => Err(format!("cannot inspect {}: {e}", path.display())),
        }
    }
    let path = dir.join(id);
    if metadata(&path)?.is_some_and(|m| m.is_file()) {
        if found.as_ref().is_some_and(|other| other != &path) {
            return Err("multiple files match the selected desktop ID".into());
        }
        *found = Some(path);
    }
    for (at, _) in id.match_indices('-') {
        let name = &id[..at];
        if matches!(name, "" | "." | "..") {
            continue;
        }
        let sub = dir.join(name);
        if metadata(&sub)?.is_some_and(|m| m.is_dir()) {
            lookup(&sub, &id[at + 1..], found)?;
        }
    }
    Ok(())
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

pub fn parse(contents: &str, path: &Path) -> Result<Entry, String> {
    let mut dbus = false;
    let mut flatpak = false;
    let mut native_launch = false;
    let mut uses_entry_path = false;
    let (mut exec, mut snap) = (None, None);
    let mut in_entry = false;
    for line in contents.lines() {
        let line = line.trim();
        if line.starts_with('[') {
            in_entry = line == "[Desktop Entry]";
        } else if in_entry && let Some((key, value)) = line.split_once('=') {
            match key.trim_end() {
                "DBusActivatable" => dbus = matches!(value.trim(), "true" | "1"),
                "X-Flatpak" => flatpak = true,
                "Path" if !value.trim().is_empty() => native_launch = true,
                "Exec" => exec = Some(value.trim_start().to_owned()),
                "X-SnapInstanceName" => snap = Some(value.trim_start().to_owned()),
                _ => {}
            }
        }
    }
    if dbus {
        if flatpak {
            return Err(
                "cannot deliver the private file through the Flatpak Documents portal".into(),
            );
        }
        // The bus name is the desktop filename without its suffix. gapplication sends
        // Open and reports delivery errors without falling back to the compatibility Exec.
        let app = path
            .file_name()
            .and_then(|name| name.to_str()?.strip_suffix(".desktop"))
            .filter(|name| !name.starts_with(':'))
            .ok_or("invalid application name for D-Bus activation")?;
        return Ok(Entry {
            exec: vec![
                vec![Piece::Text("gapplication".into())],
                vec![Piece::Text("launch".into())],
                vec![Piece::Text(app.into())],
                vec![Piece::Uri],
            ],
            snap,
        });
    }
    let exec = exec.ok_or("no Exec command")?;
    let mut argv = Vec::new();
    for arg in split(&unescape(&exec))? {
        let pieces = field_codes(&arg, path, &mut native_launch, &mut uses_entry_path)?;
        if !pieces.is_empty() {
            argv.push(pieces);
        }
    }
    if !argv
        .iter()
        .flatten()
        .any(|p| matches!(p, Piece::Path | Piece::Uri))
    {
        return Err("the command does not accept a file".to_owned());
    }
    if native_launch {
        // Older gio launch versions load a keyfile without its filename and drop %k.
        if uses_entry_path {
            return Err("cannot preserve %k during desktop activation".to_owned());
        }
        // Let the desktop interpret metadata substitutions, its working directory and
        // file arguments. Only the selected entry and the private file go to gio.
        let path = path
            .to_str()
            .ok_or("the desktop entry path is not valid Unicode")?;
        argv = vec![
            vec![Piece::Text("gio".into())],
            vec![Piece::Text("launch".into())],
            vec![Piece::Text(path.into())],
            vec![Piece::Uri],
        ];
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

fn field_codes(
    arg: &str,
    path: &Path,
    native_launch: &mut bool,
    uses_entry_path: &mut bool,
) -> Result<Vec<Piece>, String> {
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
            Some('k') => {
                *uses_entry_path = true;
                text.push_str(
                    path.to_str()
                        .ok_or("the desktop entry path is not valid Unicode")?,
                );
                continue;
            }
            Some('i' | 'c') => {
                *native_launch = true;
                continue;
            }
            Some('d' | 'D' | 'n' | 'N' | 'v' | 'm') => continue,
            Some(other) => return Err(format!("unknown field code %{other} in Exec")),
            None => return Err("incomplete field code in Exec".to_owned()),
        };
        if !text.is_empty() {
            pieces.push(Piece::Text(std::mem::take(&mut text)));
        }
        pieces.push(file);
    }
    if !text.is_empty() || arg.is_empty() {
        pieces.push(Piece::Text(text));
    }
    Ok(pieces)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parse(contents: &str) -> Result<Entry, String> {
        super::parse(contents, Path::new("/apps/browser.desktop"))
    }

    fn text(s: &str) -> Vec<Piece> {
        vec![Piece::Text(s.to_owned())]
    }

    #[test]
    fn reads_the_main_entry_of_native_snap_and_flatpak_browsers() {
        let native = parse(
            "[Desktop Entry]\nName=Firefox\nMimeType=text/html;x-scheme-handler/http;\nExec=/usr/lib/firefox/firefox %u\n\
             [Desktop Action new-window]\nExec=/usr/lib/firefox/firefox --new-window %u\n",
        )
        .unwrap();
        assert_eq!(
            native.exec,
            [text("/usr/lib/firefox/firefox"), vec![Piece::Uri]]
        );
        assert_eq!(native.snap, None);

        let snap = parse(
            "[Desktop Entry]\nX-SnapInstanceName=firefox\nMimeType=x-scheme-handler/http\nExec=env BAMF_DESKTOP_FILE_HINT=/var/lib/snapd/desktop/applications/firefox_firefox.desktop /snap/bin/firefox %u\n",
        )
        .unwrap();
        assert_eq!(snap.snap.as_deref(), Some("firefox"));
        assert_eq!(snap.exec.len(), 4);

        let flatpak = parse(
            "[Desktop Entry]\nMimeType=x-scheme-handler/http;\nExec=/usr/bin/flatpak run --branch=stable --file-forwarding org.mozilla.firefox @@u %u @@\n",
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
MimeType = x-scheme-handler/https;x-scheme-handler/http;
Exec = "/opt/My Browser/run" "a\\\\b" "q\\"t" "" 100%% --url=%U%f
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
                vec![Piece::Text("--url=".into()), Piece::Uri, Piece::Path],
            ]
        );
    }

    #[test]
    fn activation_uses_the_selected_bus_name_even_without_a_usable_exec() {
        for exec in ["", "Exec=compat", "Exec=compat %u", "Exec=compat %z"] {
            let entry = super::parse(
                &format!("[Desktop Entry]\nDBusActivatable=true\n{exec}\nX-SnapInstanceName=web"),
                Path::new("/apps/vendor/org.example.Web.desktop"),
            )
            .unwrap();
            assert_eq!(
                entry.exec,
                [
                    text("gapplication"),
                    text("launch"),
                    text("org.example.Web"),
                    vec![Piece::Uri]
                ]
            );
            assert_eq!(entry.snap.as_deref(), Some("web"));
        }
    }

    #[test]
    fn drops_deprecated_codes_and_keeps_intentional_empty_arguments() {
        let entry = parse("[Desktop Entry]\nExec=browser %m %d%D %vkeep \"\" %u").unwrap();
        assert_eq!(
            entry.exec,
            [text("browser"), text("keep"), text(""), vec![Piece::Uri]]
        );
    }

    #[test]
    fn each_metadata_field_or_working_directory_uses_the_desktop_launcher() {
        for (key, args) in [("", "%c"), ("", "%i"), ("Path=/dir\n", "")] {
            let entry = parse(&format!("[Desktop Entry]\n{key}Exec=browser {args} %u\n")).unwrap();
            assert_eq!(
                entry.exec,
                [
                    text("gio"),
                    text("launch"),
                    text("/apps/browser.desktop"),
                    vec![Piece::Uri]
                ]
            );
        }
        let k = parse("[Desktop Entry]\nExec=browser --entry=%k %u\n").unwrap();
        assert_eq!(
            k.exec,
            [
                text("browser"),
                text("--entry=/apps/browser.desktop"),
                vec![Piece::Uri]
            ]
        );
        assert!(parse("[Desktop Entry]\nExec=browser %c %k %u\n").is_err());
        let escaped = parse("[Desktop Entry]\nExec=browser %%c %u\n").unwrap();
        assert_eq!(
            escaped.exec,
            [text("browser"), text("%c"), vec![Piece::Uri]]
        );
    }

    #[test]
    fn rejects_entries_it_cannot_start_with_a_file() {
        for (contents, error) in [
            ("Name=x\n", "no Exec"),
            ("Exec=browser\n", "does not accept a file"),
            ("Exec=browser %z\n", "unknown field code %z"),
            ("Exec=\"browser %u\n", "unterminated quote"),
        ] {
            let contents = format!("[Desktop Entry]\n{contents}[Desktop Action new]\nExec=b %u\n");
            let message = parse(&contents).err().unwrap();
            assert!(message.contains(error), "{contents:?}: {message}");
        }
    }

    #[test]
    fn finds_nested_desktop_ids_without_leaving_applications() {
        let data = tempfile::tempdir().unwrap();
        let apps = data.path().join("applications");
        std::fs::create_dir_all(apps.join("vendor/sub")).unwrap();
        for file in [
            "vendor/sub/web.desktop",
            "top.desktop",
            "../outside.desktop",
        ] {
            std::fs::write(apps.join(file), "").unwrap();
        }
        let select = |id| {
            let mut found = None;
            lookup(&apps, id, &mut found)?;
            Ok::<_, String>(found)
        };
        assert_eq!(
            select("vendor-sub-web.desktop").unwrap(),
            Some(apps.join("vendor/sub/web.desktop"))
        );
        assert_eq!(
            select("top.desktop").unwrap(),
            Some(apps.join("top.desktop"))
        );
        assert_eq!(select("vendor-missing.desktop").unwrap(), None);
        assert_eq!(select("..-outside.desktop").unwrap(), None);
        std::fs::write(apps.join("vendor/sub-web.desktop"), "").unwrap();
        assert!(select("vendor-sub-web.desktop").is_err());
    }

    #[test]
    fn rejects_unsafe_desktop_ids_and_snap_names() {
        assert!(find("../x.desktop").is_err());
        assert!(find("browser").is_err());
        assert!(snap_dir("../x").is_err());
        assert!(snap_dir("").is_err());
    }
}
