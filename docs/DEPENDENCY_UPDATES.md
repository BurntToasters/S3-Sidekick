# Dependency update safety

`npm run u` is a lockfile-only dependency proposal. It does not install npm packages, run npm lifecycle scripts, compile Rust, execute Cargo build scripts or procedural macros, format source files, or run tests.

The command requires Node.js `^24.22.1 || >=26.13.0`, npm 12.2.1 or newer, and the Rust toolchain pinned in `rust-toolchain.toml` to already be installed.

Toolchain pins have one canonical value each. Node's supported floor is `engines.node` in `package.json`; CI's `NODE_VERSION=26.13.0` is the tested release line, and the Node 24 floor is not exercised in CI. The Flatpak sandbox is a documented build-only exception at Node 24.18 (the version in `org.freedesktop.Sdk.Extension.node24//26.08`), not a supported local floor. Rust is pinned by `channel` in `rust-toolchain.toml`, which also carries the profile and components; `npm run rust:update`, the target scripts, CI, and the Flatpak build read that value at runtime, so do not add a Rust version literal elsewhere. `rust-version` in `src-tauri/Cargo.toml` is the MSRV and an intentional duplicate that must equal the channel; the pin test fails when they diverge. To bump Rust, edit `rust-toolchain.toml` and set the guarded MSRV to the same value, then run `npm run test:cargo-safe-update`. Update the canonical value first, then the duplicate pins.

It performs these steps:

1. Resolve npm updates with `--package-lock-only`, `--ignore-scripts`, and a three-day minimum release age in a disposable npm cache.
2. Reject high-severity npm audit findings without populating the project `node_modules` directory.
3. Resolve Cargo updates through the local crates.io age-filter proxy in a disposable Cargo home.
4. Reject releases younger than 72 hours, unknown registries, unapproved Git revisions, concurrent lock edits, and unverifiable publication metadata.
5. Atomically install only the validated lockfile and remove temporary caches.
6. Check that the Tauri family is aligned (`npm run check:tauri-alignment`, also a `test:all` step): `tauri-runtime`/`tauri-runtime-wry` and the npm `@tauri-apps/api`/`@tauri-apps/cli` packages on the same minor line as the exact-pinned `tauri` crate, and every `@tauri-apps/plugin-*` on its Rust plugin's minor line. Semver alone lets Cargo pick a runtime that does not compile against the pinned `tauri`, and `tauri build` refuses mismatched npm packages. The check reads lockfiles only, so it runs no dependency code.

Move the Tauri family as one change: the Cargo.toml pins, `Cargo.lock`, and package.json together.

Both updaters serialize their own runs. npm rollback and final Cargo lock installation compare expected bytes, preserving a concurrent process's lockfile edit instead of overwriting it.

Review both lockfile diffs, then run `npm run test:all` locally before committing. Local validation is allowed right after a lock update. `test:all`, `npm run workspace:prepare`, and Cargo checks, builds, and tests run the newly selected dependency code (build scripts, procedural macros, and test binaries) on the workstation. The publish-age filter is the only guard before that code runs, so read the lock diff first. Push the update branch afterward; CI repeats the validation with npm lifecycle scripts disabled and registry signatures verified.

The three-day delay reduces exposure to newly published supply-chain attacks; it cannot prove that an older package is benign. Emergency young-crate and Git overrides must name one exact version or revision and include a written reason.

## October 2026 Cargo security remediation

`rustls` is a runtime dependency of the S3 SDK and updater, not a dev-only dependency. The lockfile selects 0.23.46 to fix RUSTSEC-2026-0346 through RUSTSEC-2026-0349. Resolve it with the age-filtered updater; no young-crate or advisory exception is needed.

The updater's default `zip` feature supports legacy Tauri v1 updater archives and pulls in Windows-only `zip` 4.6.1. Even the currently available updater 2.14.0 still requests zip 4, so a compatible lockfile update cannot select zip 9. Disable updater defaults and explicitly retain `rustls-tls` and `system-proxy` instead. This removes zip and RUSTSEC-2026-0367 through RUSTSEC-2026-0369 from the resolved graph on every target. Keep `bundle.createUpdaterArtifacts` set to `true`: our v2 Windows installers and Linux AppImages do not require legacy archive support; macOS `.app.tar.gz` support remains enabled independently. Legacy v1 updater archives are no longer accepted. See [Tauri updater artifact formats](https://v2.tauri.app/plugin/updater/#building).

RUSTSEC-2026-0387 (timing variability in `crypto-bigint` 0.5.5) reaches the graph through `aws-sigv4`'s SigV4a signer. `aws-sigv4` 1.6.4 moves to `crypto-bigint` ^0.7.10 but requires the 2026-10-27 `aws-smithy-http` 0.64.3, `aws-smithy-runtime-api` 1.19.2, `aws-smithy-runtime-api-macros` 1.2.0, and `aws-smithy-types` 1.9.1 releases, all younger than 72 hours when selected. They were installed with one-shot `--allow-young` overrides. The override is not stored anywhere: the age filter always admits versions already in `Cargo.lock`, so a plain `npm run u` keeps them and needs no exception or cleanup.

No RustSec ignore list is added. The existing informational warnings for `proc-macro-error`, `zbus_names`, `zvariant`, `zvariant_derive`, and `glib` remain visible in the audit report. These come through the upstream Linux GTK/notification stack, not solely dev dependencies. Unmaintained warnings are maintenance risks; the glib unsoundness remains unresolved upstream in the selected GTK stack. They do not currently fail the audit gate and should not be described as fixed. `chrono` 0.4.45 is reported as unmaintained under RUSTSEC-2026-0543, an informational warning of the same kind; the advisory covers all chrono versions, so a lockfile update cannot clear it, and it does not fail the audit gate.

Run `npm run test:e2e:cargo-security` to resolve all target dependencies with `--locked`, confirm patched TLS and removal of zip, verify updater features/artifact configuration, and run the real RustSec scanner with no ignored advisories. This executes no dependency build scripts or procedural macros. The repeatable evidence is `test-results/cargo-security/report.json`, including the lockfile SHA-256, plus full Cargo metadata and audit JSON. CI runs this on Linux, Windows, and macOS and uploads the reports. Native builds and signed updater installation still need CI/platform validation; this security check does not certify those flows.

`scripts/cargo-safe-update.mjs` and `scripts/check-cargo-update-policy.mjs` are a temporary stand-in for a minimum publish age in Cargo itself. Remove both (and restore direct `cargo update` call sites) once the supported stable Cargo ships a global minimum publish age.

## December 2026 security remediation

Three RustSec advisories reached the 0.13.0 graph: RUSTSEC-2026-0620 in `curve25519-dalek` 5.0.0 (the Ed25519 code under `russh`), RUSTSEC-2026-0592 in `url` 2.5.8 (S3 SDK and updater), and RUSTSEC-2026-0594 in `cookie` 0.18.2 (Tauri). The lockfile selects `curve25519-dalek` 5.1.0, `url` 2.5.9 with `form_urlencoded` 1.2.3, and `cookie` 0.18.3, each published more than 72 hours before selection.

These four crates were moved with a targeted `cargo update -p`, not the full `npm run u`. By 2026-12-02 the `pin-project-lite` maintainer had yanked every release from 0.2.11 to 0.2.18 (macro parsing that accepted unsound input) and published 0.2.19 that day. Once 0.2.19 cleared the 72-hour quarantine, `cargo-safe-update.mjs` resolved `pin-project-lite` to 0.2.19 alongside `rustls` 0.23.48.

Following the 2026-12-06 advisories on `serde_json` (`RUSTSEC-2026-0649`, `RUSTSEC-2026-0650`, `RUSTSEC-2026-0659`) and the yanking of `serde` 1.0.229, `src-tauri/Cargo.toml` moved `serde` to `=1.0.230` and `serde_json` to `=1.0.157` using one-shot `--allow-young` overrides (`serde@1.0.230`, `serde_core@1.0.230`, `serde_derive@1.0.230`, `serde_json@1.0.157`).

The npm side went through `npm run u` and moved `cross-spawn` to 7.1.2 and `ws` to 8.23.1 (dev dependencies, critical and high), which had failed `npm audit --audit-level=high` in CI.

## SFTP dependencies

`russh` is pinned exactly (`=0.65.1`) with `default-features = false` and `features = ["aws-lc-rs"]`. The `rsa` feature stays off because it pulls in the `rsa` crate, which carries unpatched RUSTSEC-2023-0071. The `flate2` feature (SSH compression) also stays off. The comment beside the dependency in `src-tauri/Cargo.toml` records both reasons, so do not re-enable either feature to make an update build.

`russh =0.65.1` pulls in the prerelease crate `ssh-key 0.7.0-rc.11` (see `src-tauri/Cargo.lock`). It is accepted because `russh` pins it. Re-check it whenever `russh` is updated.

`russh-sftp` is pinned exactly (`=3.0.1`). Its lossy decoding of non-UTF-8 names is the basis for the non-UTF-8 name rule in [ARCHITECTURE.md](ARCHITECTURE.md#sftp-sessions), so review that behavior whenever it changes.

`BSD-1-Clause` is on the license allowlist in `scripts/license-policy.mjs` for `fiat-crypto`, which reaches the graph through `curve25519-dalek` (the Ed25519 backend of `russh`). Add a license only with the crate that needs it named in the change.

Updating `russh` requires re-running `npm run test:e2e:sftp`. The handshake, host-key, and authentication checks are `#[ignore]` tests that need the OpenSSH container, so `cargo test` alone does not exercise them. CI runs the same suite as the `sftp-e2e` job.

## CI tool installation

CI installs Rust helper binaries (`cargo-audit`, `cargo-llvm-cov`,
`tauri-driver`) with a pinned `--version` and `--locked`. Cargo verifies each
crate against the checksums in the crates.io index; there is no separate
signature layer for crates outside the index. npm tooling is installed with a
pinned version and the workflow runs `npm audit signatures` for the project
dependencies. Rotate a pinned tool by changing its version here and in
`.github/workflows/ci.yml` in the same change, then re-run the gate.
