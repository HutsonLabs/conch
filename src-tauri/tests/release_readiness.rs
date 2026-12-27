//! Release readiness for conch-server (docs/plans/remote-server.md, F8.3 and
//! the "ship" half of Phase 8): the checks a release has to pass before the
//! first one that installs conch-server on users' hosts goes out.
//!
//! - **Build.** `scripts/build-conch-server.sh --version V` builds the three
//!   assets for a release that hasn't been cut yet into a scratch directory,
//!   without touching a tracked file, so a release can be rehearsed on any
//!   checkout. The cross build itself takes minutes and needs cargo-zigbuild
//!   and the musl targets, so it is gated behind `HUT_BUILD_IT=1`; the
//!   argument handling runs always, against stub toolchains.
//! - **Publish.** `scripts/publish-release.sh --dry-run V` verifies the staged
//!   assets exactly as a real publish does, then prints every asset it would
//!   upload and the URL each conch-server installer will download from, and
//!   touches neither the network nor the credential store.
//! - **Publish order.** A publish (against a fake GitHub) uploads every
//!   asset, then checks each URL latest.json names at the site, then
//!   uploads latest.json, then makes the release latest; in release.yml and
//!   finish-release.yml the one job that writes latest.json needs every job
//!   that uploads an asset. `scripts/spaces-dispatch.sh` (against a fake
//!   Spaces API) retries an error object in place of the run list and names
//!   a waited run's failed jobs and their ::error:: lines. No workflow job is
//!   more than five `needs` deep (spacer leaves a deeper one blocked when a
//!   job above it is skipped), and a release with nothing to release fails
//!   its run saying so (scripts/ci/delta.sh).
//! - **Release.** `scripts/release.sh` builds the server after the version
//!   bump and before the app, and a failed server build stops the release
//!   before anything is signed. Run in a scratch copy against stub tools
//!   (`cargo`, `security`, `kit`, `codesign`, `xcrun`, `spctl`), so nothing is
//!   built, signed or notarized for real.
//! - **Signing identity.** The Developer ID identity is not pinned in
//!   `src-tauri/tauri.conf.json` (a plain `cargo tauri build` is an unsigned
//!   dev build); release.sh supplies it at build time with `--config`, and
//!   unlocks the shared apple-signing keychain (`kit sign unlock`) and stops
//!   before building when the identity isn't there or the unlock fails.
//! - **Names.** The assets, packages and install scripts are Conch's
//!   (`Conch_<v>.dmg`, `conch_<v>_<arch>.deb`, `conch-install.sh`, ...); the
//!   install scripts are published under their old `termhut-*` names too,
//!   latest.json sends every install (one from before the rename included)
//!   to the conch assets under the keys it already reads, the deb and rpm
//!   replace `term-hut`, and `/usr/bin/term-hut`, the Mac's
//!   `Contents/MacOS/term-hut` and the `th` link stay.
//! - **Container image.** No Dockerfile gives `TARGETARCH` a default, which
//!   would hide the platform's arch from BuildKit (the arm64 image got the
//!   amd64 deb).
//!   The release workflows build it in their own run as ordinary jobs (not a
//!   reusable call of image.yml, whose inputs spacer drops), each checking
//!   the release ID before it fetches the tag.
//! - **Docs.** The README's "Remote development" section, and
//!   docs/remote-server.md, which explains every remedy button the incident
//!   message can show.
//!
//! ```sh
//! cargo test --test release_readiness
//! HUT_BUILD_IT=1 cargo test --test release_readiness   # plus the cross build
//! ```
//!
//! macOS only: the scripts under test are the Mac release path (BSD `sed
//! -i ''`, `security`, `shasum`), and a release is only ever cut on the Mac.

#![cfg(target_os = "macos")]

use hut_proto::install::{download_url, Channel, Target};
use hut_proto::manifest::asset_name;
use hut_proto::Remedy;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Output, Stdio};
use std::sync::atomic::{AtomicUsize, Ordering};

// --- helpers -----------------------------------------------------------------

fn repo_root() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("..").canonicalize().expect("repo root")
}

fn script(name: &str) -> PathBuf {
    repo_root().join("scripts").join(name)
}

/// The version every crate is at in this checkout (conch-server's Cargo.toml).
fn current_version() -> String {
    let toml = fs::read_to_string(repo_root().join("src-tauri/crates/conch-server/Cargo.toml")).unwrap();
    toml.lines()
        .find_map(|l| l.strip_prefix("version = \"").and_then(|r| r.strip_suffix('"')))
        .expect("conch-server version")
        .to_string()
}

/// The release after this checkout's: same year and month, next build.
fn next_version() -> String {
    let current = current_version();
    let (base, build) = current.rsplit_once('.').unwrap();
    format!("{base}.{}", build.parse::<u32>().unwrap() + 1)
}

/// A scratch directory, removed when dropped.
struct Scratch(PathBuf);

impl Scratch {
    fn new(tag: &str) -> Self {
        static N: AtomicUsize = AtomicUsize::new(0);
        let dir = std::env::temp_dir().join(format!(
            "hut-relprep-{tag}-{}-{}",
            std::process::id(),
            N.fetch_add(1, Ordering::SeqCst)
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        Scratch(dir.canonicalize().unwrap())
    }

    fn path(&self, rel: &str) -> PathBuf {
        self.0.join(rel)
    }
}

impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn write_exec(path: &Path, body: &str) {
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(path, body).unwrap();
    Command::new("chmod").arg("+x").arg(path).status().unwrap();
}

/// The release scripts source `scripts/lib/runner-only.sh`, which refuses
/// every Mac but the M4 mini. A scratch copy gets a no-op in its place so
/// these tests exercise the scripts' own logic on any machine. The real
/// guard is pinned separately by `every_release_entry_point_is_runner_only`.
fn stub_runner_guard(root: &Path) {
    write_exec(&root.join("scripts/lib/runner-only.sh"), "# stub: the scratch copy may run anywhere\n");
}

fn text(bytes: &[u8]) -> String {
    String::from_utf8_lossy(bytes).into_owned()
}

fn describe(out: &Output) -> String {
    format!("exit {}\n--- stdout\n{}\n--- stderr\n{}", out.status, text(&out.stdout), text(&out.stderr))
}

fn sha256(path: &Path) -> String {
    let out = Command::new("shasum").args(["-a", "256"]).arg(path).output().unwrap();
    text(&out.stdout).split_whitespace().next().unwrap_or_default().to_string()
}

/// `git status --porcelain` of the checkout: what a build must leave as it was.
fn git_status() -> String {
    let out = Command::new("git")
        .arg("-C")
        .arg(repo_root())
        .args(["status", "--porcelain", "--untracked-files=all"])
        .output()
        .unwrap();
    text(&out.stdout)
}

/// A `git` for scratch repos that never reads the user's config (and so never
/// their credential helper or signing setup).
fn git(dir: &Path, home: &Path, args: &[&str]) {
    let out = Command::new("git")
        .arg("-C")
        .arg(dir)
        .args(["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false"])
        .args(args)
        .env("HOME", home)
        .env("GIT_CONFIG_GLOBAL", "/dev/null")
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .output()
        .unwrap();
    assert!(out.status.success(), "git {args:?}: {}", describe(&out));
}

fn all_remedies() -> Vec<Remedy> {
    // Exhaustive, so a new variant fails to compile here until it is placed
    // in the chain (and so documented).
    fn after(r: Remedy) -> Option<Remedy> {
        match r {
            Remedy::Retry => Some(Remedy::RestartServer),
            Remedy::RestartServer => Some(Remedy::ReinstallServer),
            Remedy::ReinstallServer => Some(Remedy::UploadInsteadOfDownload),
            Remedy::UploadInsteadOfDownload => Some(Remedy::SetServerDirectory),
            Remedy::SetServerDirectory => Some(Remedy::OpenTerminalOnHost),
            Remedy::OpenTerminalOnHost => Some(Remedy::ShowServerLog),
            Remedy::ShowServerLog => Some(Remedy::CopyDiagnostics),
            Remedy::CopyDiagnostics => Some(Remedy::CopyInstallCommand),
            Remedy::CopyInstallCommand => None,
        }
    }
    std::iter::successors(Some(Remedy::Retry), |r| after(*r)).collect()
}

/// The button text the incident message shows for each remedy
/// (ui/src/remoteIncident.js `REMEDY_LABELS`).
fn remedy_label(r: Remedy) -> &'static str {
    match r {
        Remedy::Retry => "Retry",
        Remedy::RestartServer => "Restart server",
        Remedy::ReinstallServer => "Reinstall server",
        Remedy::UploadInsteadOfDownload => "Upload instead of download",
        Remedy::SetServerDirectory => "Set server directory…",
        Remedy::OpenTerminalOnHost => "Open terminal on host",
        Remedy::ShowServerLog => "Show server log",
        Remedy::CopyDiagnostics => "Copy diagnostics",
        Remedy::CopyInstallCommand => "Copy install command",
    }
}

/// The remedy's wire id (`"reinstall_server"`).
fn remedy_id(r: Remedy) -> String {
    serde_json::to_value(r).unwrap().as_str().unwrap().to_string()
}

// --- (1) build-conch-server.sh --version -----------------------------------------

/// Stub `cargo`, `cargo-zigbuild` and `rustup` for build-conch-server.sh: the
/// tool checks pass, and every cargo call is logged to `cargo.log` and fails,
/// so the build stops right after it starts.
fn stub_toolchain(s: &Scratch) -> PathBuf {
    let bin = s.path("stub-bin");
    let triples: Vec<&str> = Target::ALL.iter().map(|t| t.triple()).collect();
    write_exec(&bin.join("cargo-zigbuild"), "#!/bin/sh\nexit 0\n");
    write_exec(&bin.join("rustup"), &format!("#!/bin/sh\nprintf '%s\\n' {}\n", triples.join(" ")));
    write_exec(
        &bin.join("cargo"),
        &format!("#!/bin/sh\necho \"cargo $*\" >> '{}'\nexit 1\n", s.path("cargo.log").display()),
    );
    bin
}

fn run_build(s: &Scratch, args: &[&str]) -> Output {
    let path = format!("{}:/usr/bin:/bin", stub_toolchain(s).display());
    Command::new("bash")
        .arg(script("build-conch-server.sh"))
        .args(args)
        .env("PATH", path)
        .env("CARGO_TARGET_DIR", s.path("target"))
        .stdin(Stdio::null())
        .output()
        .unwrap()
}

#[test]
fn build_script_documents_a_version_override() {
    let s = Scratch::new("build-help");
    let out = run_build(&s, &["--help"]);
    assert!(out.status.success(), "{}", describe(&out));
    assert!(text(&out.stdout).contains("--version"), "usage names --version:\n{}", describe(&out));
}

#[test]
fn build_script_rejects_a_malformed_version_before_building() {
    let s = Scratch::new("build-badver");
    let out_dir = s.path("out");
    let manifest = s.path("manifest.json");
    let out = run_build(
        &s,
        &["--out", out_dir.to_str().unwrap(), "--manifest", manifest.to_str().unwrap(), "--version", "26.9"],
    );
    let err = text(&out.stderr);
    assert!(!out.status.success(), "{}", describe(&out));
    assert!(!err.contains("unknown argument"), "--version is an option, not an unknown argument:\n{err}");
    assert!(err.contains("26.9"), "the error names the bad version:\n{err}");
    assert!(!s.path("cargo.log").exists(), "nothing was built");
    assert!(!manifest.exists(), "no manifest was written");
    assert!(fs::read_dir(&out_dir).map(|mut d| d.next().is_none()).unwrap_or(true), "no assets were written");
}

#[test]
fn build_for_the_next_version_leaves_the_checkout_alone_even_when_cargo_fails() {
    let s = Scratch::new("build-clean");
    let before = git_status();
    let out_dir = s.path("out");
    let manifest = s.path("manifest.json");
    let out = run_build(
        &s,
        &[
            "--out",
            out_dir.to_str().unwrap(),
            "--manifest",
            manifest.to_str().unwrap(),
            "--version",
            &next_version(),
        ],
    );
    assert!(!out.status.success(), "the stub cargo fails the build:\n{}", describe(&out));
    assert!(
        s.path("cargo.log").exists(),
        "--version {} got as far as cargo:\n{}",
        next_version(),
        describe(&out)
    );
    assert_eq!(git_status(), before, "a rehearsal build changed the checkout");
    assert_eq!(current_version(), current_version_from_git(), "conch-server's Cargo.toml was left bumped");
    assert!(!manifest.exists(), "a failed build writes no manifest");
}

/// conch-server's version as committed at HEAD.
fn current_version_from_git() -> String {
    let out = Command::new("git")
        .arg("-C")
        .arg(repo_root())
        .args(["show", "HEAD:src-tauri/crates/conch-server/Cargo.toml"])
        .output()
        .unwrap();
    text(&out.stdout)
        .lines()
        .find_map(|l| l.strip_prefix("version = \"").and_then(|r| r.strip_suffix('"')))
        .unwrap()
        .to_string()
}

#[test]
fn build_for_the_next_version_produces_verified_assets() {
    if std::env::var("HUT_BUILD_IT").as_deref() != Ok("1") {
        eprintln!("skipping: set HUT_BUILD_IT=1 to cross-build conch-server for the next version");
        return;
    }
    let s = Scratch::new("build-it");
    let version = next_version();
    let before = git_status();
    let committed = repo_root().join("src-tauri/conch-server-manifest.json");
    let committed_sha = sha256(&committed);
    let out_dir = s.path("out");
    let manifest_path = s.path("manifest.json");

    let out = Command::new("bash")
        .arg(script("build-conch-server.sh"))
        .args(["--out", out_dir.to_str().unwrap(), "--manifest", manifest_path.to_str().unwrap()])
        .args(["--version", &version])
        .stdin(Stdio::null())
        .output()
        .unwrap();
    assert!(out.status.success(), "{}", describe(&out));

    let mut names: Vec<String> =
        fs::read_dir(&out_dir).unwrap().map(|e| e.unwrap().file_name().to_string_lossy().into_owned()).collect();
    names.sort();
    let mut expected: Vec<String> = Target::ALL.iter().map(|t| asset_name(Channel::Stable, &version, *t)).collect();
    expected.sort();
    assert_eq!(names, expected, "the out dir holds exactly the three assets");

    let manifest = hut_proto::manifest::parse(&fs::read_to_string(&manifest_path).unwrap()).unwrap();
    assert_eq!(manifest.version, version);
    assert_eq!(manifest.channel, Channel::Stable);
    let home = std::env::var("HOME").unwrap();
    for t in Target::ALL {
        let gz = out_dir.join(asset_name(Channel::Stable, &version, t));
        let bin = s.path(t.triple());
        let unzipped = Command::new("gunzip").arg("-c").arg(&gz).output().unwrap();
        assert!(unzipped.status.success(), "{} decompresses", gz.display());
        fs::write(&bin, &unzipped.stdout).unwrap();
        Command::new("chmod").arg("+x").arg(&bin).status().unwrap();

        let asset = manifest.asset(t).expect("one manifest entry per target");
        assert_eq!(asset.name, asset_name(Channel::Stable, &version, t));
        assert_eq!(asset.sha256, sha256(&gz), "{t:?}: sha256 is the .gz's");
        assert_eq!(asset.binary_sha256, sha256(&bin), "{t:?}: binary_sha256 is the binary's");

        let desc = text(&Command::new("file").arg("-b").arg(&bin).output().unwrap().stdout);
        match t {
            Target::X86_64Linux | Target::Aarch64Linux => {
                let arch = if t == Target::X86_64Linux { "x86-64" } else { "aarch64" };
                assert!(desc.starts_with("ELF 64-bit") && desc.contains(arch), "{t:?}: {desc}");
                assert!(
                    desc.contains("statically linked") || desc.contains("static-pie linked"),
                    "{t:?} is static: {desc}"
                );
            }
            Target::Aarch64Darwin => {
                assert!(desc.contains("Mach-O 64-bit") && desc.contains("arm64"), "{t:?}: {desc}");
                let v = Command::new(&bin).arg("version").output().unwrap();
                assert_eq!(text(&v.stdout).trim(), version, "the darwin binary reports the next version");
            }
        }
        let bytes = fs::read(&bin).unwrap();
        assert!(
            !bytes.windows(home.len()).any(|w| w == home.as_bytes()),
            "{t:?}: the binary contains $HOME ({home})"
        );
    }

    assert_eq!(git_status(), before, "the build changed the checkout");
    assert_eq!(sha256(&committed), committed_sha, "the committed manifest was rewritten");
}

// --- (2) publish-release.sh --dry-run -------------------------------------------

/// A version no real release has, for the scratch publish repos.
const PV: &str = "26.9.99";

/// The debs and rpms (both arches) with their updater .sigs, which
/// publish-release.sh requires staged unless HUT_SKIP_LINUX is set.
fn linux_packages() -> Vec<String> {
    [("amd64", "x86_64"), ("arm64", "aarch64")]
        .iter()
        .flat_map(|(deb, rpm)| {
            let (d, r) = (format!("conch_{PV}_{deb}.deb"), format!("conch-{PV}-1.{rpm}.rpm"));
            [format!("{d}.sig"), d, format!("{r}.sig"), r]
        })
        .collect()
}

/// The install scripts every release publishes, each under its name and its
/// name before the rename (`releases/latest/download/termhut-install.sh` and
/// `termhut-wsl.*` are in one-liners already out there, so they must keep
/// answering): (path from the repo root, the old asset name).
const INSTALL_SCRIPTS: [(&str, &str); 4] = [
    ("scripts/conch-install.sh", "termhut-install.sh"),
    ("scripts/wsl/conch-wsl.cmd", "termhut-wsl.cmd"),
    ("scripts/wsl/conch-wsl.ps1", "termhut-wsl.ps1"),
    ("scripts/wsl/conch-wsl.sh", "termhut-wsl.sh"),
];

/// A scratch repo shaped like this one for publish-release.sh: the script
/// (it resolves its root from its own path), a staged dmg, updater tarball and
/// signature, the three conch-server assets and their manifest, committed and
/// tagged v$PV, with the tag pushed to a local bare origin. `curl` is a stub
/// that logs to `curl.log` and fails, so any network call shows.
struct PublishFixture {
    s: Scratch,
}

impl PublishFixture {
    fn new(tag: &str) -> Self {
        let s = Scratch::new(tag);
        let root = s.path("repo");
        let home = s.path("home");
        fs::create_dir_all(&home).unwrap();
        fs::create_dir_all(root.join("releases")).unwrap();
        fs::create_dir_all(root.join("src-tauri")).unwrap();
        // publish-release.sh runs these by path from its own scripts/ dir,
        // and publishes the install scripts.
        for name in ["publish-release.sh", "latest-json-linux.sh", "latest-json-check.sh"]
            .into_iter()
            .chain(INSTALL_SCRIPTS.iter().map(|(new, _)| new.strip_prefix("scripts/").unwrap()))
        {
            write_exec(&root.join("scripts").join(name), &fs::read_to_string(script(name)).unwrap());
        }
        stub_runner_guard(&root);
        for f in [
            format!("Conch_{PV}.dmg"),
            format!("Conch_{PV}.app.tar.gz"),
            format!("Conch_{PV}.app.tar.gz.sig"),
        ]
        .into_iter()
        .chain(linux_packages())
        {
            fs::write(root.join("releases").join(f), "staged").unwrap();
        }
        let mut assets = Vec::new();
        for t in Target::ALL {
            let name = asset_name(Channel::Stable, PV, t);
            let gz = root.join("releases").join(&name);
            let status = Command::new("sh")
                .arg("-c")
                .arg(format!("printf 'conch-server {}\\n' | gzip -9 -n > '{}'", t.triple(), gz.display()))
                .status()
                .unwrap();
            assert!(status.success());
            assets.push(serde_json::json!({
                "target": t.triple(),
                "name": name,
                "sha256": sha256(&gz),
                "binary_sha256": "0".repeat(64),
            }));
        }
        let manifest = serde_json::json!({"version": PV, "channel": "stable", "assets": assets});
        fs::write(
            root.join("src-tauri/conch-server-manifest.json"),
            serde_json::to_string_pretty(&manifest).unwrap() + "\n",
        )
        .unwrap();

        let origin = s.path("origin.git");
        git(&s.0, &home, &["init", "-q", "--bare", origin.to_str().unwrap()]);
        git(&root, &home, &["init", "-q"]);
        git(&root, &home, &["remote", "add", "origin", origin.to_str().unwrap()]);
        git(&root, &home, &["add", "-A", "--force"]);
        git(&root, &home, &["commit", "-q", "-m", &format!("release {PV}")]);
        git(&root, &home, &["tag", &format!("v{PV}")]);
        git(&root, &home, &["push", "-q", "origin", &format!("v{PV}")]);

        write_exec(
            &s.path("stub-bin/curl"),
            &format!("#!/bin/sh\necho \"curl $*\" >> '{}'\nexit 22\n", s.path("curl.log").display()),
        );
        PublishFixture { s }
    }

    fn root(&self) -> PathBuf {
        self.s.path("repo")
    }

    /// Run the fixture's publish-release.sh with `args`: no GITHUB_TOKEN, no
    /// user git config (so no credential helper), no terminal prompts.
    fn publish(&self, args: &[&str]) -> Output {
        self.publish_with(args, None)
    }

    /// As [`publish`](Self::publish), with `GITHUB_TOKEN` set when `token`
    /// is given, so a real publish never looks for a stored credential.
    fn publish_with(&self, args: &[&str], token: Option<&str>) -> Output {
        self.publish_env(args, token, &[])
    }

    /// As [`publish_with`](Self::publish_with), with `envs` set on top. The
    /// release workflow's switches (HUT_SKIP_LINUX, HUT_NO_LATEST) and
    /// SPACES_TOKEN are cleared unless `envs` sets them, and CI is set, so a
    /// publish neither touches Spaces nor runs the Homebrew update.
    fn publish_env(&self, args: &[&str], token: Option<&str>, envs: &[(&str, &str)]) -> Output {
        let path = format!("{}:{}", self.s.path("stub-bin").display(), std::env::var("PATH").unwrap_or_default());
        let mut cmd = Command::new("bash");
        cmd
            .arg(self.root().join("scripts/publish-release.sh"))
            .args(args)
            .current_dir(self.root())
            .env("PATH", path)
            .env("HOME", self.s.path("home"))
            .env("GIT_CONFIG_GLOBAL", "/dev/null")
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("GIT_TERMINAL_PROMPT", "0")
            .env_remove("HUT_SKIP_LINUX")
            .env_remove("HUT_NO_LATEST")
            .env_remove("SPACES_TOKEN")
            .env_remove("MARKETING")
            .env("CI", "1")
            .env("LATEST_CHECK_DELAY", "0")
            .envs(envs.iter().copied())
            .stdin(Stdio::null());
        match token {
            Some(t) => cmd.env("GITHUB_TOKEN", t),
            None => cmd.env_remove("GITHUB_TOKEN"),
        };
        cmd.output().unwrap()
    }

    fn curl_calls(&self) -> String {
        fs::read_to_string(self.s.path("curl.log")).unwrap_or_default()
    }

    /// Swap the failing stub curl for a fake GitHub that a publish gets all
    /// the way through: the tag exists, the release is created (id 7), each
    /// upload succeeds, and the site's download URL
    /// (https://hutsonlabs.com/conch/releases/download/<tag>/<name>) answers
    /// only once <name> has been uploaded and isn't listed in the file
    /// `never-up`. Every call is logged to curl.log as one line:
    /// `METHOD URL DATA`.
    fn fake_github(&self) {
        let body = r#"#!/bin/bash
url="" method=GET data=""
while [ $# -gt 0 ]; do
  case "$1" in
    -X) method="$2"; shift ;;
    -d|--data|--data-binary) data="$2"; [ "$method" = GET ] && method=POST; shift ;;
    -H|-o|-w|-r|--max-time|--retry) shift ;;
    http*) url="$1" ;;
  esac
  shift
done
echo "$method $url $(printf %s "$data" | tr '\n' ' ')" >> '@LOG@'
case "$url" in
  https://hutsonlabs.com/conch/releases/download/*)
    name="${url##*/}"
    grep -qxF "$name" '@NEVER@' 2>/dev/null && { echo "curl: (22) The requested URL returned error: 404" >&2; exit 22; }
    grep -qF "assets?name=$name " '@LOG@' || { echo "curl: (22) The requested URL returned error: 404" >&2; exit 22; }
    printf x ;;
  */git/ref/tags/*) echo '{}' ;;
  */releases\?per_page=100) echo '[]' ;;
  */releases) echo '{"id": 7}' ;;
  */releases/7) echo '{"draft": false, "html_url": "https://github.com/HutsonLabs/conch/releases/tag/v@PV@"}' ;;
  */releases/7/assets) echo '[]' ;;
  https://uploads.github.com/*) echo "{\"name\": \"${url##*name=}\", \"size\": 1}" ;;
  *) exit 22 ;;
esac
"#
        .replace("@LOG@", &self.s.path("curl.log").display().to_string())
        .replace("@NEVER@", &self.s.path("never-up").display().to_string())
        .replace("@PV@", PV);
        write_exec(&self.s.path("stub-bin/curl"), &body);
    }

    fn never_up(&self, name: &str) {
        fs::write(self.s.path("never-up"), format!("{name}\n")).unwrap();
    }
}

/// The fixture is one a real publish accepts: without `--dry-run` it gets
/// through verification to its first GitHub call (the stub curl), so the
/// dry-run cases below fail for the dry run's sake, not the fixture's.
#[test]
fn publish_fixture_passes_verification() {
    let f = PublishFixture::new("publish-real");
    let out = f.publish_with(&[PV], Some("unused"));
    assert!(f.curl_calls().contains("api.github.com"), "reached GitHub:\n{}", describe(&out));
}

/// The latest.json a publish writes (before its first GitHub call) sends
/// every install to the new assets under the keys it already looks up: the
/// Mac updater (`darwin-aarch64`) to Conch_<v>.app.tar.gz, and a deb, rpm or
/// Arch install, including a term-hut / term-hut-bin one from before the
/// rename, to the conch packages, which replace those. The site serves this
/// same file at /conch/latest.json and, for apps installed before the move,
/// at the unlisted /termhut/latest.json.
#[test]
fn latest_json_points_every_install_at_the_conch_assets() {
    let f = PublishFixture::new("publish-latest");
    let out = f.publish_with(&[PV], Some("unused"));
    let latest = fs::read_to_string(f.root().join("releases/latest.json"))
        .unwrap_or_else(|e| panic!("publish wrote latest.json ({e}):\n{}", describe(&out)));
    let latest: serde_json::Value = serde_json::from_str(&latest).unwrap();
    let downloads = format!("https://hutsonlabs.com/conch/releases/download/v{PV}");
    let want = [
        ("darwin-aarch64", format!("Conch_{PV}.app.tar.gz")),
        ("linux-x86_64-deb", format!("conch_{PV}_amd64.deb")),
        ("linux-aarch64-deb", format!("conch_{PV}_arm64.deb")),
        ("linux-x86_64-rpm", format!("conch-{PV}-1.x86_64.rpm")),
        ("linux-aarch64-rpm", format!("conch-{PV}-1.aarch64.rpm")),
    ];
    for (key, file) in want {
        assert_eq!(
            latest["platforms"][key]["url"].as_str(),
            Some(format!("{downloads}/{file}").as_str()),
            "{key} in {latest}"
        );
    }
}

/// A release from before the rename, published again (or a latest.json
/// rewritten for it), still names its own files: latest-json-linux.sh takes
/// each package's new name when its .sig is there, else the old one.
#[test]
fn latest_json_takes_the_old_names_for_a_release_from_before_the_rename() {
    let s = Scratch::new("latest-json-old");
    let sigs = s.path("sigs");
    fs::create_dir_all(&sigs).unwrap();
    for f in [format!("term.hut_{PV}_amd64.deb"), format!("term-hut-bin-{PV}-1-x86_64.pkg.tar.zst")] {
        fs::write(sigs.join(format!("{f}.sig")), "sig").unwrap();
    }
    fs::write(sigs.join(format!("conch-{PV}-1.x86_64.rpm.sig")), "sig").unwrap();
    let latest = s.path("latest.json");
    fs::write(&latest, format!("{{\"version\": \"{PV}\", \"platforms\": {{}}}}")).unwrap();
    // No network: a .sig not in the dir is looked for on the release, and
    // the stub curl has none.
    write_exec(&s.path("stub-bin/curl"), "#!/bin/sh\nexit 22\n");
    let out = Command::new("bash")
        .arg(script("latest-json-linux.sh"))
        .args([PV, latest.to_str().unwrap(), sigs.to_str().unwrap()])
        .env("PATH", format!("{}:/usr/bin:/bin:/opt/homebrew/bin", s.path("stub-bin").display()))
        .env_remove("MARKETING")
        .output()
        .unwrap();
    assert!(out.status.success(), "{}", describe(&out));
    let got: serde_json::Value = serde_json::from_str(&fs::read_to_string(&latest).unwrap()).unwrap();
    let url = |k: &str| got["platforms"][k]["url"].as_str().map(|u| u.rsplit('/').next().unwrap().to_string());
    assert_eq!(url("linux-x86_64-deb"), Some(format!("term.hut_{PV}_amd64.deb")));
    assert_eq!(url("linux-x86_64-pacman"), Some(format!("term-hut-bin-{PV}-1-x86_64.pkg.tar.zst")));
    assert_eq!(url("linux-x86_64-rpm"), Some(format!("conch-{PV}-1.x86_64.rpm")));
    assert_eq!(url("linux-aarch64-deb"), None, "no .sig, no entry: {got}");
}

/// Each old install-script name is the current script, byte for byte (it
/// works under either name and fetches only the conch names), so the copy
/// publish-release.sh uploads under the old name can't drift.
#[test]
fn the_install_scripts_answer_under_their_old_names_too() {
    let publish = fs::read_to_string(script("publish-release.sh")).unwrap();
    for (new, old) in INSTALL_SCRIPTS {
        let from = new.strip_prefix("scripts/").unwrap();
        assert!(publish.contains(&format!("{from}:{old}")), "publish-release.sh uploads {new} as {old} too");
        let body = read_doc(new);
        // The current names only: what the script downloads must exist on
        // every release from now on.
        for fetched in ["termhut-install.sh", "termhut-wsl.ps1"] {
            assert!(
                !body.lines().any(|l| l.contains(fetched) && (l.contains("irm ") || l.contains("curl"))),
                "{new} fetches {fetched}"
            );
        }
    }
}

#[test]
fn publish_dry_run_lists_every_asset_and_each_installer_url() {
    let f = PublishFixture::new("publish-dry");
    let out = f.publish(&["--dry-run", PV]);
    assert!(out.status.success(), "{}", describe(&out));
    assert_eq!(f.curl_calls(), "", "a dry run makes no network call");
    let stdout = text(&out.stdout);

    let mut uploads = vec![
        format!("Conch_{PV}.dmg"),
        format!("Conch_{PV}.app.tar.gz"),
        format!("Conch_{PV}.app.tar.gz.sig"),
        "latest.json".to_string(),
        "conch-server-manifest.json".to_string(),
    ];
    uploads.extend(linux_packages());
    // The install scripts, under their names and their names before the
    // rename (the one-liners already out there fetch those from
    // releases/latest/download).
    for (new, old) in INSTALL_SCRIPTS {
        uploads.push(Path::new(new).file_name().unwrap().to_string_lossy().into_owned());
        uploads.push(old.to_string());
    }
    uploads.extend(Target::ALL.iter().map(|t| asset_name(Channel::Stable, PV, *t)));
    for name in &uploads {
        assert!(stdout.contains(name.as_str()), "the dry run lists {name}:\n{stdout}");
    }
    // The URL each target's installer downloads, exactly as
    // hut_proto::install builds it.
    for t in Target::ALL {
        let url = download_url(Channel::Stable, PV, t);
        assert!(stdout.contains(&url), "the dry run prints {url}:\n{stdout}");
    }
}

#[test]
fn publish_dry_run_still_refuses_a_tampered_asset() {
    let f = PublishFixture::new("publish-dry-tampered");
    let name = asset_name(Channel::Stable, PV, Target::X86_64Linux);
    let status = Command::new("sh")
        .arg("-c")
        .arg(format!("printf tampered | gzip -n > '{}'", f.root().join("releases").join(&name).display()))
        .status()
        .unwrap();
    assert!(status.success());
    let out = f.publish(&["--dry-run", PV]);
    assert!(!out.status.success(), "{}", describe(&out));
    assert!(text(&out.stderr).contains(&name), "the refusal names {name}:\n{}", describe(&out));
    assert_eq!(f.curl_calls(), "", "a refused dry run makes no network call");
}

#[test]
fn publish_dry_run_still_refuses_a_manifest_for_another_version() {
    let f = PublishFixture::new("publish-dry-version");
    let path = f.root().join("src-tauri/conch-server-manifest.json");
    let mut m: serde_json::Value = serde_json::from_str(&fs::read_to_string(&path).unwrap()).unwrap();
    m["version"] = "26.9.98".into();
    fs::write(&path, serde_json::to_string_pretty(&m).unwrap()).unwrap();
    let out = f.publish(&["--dry-run", PV]);
    assert!(!out.status.success(), "{}", describe(&out));
    assert!(text(&out.stderr).contains("conch-server-manifest.json"), "{}", describe(&out));
    assert_eq!(f.curl_calls(), "", "a refused dry run makes no network call");
}

/// `--dry-run` after the version is still a dry run (or a refusal) — never
/// a real publish. A token is set so a publish that ignored the flag would
/// get as far as GitHub.
#[test]
fn publish_trailing_dry_run_makes_no_github_call() {
    let f = PublishFixture::new("publish-dry-trailing");
    let out = f.publish_with(&[PV, "--dry-run"], Some("unused"));
    assert_eq!(f.curl_calls(), "", "a trailing --dry-run makes no network call:\n{}", describe(&out));
}

/// Anything the script does not understand — an unknown option, a second
/// version — is refused with the usage line before any check or GitHub call.
#[test]
fn publish_refuses_unknown_options_and_extra_arguments() {
    let f = PublishFixture::new("publish-bad-args");
    for args in [
        vec!["--dryrun", PV],
        vec![PV, "--force"],
        vec![PV, "26.9.98"],
        vec!["--dry-run", PV, "extra"],
        vec![],
    ] {
        let out = f.publish_with(&args, Some("unused"));
        assert!(!out.status.success(), "{args:?} is refused:\n{}", describe(&out));
        assert!(text(&out.stderr).contains("usage:"), "{args:?} prints the usage:\n{}", describe(&out));
        assert_eq!(f.curl_calls(), "", "{args:?} makes no network call");
    }
}

// --- publish order: latest.json last -------------------------------------------

/// The asset name a logged upload (`POST https://uploads.github.com/...?name=X`) uploads.
fn uploaded_name(call: &str) -> Option<&str> {
    call.strip_prefix("POST https://uploads.github.com/")?.split("?name=").nth(1)?.split_whitespace().next()
}

/// A full publish against a fake GitHub: every asset is uploaded first, then
/// each URL latest.json names is checked at the site, then latest.json goes
/// up, and only then is the release made latest (it was created not latest).
/// 261220.1605.231's latest.json went out before its linux packages were up,
/// and its release was latest (on the site) before any asset was.
#[test]
fn publish_uploads_latest_json_after_every_asset_and_a_url_check() {
    let f = PublishFixture::new("publish-order");
    f.fake_github();
    let out = f.publish_with(&[PV], Some("unused"));
    assert!(out.status.success(), "{}", describe(&out));
    let calls: Vec<String> = f.curl_calls().lines().map(str::to_string).collect();
    let pos = |pred: &dyn Fn(&str) -> bool| calls.iter().position(|c| pred(c));
    let rpos = |pred: &dyn Fn(&str) -> bool| calls.iter().rposition(|c| pred(c));

    let create = calls
        .iter()
        .find(|c| c.starts_with("POST https://api.github.com/repos/HutsonLabs/conch/releases "))
        .unwrap_or_else(|| panic!("the release is created:\n{}", calls.join("\n")));
    assert!(create.contains(r#""make_latest":"false""#), "created not latest: {create}");

    let latest_up = pos(&|c| uploaded_name(c) == Some("latest.json")).expect("latest.json uploaded");
    let last_asset = rpos(&|c| uploaded_name(c).is_some_and(|n| n != "latest.json")).expect("assets uploaded");
    // The checks: GETs of the site's download URLs (latest-json-linux.sh's
    // lookups of .sigs not staged are GETs there too, before any upload).
    let is_check = |c: &str| c.starts_with("GET https://hutsonlabs.com/") && !c.trim_end().ends_with(".sig");
    let first_check = pos(&is_check).expect("URLs checked");
    let last_check = rpos(&is_check).unwrap();
    let make_latest = pos(&|c| c.contains(r#""make_latest":"true""#)).expect("made latest");
    assert!(last_asset < first_check, "every asset is up before the check:\n{}", calls.join("\n"));
    assert!(last_check < latest_up, "the check passes before latest.json goes up:\n{}", calls.join("\n"));
    assert!(latest_up < make_latest, "latest.json is up before the release is latest:\n{}", calls.join("\n"));
    assert!(
        !calls[..make_latest].iter().any(|c| c.contains(r#""make_latest":"true""#)),
        "made latest only once, at the end"
    );

    // Each URL latest.json names was checked, and every asset was uploaded.
    let latest: serde_json::Value =
        serde_json::from_str(&fs::read_to_string(f.root().join("releases/latest.json")).unwrap()).unwrap();
    for (key, p) in latest["platforms"].as_object().unwrap() {
        let url = p["url"].as_str().unwrap();
        assert!(calls[..latest_up].iter().any(|c| c.starts_with(&format!("GET {url} "))), "{key}: {url} checked");
    }
    for name in linux_packages().iter().chain([format!("Conch_{PV}.dmg")].iter()) {
        let up = pos(&|c| uploaded_name(c) == Some(name.as_str())).unwrap_or_else(|| panic!("{name} uploaded"));
        assert!(up < latest_up, "{name} before latest.json");
    }
}

/// A URL latest.json names that never answers stops the publish before
/// latest.json goes up (or the release is made latest), naming the URL.
#[test]
fn publish_refuses_to_publish_latest_json_naming_a_url_that_does_not_answer() {
    let f = PublishFixture::new("publish-missing");
    f.fake_github();
    let missing = format!("conch_{PV}_arm64.deb");
    f.never_up(&missing);
    let out = f.publish_env(&[PV], Some("unused"), &[("LATEST_CHECK_TRIES", "3")]);
    assert!(!out.status.success(), "{}", describe(&out));
    let url = format!("https://hutsonlabs.com/conch/releases/download/v{PV}/{missing}");
    assert!(text(&out.stderr).contains(&format!("{url} does not answer after 3 tries")), "{}", describe(&out));
    let calls = f.curl_calls();
    assert_eq!(calls.lines().filter(|c| c.starts_with(&format!("GET {url} "))).count(), 3, "three tries:\n{calls}");
    assert!(!calls.lines().any(|c| uploaded_name(c) == Some("latest.json")), "no latest.json:\n{calls}");
    assert!(!calls.contains(r#""make_latest":"true""#), "not made latest:\n{calls}");
}

/// HUT_NO_LATEST (release.yml's mac job) uploads the assets only: no
/// latest.json, and the release is left not latest.
#[test]
fn publish_with_no_latest_leaves_latest_json_to_the_final_publish() {
    let f = PublishFixture::new("publish-no-latest");
    f.fake_github();
    let out = f.publish_env(&[PV], Some("unused"), &[("HUT_NO_LATEST", "1")]);
    assert!(out.status.success(), "{}", describe(&out));
    let calls = f.curl_calls();
    assert!(calls.lines().any(|c| uploaded_name(c) == Some(&format!("Conch_{PV}.dmg"))), "dmg uploaded:\n{calls}");
    assert!(!calls.lines().any(|c| uploaded_name(c) == Some("latest.json")), "no latest.json:\n{calls}");
    assert!(!calls.contains(r#""make_latest":"true""#), "not made latest:\n{calls}");
}

/// The jobs of a workflow file: (name, `needs`, the job's text).
fn workflow_jobs(yml: &str) -> Vec<(String, Vec<String>, String)> {
    let mut jobs: Vec<(String, Vec<String>, String)> = Vec::new();
    let mut in_jobs = false;
    for line in yml.lines() {
        if line == "jobs:" {
            in_jobs = true;
            continue;
        }
        if !in_jobs {
            continue;
        }
        let is_job = line.len() > 3
            && line.starts_with("  ")
            && !line[2..].starts_with([' ', '#'])
            && line.trim_end().ends_with(':');
        if is_job {
            jobs.push((line.trim().trim_end_matches(':').to_string(), Vec::new(), String::new()));
            continue;
        }
        let Some(job) = jobs.last_mut() else { continue };
        if let Some(n) = line.strip_prefix("    needs:") {
            job.1 = n.trim().trim_matches(['[', ']']).split(',').map(|x| x.trim().to_string()).collect();
        }
        if !line.trim_start().starts_with('#') {
            job.2.push_str(line);
            job.2.push('\n');
        }
    }
    jobs
}

/// In each release workflow, latest.json is written by one job only (the
/// one running publish-release.sh without HUT_NO_LATEST), and that job
/// needs, directly or not, every job that uploads an asset (publish-release.sh
/// or spaces-release.sh upload): the mac half, each linux arch's debs and
/// rpms, each Arch package. So latest.json is never up before an asset it
/// names (publish_uploads_latest_json_after_every_asset_and_a_url_check pins
/// the order within the job).
#[test]
fn the_release_workflows_publish_latest_json_after_every_upload_job() {
    for wf in [".workflows/release.yml", ".workflows/finish-release.yml"] {
        let jobs = workflow_jobs(&read_doc(wf));
        let uploaders: Vec<&String> = jobs
            .iter()
            .filter(|(_, _, t)| t.contains("spaces-release.sh upload") || t.contains("publish-release.sh"))
            .map(|(n, _, _)| n)
            .collect();
        let publishers: Vec<&String> = jobs
            .iter()
            .filter(|(_, _, t)| t.contains("publish-release.sh") && !t.contains("HUT_NO_LATEST"))
            .map(|(n, _, _)| n)
            .collect();
        assert_eq!(publishers.len(), 1, "{wf}: one job writes latest.json: {publishers:?} (jobs {jobs:?})");
        let publisher = publishers[0];
        assert!(uploaders.len() > 1, "{wf}: the jobs that upload assets: {uploaders:?}");
        // Everything `publisher` waits for.
        let mut after: Vec<String> = Vec::new();
        let mut todo = vec![publisher.clone()];
        while let Some(j) = todo.pop() {
            let needs = jobs.iter().find(|(n, _, _)| *n == j).map(|(_, n, _)| n.clone()).unwrap_or_default();
            for n in needs {
                if !after.contains(&n) {
                    after.push(n.clone());
                    todo.push(n);
                }
            }
        }
        for u in uploaders.iter().filter(|u| **u != publisher) {
            assert!(after.contains(u), "{wf}: {publisher} (latest.json) must need {u}, which uploads assets; it needs {after:?}");
        }
    }
    // release.yml's mac job uploads its half without latest.json.
    let jobs = workflow_jobs(&read_doc(".workflows/release.yml"));
    let release = jobs.iter().find(|(n, _, _)| n == "release").expect("release job");
    assert!(release.2.contains("HUT_NO_LATEST: 1"), "the mac job's publish sets HUT_NO_LATEST");
}

/// How many `needs` levels below a job with none each job is (a job with no
/// needs is 0); panics on a need that names no job or on a cycle.
fn needs_depths(wf: &str, jobs: &[(String, Vec<String>, String)]) -> Vec<(String, usize)> {
    fn depth(wf: &str, jobs: &[(String, Vec<String>, String)], name: &str, seen: &mut Vec<String>) -> usize {
        assert!(!seen.iter().any(|s| s == name), "{wf}: a needs cycle through {name}: {seen:?}");
        let (_, needs, _) = jobs.iter().find(|(n, _, _)| n == name).unwrap_or_else(|| panic!("{wf}: a job needs {name}, which isn't a job"));
        seen.push(name.to_string());
        let d = needs.iter().filter(|n| !n.is_empty()).map(|n| 1 + depth(wf, jobs, n, seen)).max().unwrap_or(0);
        seen.pop();
        d
    }
    jobs.iter().map(|(n, _, _)| (n.clone(), depth(wf, jobs, n, &mut Vec::new()))).collect()
}

/// spacer (the Spaces runner) settles the dependents of a skipped or failed
/// job only five `needs` levels deep per finished job: repos' runs.rs `emit`
/// makes five passes, each deciding the blocked jobs whose needs were all done
/// when the pass began. A job deeper than that stays `blocked` for good when
/// a job above it is skipped and nothing else finishes: release run 1496
/// (nothing to release) skipped delta -> release -> linux -> arch -> publish
/// -> image_amd64 and left `image`, the sixth level, blocked, so the run never
/// ended. So no job of any workflow is more than five levels deep; release.yml
/// asks the delta question in the release job's first step, not in a job
/// before it.
#[test]
fn no_workflow_job_is_more_than_five_needs_deep() {
    // The graph run 1496 hung on is caught.
    let old = "jobs:\n  delta:\n    runs-on: macos\n  release:\n    needs: delta\n  linux:\n    needs: release\n  arch:\n    needs: [release, linux]\n  publish:\n    needs: [release, linux, arch]\n  image_amd64:\n    needs: [release, publish]\n  image:\n    needs: [release, image_amd64]\n";
    let deep = needs_depths("run 1496", &workflow_jobs(old));
    assert_eq!(deep.iter().find(|(n, _)| n == "image").map(|d| d.1), Some(6), "{deep:?}");

    let mut seen = 0;
    for entry in fs::read_dir(repo_root().join(".workflows")).unwrap() {
        let path = entry.unwrap().path();
        if path.extension().and_then(|e| e.to_str()) != Some("yml") {
            continue;
        }
        let wf = path.display().to_string();
        let jobs = workflow_jobs(&fs::read_to_string(&path).unwrap());
        assert!(!jobs.is_empty(), "{wf} has jobs");
        for (name, d) in needs_depths(&wf, &jobs) {
            assert!(d <= 5, "{wf}: {name} is {d} needs deep; spacer leaves a job deeper than 5 blocked when one above it is skipped");
        }
        seen += 1;
    }
    assert!(seen >= 3, "read the workflows");

    let release = read_doc(".workflows/release.yml");
    let code: String = release.lines().filter(|l| !l.trim_start().starts_with('#')).collect::<Vec<_>>().join("\n");
    assert!(!code.contains("needs.delta"), "release.yml has no delta job to read");
    let jobs = workflow_jobs(&release);
    assert!(!jobs.iter().any(|(n, _, _)| n == "delta"), "no delta job in front of release");
    let job = |n: &str| jobs.iter().find(|(x, _, _)| x == n).unwrap_or_else(|| panic!("release.yml has a {n} job")).clone();
    let (_, needs, text) = job("release");
    assert!(needs.is_empty(), "release needs nothing: {needs:?}");
    assert_eq!(step_names(&text).get(1).map(String::as_str), Some("commits since the last release tag"), "the delta step right after the checkout:\n{text}");
    assert!(text.contains("id: delta\n        run: scripts/ci/delta.sh\n"), "the release job's delta step fails the run when nothing changed:\n{text}");
    assert!(text.contains("LAST: ${{ steps.delta.outputs.last }}"), "commit-release.sh's LAST comes from the delta step:\n{text}");
    assert!(job("preflight").2.contains("run: scripts/ci/delta.sh --check"), "a dry run says what a release would do");
}

/// scripts/ci/delta.sh in a scratch repo: at the last tag, the release job's
/// step fails with "nothing to release since <ID>" as an ::error:: annotation
/// (spaces-dispatch.sh hands it to `kit release`), and the dry run's --check
/// says so without failing; a commit after the tag (or no tag at all) passes
/// and hands commit-release.sh the tag as `last`.
#[test]
fn delta_fails_a_release_with_nothing_to_release() {
    let s = Scratch::new("delta");
    let (repo, home) = (s.path("repo"), s.path("home"));
    fs::create_dir_all(&repo).unwrap();
    fs::create_dir_all(&home).unwrap();
    git(&repo, &home, &["init", "-q", "-b", "main"]);
    fs::write(repo.join("a"), "1").unwrap();
    git(&repo, &home, &["add", "a"]);
    git(&repo, &home, &["commit", "-q", "-m", "first"]);
    let run = |args: &[&str]| -> (Output, String) {
        let gh_out = s.path("github_output");
        let _ = fs::remove_file(&gh_out);
        fs::write(&gh_out, "").unwrap();
        let out = Command::new("bash")
            .arg(repo_root().join("scripts/ci/delta.sh"))
            .args(args)
            .current_dir(&repo)
            .env("HOME", &home)
            .env("GIT_CONFIG_GLOBAL", "/dev/null")
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("GITHUB_OUTPUT", &gh_out)
            .output()
            .unwrap();
        (out, fs::read_to_string(&gh_out).unwrap())
    };

    let (out, gh) = run(&[]);
    assert!(out.status.success(), "no tag: a first release builds\n{}", describe(&out));
    assert_eq!(gh, "last=\n");

    git(&repo, &home, &["tag", "v261220.2105.247"]);
    let (out, _) = run(&[]);
    assert!(!out.status.success(), "nothing since the tag fails the release job\n{}", describe(&out));
    let said = format!("{}{}", text(&out.stdout), text(&out.stderr));
    assert!(said.contains("::error::nothing to release since 261220.2105.247"), "{}", describe(&out));
    let (out, gh) = run(&["--check"]);
    assert!(out.status.success(), "the dry run never fails on it\n{}", describe(&out));
    assert!(text(&out.stdout).contains("nothing to release since 261220.2105.247"), "{}", describe(&out));
    assert!(!text(&out.stdout).contains("::error::"), "{}", describe(&out));
    assert_eq!(gh, "", "--check writes no outputs");

    fs::write(repo.join("a"), "2").unwrap();
    git(&repo, &home, &["commit", "-q", "-am", "second"]);
    let (out, gh) = run(&[]);
    assert!(out.status.success(), "{}", describe(&out));
    assert!(text(&out.stdout).contains("1 commit(s) on main since v261220.2105.247"), "{}", describe(&out));
    assert_eq!(gh, "last=v261220.2105.247\n");
}

/// scripts/ci/released-version.sh (kit release's [release] version) against a
/// scratch origin where "CI" pushed `release <ID>` tagged v<ID> on top of
/// main: it fetches origin itself, so a stale local origin/main (run 1494:
/// the local origin/main didn't have CI's 6c95c545 yet) still finds the ID;
/// and a checkout whose main and HEAD already moved onto the release commit
/// gets that commit's ID rather than "no tagged release commit after <it>".
/// With nothing released after BASE it fails, printing nothing.
#[test]
fn released_version_fetches_origin_and_takes_a_checkout_already_on_the_release() {
    let s = Scratch::new("released-version");
    let home = s.path("home");
    fs::create_dir_all(&home).unwrap();
    let (origin, local, ci) = (s.path("origin.git"), s.path("local"), s.path("ci"));
    fs::create_dir_all(&local).unwrap();
    git(&s.0, &home, &["init", "-q", "--bare", "-b", "main", origin.to_str().unwrap()]);
    git(&local, &home, &["init", "-q", "-b", "main"]);
    for rel in ["scripts/version.sh", "scripts/ci/released-version.sh"] {
        fs::create_dir_all(local.join(rel).parent().unwrap()).unwrap();
        fs::copy(repo_root().join(rel), local.join(rel)).unwrap();
    }
    git(&local, &home, &["add", "-A"]);
    git(&local, &home, &["commit", "-q", "-m", "feat: a"]);
    git(&local, &home, &["remote", "add", "origin", origin.to_str().unwrap()]);
    git(&local, &home, &["push", "-q", "origin", "main"]);
    git(&s.0, &home, &["clone", "-q", origin.to_str().unwrap(), ci.to_str().unwrap()]);

    let run = |args: &[&str]| -> Output {
        Command::new("bash")
            .arg(local.join("scripts/ci/released-version.sh"))
            .args(args)
            .current_dir(&local)
            .env("HOME", &home)
            .env("GIT_CONFIG_GLOBAL", "/dev/null")
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .output()
            .unwrap()
    };
    let rev = |dir: &Path, r: &str| -> String {
        let out = Command::new("git").arg("-C").arg(dir).args(["rev-parse", r]).env("GIT_CONFIG_GLOBAL", "/dev/null").output().unwrap();
        text(&out.stdout).trim().to_string()
    };

    let out = run(&[]);
    assert!(!out.status.success() && out.stdout.is_empty(), "nothing released yet\n{}", describe(&out));

    // CI releases main's tip M as M's ID: `release <ID>` on top, tagged v<ID>.
    let id = {
        let out = Command::new("bash").arg(local.join("scripts/version.sh")).args(["-C", ci.to_str().unwrap()]).output().unwrap();
        assert!(out.status.success(), "{}", describe(&out));
        text(&out.stdout).trim().to_string()
    };
    git(&ci, &home, &["commit", "-q", "--allow-empty", "-m", &format!("release {id}")]);
    git(&ci, &home, &["tag", &format!("v{id}")]);
    git(&ci, &home, &["push", "-q", "origin", "main", &format!("v{id}")]);
    assert_ne!(rev(&local, "refs/remotes/origin/main"), rev(&ci, "HEAD"), "local origin/main is stale");

    let out = run(&[]);
    assert!(out.status.success(), "{}", describe(&out));
    assert_eq!(text(&out.stdout).trim(), id, "read back after its own fetch");
    assert_eq!(rev(&local, "refs/remotes/origin/main"), rev(&ci, "HEAD"), "it fetched origin's main");

    // The checkout already moved: main (BASE) and HEAD are the release commit.
    git(&local, &home, &["merge", "-q", "--ff-only", "origin/main"]);
    assert_eq!(rev(&local, "HEAD"), rev(&ci, "HEAD"));
    let out = run(&[]);
    assert!(out.status.success(), "BASE is the release commit\n{}", describe(&out));
    assert_eq!(text(&out.stdout).trim(), id);

    // A commit after the release that isn't one: nothing released after it.
    git(&ci, &home, &["commit", "-q", "--allow-empty", "-m", "fix: b"]);
    git(&ci, &home, &["push", "-q", "origin", "main"]);
    git(&local, &home, &["fetch", "-q", "origin"]);
    git(&local, &home, &["merge", "-q", "--ff-only", "origin/main"]);
    let out = run(&[]);
    assert!(!out.status.success() && out.stdout.is_empty(), "{}", describe(&out));
    assert!(text(&out.stderr).contains("no tagged `release <ID>` commit on origin's main after"), "{}", describe(&out));
}

// --- spaces-dispatch.sh against a fake Spaces API --------------------------------

/// A fake Spaces API for scripts/spaces-dispatch.sh: a stub `curl` that
/// answers each endpoint (`runs` = the run list, `dispatch`, `run` = one run,
/// `jobs` = a run's jobs, `logs-<job id>` = a job's log) from `api/<key>.<n>` for its n-th call, else
/// `api/<key>`, with the status in `<file>.code` (default 200), and counts
/// the calls in `api/<key>.count`.
struct FakeSpaces {
    s: Scratch,
}

impl FakeSpaces {
    fn new(tag: &str) -> Self {
        let s = Scratch::new(tag);
        fs::create_dir_all(s.path("api")).unwrap();
        fs::create_dir_all(s.path("home")).unwrap();
        let body = r#"#!/bin/bash
D='@D@'
url=""
for a in "$@"; do case "$a" in http*) url="$a" ;; esac; done
case "$url" in
  */actions/runs\?limit=30) key=runs ;;
  */dispatches) key=dispatch ;;
  */actions/jobs/*/logs) key="logs-$(basename "$(dirname "$url")")" ;;
  */actions/runs/*/jobs) key=jobs ;;
  */actions/runs/*) key=run ;;
  *) key=other ;;
esac
n=$(( $(cat "$D/$key.count" 2>/dev/null || echo 0) + 1 ))
echo "$n" > "$D/$key.count"
f="$D/$key.$n"; [ -e "$f" ] || f="$D/$key"
cat "$f" 2>/dev/null
printf '\n%s' "$(cat "$f.code" 2>/dev/null || echo 200)"
"#
        .replace("@D@", &s.path("api").display().to_string());
        write_exec(&s.path("stub-bin/curl"), &body);
        FakeSpaces { s }
    }

    fn answer(&self, key: &str, body: &str) {
        fs::write(self.s.path("api").join(key), body).unwrap();
    }

    fn count(&self, key: &str) -> usize {
        fs::read_to_string(self.s.path("api").join(format!("{key}.count")))
            .map(|c| c.trim().parse().unwrap())
            .unwrap_or(0)
    }

    fn dispatch(&self, args: &[&str]) -> Output {
        Command::new("bash")
            .arg(script("spaces-dispatch.sh"))
            .args(args)
            .env("PATH", format!("{}:{}", self.s.path("stub-bin").display(), std::env::var("PATH").unwrap_or_default()))
            .env("HOME", self.s.path("home"))
            .env("SPACES_TOKEN", "t")
            .env("SPACES_URL", "https://spaces.invalid")
            .env("SPACES_RETRIES", "3")
            .env("SPACES_RETRY_DELAY", "0")
            .env("SPACES_POLL", "0")
            .env_remove("SPACES_REF")
            .stdin(Stdio::null())
            .output()
            .unwrap()
    }
}

/// What the Spaces API answered release run 1471's image job with, in place
/// of the run list.
const SPACES_ERROR: &str =
    r#"{"message":"The workflow has not been executed yet","url":"https://repos.hutson.cloud/api/swagger"}"#;

/// An error object where the run list should be is retried (its message
/// printed), not fed to jq; a waited run that fails names its failed jobs,
/// with their ids and URLs, and the run's own URL.
#[test]
fn spaces_dispatch_retries_an_error_object_and_names_the_failed_job() {
    let f = FakeSpaces::new("dispatch-retry");
    f.answer("runs.1", SPACES_ERROR);
    f.answer("runs.2", r#"{"workflow_runs": [{"id": 10, "title": "release"}]}"#);
    f.answer("runs.3", SPACES_ERROR);
    fs::write(f.s.path("api/runs.3.code"), "500").unwrap();
    f.answer(
        "runs",
        r#"{"workflow_runs": [{"id": 11, "title": "release", "html_url": "https://spaces.invalid/HutsonLabs/Conch/actions/runs/5"}, {"id": 10, "title": "release"}]}"#,
    );
    f.answer("dispatch", "");
    fs::write(f.s.path("api/dispatch.code"), "204").unwrap();
    f.answer("run", r#"{"id": 11, "status": "failure"}"#);
    f.answer(
        "jobs",
        r#"[{"id": 3295, "name": "delta", "status": "success"},
            {"id": 3296, "name": "preflight", "status": "skipped"},
            {"id": 3303, "name": "image", "status": "failure", "html_url": "https://spaces.invalid/HutsonLabs/Conch/actions/runs/5/jobs/8/attempt/1"}]"#,
    );
    let out = f.dispatch(&["release.yml", "dry_run=false", "--wait"]);
    let (stdout, stderr) = (text(&out.stdout), text(&out.stderr));
    assert!(!out.status.success(), "{}", describe(&out));
    assert!(!stderr.contains("Cannot index"), "no bare jq error:\n{}", describe(&out));
    assert!(stderr.contains("The workflow has not been executed yet"), "the API's message:\n{}", describe(&out));
    assert!(stderr.contains("retrying"), "retried:\n{}", describe(&out));
    assert_eq!(f.count("runs"), 4, "two errors, two lists");
    assert!(stdout.contains("run 11: https://spaces.invalid/HutsonLabs/Conch/actions/runs/5"), "{}", describe(&out));
    assert!(
        stderr.contains("image: failure (job 3303) https://spaces.invalid/HutsonLabs/Conch/actions/runs/5/jobs/8/attempt/1"),
        "names the failed job:\n{}",
        describe(&out)
    );
    assert!(!stderr.contains("delta:") && !stderr.contains("preflight:"), "only failed jobs:\n{stderr}");
}

/// A release run with nothing to release fails in the release job's delta
/// step; the waited dispatch prints that job's ::error:: line after naming
/// it, so `kit release` says "nothing to release since <ID>" rather than only
/// "release: failure". A job whose log can't be read is still named.
#[test]
fn spaces_dispatch_prints_why_a_failed_job_failed() {
    let f = FakeSpaces::new("dispatch-why");
    f.answer("runs.1", r#"[{"id": 30, "title": "release"}]"#);
    f.answer("runs", r#"[{"id": 31, "title": "release"}, {"id": 30, "title": "release"}]"#);
    f.answer("dispatch", "");
    f.answer("run", r#"{"id": 31, "status": "failure"}"#);
    f.answer(
        "jobs",
        r#"[{"id": 3385, "name": "preflight", "status": "skipped"},
            {"id": 3386, "name": "release", "status": "failure"},
            {"id": 3387, "name": "linux (amd64, linux-amd64)", "status": "skipped"},
            {"id": 3390, "name": "other", "status": "failure"}]"#,
    );
    f.answer(
        "logs-3386",
        "2026-12-20T21:44:02.2277760Z Checked out 6c95c545\n\
         2026-12-20T21:44:02.4587230Z ::error::nothing to release since 261220.2105.247: main has no commit after v261220.2105.247\n\
         2026-12-20T21:44:02.5271660Z Job failed",
    );
    f.answer("logs-3390", "not found");
    fs::write(f.s.path("api/logs-3390.code"), "404").unwrap();
    let out = f.dispatch(&["release.yml", "dry_run=false", "--wait"]);
    let stderr = text(&out.stderr);
    assert!(!out.status.success(), "{}", describe(&out));
    assert!(stderr.contains("  release: failure (job 3386)"), "names the job:\n{stderr}");
    assert!(
        stderr.contains("release: nothing to release since 261220.2105.247: main has no commit after v261220.2105.247"),
        "and why:\n{stderr}"
    );
    assert!(stderr.contains("  other: failure (job 3390)"), "{stderr}");
    assert!(!stderr.contains("not found"), "no unreadable log in the output:\n{stderr}");
    assert_eq!(f.count("logs-3386"), 1);
    assert_eq!(f.count("logs-3385") + f.count("logs-3387"), 0, "skipped jobs' logs aren't read");
}

/// An API that keeps answering with an error object fails after
/// SPACES_RETRIES tries, saying what it was reading and the API's message,
/// before dispatching anything.
#[test]
fn spaces_dispatch_gives_up_on_a_persistent_error_with_a_clear_message() {
    let f = FakeSpaces::new("dispatch-giveup");
    f.answer("runs", SPACES_ERROR);
    let out = f.dispatch(&["image.yml", "version=1"]);
    let stderr = text(&out.stderr);
    assert!(!out.status.success(), "{}", describe(&out));
    assert_eq!(f.count("runs"), 3, "SPACES_RETRIES tries:\n{}", describe(&out));
    assert_eq!(f.count("dispatch"), 0, "nothing dispatched");
    assert!(
        stderr.contains("listing runs failed after 3 tries") && stderr.contains("The workflow has not been executed yet"),
        "{}",
        describe(&out)
    );
    assert!(!stderr.contains("Cannot index"), "{stderr}");
}

/// The happy path still works with a bare-array run list: the new run is
/// found, followed to success, exit 0.
#[test]
fn spaces_dispatch_follows_a_run_to_success() {
    let f = FakeSpaces::new("dispatch-ok");
    f.answer("runs.1", r#"[{"id": 20, "title": "ui"}]"#);
    f.answer("runs", r#"[{"id": 21, "title": "ui"}, {"id": 20, "title": "ui"}, {"id": 99, "title": "other"}]"#);
    f.answer("dispatch", "");
    f.answer("run.1", r#"{"id": 21, "status": "running"}"#);
    f.answer("run", r#"{"id": 21, "status": "success"}"#);
    let out = f.dispatch(&["ui.yml", "--wait"]);
    assert!(out.status.success(), "{}", describe(&out));
    assert!(text(&out.stdout).contains("run 21: success"), "{}", describe(&out));
    assert_eq!(f.count("run"), 2);
    assert_eq!(f.count("jobs"), 0);
}

// --- (3) release.sh ordering ----------------------------------------------------

/// The Developer ID Application identity (its SHA-1) release.sh signs with
/// unless APPLE_SIGNING_IDENTITY names another: the shared apple-signing
/// keychain's (`kit sign identity developer-id`).
const PINNED_IDENTITY: &str = "DABE738AA854E6CE4FA33E69C1F0AFC5830C8646";

/// A scratch copy of the files release.sh edits and runs, at this checkout's
/// version, with every tool that builds, signs or notarizes stubbed: each
/// logs `name args` to `calls.log`. The stub `kit` knows `kit sign`, and its
/// `sign unlock` fails while the file `locked` exists. The stub `cargo` fails every call when
/// `server_ok` is false; otherwise it writes a placeholder conch-server for
/// each `--target` it is given, a placeholder kit for `--profile kit`, and
/// fails `cargo tauri`, which ends the run right where the app build starts.
struct ReleaseFixture {
    s: Scratch,
}

impl ReleaseFixture {
    fn new(tag: &str, server_ok: bool) -> Self {
        let s = Scratch::new(tag);
        let root = s.path("repo");
        let v = current_version();
        for name in ["release.sh", "build-conch-server.sh", "lib/signing.sh"] {
            write_exec(&root.join("scripts").join(name), &fs::read_to_string(script(name)).unwrap());
        }
        stub_runner_guard(&root);
        fs::create_dir_all(root.join("src-tauri")).unwrap();
        let product = product_name("src-tauri/tauri.conf.json");
        fs::write(
            root.join("src-tauri/tauri.conf.json"),
            format!("{{\n  \"productName\": \"{product}\",\n  \"version\": \"{v}\",\n  \"identifier\": \"x\"\n}}\n"),
        )
        .unwrap();
        fs::write(root.join("src-tauri/Cargo.toml"), format!("[package]\nname = \"term-hut\"\nversion = \"{v}\"\n"))
            .unwrap();
        for krate in ["hut-proto", "hut-core", "hut-client", "conch-server"] {
            let dir = root.join("src-tauri/crates").join(krate);
            fs::create_dir_all(&dir).unwrap();
            fs::write(dir.join("Cargo.toml"), format!("[package]\nname = \"{krate}\"\nversion = \"{v}\"\n")).unwrap();
        }
        fs::create_dir_all(s.path("home")).unwrap();

        let log = s.path("calls.log");
        let bin = s.path("stub-bin");
        let triples: Vec<&str> = Target::ALL.iter().map(|t| t.triple()).collect();
        write_exec(&bin.join("rustup"), &format!("#!/bin/sh\nprintf '%s\\n' {}\n", triples.join(" ")));
        write_exec(&bin.join("cargo-zigbuild"), "#!/bin/sh\nexit 0\n");
        let cargo_body = if server_ok {
            format!(
                "#!/bin/sh\necho \"cargo $*\" >> '{log}'\n\
                 [ \"$1\" = tauri ] && exit 1\n\
                 out=release/conch-server\n\
                 while [ $# -gt 0 ]; do\n\
                 \x20 if [ \"$1 $2\" = '--profile kit' ]; then\n\
                 \x20   out=kit/kit\n\
                 \x20   mkdir -p \"$CARGO_TARGET_DIR/kit\" && printf 'placeholder kit\\n' > \"$CARGO_TARGET_DIR/kit/kit\"\n\
                 \x20 fi\n\
                 \x20 if [ \"$1\" = --target ]; then\n\
                 \x20   mkdir -p \"$CARGO_TARGET_DIR/$2/${{out%/*}}\"\n\
                 \x20   printf 'placeholder %s\\n' \"$2\" > \"$CARGO_TARGET_DIR/$2/$out\"\n\
                 \x20   chmod +x \"$CARGO_TARGET_DIR/$2/$out\"\n\
                 \x20 fi\n\
                 \x20 shift\n\
                 done\nexit 0\n",
                log = log.display()
            )
        } else {
            format!("#!/bin/sh\necho \"cargo $*\" >> '{}'\nexit 101\n", log.display())
        };
        write_exec(&bin.join("cargo"), &cargo_body);
        // `security find-identity` prints the identities in `identities`
        // (the pinned one by default); every other `security` call answers
        // with a placeholder secret.
        let identities = s.path("identities");
        fs::write(
            &identities,
            format!("  1) {PINNED_IDENTITY} \"Developer ID Application: Stub (TEAM)\"\n     1 valid identities found\n"),
        )
        .unwrap();
        write_exec(
            &bin.join("security"),
            &format!(
                "#!/bin/sh\necho \"security $*\" >> '{log}'\n\
                 if [ \"$1\" = find-identity ]; then cat '{ids}'; exit 0; fi\n\
                 echo stub-secret\nexit 0\n",
                log = log.display(),
                ids = identities.display()
            ),
        );
        write_exec(
            &bin.join("kit"),
            &format!(
                "#!/bin/sh\necho \"kit $*\" >> '{log}'\n\
                 [ \"$1\" = sign ] || exit 2\n\
                 [ -e '{nosign}' ] && exit 2\n\
                 case \"$2\" in\n\
                 \x20 path) echo '{home}/Library/Keychains/apple-signing.keychain-db' ;;\n\
                 \x20 unlock) [ -e '{locked}' ] && {{ echo 'kit sign: wrong password' >&2; exit 1; }} ;;\n\
                 esac\nexit 0\n",
                log = log.display(),
                home = s.path("home").display(),
                locked = s.path("locked").display(),
                nosign = s.path("nosign").display()
            ),
        );
        // `codesign -d -r-` reports the hold helper's designated requirement
        // as release.sh's sign step expects it.
        write_exec(
            &bin.join("codesign"),
            &format!(
                "#!/bin/sh\necho \"codesign $*\" >> '{}'\n\
                 [ \"$1 $2\" = '-d -r-' ] && echo 'designated => identifier \"com.hutsonlabs.termhut.hold\" and anchor apple generic'\n\
                 echo stub-secret\nexit 0\n",
                log.display()
            ),
        );
        for tool in ["xcrun", "spctl"] {
            write_exec(
                &bin.join(tool),
                &format!("#!/bin/sh\necho \"{tool} $*\" >> '{}'\necho stub-secret\nexit 0\n", log.display()),
            );
        }
        ReleaseFixture { s }
    }

    fn root(&self) -> PathBuf {
        self.s.path("repo")
    }

    /// Make `security find-identity` list no valid identity.
    fn without_identities(&self) {
        fs::write(self.s.path("identities"), "     0 valid identities found\n").unwrap();
    }

    fn release(&self, version: &str) -> Output {
        self.release_with(version, &[])
    }

    fn release_with(&self, version: &str, envs: &[(&str, &str)]) -> Output {
        self.run(&[version], envs)
    }

    /// `release.sh ARGS…` in the fixture.
    fn run(&self, args: &[&str], envs: &[(&str, &str)]) -> Output {
        Command::new("bash")
            .arg(self.root().join("scripts/release.sh"))
            .args(args)
            .current_dir(self.root())
            .env_remove("APPLE_SIGNING_IDENTITY")
            .envs(envs.iter().copied())
            .env("PATH", format!("{}:/usr/bin:/bin", self.s.path("stub-bin").display()))
            .env("HOME", self.s.path("home"))
            .env("CARGO_TARGET_DIR", self.s.path("target"))
            .env_remove("SSH_CONNECTION")
            .env_remove("CI")
            .env_remove("RUSTFLAGS")
            .env_remove("CARGO_ENCODED_RUSTFLAGS")
            .env_remove("CONCH_SERVER_CHANNEL")
            .env_remove("HUT_SERVER_CHANNEL")
            .stdin(Stdio::null())
            .output()
            .unwrap()
    }

    fn calls(&self) -> Vec<String> {
        fs::read_to_string(self.s.path("calls.log")).unwrap_or_default().lines().map(str::to_string).collect()
    }
}

/// The first logged call starting with `prefix`.
fn call_index(calls: &[String], prefix: &str) -> Option<usize> {
    calls.iter().position(|c| c.starts_with(prefix))
}

/// The `productName` of a tauri config in this checkout (`rel` from the root).
fn product_name(rel: &str) -> String {
    let conf: serde_json::Value = serde_json::from_str(&read_doc(rel)).unwrap();
    conf["productName"].as_str().unwrap_or_else(|| panic!("{rel} has no productName")).to_string()
}

/// The Mac assets are named for the product: tauri builds
/// `Conch_<v>_aarch64.dmg` and `Conch.app.tar.gz` (+ .sig) from productName,
/// and the stage step stages them as `Conch_<v>.dmg` and
/// `Conch_<v>.app.tar.gz` (+ .sig). Releases before the rename named them
/// `term.hut_<v>.*`; installed updaters take the tarball's URL from
/// latest.json, so nothing fetches a new release's assets by the old names.
const ASSET_PREFIX: &str = "Conch";

/// The product's only web address is https://hutsonlabs.com/conch: the
/// updater polls exactly its latest.json. The old termhut subdomain is retired,
/// and the site's /termhut/* machine endpoints answer only for apps installed
/// before the move; nothing new may use them.
#[test]
fn the_updater_polls_only_the_conch_site() {
    let conf: serde_json::Value = serde_json::from_str(&read_doc("src-tauri/tauri.conf.json")).unwrap();
    let endpoints = &conf["plugins"]["updater"]["endpoints"];
    assert_eq!(
        endpoints,
        &serde_json::json!(["https://hutsonlabs.com/conch/latest.json"]),
        "tauri.conf.json's updater endpoints"
    );
}

#[test]
fn stage_names_the_mac_assets_for_conch() {
    let f = ReleaseFixture::new("release-stage", true);
    let v = current_version();
    let product = product_name("src-tauri/tauri.conf.json");
    assert_eq!(product, "Conch", "the Mac app's visible name");
    let bundle = f.s.path("target/release/bundle");
    fs::create_dir_all(bundle.join("dmg")).unwrap();
    fs::create_dir_all(bundle.join("macos")).unwrap();
    fs::write(bundle.join(format!("dmg/{product}_{v}_aarch64.dmg")), "dmg").unwrap();
    fs::write(bundle.join(format!("macos/{product}.app.tar.gz")), "tarball").unwrap();
    fs::write(bundle.join(format!("macos/{product}.app.tar.gz.sig")), "sig").unwrap();

    let out = Command::new("bash")
        .arg(f.root().join("scripts/release.sh"))
        .args(["--step", "stage"])
        .current_dir(f.root())
        .env("PATH", format!("{}:/usr/bin:/bin", f.s.path("stub-bin").display()))
        .env("HOME", f.s.path("home"))
        .env("CARGO_TARGET_DIR", f.s.path("target"))
        .env_remove("SSH_CONNECTION")
        .env_remove("CI")
        .stdin(Stdio::null())
        .output()
        .unwrap();
    assert!(out.status.success(), "{}", describe(&out));
    let releases = f.root().join("releases");
    let mut staged: Vec<String> =
        fs::read_dir(&releases).unwrap().map(|e| e.unwrap().file_name().to_string_lossy().into_owned()).collect();
    staged.sort();
    let want = [
        format!("{ASSET_PREFIX}_{v}.app.tar.gz"),
        format!("{ASSET_PREFIX}_{v}.app.tar.gz.sig"),
        format!("{ASSET_PREFIX}_{v}.dmg"),
    ];
    assert_eq!(staged, want, "{}", describe(&out));
    assert_eq!(fs::read_to_string(releases.join(&want[2])).unwrap(), "dmg");
    assert_eq!(fs::read_to_string(releases.join(&want[0])).unwrap(), "tarball");
    let publish = fs::read_to_string(script("publish-release.sh")).unwrap();
    for asset in [format!("{ASSET_PREFIX}_${{VERSION}}.dmg"), format!("{ASSET_PREFIX}_${{VERSION}}.app.tar.gz")] {
        assert!(publish.contains(&asset), "publish-release.sh publishes {asset}");
    }
}

/// The Mac bundle's executable keeps its name, Contents/MacOS/term-hut
/// (mainBinaryName, macOS only), though the Cargo package is conch: an app
/// updated in place keeps the CLI links, login item and helper paths that
/// point at it. And the CLI is linked as `th` beside `conch`, forever
/// (conch-rename D12).
#[test]
fn the_mac_executable_and_the_th_link_keep_their_names() {
    let mac: serde_json::Value = serde_json::from_str(&read_doc("src-tauri/tauri.macos.conf.json")).unwrap();
    assert_eq!(mac["mainBinaryName"], "term-hut", "tauri.macos.conf.json");
    let base: serde_json::Value = serde_json::from_str(&read_doc("src-tauri/tauri.conf.json")).unwrap();
    assert!(base.get("mainBinaryName").is_none(), "only the Mac keeps the old executable name");
    let cli = read_doc("src-tauri/src/cli.rs");
    assert!(cli.contains(r#"pub const CLI_NAMES: [&str; 2] = ["conch", "th"];"#), "install-cli links conch and th");
}

/// The Linux packages are conch: tauri names the files, the Debian
/// `Package:` and the rpm `Name:` after productName ("Conch": conch; it was
/// "term.hut": term-hut), build-linux.sh stages them as
/// `conch_<v>_<arch>.deb` / `conch-<v>-1.<arch>.rpm`, and they replace the
/// term-hut packages (deb Conflicts + Replaces, rpm Obsoletes), so an older
/// install's own in-place update (`dpkg -i`, `rpm -U` of what latest.json
/// names) moves it over. /usr/bin/term-hut stays, a script running
/// /usr/bin/conch: what the old name is still run by (an install-cli link,
/// a login unit, the relaunch after that update) keeps working.
#[test]
fn linux_packages_are_conch_and_replace_term_hut() {
    let cargo = read_doc("src-tauri/Cargo.toml");
    assert!(cargo.contains("\nname = \"conch\"\n") && cargo.contains("\nname = \"conch_lib\"\n"), "the Cargo package and lib");
    assert_eq!(product_name("src-tauri/tauri.linux.conf.json"), ASSET_PREFIX);
    let linux: serde_json::Value = serde_json::from_str(&read_doc("src-tauri/tauri.linux.conf.json")).unwrap();
    let deb = &linux["bundle"]["linux"]["deb"];
    let rpm = &linux["bundle"]["linux"]["rpm"];
    for (what, list) in [("deb conflicts", &deb["conflicts"]), ("deb replaces", &deb["replaces"]), ("rpm obsoletes", &rpm["obsoletes"])] {
        assert!(list.as_array().is_some_and(|l| l.iter().any(|p| p == "term-hut")), "{what} term-hut: {linux}");
    }
    for pkg in [deb, rpm] {
        let src = pkg["files"]["/usr/bin/term-hut"].as_str().unwrap_or_else(|| panic!("/usr/bin/term-hut in {linux}"));
        let path = repo_root().join("src-tauri").join(src);
        let body = fs::read_to_string(&path).unwrap();
        assert!(body.starts_with("#!/bin/sh\n") && body.contains("exec /usr/bin/conch \"$@\""), "{src}: {body}");
        use std::os::unix::fs::PermissionsExt;
        assert!(fs::metadata(&path).unwrap().permissions().mode() & 0o111 != 0, "{src} is executable");
    }
    let build = fs::read_to_string(script("build-linux.sh")).unwrap();
    for want in [
        "local deb=\"Conch_${VERSION}_${arch}.deb\" rpm=\"Conch-${VERSION}-1.${rpm_arch}.rpm\"",
        "for f in \"conch_${VERSION}_${a}.deb\" \"conch-${VERSION}-1.${rpm_arch}.rpm\"; do",
        "usr/lib/conch/kit usr/lib/conch/claude-mods/.claude-plugin/marketplace.json usr/bin/conch usr/bin/term-hut",
    ] {
        assert!(build.contains(want), "build-linux.sh: {want}");
    }
    let pkgbuild = read_doc("packaging/aur/PKGBUILD");
    for want in ["pkgname=conch-bin", "replaces=('term-hut-bin')", "conflicts=('term-hut' 'term-hut-bin')"] {
        assert!(pkgbuild.contains(want), "PKGBUILD: {want}");
    }
}

/// Every package carries the Claude Code mods (claude-mods/, the `conch`
/// plugin marketplace) where the app copies them from
/// (src/claude_mods.rs): the Mac bundle at Contents/Resources/claude-mods
/// (tauri.macos.conf.json, merged with release.sh's own `files`), the deb
/// and rpm at /usr/lib/conch/claude-mods (build-linux.sh, which checks both
/// packages for the marketplace), the Arch package by repackaging the deb
/// (build-arch.sh lists it with bsdtar), the Flatpak at
/// /app/lib/conch/claude-mods. And the checkout has the marketplace to
/// ship: a release without it fails here, never a dev build.
#[test]
fn every_package_ships_the_claude_mods() {
    const MARKETPLACE: &str = "claude-mods/.claude-plugin/marketplace.json";
    let mods = repo_root().join("claude-mods");
    let market: serde_json::Value = serde_json::from_str(
        &fs::read_to_string(repo_root().join(MARKETPLACE)).unwrap_or_else(|e| panic!("{MARKETPLACE}: {e} — the release has no Claude mods to ship")),
    )
    .unwrap_or_else(|e| panic!("{MARKETPLACE}: {e}"));
    assert_eq!(market["name"], "conch", "the marketplace is conch: {market}");
    let catalog: Vec<serde_json::Value> =
        serde_json::from_str(&fs::read_to_string(mods.join("catalog.json")).expect("claude-mods/catalog.json")).expect("catalog.json");
    assert!(!catalog.is_empty(), "catalog.json lists the mods");
    for m in &catalog {
        let name = m["name"].as_str().unwrap_or_else(|| panic!("a catalog entry without a name: {m}"));
        assert!(mods.join("plugins").join(name).is_dir(), "claude-mods/plugins/{name}");
        for k in ["title", "description"] {
            assert!(m[k].is_string(), "{name}'s {k}");
        }
        assert!(m["defaultEnabled"].is_boolean(), "{name}'s defaultEnabled");
    }

    let mac: serde_json::Value = serde_json::from_str(&read_doc("src-tauri/tauri.macos.conf.json")).unwrap();
    assert_eq!(mac["bundle"]["macOS"]["files"]["Resources/claude-mods"], "../claude-mods", "tauri.macos.conf.json: {mac}");
    assert!(repo_root().join("src-tauri").join("../claude-mods").join(".claude-plugin/marketplace.json").is_file());
    // release.sh's --config names other files; a merge patch keeps both.
    let release = fs::read_to_string(script("release.sh")).unwrap();
    assert!(release.contains(r#"\"files\":{\"Helpers/hold\":"#), "release.sh still passes its files as an object to merge");

    let build = fs::read_to_string(script("build-linux.sh")).unwrap();
    for want in [
        r#"\"/usr/lib/conch/claude-mods\":\"../claude-mods\""#,
        "for f in usr/lib/conch/kit usr/lib/conch/claude-mods/.claude-plugin/marketplace.json usr/bin/conch usr/bin/term-hut; do",
        "[ -f /build/claude-mods/.claude-plugin/marketplace.json ] ||",
    ] {
        assert!(build.contains(want), "build-linux.sh: {want}");
    }
    let arch = fs::read_to_string(script("build-arch.sh")).unwrap();
    assert!(
        arch.contains("usr/lib/conch/claude-mods/.claude-plugin/marketplace.json") && arch.contains("bsdtar -tf /out/conch-bin-$V-1-$ARCH.pkg.tar.zst"),
        "build-arch.sh lists the Arch package for the mods"
    );
    let flatpak = read_doc("flatpak/com.hutsonlabs.termhut.yml");
    assert!(flatpak.contains("cp -R usr/lib/conch/claude-mods /app/lib/conch/claude-mods"), "the Flatpak installs the mods");
    // And every conch-server carries them in its binary, for the hosts it
    // runs shells on (conch-server build.rs, src/claude_mods.rs): its build
    // embeds ../claude-mods, refuses to build without it, and the
    // build script's other-version rehearsal copies it beside its src-tauri.
    let build_rs = read_doc("src-tauri/crates/conch-server/build.rs");
    assert!(build_rs.contains(r#"join("../../../claude-mods")"#) && build_rs.contains("panic!("), "conch-server embeds the mods");
    let server = read_doc("scripts/build-conch-server.sh");
    assert!(server.contains(r#"cp -R "$ROOT/claude-mods" "$WORK/claude-mods""#), "the rehearsal copy has the mods");
}

#[test]
fn release_aborts_before_signing_when_the_server_build_fails() {
    let f = ReleaseFixture::new("release-fail", false);
    let out = f.release(&next_version());
    let calls = f.calls();
    assert!(!out.status.success(), "a failed server build fails the release:\n{}", describe(&out));
    assert!(call_index(&calls, "cargo zigbuild").is_some(), "the server build ran: {calls:?}\n{}", describe(&out));
    for signer in ["security", "codesign", "xcrun", "spctl", "cargo tauri"] {
        assert!(call_index(&calls, signer).is_none(), "{signer} ran after a failed server build: {calls:?}");
    }
    let staged: Vec<_> = fs::read_dir(f.root().join("releases"))
        .map(|d| d.map(|e| e.unwrap().file_name()).collect())
        .unwrap_or_default();
    assert!(staged.is_empty(), "nothing is staged: {staged:?}");
    assert!(!f.root().join("src-tauri/conch-server-manifest.json").exists(), "no manifest is written");
}

#[test]
fn release_builds_the_server_after_the_bump_and_before_the_app() {
    let f = ReleaseFixture::new("release-order", true);
    let v = next_version();
    let out = f.release(&v);
    let calls = f.calls();
    assert!(!out.status.success(), "the stub `cargo tauri` ends the run:\n{}", describe(&out));

    let manifest = fs::read_to_string(f.root().join("src-tauri/conch-server-manifest.json"))
        .unwrap_or_else(|e| panic!("release.sh wrote the manifest ({e}):\n{}", describe(&out)));
    let manifest = hut_proto::manifest::parse(&manifest).unwrap();
    assert_eq!(manifest.version, v, "the server is built at the bumped version");
    for t in Target::ALL {
        let gz = f.root().join("releases").join(asset_name(Channel::Stable, &v, t));
        assert!(gz.exists(), "{} is staged", gz.display());
    }

    let server = call_index(&calls, "cargo zigbuild").expect("the server build ran");
    let key = call_index(&calls, "security").expect("the updater key was read");
    let kit = call_index(&calls, "cargo build --profile kit -p hut-kit").expect("kit was built");
    let kit_signed = call_index(&calls, "codesign --force --sign")
        .and_then(|_| calls.iter().position(|c| c.contains("--identifier com.hutsonlabs.termhut.kit")))
        .expect("kit was signed with its own identifier");
    let app = call_index(&calls, "cargo tauri").expect("the app build ran");
    assert!(server < key && key < app, "server build, then signing key, then app build: {calls:?}");
    assert!(kit < kit_signed && kit_signed < app, "kit built and signed before the app: {calls:?}");
    let bundled = calls.iter().find_map(|c| c.strip_prefix("cargo tauri build --config ")).expect("the app build's config");
    let conf: serde_json::Value = serde_json::from_str(bundled).unwrap();
    assert!(
        conf["bundle"]["macOS"]["files"]["MacOS/kit"].as_str().is_some_and(|p| p.ends_with("kit-helper/kit")),
        "the signed kit ships at Contents/MacOS/kit: {conf}"
    );
}

/// The server step is `--step conch-server`; `--step hut-server`, its name
/// through 26.12.15, still runs it (for one release, conch-rename D12), so a
/// pipeline that wasn't updated yet still builds the server and its manifest.
#[test]
fn the_server_step_runs_under_its_new_name_and_its_old_one() {
    for step in ["conch-server", "hut-server"] {
        let f = ReleaseFixture::new(&format!("release-step-{step}"), true);
        let v = current_version();
        let out = f.run(&["--step", step], &[]);
        assert!(out.status.success(), "--step {step}:\n{}", describe(&out));
        let manifest = fs::read_to_string(f.root().join("src-tauri/conch-server-manifest.json"))
            .unwrap_or_else(|e| panic!("--step {step} wrote the manifest ({e}):\n{}", describe(&out)));
        assert_eq!(hut_proto::manifest::parse(&manifest).unwrap().version, v);
        for t in Target::ALL {
            let gz = f.root().join("releases").join(asset_name(Channel::Stable, &v, t));
            assert!(gz.exists(), "--step {step} staged {}", gz.display());
        }
        assert_eq!(text(&out.stderr).contains("now --step conch-server"), step == "hut-server", "{}", describe(&out));
    }
}

// --- (4) the signing identity ---------------------------------------------------

/// The identity the logged `cargo tauri build --config <json>` call signs
/// with (its bundle.macOS.signingIdentity), if that call was made.
fn built_identity(calls: &[String]) -> Option<String> {
    let json = calls.iter().find_map(|c| c.strip_prefix("cargo tauri build --config "))?;
    let conf: serde_json::Value = serde_json::from_str(json).ok()?;
    conf["bundle"]["macOS"]["signingIdentity"].as_str().map(str::to_string)
}

#[test]
fn tauri_conf_does_not_pin_a_signing_identity() {
    let conf: serde_json::Value = serde_json::from_str(&read_doc("src-tauri/tauri.conf.json")).unwrap();
    let macos = &conf["bundle"]["macOS"];
    assert!(macos.is_object(), "tauri.conf.json keeps its bundle.macOS settings");
    assert!(
        macos.get("signingIdentity").is_none(),
        "the Developer ID identity is supplied at build time, not pinned in tauri.conf.json: {macos}"
    );
    assert_eq!(macos["entitlements"], "entitlements.plist", "the entitlements stay in tauri.conf.json");
    assert!(
        !read_doc("src-tauri/tauri.conf.json").contains(PINNED_IDENTITY),
        "tauri.conf.json does not name the identity anywhere"
    );
}

#[test]
fn release_passes_the_signing_identity_to_tauri_build() {
    let f = ReleaseFixture::new("release-identity", true);
    let out = f.release(&next_version());
    let calls = f.calls();
    let build = built_identity(&calls).unwrap_or_else(|| panic!("the app build ran: {calls:?}\n{}", describe(&out)));
    assert_eq!(build, PINNED_IDENTITY, "release.sh signs with the pinned identity by default");
    let unlock = call_index(&calls, "kit sign unlock").expect("the shared keychain was unlocked");
    let check = call_index(&calls, "security find-identity -v -p codesigning").expect("the identity was checked");
    let app = call_index(&calls, "cargo tauri").unwrap();
    assert!(unlock < check, "the keychain is unlocked before the identity check: {calls:?}");
    assert!(check < app, "the identity is checked before the app build: {calls:?}");
}

#[test]
fn release_signs_with_apple_signing_identity_when_set() {
    let f = ReleaseFixture::new("release-identity-env", true);
    let other = "0123456789ABCDEF0123456789ABCDEF01234567";
    fs::write(
        f.s.path("identities"),
        format!("  1) {other} \"Developer ID Application: Other (TEAM)\"\n     1 valid identities found\n"),
    )
    .unwrap();
    let out = f.release_with(&next_version(), &[("APPLE_SIGNING_IDENTITY", other)]);
    let calls = f.calls();
    assert_eq!(
        built_identity(&calls).as_deref(),
        Some(other),
        "APPLE_SIGNING_IDENTITY overrides the pinned identity: {calls:?}\n{}",
        describe(&out)
    );
}

#[test]
fn release_stops_before_building_when_the_identity_is_missing() {
    let f = ReleaseFixture::new("release-no-identity", true);
    f.without_identities();
    let out = f.release(&next_version());
    let calls = f.calls();
    assert!(!out.status.success(), "a missing identity fails the release:\n{}", describe(&out));
    assert!(call_index(&calls, "cargo tauri").is_none(), "nothing is built unsigned: {calls:?}");
    for signer in ["codesign", "xcrun", "spctl"] {
        assert!(call_index(&calls, signer).is_none(), "{signer} ran without an identity: {calls:?}");
    }
    let err = text(&out.stderr);
    assert!(err.contains(PINNED_IDENTITY), "the error names the identity:\n{err}");
    assert!(err.contains("APPLE_SIGNING_IDENTITY"), "the error says how to choose another:\n{err}");
}

#[test]
fn release_stops_before_building_when_the_keychain_wont_unlock() {
    let f = ReleaseFixture::new("release-locked", true);
    fs::write(f.s.path("locked"), "").unwrap();
    let out = f.release(&next_version());
    let calls = f.calls();
    assert!(!out.status.success(), "a locked keychain fails the release:\n{}", describe(&out));
    assert!(call_index(&calls, "kit sign unlock").is_some(), "the unlock was tried: {calls:?}");
    assert!(call_index(&calls, "cargo tauri").is_none(), "nothing is built unsigned: {calls:?}");
    for signer in ["codesign", "xcrun", "spctl"] {
        assert!(call_index(&calls, signer).is_none(), "{signer} ran with the keychain locked: {calls:?}");
    }
    assert!(text(&out.stderr).contains("kit sign"), "the error says what failed:\n{}", describe(&out));
}

/// A kit without `kit sign` (an old devkit) stops the release before
/// anything is built: there is no other keychain to fall back to, and the
/// error points at `kit sign status`.
#[test]
fn release_stops_before_building_without_kit_sign() {
    let f = ReleaseFixture::new("release-no-kit-sign", true);
    fs::write(f.s.path("nosign"), "").unwrap();
    let out = f.release(&next_version());
    let calls = f.calls();
    assert!(!out.status.success(), "no kit sign fails the release:\n{}", describe(&out));
    assert!(call_index(&calls, "kit sign unlock").is_none(), "nothing to unlock with: {calls:?}");
    assert!(call_index(&calls, "security unlock-keychain").is_none(), "no legacy keychain unlock: {calls:?}");
    assert!(call_index(&calls, "cargo tauri").is_none(), "nothing is built unsigned: {calls:?}");
    assert!(text(&out.stderr).contains("kit sign status"), "the error says what to check:\n{}", describe(&out));
}

#[test]
fn readme_says_how_to_sign_a_build() {
    let readme = read_doc("README.md");
    let body = section(&readme, "## Build a .app / .dmg").expect("README.md has a `## Build a .app / .dmg` section");
    for needle in ["unsigned", "signingIdentity", "--config", "APPLE_SIGNING_IDENTITY", "scripts/release.sh"] {
        assert!(body.contains(needle), "the build section mentions {needle}:\n{body}");
    }
}

// --- (5) docs ---------------------------------------------------------------------

fn read_doc(rel: &str) -> String {
    fs::read_to_string(repo_root().join(rel)).unwrap_or_else(|e| panic!("{rel}: {e}"))
}

/// The body of the markdown section headed exactly `heading`, up to the next
/// heading of the same or a higher level.
fn section<'a>(doc: &'a str, heading: &str) -> Option<&'a str> {
    let level = heading.chars().take_while(|c| *c == '#').count();
    let start = doc.find(&format!("\n{heading}\n")).map(|i| i + 1)?;
    let body = &doc[start + heading.len() + 1..];
    let end = body
        .lines()
        .scan(0usize, |off, line| {
            let at = *off;
            *off += line.len() + 1;
            Some((at, line))
        })
        .find(|(_, line)| {
            let hashes = line.chars().take_while(|c| *c == '#').count();
            hashes > 0 && hashes <= level && line[hashes..].starts_with(' ')
        })
        .map(|(at, _)| at)
        .unwrap_or(body.len());
    Some(&body[..end])
}

#[test]
fn readme_has_a_remote_development_section() {
    let readme = read_doc("README.md");
    let body = section(&readme, "## Remote development").expect("README.md has a `## Remote development` section");
    let lower = body.to_lowercase();
    for needle in [
        "conch-server",
        "~/.hutsonlabs/conch/server",
        "remote.upload_binary_over_ssh",
        "remote.server_dir",
        "conch remote doctor",
        "github",
        "docs/remote-server.md",
    ] {
        assert!(lower.contains(&needle.to_lowercase()), "the section mentions {needle}:\n{body}");
    }
    for t in Target::ALL {
        assert!(body.contains(t.triple()), "the section lists the supported target {}:\n{body}", t.triple());
    }
    assert!(
        lower.contains("terminal") && (lower.contains("down") || lower.contains("not running")),
        "the section says SSH terminals still work when the server is down:\n{body}"
    );
    let lines = body.lines().filter(|l| !l.trim().is_empty()).count();
    assert!(lines <= 40, "the section is concise (at most 40 non-empty lines, has {lines}); details go in docs/remote-server.md");
}

#[test]
fn troubleshooting_doc_explains_every_remedy() {
    let doc = read_doc("docs/remote-server.md");
    for r in all_remedies() {
        let label = remedy_label(r);
        let bare = label.trim_end_matches('…');
        let heading = format!("### {bare}");
        let start = doc
            .lines()
            .position(|l| l.trim_end().trim_end_matches('…') == heading)
            .unwrap_or_else(|| panic!("docs/remote-server.md has a `### {label}` heading for {r:?}"));
        let explanation: Vec<&str> = doc
            .lines()
            .skip(start + 1)
            .take_while(|l| !l.starts_with('#'))
            .filter(|l| !l.trim().is_empty())
            .collect();
        assert!(!explanation.is_empty(), "`### {label}` explains what the button does");
    }
}

#[test]
fn remedy_labels_match_the_ui() {
    let ui = read_doc("ui/src/remoteIncident.js");
    for r in all_remedies() {
        let entry = format!("{}: \"{}\"", remedy_id(r), remedy_label(r));
        assert!(ui.contains(&entry), "ui/src/remoteIncident.js REMEDY_LABELS has {entry}");
    }
}

#[test]
fn troubleshooting_doc_covers_the_doctor_and_the_settings() {
    let doc = read_doc("docs/remote-server.md");
    for needle in [
        "conch remote doctor",
        "remote.upload_binary_over_ssh",
        "remote.server_dir",
        "~/.hutsonlabs/conch/server",
        "Copy diagnostics",
    ] {
        assert!(doc.contains(needle), "docs/remote-server.md mentions {needle}");
    }
    for t in Target::ALL {
        let url = download_url(Channel::Stable, "<version>", t);
        let prefix = &url[..url.find("/v<version>").unwrap()];
        assert!(doc.contains(prefix), "docs/remote-server.md says where the server is downloaded from ({prefix})");
    }
}

/// The TestFlight build number is the release's ID: testflight.sh defaults
/// CFBundleVersion to tauri.conf.json's version (no timestamp), hands that to
/// tauri, and checks the archive for it and for the marketing version.
#[test]
fn testflight_build_number_is_the_release_version() {
    let body = fs::read_to_string(script("testflight.sh")).unwrap();
    assert!(
        body.contains(r#"RELEASE_ID="$(python3 -I -c 'import json,sys; print(json.load(open(sys.argv[1]))["version"])' src-tauri/tauri.conf.json)""#),
        "the release ID is tauri.conf.json's version"
    );
    assert!(body.contains("BUILD=\"${BUILD:-$RELEASE_ID}\""), "the build number defaults to the release ID");
    assert!(!body.contains("date -u"), "no timestamp build number");
    assert!(body.contains("\\\"bundleVersion\\\":\\\"$BUILD\\\""), "tauri is given the build number");
    assert!(
        body.contains("[ \"$GOT_BUILD\" = \"$BUILD\" ] && [ \"$GOT_MKT\" = \"$MARKETING\" ]"),
        "the archive is checked for both strings"
    );
    assert!(body.contains("--check"), "App Store Connect is asked before archiving");
}

/// Every release entry point sources the runner guard, and the guard refuses
/// a Mac that isn't the M4 mini before anything runs (the fixtures above
/// stub it out, so this is what keeps it real). `uname` and `hostname` are
/// stubbed so the refusal is checked the same way on any CI host.
#[test]
fn every_release_entry_point_is_runner_only() {
    for name in ["release.sh", "publish-release.sh", "build-linux.sh", "testflight.sh"] {
        let body = fs::read_to_string(script(name)).unwrap();
        assert!(
            body.contains("source \"$ROOT/scripts/lib/runner-only.sh\""),
            "{name} sources scripts/lib/runner-only.sh"
        );
    }
    let s = Scratch::new("runner-guard");
    let bin = s.path("bin");
    write_exec(&bin.join("uname"), "#!/bin/sh\necho Darwin\n");
    let guard = repo_root().join("scripts/lib/runner-only.sh");
    let run = |host: &str| {
        write_exec(&bin.join("hostname"), &format!("#!/bin/sh\necho {host}\n"));
        Command::new("bash")
            .arg("-c")
            .arg(format!("source '{}'; echo past-the-guard", guard.display()))
            .env("PATH", format!("{}:/usr/bin:/bin", bin.display()))
            .output()
            .unwrap()
    };
    let refused = run("some-laptop");
    assert!(!refused.status.success(), "a dev Mac is refused");
    assert!(String::from_utf8_lossy(&refused.stderr).contains("refusing to run"), "and told why");
    assert!(!String::from_utf8_lossy(&refused.stdout).contains("past-the-guard"));
    let allowed = run("m4mini64");
    assert!(allowed.status.success() && String::from_utf8_lossy(&allowed.stdout).contains("past-the-guard"), "the M4 mini runs");
}

// --- (6) container image ---------------------------------------------------------

fn dockerfiles(dir: &Path, out: &mut Vec<PathBuf>) {
    for entry in fs::read_dir(dir).unwrap() {
        let path = entry.unwrap().path();
        let name = path.file_name().unwrap().to_string_lossy().into_owned();
        if path.is_dir() {
            dockerfiles(&path, out);
        } else if name == "Dockerfile" || name.ends_with(".Dockerfile") {
            out.push(path);
        }
    }
}

/// No Dockerfile gives `TARGETARCH` a default: BuildKit's platform value
/// doesn't override one, so `ARG TARGETARCH=amd64` built the arm64 image
/// around the amd64 deb (and apt refused it). The arch comes from the
/// platform, else from dpkg, in the RUN that uses it.
#[test]
fn no_dockerfile_defaults_targetarch() {
    let mut files = Vec::new();
    dockerfiles(&repo_root().join("docker"), &mut files);
    assert!(files.iter().any(|f| f.ends_with("docker/Dockerfile")), "found the image's Dockerfile");
    let mut found = Vec::new();
    for path in &files {
        let text = fs::read_to_string(path).unwrap();
        for (i, line) in text.lines().enumerate() {
            let code = line.trim_start();
            if code.starts_with('#') {
                continue;
            }
            let decl = code.split_whitespace().collect::<Vec<_>>().join(" ");
            if decl.starts_with("ARG TARGETARCH=") || decl.contains("ARG TARGETARCH =") {
                found.push(format!("{}:{}: {}", path.display(), i + 1, line.trim()));
            }
        }
    }
    assert!(found.is_empty(), "TARGETARCH has a default, which hides the platform's arch:\n{}", found.join("\n"));
    let image = fs::read_to_string(repo_root().join("docker/Dockerfile")).unwrap();
    assert!(image.contains("${TARGETARCH:-$(dpkg --print-architecture)}"), "the image resolves the arch from the platform, else dpkg");
}

/// The `- name:` of each step of a job's text, in order.
fn step_names(job: &str) -> Vec<String> {
    job.lines().filter_map(|l| l.trim_start().strip_prefix("- name: ")).map(|n| n.trim().to_string()).collect()
}

/// The release builds its image in its own run: release.yml's (and
/// finish-release.yml's) image_amd64, image_arm64 and image jobs, once the
/// publish is live (the Dockerfile downloads the debs), reading the repo's
/// secrets (REGISTRY_TOKEN, GHCR_TOKEN), instead of dispatching image.yml
/// through the API with a personal token (a stale SPACES_TOKEN failed the
/// image job of release runs 1453, 1471 and 1479; 1479's log shows the HTTP
/// 401). Not a reusable-workflow call of image.yml either: spacer reads a
/// called job's `inputs` from the run's event, not the caller's `with:`, so
/// release run 1485's called jobs got an empty version and fetched
/// refs/tags/v. The jobs take the version from `needs.release` (release.yml)
/// or the dispatch input (finish-release.yml), check it is a release ID before
/// anything fetches the tag, and keep image.yml's steps. image.yml stays
/// dispatchable with the version. With nothing on the tag, kit release's
/// release-check is told none is expected.
#[test]
fn the_release_run_builds_the_image_itself() {
    let image = read_doc(".workflows/image.yml");
    let image_jobs = workflow_jobs(&image);
    let image_job = |n: &str| image_jobs.iter().find(|(x, _, _)| x == n).unwrap_or_else(|| panic!("image.yml has a {n} job")).2.clone();

    // finish-release.yml finishes a release the same way.
    for (wf, version) in [(".workflows/release.yml", "needs.release.outputs.version"), (".workflows/finish-release.yml", "inputs.version")] {
        let yml = read_doc(wf);
        let code: String = yml.lines().filter(|l| !l.trim_start().starts_with('#')).collect::<Vec<_>>().join("\n");
        assert!(!code.contains("uses: ./.workflows/"), "{wf} calls no reusable workflow (spacer drops its `with:` inputs)");
        assert!(!code.contains("spaces-dispatch.sh image.yml"), "{wf} doesn't dispatch image.yml");
        assert!(!code.contains("secrets.SPACES_TOKEN"), "{wf} leans on no personal Spaces token");
        let jobs = workflow_jobs(&yml);
        let job = |n: &str| jobs.iter().find(|(x, _, _)| x == n).unwrap_or_else(|| panic!("{wf} has an {n} job")).clone();
        for (name, theirs) in [("image_amd64", "amd64"), ("image_arm64", "arm64"), ("image", "publish")] {
            let (_, needs, text) = job(name);
            if name == "image" {
                for n in ["image_amd64", "image_arm64"] {
                    assert!(needs.iter().any(|x| x == n), "{wf}: image needs {n}: {needs:?}");
                }
            } else {
                assert!(needs.iter().any(|n| n == "publish"), "{wf}: {name} needs publish (the debs are live): {needs:?}");
            }
            if version.starts_with("needs.release.") {
                assert!(needs.iter().any(|n| n == "release"), "{wf}: {name} needs release, whose output it reads: {needs:?}");
            }
            for want in [format!("VERSION: ${{{{ {version} }}}}"), format!("ref: refs/tags/v${{{{ {version} }}}}")] {
                assert!(text.contains(&want), "{wf}'s {name} has `{want}`:\n{text}");
            }
            assert!(!text.contains("uses: ./"), "{wf}'s {name} is an ordinary job:\n{text}");
            assert_eq!(step_names(&text), step_names(&image_job(theirs)), "{wf}'s {name} keeps in step with image.yml's {theirs}");
        }
        for secret in ["REGISTRY_TOKEN: ${{ secrets.REGISTRY_TOKEN }}", "GHCR_TOKEN: ${{ secrets.GHCR_TOKEN }}"] {
            assert!(job("image_amd64").2.contains(secret), "{wf}'s image jobs read {secret}");
        }
    }

    let on = image.split("\njobs:").next().unwrap();
    let at = on.find("  workflow_dispatch:").expect("image.yml is on workflow_dispatch");
    let block = &on[at..];
    assert!(block.contains("      version:") && block.contains("required: true"), "image.yml's dispatch takes the version:\n{block}");
    let on_code: String = on.lines().filter(|l| !l.trim_start().starts_with('#')).collect::<Vec<_>>().join("\n");
    assert!(!on_code.contains("workflow_call"), "image.yml isn't a reusable workflow: spacer would hand its jobs the caller's event inputs");
    assert!(image_jobs.len() >= 3, "image.yml's jobs: {image_jobs:?}");
    for (name, _, text) in &image_jobs {
        assert!(text.contains("ref: refs/tags/v${{ inputs.version }}"), "image.yml's {name} checks out the tag:\n{text}");
    }
    for secret in ["REGISTRY_TOKEN: ${{ secrets.REGISTRY_TOKEN }}", "GHCR_TOKEN: ${{ secrets.GHCR_TOKEN }}"] {
        assert!(image.contains(secret), "image.yml reads {secret}");
    }

    let devkit = read_doc(".devkit.toml");
    let rel = &devkit[devkit.find("\n[release]").expect("[release]")..];
    let rel = &rel[..rel[1..].find("\n[").map_or(rel.len(), |i| i + 1)];
    assert!(rel.lines().any(|l| l.trim() == "tag_run = false"), "[release] tag_run = false: no run on the tag is expected:\n{rel}");
}

/// Every image job checks VERSION is a release ID as its first step, before
/// the checkout fetches refs/tags/v<VERSION>: release run 1485's empty
/// version fetched refs/tags/v and failed with "couldn't find remote ref".
/// The check fails loudly on an empty or malformed ID (under sh, as on the
/// Alpine runners without bash, and bash) and passes a real one.
#[test]
fn every_image_job_checks_the_release_id_before_fetching_the_tag() {
    let mut checks = Vec::new();
    for wf in [".workflows/image.yml", ".workflows/release.yml", ".workflows/finish-release.yml"] {
        let yml = read_doc(wf);
        for (name, _, text) in workflow_jobs(&yml) {
            if !text.contains("scripts/ci/image.sh") {
                continue;
            }
            assert_eq!(step_names(&text).first().map(String::as_str), Some("check the release ID"), "{wf}'s {name} checks the ID first:\n{text}");
            let at = text.find("- name: check the release ID").unwrap();
            let run = text[at..].lines().find_map(|l| l.trim_start().strip_prefix("run: ")).expect("the check's run").to_string();
            checks.push((format!("{wf}:{name}"), run));
        }
    }
    assert_eq!(checks.len(), 9, "three image jobs in each of three workflows: {:?}", checks.iter().map(|c| &c.0).collect::<Vec<_>>());
    for (at, run) in &checks {
        for shell in ["sh", "bash"] {
            for (version, ok) in [("261220.1914.241", true), ("", false), ("v261220.1914.241", false), ("261220.1914", false), ("1", false)] {
                let out = Command::new(shell).args(["-e", "-c", run]).env("VERSION", version).output().unwrap();
                assert_eq!(out.status.success(), ok, "{at} under {shell} with VERSION={version:?}:\n{}", describe(&out));
                if !ok {
                    assert!(text(&out.stderr).contains("::error::"), "{at} says why, as an annotation:\n{}", describe(&out));
                }
            }
        }
    }
}
