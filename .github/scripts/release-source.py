"""Create the version-only child of the dispatched main commit in a clean checkout."""

import os
import re
import subprocess
import tomllib
from pathlib import Path


version = os.environ["VERSION"]
if not re.fullmatch(r"(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)", version):
    raise SystemExit("Expected a stable MAJOR.MINOR.PATCH version.")


def git(*args):
    return subprocess.check_output(["git", *args], text=True).strip()


parent = os.environ["GITHUB_SHA"]
if git("rev-parse", "HEAD") != parent or git("status", "--porcelain"):
    raise SystemExit("Expected a clean checkout of the dispatched commit.")
manifest = Path("Cargo.toml")
lock = Path("Cargo.lock")
old = tomllib.loads(manifest.read_text())["workspace"]["package"]["version"]


def replace_version(text, prefix):
    before = f'{prefix}version = "{old}"'
    if text.count(before) != 1:
        raise SystemExit(f"Expected exactly one {before!r} in the release source.")
    return text.replace(before, f'{prefix}version = "{version}"')


text = replace_version(manifest.read_text(), "[workspace.package]\n")
manifest.write_text(replace_version(text, 'rowtrail-core = { path = "crates/core", '))
text = lock.read_text()
for package in ("rowtrail-core", "rowtrail-server"):
    text = replace_version(text, f'[[package]]\nname = "{package}"\n')
lock.write_text(text)
# The same parent and version must reproduce the same object on a job retry.
date = git("show", "-s", "--format=%cI", parent)
for role in ("AUTHOR", "COMMITTER"):
    os.environ.update({f"GIT_{role}_NAME": "Rowtrail release",
                       f"GIT_{role}_EMAIL": "release@rowtrail.invalid", f"GIT_{role}_DATE": date})
git("add", "--", "Cargo.toml", "Cargo.lock")
git("-c", "commit.gpgsign=false", "commit", "--allow-empty", "-m", f"Release v{version}")
sha = git("rev-parse", "HEAD")
git("bundle", "create", str(Path(os.environ["RUNNER_TEMP"], "source.bundle")), "HEAD", f"^{parent}")
with open(os.environ["GITHUB_OUTPUT"], "a") as outputs:
    print(f"sha={sha}", file=outputs)
with open(os.environ["GITHUB_STEP_SUMMARY"], "a") as summary:
    print(f"Release v{version} from main `{parent}` at versioned commit `{sha}`.", file=summary)
