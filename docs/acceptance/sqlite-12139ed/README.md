# SQLite acceptance on Linux · 20 December 2026

The scripted browser run passed on `12139ed95b8c9e36c0c8360a2aac151a1c0489cf` for [#15](https://github.com/juacker/rowtrail/issues/15). It followed the visible link row. The one-step shortcut remains deferred under [#49](https://github.com/juacker/rowtrail/issues/49). The [earlier release run](../v0.1.2/) covers a different binary.

## Search and pagination

To repeat the steps manually, start in a clean checkout of that revision with Node 22.23.5, Rust 1.100.1 and the `sqlite3` CLI. Build the production web assets before the debug executable. Run the tests in a foreground shell.

```sh
(cd web && npm ci && node node_modules/vite/bin/vite.js build && node scripts/check-no-mock.mjs)
cargo build --locked
cargo test --locked --workspace
python3 dev/make_sample.py --scale 0.1 --out sample.db --verify
sqlite3 -readonly sample.db 'SELECT product_id, category_id FROM product_categories WHERE category_id = 45 ORDER BY product_id;'
target/debug/rowtrail --no-open --port 0
```

Open the printed session link in Chromium and connect `sample.db`. Search for `RT-GRO-00001`, open product 1, then open its Product categories row `(1, 45)`. Follow Categories to **Black Friday**. Open the incoming Product categories group and choose **Load 25 more**. Compare the rows against the query above and open the first new row.

Selected output from Chromium 158.0.8127.107 and the browser harness

```text
Served HTML and all 3 production assets match dist byte for byte.
Ordinary path continued through Black Friday's Product categories group: 25 → 31, both key pages matched SQLite, and page two opened link row (156, 45).
```

![Black Friday and its second page of link rows, with form fields and paths masked](second-page.png)

## Read-only checks

The foreground Rust run passed 155 tests. The SQLite session test attempted writes with query-only enabled and again with it disabled on the read-only connection. Selected output

```text
test source::sqlite::tests::every_session_refuses_writes_and_preserves_file ... ok
test source::sqlite::tests::public_execution_enforces_the_guard_and_hard_cap ... ok
```

The HTTP script received 200 for matching loopback Host and Origin on `GET /api/health`, 403 for a foreign value in either header and 401 for missing or incorrect bearer credentials on `GET /api/schema`. Authenticated requests returned 405 for `PATCH /api/row` and 404 for `POST /api/query`. Six unprivileged file checks covered all four WAL and shared-memory sidecar combinations plus a missing or unreadable database. File sets and hashes stayed unchanged.

## Synthetic GPU observation

From the same checkout, serve the development mock locally.

```sh
(cd web && VITE_MOCK=1 node node_modules/vite/bin/vite.js build --mode development --outDir ../dev-dist)
python3 -m http.server 8000 --bind 127.0.0.1 --directory dev-dist
```

Headless Chromium 158.0.8127.107 used AMD Radeon 780M via ANGLE EGL and OpenGL ES 3.2 with software rasterization disabled. At 1440×900, `/?graph-stress` displayed 10,000 synthetic rows as dots with 9,999 edges.

At fit zoom the fixture panned horizontally for three seconds. The final two seconds included 121 intervals between render callbacks and the window boundaries. Of these, 62 exceeded 16.7 ms before rounding (median 16.7 ms, p95 17.1 ms). This pan held zoom constant.

![Ten thousand rows at fit zoom](dots.png)

Chromium ran with `--use-gl=angle --use-angle=gl-egl --enable-gpu --disable-software-rasterizer --ignore-gpu-blocklist`.

For `/?graph-stress&tiers`, the script extended the graph from 1,500 to 10,000 rows at 5100×3650 (4480×3598 canvas). To extend the fixture, use `window.cardFixture.store.addRelated` with the same parent groups and row format as [populateStressGraph](../../../web/src/mock/graph-stress.ts), appending only IDs 1500 through 9999. Clear selection with `store.select(null)` and wait for layout to settle.

The script alternated between 68 and 245 CSS pixels of grid spacing for six three-second linear camera moves centered initially at `(-21.028574, 24.928571)`. For starting ratio `r`, each move added `0.005r` to x, subtracted `0.004r` from y and ended at `0.99r`. Nine evenly spaced geometry samples per path in separate passes confirmed the mounted and intersecting card counts.

| Cards intersecting canvas | Intervals over 16.7 ms | Share | Median | p95 |
| ---: | ---: | ---: | ---: | ---: |
| 0 | 397 / 408 | 97.30% | 21.9 ms | 25.7 ms |
| 150 | 253 / 258 | 98.06% | 35.8 ms | 38.6 ms |

![150 synthetic cards during the card-tier run, scaled down](cards.png)

Most intervals exceeded 16.7 ms in both tiers. The table pools successive Sigma `afterRender` intervals across three trials per tier. Starting zoom differed, so the comparison cannot isolate the cost of cards. Display presentation and SQLite traversal timings remain unmeasured.
