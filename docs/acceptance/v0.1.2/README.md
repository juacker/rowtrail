# SQLite acceptance on Linux · v0.1.2

The published Linux x86-64 binary passed the scripted search, link-row traversal and second-page checks using the synthetic SQLite sample. The user opens the link row and follows its Categories relation. The one-click shortcut remains deferred in [#49](https://github.com/juacker/rowtrail/issues/49). This records the release evidence for [#15](https://github.com/juacker/rowtrail/issues/15) following the earlier results in [PR #72](https://github.com/juacker/rowtrail/pull/72).

## Packaged browser run

Use a fresh checkout of tag `v0.1.2` (`6b74edf937d0705ddf6798c2c4054b9254ba9d30`). From its root, download the release assets, generate the sample at one-tenth scale and start the executable.

```sh
gh release download v0.1.2 --repo juacker/rowtrail --pattern 'rowtrail-linux-x86_64.tar.gz*'
sha256sum --check rowtrail-linux-x86_64.tar.gz.sha256
tar -xzf rowtrail-linux-x86_64.tar.gz rowtrail
./rowtrail --version
python3 dev/make_sample.py --scale 0.1 --out sample.db --verify
./rowtrail --no-open --port 0
```

Selected output on glibc 2.44:

```text
rowtrail-linux-x86_64.tar.gz: OK
rowtrail 0.1.2
```

Chromium 158.0.8127.107 opened the printed session link, cleared the URL fragment and retained authentication after reload. With `sample.db` connected, the script performed these checks:

1. Search for `RT-GRO-00001` and open product `1` (Fjell Max Green Tea).
2. Open its Product categories link row `(1, 45)` and follow Categories to **Black Friday** (`45`).
3. Open Black Friday’s incoming Product categories group. Choose **Load 25 more** at 25 of 31. The group showed 31 of 31. Both pages matched SQLite in key order. Opening the first row on page two displayed `(156, 45)`.

![The Black Friday card and Product categories group showing 31 of 31](second-page.png)

A separate Orders group grew from 25 to 50 of 300 and opened order `100048`. The desktop run (1440×900) and three emulated phone contexts (390×844) completed the canvas checks with zero page or console errors. On one phone run, the toolbar covered a link chip’s midpoint. The passing rerun displayed that row as a card, so pointer access to the chip remains unverified. Earlier tests on identical canvas sources found that Fit clipped the group pager and the Collapse, Focus and Close controls at 1440×600 and 1440×700. Physical touch and native browser launch, handler selection and portal behavior remain unverified. Windows and macOS were outside the run.

## Read-only checks

The packaged HTTP service accepted the allowed loopback Host and Origin values, rejected foreign values and missing or incorrect bearer tokens, refused row edits and exposed no arbitrary SQL endpoint. The SQLite session opened with `mode=ro` and `PRAGMA query_only = ON`. Earlier Rust tests of the query guard and session write refusal used identical Rust sources.

Six unprivileged file cases covered both WAL sidecars present, either missing, both missing, and a missing or unreadable database. File sets and hashes stayed unchanged in all six. The browser displayed WAL guidance without disclosing the path. Selected output:

```text
HTTP refused row edits and exposes no arbitrary SQL endpoint.
Production UI displayed the read-only file error and WAL guidance without the path.
```

## Synthetic GPU run

The performance run used the same tag’s development mock graph. These commands serve the fixture. The timed camera sequence is described below.

```sh
cd web
npm ci
VITE_MOCK=1 node node_modules/vite/bin/vite.js build --mode development --outDir ../dev-dist
python3 -m http.server 8000 --bind 127.0.0.1 --directory ../dev-dist
```

At `/?graph-stress`, headless Chromium 158.0.8127.107 rendered 10,000 rows as dots and 9,999 edges at 1440×900, with 6.42 CSS pixels between adjacent dots. The renderer used an AMD Radeon 780M (`1002:1900`) through ANGLE EGL and OpenGL ES 3.2, with software rasterization disabled.

![Canvas at the dot zoom level](dots.png)

For timing, the run extended the `/?graph-stress&tiers` fixture from 1,500 to 10,000 rows. The viewport was 5100×3650 and the canvas 4480×3598. Six alternating three-second pan-and-zoom trials started at 68 and 245 CSS pixels of grid spacing for the dot and card tiers. Each linear pan changed the camera coordinates by +0.005 × the starting camera ratio on x and −0.004 × that ratio on y, while reducing the ratio by 1%. In a separate pass along each trial’s camera path, all nine samples confirmed exactly 0 or 150 mounted cards intersecting the canvas. The table pools intervals between successive Sigma `afterRender` callbacks across three trials per tier.

| Visible cards | Intervals over 16.7 ms | Share | Median | 95th percentile |
| ---: | ---: | ---: | ---: | ---: |
| 0 | 366 / 375 | 97.60% | 23.2 ms | 30.8 ms |
| 150 | 209 / 211 | 99.05% | 42.6 ms | 58.2 ms |

![Canvas with 150 visible synthetic row cards](cards.png)

Most render intervals exceeded 16.7 ms in both tiers. The different starting zooms limit attribution to card count alone. Display presentation times and GPU timings for the packaged SQLite traversal remain unmeasured.
