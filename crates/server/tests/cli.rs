//! The `rowtrail` binary on a real socket.
use std::{
    io::{BufRead, BufReader, Read, Write},
    net::TcpStream,
    process::{Command, Stdio},
    time::Duration,
};

fn http(port: u16, request: &str) -> String {
    let mut stream = TcpStream::connect(("127.0.0.1", port)).unwrap();
    stream
        .set_read_timeout(Some(Duration::from_secs(10)))
        .unwrap();
    stream
        .set_write_timeout(Some(Duration::from_secs(10)))
        .unwrap();
    stream.write_all(request.as_bytes()).unwrap();
    let mut response = String::new();
    stream.read_to_string(&mut response).unwrap();
    response
}

#[test]
fn serves_on_loopback_and_prints_the_token_link() {
    let mut child = Command::new(env!("CARGO_BIN_EXE_rowtrail"))
        .args(["--no-open", "--port", "0"])
        .env_remove("ROWTRAIL_DEV_TOKEN")
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let mut lines = BufReader::new(child.stdout.take().unwrap()).lines();
    let link = lines
        .find_map(|line| line.unwrap().strip_prefix("Open: ").map(str::to_owned))
        .unwrap();
    let rest = link.strip_prefix("http://127.0.0.1:").unwrap();
    let (port, token) = rest.split_once("/#token=").unwrap();
    let port: u16 = port.parse().unwrap();
    assert_eq!(token.len(), 64);
    assert!(token.bytes().all(|b| b.is_ascii_hexdigit()));

    let health = http(
        port,
        &format!("GET /api/health HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n"),
    );
    assert!(health.starts_with("HTTP/1.1 200"), "{health}");
    let list = http(
        port,
        &format!(
            "GET /api/connections HTTP/1.1\r\nHost: localhost:{port}\r\nAuthorization: Bearer {token}\r\nConnection: close\r\n\r\n"
        ),
    );
    assert!(
        list.starts_with("HTTP/1.1 200") && list.ends_with("[]"),
        "{list}"
    );
    child.kill().unwrap();
    child.wait().unwrap();
}

#[test]
fn startup_connection_errors_never_print_the_url() {
    let output = Command::new(env!("CARGO_BIN_EXE_rowtrail"))
        .args([
            "--no-open",
            "--connect",
            "mysql://reader:hunter2@db.example/app",
        ])
        .output()
        .unwrap();
    assert_eq!(output.status.code(), Some(1));
    let stderr = String::from_utf8(output.stderr).unwrap();
    assert!(stderr.contains("--connect #1: unsupported_url"), "{stderr}");
    assert!(
        !stderr.contains("hunter2") && !stderr.contains("db.example"),
        "{stderr}"
    );
    assert!(output.stdout.is_empty());
}

/// The binary with its default browser chosen from a private XDG
/// configuration, where `.html` files and `http` URLs have different handlers.
#[cfg(target_os = "linux")]
mod launch {
    use super::http;
    use std::{
        fs,
        io::{BufRead, BufReader, Read},
        os::unix::{fs::PermissionsExt, process::CommandExt},
        path::{Path, PathBuf},
        process::{Child, Command, Stdio},
        sync::mpsc::{Receiver, channel},
        thread,
        time::{Duration, Instant},
    };

    const DEADLINE: Duration = Duration::from_secs(10);

    /// Kills and reaps the server if a test fails before stopping it.
    struct Server(Child);

    impl Drop for Server {
        fn drop(&mut self) {
            let _ = self.0.kill();
            let _ = self.0.wait();
        }
    }

    struct Run {
        server: Server,
        stderr: Receiver<String>,
        port: u16,
        link: String,
        root: tempfile::TempDir,
    }

    impl Run {
        fn path(&self, relative: &str) -> PathBuf {
            self.root.path().join(relative)
        }

        fn token(&self) -> &str {
            self.link.split_once("#token=").unwrap().1
        }

        fn signal(&self, signal: &str) {
            let pid = self.server.0.id().to_string();
            assert!(
                Command::new("kill")
                    .args([signal, &pid])
                    .status()
                    .unwrap()
                    .success()
            );
        }

        /// Waits for the server to exit and returns whether it succeeded.
        fn exited(&mut self) -> bool {
            let status = until(|| self.server.0.try_wait().unwrap(), "the server to exit");
            status.success()
        }

        fn connections_status(&self) -> String {
            let (port, token) = (self.port, self.token());
            let response = http(
                port,
                &format!(
                    "GET /api/connections HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nAuthorization: Bearer {token}\r\nConnection: close\r\n\r\n"
                ),
            );
            response.lines().next().unwrap_or_default().to_owned()
        }
    }

    fn until<T>(mut check: impl FnMut() -> Option<T>, what: &str) -> T {
        let deadline = Instant::now() + DEADLINE;
        loop {
            if let Some(value) = check() {
                return value;
            }
            assert!(Instant::now() < deadline, "timed out waiting for {what}");
            thread::sleep(Duration::from_millis(20));
        }
    }

    fn lines(stream: impl Read + Send + 'static) -> Receiver<String> {
        let (sender, receiver) = channel();
        thread::spawn(move || {
            for line in BufReader::new(stream).lines() {
                if sender.send(line.unwrap_or_default()).is_err() {
                    break;
                }
            }
        });
        receiver
    }

    /// A `/bin/sh` script, unless `body` starts with its own `#!` line.
    fn script(path: &Path, body: &str) {
        let text = if body.starts_with("#!") {
            format!("{body}\n")
        } else {
            format!("#!/bin/sh\n{body}\n")
        };
        fs::write(path, text).unwrap();
        fs::set_permissions(path, fs::Permissions::from_mode(0o755)).unwrap();
    }

    struct Setup<'a> {
        /// Shell body of the browser.
        browser: &'a str,
        /// Extra `[Desktop Entry]` lines of the browser.
        entry: &'a str,
        /// The desktop ID associated with `http` URLs; with none, no entry declares them.
        http: Option<&'a str>,
        /// Whether the browser's entry declares `http` itself, rather than only the user's
        /// `mimeapps.list` associating it.
        declared: bool,
        /// Override the HTTP associations for a GNOME fixture with a registered competitor.
        gnome_associations: Option<&'a str>,
        /// Where the browser's entry lives below `applications`.
        web_path: &'a str,
        args: &'a [&'a str],
        /// Shell code run before the server replaces the shell.
        prelude: &'a str,
    }

    const SETUP: Setup = Setup {
        browser: "",
        entry: "",
        http: Some("web.desktop"),
        declared: true,
        gnome_associations: None,
        web_path: "web.desktop",
        args: &[],
        prelude: "",
    };

    fn start(setup: Setup) -> Run {
        let root = tempfile::tempdir().unwrap();
        let dir = |name: &str| {
            let path = root.path().join(name);
            fs::create_dir_all(&path).unwrap();
            path
        };
        let (bin, out, tmp, home) = (dir("bin"), dir("out"), dir("tmp"), dir("home"));
        let (config, apps) = (dir("config"), dir("data/applications"));
        // Each handler other than the browser leaves a marker if it is ever used.
        script(&bin.join("browser"), setup.browser);
        script(&bin.join("editor"), r#"touch "$OUT/editor""#);
        script(&bin.join("xdg-open"), r#"touch "$OUT/xdg-open""#);
        script(&bin.join("override"), r#"touch "$OUT/override""#);
        if let Some(path) = std::env::var_os("ROWTRAIL_TEST_GIO") {
            std::os::unix::fs::symlink(fs::canonicalize(path).unwrap(), bin.join("gio")).unwrap();
        }
        let mut defaults = "[Default Applications]\ntext/html=editor.desktop\n".to_owned();
        let entry = |path: &str, exec: String, extra: &str| {
            let path = apps.join(path);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            let text = format!("[Desktop Entry]\nType=Application\nName=x\n{extra}Exec={exec}\n");
            fs::write(path, text).unwrap();
        };
        let http_type = "MimeType=x-scheme-handler/http;\n";
        let mut web = setup.entry.to_owned();
        if let Some(id) = setup.http {
            defaults.push_str(&format!("x-scheme-handler/http={id}\n"));
            if setup.declared {
                web.push_str(http_type);
            } else {
                defaults.push_str(&format!(
                    "[Added Associations]\nx-scheme-handler/http={id};\n"
                ));
            }
            // What `BROWSER` names, for `xdg-settings` to prefer.
            entry(
                "override.desktop",
                format!("{} %u", bin.join("override").display()),
                http_type,
            );
        }
        if let Some(associations) = setup.gnome_associations {
            defaults = format!("[Default Applications]\ntext/html=editor.desktop\n{associations}");
            fs::write(
                apps.join("mimeinfo.cache"),
                "[MIME Cache]\nx-scheme-handler/http=override.desktop;\n",
            )
            .unwrap();
        }
        fs::write(config.join("mimeapps.list"), defaults).unwrap();
        let browser = bin.join("browser");
        let exec = format!("{} \"--flag one\" %u", browser.display());
        entry(setup.web_path, exec, &web);
        let editor = format!("{} %f", bin.join("editor").display());
        entry("editor.desktop", editor, "MimeType=text/html;\n");

        let mut command = Command::new("sh");
        command
            .arg("-c")
            .arg(format!("{}\nexec \"$0\" \"$@\"", setup.prelude))
            .arg(env!("CARGO_BIN_EXE_rowtrail"))
            .args(["--port", "0"])
            .args(setup.args)
            .env_clear()
            .env("PATH", format!("{}:/usr/bin:/bin", bin.display()))
            .env("HOME", &home)
            .env("TMPDIR", &tmp)
            .env("OUT", &out)
            .env("XDG_CURRENT_DESKTOP", "GNOME")
            .env("XDG_CONFIG_HOME", &config)
            .env("XDG_CONFIG_DIRS", root.path().join("none"))
            .env("XDG_DATA_HOME", root.path().join("data"))
            .env("XDG_DATA_DIRS", root.path().join("none"))
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .process_group(0);
        let mut child = command.spawn().unwrap();
        let (stdout, stderr) = (child.stdout.take().unwrap(), child.stderr.take().unwrap());
        let server = Server(child);
        let stdout = lines(stdout);
        let link = until(
            || {
                let line = stdout.recv_timeout(DEADLINE).expect("the Open: line");
                line.strip_prefix("Open: ").map(str::to_owned)
            },
            "the Open: line",
        );
        let port = link["http://127.0.0.1:".len()..]
            .split_once('/')
            .unwrap()
            .0
            .parse()
            .unwrap();
        let run = Run {
            server,
            stderr: lines(stderr),
            port,
            link,
            root,
        };
        assert!(run.connections_status().starts_with("HTTP/1.1 200"));
        run
    }

    fn entries(dir: &Path) -> Vec<PathBuf> {
        fs::read_dir(dir)
            .unwrap()
            .map(|e| e.unwrap().path())
            .collect()
    }

    fn mode(path: &Path) -> u32 {
        fs::metadata(path).unwrap().permissions().mode() & 0o777
    }

    const RECORD: &str =
        r#"printf '%s\n' "$@" > "$OUT/args.part" && mv "$OUT/args.part" "$OUT/args""#;

    /// Waits for the browser's arguments and returns the redirect file they name.
    fn redirect(run: &Run) -> PathBuf {
        let args = until(
            || fs::read_to_string(run.path("out/args")).ok(),
            "the browser",
        );
        assert!(!args.contains(run.token()), "{args}");
        let args: Vec<_> = args.lines().collect();
        assert_eq!(args.len(), 2, "{args:?}");
        assert_eq!(args[0], "--flag one");
        PathBuf::from(args[1].strip_prefix("file://").unwrap())
    }

    fn assert_private_redirect(run: &Run, file: &Path) {
        assert_eq!(file.file_name().unwrap(), "open.html");
        let dir = file.parent().unwrap();
        assert_eq!((mode(dir), mode(file)), (0o700, 0o600));
        let page = fs::read_to_string(file).unwrap();
        assert!(
            page.contains(&format!("content=\"0;url={}\"", run.link)),
            "{page}"
        );
    }

    #[test]
    fn opens_the_http_handler_and_keeps_it_running_after_ctrl_c() {
        let browser = format!(
            "{RECORD}\necho $$ > \"$OUT/pid.part\" && mv \"$OUT/pid.part\" \"$OUT/pid\"\nexec sleep 30"
        );
        let mut run = start(Setup {
            browser: &browser,
            ..SETUP
        });
        let file = redirect(&run);
        assert_eq!(entries(&run.path("tmp")), [file.parent().unwrap()]);
        assert_private_redirect(&run, &file);
        assert!(!run.path("out/editor").exists() && !run.path("out/xdg-open").exists());

        // Ctrl+C in a terminal signals the whole foreground process group.
        let pid = until(|| fs::read_to_string(run.path("out/pid")).ok(), "the pid");
        let group = format!("-{}", run.server.0.id());
        assert!(
            Command::new("kill")
                .args(["-INT", "--", &group])
                .status()
                .unwrap()
                .success()
        );
        assert!(run.exited());
        assert!(entries(&run.path("tmp")).is_empty());
        let alive = Command::new("kill")
            .args(["-0", pid.trim()])
            .status()
            .unwrap();
        let _ = Command::new("kill").arg(pid.trim()).status();
        assert!(alive.success(), "Ctrl+C also stopped the browser");
    }

    #[test]
    fn opens_a_browser_with_a_nested_desktop_id() {
        let run = start(Setup {
            browser: RECORD,
            http: Some("vendor-web.desktop"),
            web_path: "vendor/web.desktop",
            ..SETUP
        });
        let file = redirect(&run);
        assert_private_redirect(&run, &file);
    }

    #[test]
    fn opens_a_browser_associated_with_http_only_by_the_user() {
        let run = start(Setup {
            browser: RECORD,
            http: Some("vendor-web.desktop"),
            declared: false,
            web_path: "vendor/web.desktop",
            prelude: "BROWSER=override; export BROWSER",
            ..SETUP
        });
        let file = redirect(&run);
        assert_private_redirect(&run, &file);
        assert!(!run.path("out/override").exists() && !run.path("out/editor").exists());
    }

    #[test]
    fn gnome_opens_the_effective_http_handler() {
        let added = "[Added Associations]\nx-scheme-handler/http=vendor-wéb.desktop;\n";
        let explicit = format!("x-scheme-handler/http=vendor-wéb.desktop;\n{added}");
        let stale = format!("x-scheme-handler/http=absent.desktop;vendor-wéb.desktop;\n{added}");
        for associations in [added, &explicit, &stale] {
            let run = start(Setup {
                browser: RECORD,
                http: Some("vendor-wéb.desktop"),
                declared: false,
                web_path: "vendor/wéb.desktop",
                gnome_associations: Some(associations),
                prelude: "export XDG_CURRENT_DESKTOP=ubuntu:GNOME BROWSER=override LANGUAGE=es",
                ..SETUP
            });
            assert_private_redirect(&run, &redirect(&run));
            assert!(!run.path("out/override").exists() && !run.path("out/editor").exists());
        }
    }

    #[test]
    fn gnome_respects_removal_of_the_last_http_handler() {
        let run = start(Setup {
            declared: false,
            gnome_associations: Some(
                "[Removed Associations]\nx-scheme-handler/http=override.desktop;\n",
            ),
            prelude: "export XDG_CURRENT_DESKTOP=GNOME",
            ..SETUP
        });
        let line = run.stderr.recv_timeout(DEADLINE).expect("a launch error");
        assert!(line.contains("no default web browser is set"), "{line}");
        assert!(entries(&run.path("out")).is_empty() && entries(&run.path("tmp")).is_empty());
    }

    #[test]
    fn unverified_desktop_queries_never_launch_a_removed_or_competing_handler() {
        for prelude in [
            r#"ln -sf /bin/false "$HOME/../bin/gio""#,
            "export XDG_CURRENT_DESKTOP=KDE KDE_SESSION_VERSION=6",
        ] {
            for associations in [
                "[Removed Associations]\nx-scheme-handler/http=override.desktop;\n",
                "[Added Associations]\nx-scheme-handler/http=vendor-web.desktop;\n",
            ] {
                let run = start(Setup {
                    browser: RECORD,
                    http: Some("vendor-web.desktop"),
                    declared: false,
                    web_path: "vendor/web.desktop",
                    gnome_associations: Some(associations),
                    prelude,
                    ..SETUP
                });
                let line = run.stderr.recv_timeout(DEADLINE).expect("a lookup error");
                assert!(
                    line.contains("cannot determine the default web browser"),
                    "{line}"
                );
                assert!(
                    entries(&run.path("tmp")).is_empty() && entries(&run.path("out")).is_empty()
                );
            }
        }
    }

    #[test]
    fn id_only_resolvers_refuse_duplicate_desktop_files_before_redirect_creation() {
        let duplicate = r#"mkdir -p "$XDG_DATA_DIRS/applications"
            cp "$XDG_DATA_HOME/applications/web.desktop" "$XDG_DATA_DIRS/applications/"
            echo 'TryExec=/nonexistent-rowtrail-test-browser' >> "$XDG_DATA_HOME/applications/web.desktop"
            umask 0477"#;
        let lxqt = r#"export XDG_CURRENT_DESKTOP=LXQt
            printf '#!/bin/sh\necho web.desktop\n' > "$HOME/../bin/qtxdg-mat"
            chmod +x "$HOME/../bin/qtxdg-mat""#;
        for resolver in ["", lxqt] {
            let prelude = format!("{resolver}\n{duplicate}");
            let run = start(Setup {
                browser: RECORD,
                prelude: &prelude,
                ..SETUP
            });
            let line = run.stderr.recv_timeout(DEADLINE).expect("manual fallback");
            assert!(
                line.contains("multiple files match")
                    && line.contains("open the link above yourself"),
                "{line}"
            );
            assert!(entries(&run.path("tmp")).is_empty() && entries(&run.path("out")).is_empty());
            assert!(run.connections_status().starts_with("HTTP/1.1 200"));
        }
    }

    #[test]
    fn unverifiable_xfce_and_flatpak_handlers_leave_the_printed_link_usable() {
        let xfce = r#"mkdir -p "$XDG_CONFIG_HOME/xfce4"
            echo 'WebBrowser=override' > "$XDG_CONFIG_HOME/xfce4/helpers.rc""#;
        let cases = [
            (
                format!("{xfce}\nexport XDG_CURRENT_DESKTOP=XFCE"),
                "",
                "Xfce preferred WebBrowser",
            ),
            (
                format!("{xfce}\nexport XDG_CURRENT_DESKTOP=GNOME:XFCE"),
                "",
                "Xfce preferred WebBrowser",
            ),
            (
                format!("{xfce}\nunset XDG_CURRENT_DESKTOP\nexport DESKTOP_SESSION=xfce4"),
                "",
                "Xfce preferred WebBrowser",
            ),
            (
                format!("{xfce}\nunset XDG_CURRENT_DESKTOP\nexport DISPLAY=:1"),
                "",
                "cannot determine the default web browser",
            ),
            (
                String::new(),
                "X-Flatpak=org.example.Browser\nDBusActivatable=true\n",
                "Flatpak Documents portal",
            ),
        ];
        for (prelude, entry, reason) in cases {
            // Any redirect creation attempt would instead fail the private-directory check.
            let prelude = format!("{prelude}\numask 0477");
            let run = start(Setup {
                browser: RECORD,
                entry,
                prelude: &prelude,
                ..SETUP
            });
            let line = run.stderr.recv_timeout(DEADLINE).expect("manual fallback");
            assert!(
                line.contains(reason) && line.contains("open the link above yourself"),
                "{line}"
            );
            assert!(entries(&run.path("tmp")).is_empty() && entries(&run.path("out")).is_empty());
            assert!(run.connections_status().starts_with("HTTP/1.1 200"));
        }
    }

    #[test]
    fn desktop_activation_preserves_metadata_arguments_and_the_working_directory() {
        let browser = r#"printf '%s\n' "$PWD" "${ROWTRAIL_DEV_TOKEN-unset}" "$@" > "$OUT/seen.part" && mv "$OUT/seen.part" "$OUT/seen""#;
        let prelude = r#"export ROWTRAIL_DEV_TOKEN=test-development-token
            cat > "$XDG_DATA_HOME/applications/web.desktop" <<EOF
[Desktop Entry]
Type=Application
Name=Example Profile
Icon=example-icon
MimeType=x-scheme-handler/http;
Path=$HOME
Exec=$HOME/../bin/browser --profile %c %i %u
EOF"#;
        let mut run = start(Setup {
            browser,
            prelude,
            ..SETUP
        });
        let seen = until(
            || fs::read_to_string(run.path("out/seen")).ok(),
            "desktop activation",
        );
        let fields: Vec<_> = seen.lines().collect();
        assert_eq!(fields.len(), 7, "{fields:?}");
        assert_eq!(Path::new(fields[0]), run.path("home"));
        assert_eq!(
            &fields[1..6],
            [
                "unset",
                "--profile",
                "Example Profile",
                "--icon",
                "example-icon"
            ]
        );
        let file = Path::new(fields[6].strip_prefix("file://").unwrap_or(fields[6]));
        assert!(!seen.contains(run.token()));
        assert_private_redirect(&run, file);
        run.signal("-TERM");
        assert!(run.exited());
        assert!(!file.exists());
    }

    #[test]
    fn opens_the_http_handler_rather_than_the_browser_variable() {
        let run = start(Setup {
            browser: RECORD,
            prelude: "BROWSER=override; export BROWSER",
            ..SETUP
        });
        let file = redirect(&run);
        assert_private_redirect(&run, &file);
        assert!(!run.path("out/override").exists());
    }

    #[test]
    fn the_browser_never_gets_the_development_token() {
        let browser =
            format!("env > \"$OUT/env.part\" && mv \"$OUT/env.part\" \"$OUT/env\"\n{RECORD}");
        let run = start(Setup {
            browser: &browser,
            prelude: "ROWTRAIL_DEV_TOKEN=fixed-dev-token; export ROWTRAIL_DEV_TOKEN",
            ..SETUP
        });
        assert_eq!(run.token(), "fixed-dev-token");
        redirect(&run);
        let env = fs::read_to_string(run.path("out/env")).unwrap();
        assert!(
            env.contains("OUT=") && !env.contains("fixed-dev-token"),
            "{env}"
        );
    }

    #[test]
    fn a_browser_failing_after_the_launch_window_is_not_a_launch_failure() {
        // Started fresh, a browser runs on; this one fails 6 s later, past the 5 s window.
        let browser = format!("{RECORD}\nsleep 6\nexit 3");
        let run = start(Setup {
            browser: &browser,
            ..SETUP
        });
        let file = redirect(&run);
        let line = run.stderr.recv_timeout(Duration::from_secs(8));
        assert!(line.is_err(), "{line:?}");
        assert!(file.exists());
    }

    #[test]
    fn a_snap_browser_gets_the_redirect_in_its_own_directory() {
        let run = start(Setup {
            browser: RECORD,
            entry: "X-SnapInstanceName=fakesnap\n",
            ..SETUP
        });
        let file = redirect(&run);
        let common = run.path("home/snap/fakesnap/common");
        assert_eq!(file.parent().unwrap().parent().unwrap(), common);
        assert_eq!(mode(&common), 0o700);
        assert_private_redirect(&run, &file);
        assert!(entries(&run.path("tmp")).is_empty());
    }

    #[test]
    fn a_stalled_request_cannot_keep_the_server_or_its_redirect() {
        use std::{io::Write, net::TcpStream};
        let mut run = start(Setup {
            browser: RECORD,
            ..SETUP
        });
        redirect(&run);
        let mut stalled = TcpStream::connect(("127.0.0.1", run.port)).unwrap();
        stalled.write_all(b"GET /api/health HTTP/1.1\r\n").unwrap();
        thread::sleep(Duration::from_millis(200));
        run.signal("-TERM");
        assert!(run.exited());
        assert!(entries(&run.path("tmp")).is_empty());
    }

    #[test]
    fn stops_cleanly_on_term_and_hangup_unless_hangup_is_ignored() {
        for signal in ["-TERM", "-HUP"] {
            let mut run = start(Setup {
                browser: RECORD,
                ..SETUP
            });
            redirect(&run);
            run.signal(signal);
            assert!(run.exited(), "{signal}");
            assert!(entries(&run.path("tmp")).is_empty(), "{signal}");
        }
        let mut run = start(Setup {
            browser: RECORD,
            prelude: "trap '' HUP",
            ..SETUP
        });
        redirect(&run);
        run.signal("-HUP");
        thread::sleep(Duration::from_millis(300));
        assert!(run.connections_status().starts_with("HTTP/1.1 200"));
        run.signal("-TERM");
        assert!(run.exited());
        assert!(entries(&run.path("tmp")).is_empty());
    }

    #[test]
    fn a_failed_launch_removes_the_redirect_and_keeps_the_server() {
        let cases = [
            (
                Setup {
                    browser: "exit 3",
                    ..SETUP
                },
                "launch ended with exit status: 3",
            ),
            (
                Setup {
                    browser: "#!/nonexistent/interpreter",
                    ..SETUP
                },
                "cannot start the browser",
            ),
            (
                Setup {
                    http: None,
                    ..SETUP
                },
                "no default web browser is set",
            ),
            (
                Setup {
                    prelude: "umask 0477",
                    ..SETUP
                },
                "cannot establish private access",
            ),
            // `xdg-settings` would fall back to the `.html` handler here.
            (
                Setup {
                    http: None,
                    prelude: "XDG_CURRENT_DESKTOP=KDE; export XDG_CURRENT_DESKTOP",
                    ..SETUP
                },
                "cannot determine the default web browser",
            ),
        ];
        for (setup, reason) in cases {
            let run = start(setup);
            let line = run.stderr.recv_timeout(DEADLINE).expect("a launch error");
            assert!(
                line.contains("could not open the browser") && line.contains(reason),
                "{line}"
            );
            until(
                || entries(&run.path("tmp")).is_empty().then_some(()),
                "the cleanup",
            );
            assert!(run.connections_status().starts_with("HTTP/1.1 200"));
            assert!(!run.path("out/editor").exists() && !run.path("out/xdg-open").exists());
        }
    }

    #[test]
    fn no_open_writes_no_redirect_and_runs_no_browser() {
        let run = start(Setup {
            browser: RECORD,
            args: &["--no-open"],
            ..SETUP
        });
        // A launch writes its file within milliseconds of the Open: line.
        thread::sleep(Duration::from_millis(300));
        assert!(entries(&run.path("tmp")).is_empty());
        assert!(entries(&run.path("out")).is_empty());
    }
}
