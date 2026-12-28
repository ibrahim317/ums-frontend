# Publish Android web updates

The build 23 publisher signs locally, uploads directly to `https://ums-updates.iaboelsoud.com`, and verifies the public result. No service redeploy, feed commit or GitHub Release is needed. The APK activates a downloaded bundle at its next cold start. Native and desktop changes still need their own releases.

## Setup

Use a trusted Linux signing machine with Node 24, `npm ci`, Go 1.22+, a C compiler, Git, tar and flock. Keep [ums-updates](https://github.com/ibrahim317/ums-updates) beside `ums-frontend`. For real uploads both repositories must have clean, pushed `main` branches. Only the frontend commit's `public/` directory is packaged. The Go repository supplies the tested offline signer.

Keep the separate signing keys at `~/.config/sgp/ums-updates-pilot.pem` and `~/.config/sgp/ums-updates-production.pem`, owner-only (0400 or 0600). Absolute overrides: `SGP_PILOT_KEY` and `SGP_PRODUCTION_KEY`. Keep encrypted backups offline. The publisher checks the selected identity against the APK pin. The server stores public keys only. No Rukn login is required for web updates.

## Commands

```sh
# Preview current working assets with a disposable key; no uploads
npm run publish:web -- --dry-run
npm run publish:web -- --production --dry-run

# Verify server acceptance of the current signed feed without publishing
npm run publish:web -- --production --validate

# Publish (pilot by default, production only by explicit selection)
npm run publish:web
npm run publish:web -- --production
```

Each upload targets 100% of the selected build 23 channel. Each channel advances independently. Renew before the 30-day signature expiry. The command checks the current HTTPS signature and ZIP, runs frontend and Go tests, signs the next sequence, sends a separate upload signature, then downloads and verifies the result. It does not change either checkout. Exit 75 means a local publisher already holds the lock.

## Recovery

An interrupted upload leaves the signed bytes and source commit under `~/.local/state/sgp/{channel}-23/pending`. From the same frontend commit use `npm run publish:web -- --production --resume` (omit `--production` for pilot). If already live, the command verifies the release without sending it again. Completed uploads are archived locally by sequence. On a conflicting sequence or expired upload, inspect the live feed and move the stale pending directory aside before preparing a new release.

To roll back, use a known compatible digest from that channel's release history. The publisher verifies the historical ZIP and reuses its exact bytes with a **higher** sequence.

```sh
npm run publish:web -- --production --rollback <64-character-sha256>
```

`--rollback builtin` returns to the APK assets. The original v2.2.0 UI cannot read or delete account-specific grade caches. Prefer a compatible ZIP. A web rollback cannot undo native or database migrations.

## Service maintenance

Deploy the Go service through Rukn only for server changes. Keep the existing app, domain and persistent `/data` volume. Follow the [storage and backup procedure](https://github.com/ibrahim317/ums-updates#readme). Never upload signing keys to the service.

For the Android pilot smoke test use a fresh disposable emulator, `npx cap sync android`, `./gradlew installDebug` from `android/`, then `python3 tests/ota-pilot.py emulator-5584` from the repository root with the actual emulator serial.
