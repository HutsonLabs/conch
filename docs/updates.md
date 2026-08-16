# In-place updates

term.hut updates itself on macOS via `tauri-plugin-updater`. On launch (GUI
mode only, macOS only) the app fetches `https://termhut.hutsonlabs.com/latest.json`,
compares versions, and — after the user confirms a dialog — downloads the
signed `.app` tarball, swaps the bundle in place, and relaunches. Off-network
or endpoint-down failures are silent by design.

## Why the endpoint is a redirect

The source repo (https://github.com/HutsonLabs/term.hut) is private, so its
release assets can't be downloaded without a token, and friends outside the org
run the app. So releases are published to a public stub repo,
https://github.com/HutsonLabs/term.hut-releases, which holds release assets only
— no source. The updater endpoint baked into the shipped app is under our own
domain so the hosting can move later without re-shipping:

- **Endpoint in the app** (`src-tauri/tauri.conf.json` → `plugins.updater.endpoints`):
  `https://termhut.hutsonlabs.com/latest.json`
- **Cloudflare Redirect Rule** (hutsonlabs.com zone, free tier, configured in
  the dashboard — Rules → Redirect Rules):
  - When: hostname equals `termhut.hutsonlabs.com` AND URI path equals `/latest.json`
  - Then: static redirect (302) to
    `https://github.com/HutsonLabs/term.hut-releases/releases/latest/download/latest.json`
  - The `termhut` subdomain needs a proxied (orange-cloud) DNS record to
    exist for the rule to fire — a dummy `AAAA 100::` works.

The endpoint was `term-hut.hutsonlabs.com` through 26.8.36. That hostname no
longer resolves, so every build up to and including 26.8.36 checks for updates
against a dead name and — since update failures are silent by design — reports
nothing. Those installs cannot be rescued by any future release: they will
never see one. Restoring the old record and rule alongside the new one is what
brings them back; keep both alive indefinitely, since the shipped endpoint of
an already-installed copy can't be changed after the fact.

Clients don't trust the mirror or the redirect: every update tarball is
verified against the minisign signature in `latest.json`, and the public key
is compiled into the app.

## Signing key

The updater keypair is separate from the Developer ID identity.

- Public key: in `tauri.conf.json` (`plugins.updater.pubkey`).
- Private key: login keychain, generic password `term.hut-updater-key`,
  account `hutson`, no password on the key itself. `release.sh` exports it as
  `TAURI_SIGNING_PRIVATE_KEY` at build time.

**If the private key is lost**, updates can never verify again: generate a new
pair, ship the new pubkey in a release users must install manually (dmg), and
re-sign from there. Back the keychain entry up accordingly:
`security find-generic-password -s term.hut-updater-key -a hutson -w`

## Release flow additions

- `release.sh`: builds with the signing key exported;
  `bundle.createUpdaterArtifacts` makes the build emit
  `term.hut.app.tar.gz(.sig)`, staged into `releases/` under a versioned name.
- `publish-release.sh`: generates `latest.json` (version, pub_date,
  darwin-aarch64 url + signature) and uploads the dmg, updater tarball, `.sig`,
  and `latest.json` to a same-tag release on the GitHub stub. Auth:
  `GITHUB_TOKEN` env var, else the github.com entry in the macOS git credential
  store.

## Linux

The deb has no in-place updater (`tauri-plugin-updater` supports AppImage
only), and the update check is compiled out off-macOS. Deb users update by
grabbing the new deb from the GitHub mirror — the linux CI job uploads it there
directly. Cross-repo uploads can't use the built-in `GITHUB_TOKEN`, so the
workflow reads a PAT from the `RELEASES_TOKEN` secret (repo scope on the stub).

## Docker (web mode)

The same CI run builds `ghcr.io/hutsonlabs/term.hut` from the published deb:
`hut web` under Xvfb, configured via `HUT_*` env vars. See `docker/` for the
Dockerfile and a compose file that pulls the published image.

The package is **public**, so `docker pull` needs no login — the image is the
third download of a release, alongside the dmg and the deb, and the mirror's
README and every release body name all three. A new package starts private
(inheriting this repo's visibility): the flip is one-time, in the org's package
settings, and worth re-checking if the package is ever recreated. The push side
needs no secret either way — the package sits under the same org as this repo,
so the workflow's built-in `GITHUB_TOKEN` can write it. The
`org.opencontainers.image.source` label points the package page at the public
mirror rather than at this private repo.
