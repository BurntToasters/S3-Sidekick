# Release runbook

S3-Sidekick follows same host workflow as Zinnia: beta releases run from
`beta`, stable releases run from `main`. Windows creates one GitHub draft.
macOS and Linux wait for that draft.

## Prepare each release VM

Refresh checkout. Beta:

```sh
npm run b
```

Stable:

```sh
npm run r
```

Both commands hard-reset and clean the checkout, so they refuse to run when
the tree has local changes. On a dedicated release VM where leftovers are
expected, discard them explicitly:

```sh
ALLOW_DISCARD_LOCAL_CHANGES=1 npm run r
```

Authenticate GitHub CLI on each VM:

```sh
gh auth login
```

Install platform tools before first release.

Windows:

```sh
npm run setup:win:release
```

Linux:

```sh
npm run setup:linux
npm run setup:flatpak
```

Windows needs Azure Artifact Signing values, including
`AZURE_ARTIFACT_SIGNING_PUBLISHER_DN` (full certificate Subject). macOS needs
`APPLE_SIGNING_IDENTITY`, `APPLE_ID`, `APPLE_PASSWORD`, and `APPLE_TEAM_ID`.
All signing hosts need `GPG_KEY_ID`, `GPG_PASSPHRASE`,
`TAURI_SIGNING_PRIVATE_KEY`, and `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`.

Draft and published-release verification also require `GPG_KEY_ID` and the
corresponding public key in the verifier's GPG keyring. Prefer the full primary
fingerprint. Verification accepts that primary key's signing subkeys and does not
need the private key or `GPG_PASSPHRASE`. Both gates verify every required installer,
manifest, and checksum signature, recompute signed checksums against downloaded
bytes, and require checksum coverage for every payload and updater signature.
Beta feed sync and recovery use that same public key only; they never need the
private key or `GPG_PASSPHRASE`.

## Run host builds

Run one command per host:

```sh
npm run release:win
npm run release:mac
npm run release:linux
```

Each command checks branch/upstream state, bootstraps dependencies, runs
`release:prepare` (including `test:all`, Cargo audit, and license checks),
creates or waits for the draft, builds current artifacts, signs updater
payloads, creates checksums and GPG signatures, uploads to the draft, mirrors
stable artifacts when configured, and cleans checkout.
For betas, the Windows command ends by printing the `npm run release:publish`
reminder; run it after the macOS and Linux uploads complete.

`release:prepare` runs local quality and supply-chain gates. The local `test:all` gate covers typecheck,
lint, formatting (including `scripts/*.mjs`), Cargo update policy, Tauri
alignment, icon validation, Clippy, `cargo fmt`, both builds, script and
release-asset tests, the release-assets E2E (Linux/macOS; Windows records it as
skipped because the fixture is Unix-only), Vitest, and Rust tests. Evidence
records the working-tree SHA-256 at suite start and end; a tree that changes
during `test:all` cannot produce a proof. It does not run the Ubuntu Playwright,
MinIO, full-stack, or SFTP jobs; `npm run test:all:full` chains those
(Playwright plus verifier, Docker-backed MinIO, the WebDriver full-stack suite,
and the Docker-backed OpenSSH SFTP suite) for a Linux developer or release host
that has the full toolchain (`test:e2e:fullstack` requires Linux `tauri-driver`
and `WebKitWebDriver`). Release commands do not
query GitHub Actions status or require a completed CI run. CI remains an
independent quality gate.

`release:publish` and `release:mirror` also require the current build session and
local quality-gate proof when run standalone. Run them on the host that completed
`release:prepare`. Draft and published verification still re-check uploaded bytes
and signatures.

`release:cleanup:checkout` fast-forwards to the configured upstream and
refuses a dirty tree. Set `ALLOW_RELEASE_CLEANUP_STASH=1` only to stash local
work first (restore it with `git stash pop`); the cleanup never runs
`reset --hard` or `clean -fd`. The continue chains call it through
`release:finalize`, so they cannot bypass the dirty-tree guard. The guard is
covered by an executed disposable-Git test, not only source inspection.

The browser job verifies `test-results/playwright-report.json` against
`tests/browser/required-specs.json`. Update that manifest when adding or
removing a spec or changing its test count; skipped, retried, flaky, or
unlisted specs fail the release gate.

Linux release contains the x64 AppImage and Flatpak. DEB and RPM packages are
retired: they are not built, signed, or uploaded, and a stale `.deb` or `.rpm`
left in a bundle directory is ignored. ARM64 Linux build commands remain
available for local packaging, but public release matrix is x64-only.

Beta signing uploads `latest-*-beta-*.json` and the matching beta-only
`SHA256SUMS-*-beta-*.txt` files to the beta draft only; a draft upload never
changes `https://github.com/BurntToasters/S3-Sidekick/releases/latest`.
Beta `release:publish` syncs the feed only after the PATCH publish response and
the final published-asset receipt check succeed. Before touching the stable
feed, the sync requires the exact five beta platform manifests, verifies every
manifest, its `.asc`, its beta checksum, and the checksum `.asc`, requires each
beta checksum to contain only its corresponding manifest, and binds every
manifest to the beta tag and version. It then copies all four files per beta
target together under the existing beta-sync lock and rollback. The sync also
refuses a beta version that does not have higher semver precedence than the
latest stable `vX.Y.Z` tag, and an unparsable stable tag, before any live
mutation. Stable publish never runs the beta sync, and a missing latest stable
release is an error.

Normal `SHA256SUMS-<os>-<arch>.txt` files remain the only checksum files that
cover installers, updater payloads, and their `.sig` files. Beta checksums are
manifest-only, so syncing them never replaces the payload checksum coverage of
the existing stable release, including v0.13.0.

If beta publication succeeds but the feed sync fails, the publish command says
the release is already published and prints the exact recovery command:
`npm run release:sync-beta-manifests`. Recovery repeats the exact-set,
signature, manifest-only checksum, and tag/version checks, aborts before any
live mutation on a mismatch, and refuses a draft or missing release.

## Updater signature version binding

The updater enables `plugins.updater.requireSignedVersion`, which rejects a
manifest that pairs a version with an artifact signed for another version.
`tauri build` embeds the version automatically. The isolated
`release:sign:updater` re-sign step reads `package.json` and passes
`tauri signer sign --app-version <version>` for every artifact; it fails
instead of signing when the version is missing. Keep the package and
`src-tauri` versions synchronized with `npm run sync-version`.

## Verify and publish

After all host uploads complete:

```sh
npm run release:verify:draft
npm run release:publish
npm run release:verify:published
```

`release:verify:draft` checks draft identity, required S3 package matrix,
checksums, detached signatures, updater manifests, and updater signatures. For
beta drafts it also applies the same manifest-only beta checksum and
platform/arch/tag/version binding checks the feed sync uses, so a mismatch fails
before publish.
`release:publish` refuses a stale or incomplete draft and requires the verified
build session and local quality-gate proof.
`release:verify:published` checks the tagged release matrix, that
`target_commitish` matches the verified commit, then the public
`/releases/latest` updater feed and signatures after publication.

Perform clean-machine checks before publishing:

1. Install each package.
2. Launch app and verify basic connection UI.
3. Update from immediately previous public version.
4. Verify x64 Linux Flatpak installation and launch.
5. Flatpak file access outside the granted folders. The manifest grants only
   Downloads, Documents and Desktop, and CI only builds the bundle, so no
   automated test proves the file portal path. In the installed Flatpak:
   - Import an SFTP private key from `~/.ssh` through the key file picker.
   - Upload a file picked from outside the three folders (for example a
     second disk or `~/Pictures`).
   - Download to a folder outside the three folders.

   If any step fails, state the limit in Settings and the README, or widen
   `run.rosie.s3-sidekick.yml` with a recorded reason, before publishing.
   Record the result in the release checklist.

6. Biometric unlock (CI only compiles these paths; the OS credential stores
   are never exercised automatically). On macOS (Touch ID) and Windows
   (Windows Hello), with encryption on:
   - Enable biometric unlock; confirm the OS prompt appears.
   - Lock, then unlock with biometrics; saved connections reappear.
   - Cancel the OS prompt; the password prompt appears and still unlocks.
   - Disable biometric unlock; the next unlock asks for the password only.
   - Windows, when upgrading from a pre-0.11.1 enrollment: unlock once with
     Windows Hello, then confirm the credential in Credential Manager is
     stored for the local computer, not the roaming profile.

Record results in release checklist or issue. Release scripts do not treat
self-attested local JSON reports as publication authority.

## Rollback, yank, and repoint

A published release that must not be downloaded after publication is handled
in this order. Never edit a published release in place: the published bytes
and the signed updater manifests are the evidence the verification gates
re-checked.

1. **Repoint the updater feed.** Republish the previous good version's
   updater manifests (`latest-<os>-<arch>.json` and
   `latest-<os>-beta-<arch>.json` per platform) together with each beta
   manifest's signed beta checksum (`SHA256SUMS-<os>-beta-<arch>.txt` and its
   `.asc`), so new installs of the affected version stop receiving the bad
   build. Leave the normal platform sums untouched. Verify each repointed
   manifest against its detached GPG signature and signed checksum coverage
   before uploading, mirroring the beta-manifest recovery procedure above.
2. **Yank the release.** Mark the GitHub release as a draft again
   (`gh release edit <tag> --draft`) so the tag and its artifacts are no
   longer served at the public release URL. If the release is already on the
   updater feed, complete step 1 first: drafting alone does not change the
   feed.
3. **Publish a fix.** Cut a new version that contains the fix; never
   re-upload different bytes under an existing version number. Users who
   installed the bad version update normally onto the fix.
4. Record what happened in the release checklist or issue: which step was
   taken, when, and which manifest hashes were verified.

`npm run release:verify:published` re-checks the published matrix, so a
repointed feed that does not match the verified manifests fails
verification rather than silently serving a mixed state.

## Signing-key rotation

Signing secrets live outside this repository (host `.env` files), so rotation
is a host operation recorded here rather than a script in this tree:

1. Generate the new key pair on a dedicated key host; never reuse a retired
   key for another purpose.
2. Publish the new public key to the approved GPG keyring on every host that
   runs draft or published verification. Verification prefers the full
   primary fingerprint and accepts its signing subkeys.
3. Re-sign every not-yet-published artifact with the new key and re-run
   `release:verify:draft` before publishing. Published releases are never
   re-signed after the fact.
4. Delete the retired private key from every host and rotate the
   `TAURI_SIGNING_PRIVATE_KEY` and `GPG_PASSPHRASE` values in each host's
   `.env`. Azure Artifact Signing and Apple Developer certificates follow
   their publishers' rotation procedures and are re-issued, never copied
   between hosts.

## Reproducible builds

Every prepared release build runs through
`scripts/with-source-date-epoch.mjs`, which pins `SOURCE_DATE_EPOCH` to the
release commit timestamp (an explicit environment value wins). Two builds of
one commit must therefore embed the same metadata.

To verify a rebuild, download the published artifacts for a version into one
directory, build the same commit on a second host, and compare:

```sh
npm run release:verify:reproducible -- ./published ./rebuilt
```

The command hashes every file by relative path with SHA-256 and fails on any
byte difference, missing file, or extra file. Record the result in the release
checklist. CI smoke-builds the unsigned no-bundle artifacts so toolchain
breaks are found before a release VM is spent.

## Updater signing-key rotation

The updater Minisign public key lives in `src-tauri/tauri.conf.json`
(`plugins.updater.pubkey`); the private key is the host-only
`TAURI_SIGNING_PRIVATE_KEY` secret.

1. Generate the new Minisign key pair on a dedicated key host and store the
   private key in the secret manager used by every release host.
2. Update `plugins.updater.pubkey` in a normal commit; the next release signs
   every updater artifact with the new key. Clients older than that release
   still trust the old key and cannot verify the new manifests, so publish one
   transition release signed with the old key only after deciding how users on
   older versions update; do not rotate silently mid-stream.
3. Re-run `release:sign:updater` and `release:sign:gpg` for the draft after the
   key change so manifests and detached signatures match, then verify with
   `release:verify:draft`. Published releases are never re-signed.
4. Remove the retired private key from every host and rotate the
   `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` value. Record the rotation date and the
   first release signed with the new key in the release checklist.

## Flatpak signing

The Linux release step (`npm run release:linux:x64:continue`) calls
`npm run flatpak:bundle:prepared`. That script runs `dotenv -e .env` so
`GPG_KEY_ID` and `GPG_PASSPHRASE` load from `.env`, pins `SOURCE_DATE_EPOCH` to
the commit time, and runs `scripts/flatpak-bundle.js --require-sign`. With
`--require-sign` the build stops before staging when `GPG_KEY_ID` is missing, so
a release can never publish an unsigned bundle. Any other flag is rejected.
`npm run flatpak:bundle` is the unsigned local and CI path. It does not read
`.env`, requires no key, and the build log says the bundle is unsigned.

When `GPG_PASSPHRASE` is set, the script first signs a probe file with
`gpg --batch --pinentry-mode loopback --passphrase-fd 0`, using the same helper
as the other release signatures. The passphrase reaches gpg on stdin only, never
on argv or in logs, and the probe loads the key into gpg-agent. It runs right
before `flatpak build-sign`, so the agent still holds the key after the long
`flatpak-builder` step. Child processes receive no release secret variables.
Without `GPG_PASSPHRASE`, `build-sign` uses a key that gpg-agent already holds,
or fails. Confirm on each new release host that the probe succeeds without a
terminal prompt.

`SOURCE_DATE_EPOCH` is set only in the wrapper's process. The sandbox build does not receive the epoch yet: flatpak-builder reads the tracked
manifest from the repo root, and the manifest sets no epoch. Wiring it needs a manifest
`build-options.env` entry for the staged copy, which is not implemented.

The Flatpak manifest (`run.rosie.s3-sidekick.yml`) grants `--share=network` to
the build module so the pinned npm CLI (`npm@12.2.1`) and Rust bootstrap can run;
Cargo and npm dependency resolution itself remains offline via `--locked`,
vendored Cargo sources, and `npm_config_offline=true`. It bootstraps the pinned
Rust toolchain with `curl https://sh.rustup.rs | sh`. This rustup-init bootstrap is
unpinned: no SHA-256 digest is recorded in the repository, so the script is
trusted over TLS only. Record a digest for `rustup-init` only after obtaining it
from a trusted source out of band, then verify it in the manifest before `sh`.

## Dependency license policy

`npm run licenses` now fails when a bundled dependency's license is `UNKNOWN`,
`UNLICENSED`, or not on the explicit allowlist in
`scripts/license-policy.mjs`. Adding a dependency with a new license requires a
deliberate allowlist update in the same change.

## Stable mirror

Stable release requires absolute `AFTER_PACK_LOC` outside repository. Beta
release skips mirror unless `OVERRIDE_BETA_MIRROR_SKIP=1`.

Never set release skip or replacement overrides for stable releases. Fix draft
or create new version instead.
