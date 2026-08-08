---
name: release
description: Cut a term.hut release — bump version, build the signed/notarized dmg, commit, tag, and push. Use when the user asks to "cut a release", "ship a release", or "release version X".
---

# Cut a term.hut release

Releases are driven by `scripts/release.sh`, which bumps the version in
`src-tauri/tauri.conf.json` + `src-tauri/Cargo.toml`, runs `cargo tauri build`
(signing + notarization creds come from `.env`), verifies the codesign, and
copies the dmg into `releases/` (gitignored). The script does not touch git —
you handle the commit, tag, and push after the build succeeds.

## Steps

1. **Pick the version.** The scheme is `<YY>.<M>.<build>` — two-digit year,
   month with no leading zero, and a build count that increments per release
   and resets to 1 in a new month (e.g. the third release of July 2026 is
   `26.7.3`). If the user named a version, use it. Otherwise run
   `scripts/release.sh` with no argument — it computes the next version from
   today's date and the current version in `src-tauri/tauri.conf.json` — but
   state the computed version to the user first. If the computed version would
   sort lower than the current one (e.g. the current version has a typo'd
   year), flag it and ask the user which version to use.

2. **Check the tree.** Run `git status`. Uncommitted work is fine — release
   commits here traditionally bundle pending changes — but tell the user what
   will be swept into the release commit before proceeding.

3. **Build.** Run `scripts/release.sh <version>` (or with no argument to use
   the auto-computed version). The build compiles Rust and
   notarizes with Apple, so it can take several minutes — run it in the
   background (`run_in_background: true`) with a generous timeout and wait for
   it to finish. If notarization fails, check that `.env` exists and stop;
   don't retry blindly.

4. **Commit.** Stage everything and commit with this format (matching prior
   releases like `a2d5660`):

   ```
   release <version>

   - <bullet per notable change since the last release commit>
   ```

   Get the bullets from `git log --oneline <last-release-commit>..HEAD` plus
   whatever uncommitted work is being swept in. Keep them short.

5. **Tag and push.** `git tag v<version>`, then `git push origin main --tags`.
   The remote is GitHub (`HutsonLabs/term.hut`, private). Pushing the tag
   triggers `.github/workflows/release-linux.yml`, which builds the linux amd64
   deb on a GitHub-hosted runner and attaches it to the release on the public
   mirror — never build the deb with local docker (`scripts/build-linux.sh` is
   a fallback for when CI is down). Watch the run with
   `gh run watch --repo HutsonLabs/term.hut` and confirm the deb appears on the
   release before reporting success.

6. **Publish.** Run `scripts/publish-release.sh <version>`. It creates the
   release for tag `v<version>` (if needed) on the public mirror
   `HutsonLabs/term.hut-releases` and uploads the notarized dmg, the updater
   tarball, and `latest.json` as assets. Auth comes from `GITHUB_TOKEN` or the
   github.com git credential entry. It's idempotent — safe to rerun if the
   upload fails partway.

7. **Report.** Tell the user the version, the dmg path in `releases/`, the
   commit/tag that were pushed, and the release URL on the public mirror.
