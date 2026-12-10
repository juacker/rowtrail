# Rowtrail

**Follow the trail through your data.** Rowtrail is a local, read-only visual explorer for SQLite. Search for a value, open a matching row as a card and follow its relationships to other records.

## Download for Linux

For an x86_64 Linux desktop with glibc, check the **Assets** list on [GitHub Releases](https://github.com/juacker/rowtrail/releases). When a release includes the Linux binary, download `rowtrail-linux-x86_64.tar.gz` and `rowtrail-linux-x86_64.tar.gz.sha256` into the same empty directory. The build and smoke test use Ubuntu 24.04 (glibc 2.39). It includes the web UI and runs without Rust or Node.js.

From the download directory, verify the archive, extract it, and start Rowtrail:

```sh
sha256sum --check rowtrail-linux-x86_64.tar.gz.sha256 &&
tar -xzf rowtrail-linux-x86_64.tar.gz &&
./rowtrail
```

Keep the terminal open while exploring. If your browser does not open, paste the complete session link printed in the terminal into your browser. Keep the link private because it grants access to the running session. Press **Ctrl+C** to stop Rowtrail.

## Install on Arch Linux

On x86_64 with `yay` installed, install the release binary from the AUR and launch it from a terminal.

```sh
yay -S rowtrail-bin
rowtrail
```

## Install from source on Linux

From the repository root, use a POSIX shell, rustup, a C compiler and linker, and Node.js with npm. Rust is pinned in `rust-toolchain.toml` and Node.js in `web/.nvmrc`. With [nvm](https://github.com/nvm-sh/nvm) installed, run the following. Build the production web UI before compiling Rust so the executable embeds the UI.

```sh
rustup toolchain install &&
(cd web && nvm install && npm ci && npm run build) &&
cargo build --release --locked -p rowtrail-server &&
./target/release/rowtrail --version
```

## Try the sample

With Python 3.10 or later, generate the sample in `dev/sample.db` and start Rowtrail. The generator replaces any previous sample at that path.

```sh
python3 dev/make_sample.py --verify &&
./target/release/rowtrail --connect sqlite://dev/sample.db
```

On Plasma 6, Sway, Xfce and unrecognized Linux desktops, paste the complete session link from the terminal into your browser. Do the same if your default browser uses a D-Bus-activatable Flatpak desktop entry. On supported desktops Rowtrail tries to open the default HTTP browser automatically. If the page does not load, use the printed link. Keep it private because it grants access to your running session.

Search for `juan.perez@example.com` to find Juan Pérez’s account and three support tickets.

![Search results for juan.perez@example.com grouped under Accounts and Support tickets](docs/images/search.png)

Open the matching account and follow **Users** to see the linked user.

![Juan Pérez’s account connected to the jperez@example.com user on the canvas, with account details in the side panel](docs/images/relationships.png)

Press **Ctrl+C** in the terminal to stop Rowtrail.

## Open your own SQLite database

On a Linux desktop, open the connection form, enter an optional name and select **Open SQLite file…**. Choose your database and select **Open** to connect immediately. The dialog appears on the desktop running Rowtrail. If the desktop file chooser is unavailable, enter a SQLite connection URL in the form.

To connect at startup from the repository root, paste the absolute path to your existing database at the prompt. Python 3 encodes the filename for the SQLite connection URL, including literal `%`, `#` and `?` characters.

```sh
printf 'SQLite file (absolute path): '
IFS= read -r database_path &&
encoded_path=$(python3 -c 'import sys; from urllib.parse import quote; print(quote(sys.argv[1]))' "$database_path") &&
./target/release/rowtrail --connect "sqlite://$encoded_path"
```

Rowtrail serves the UI on `127.0.0.1`. If the browser does not open, copy the complete link printed in the terminal, including `#token=…`, into your browser. Keep that session link private. Add `--no-open` to the launch command to open the link manually. Closing the tab leaves the server running until you press **Ctrl+C**.

## First MVP release notes

- This release opens SQLite databases read-only and lets you explore direct relationships. For the sample schema and more values to search, see the [sample guide](dev/README.md).
- Linux uses the printed session link on Plasma 6, Sway, Xfce and unrecognized desktops, and for D-Bus-activatable Flatpak browser entries. On GNOME, automatic opening requires `gio`. If several desktop files match the browser ID reported by GIO or LXQt, open the printed link manually.
- In UTF-16LE and UTF-16BE databases, a search result stays visible but cannot be opened if any text component of its selected primary or unique key contains a character above U+FFFF, such as 😀. This prevents opening the wrong row when different stored keys decode to the same text. An alternate integer key does not override the selected key.
- Reading a column whose declared type contains invalid UTF-8 can cause a read to fail. An existing row may appear missing, or a related page may be empty even when its count is positive.

## Documentation

- [Architecture](docs/ARCHITECTURE.md)
- [API contract](docs/API.md)
- [Contributing](CONTRIBUTING.md)

## License

Rowtrail is licensed under the [MIT License](LICENSE-MIT).
