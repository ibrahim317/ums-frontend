# Android update service

The Go service and the signed feed now live in [ibrahim317/ums-updates](https://github.com/ibrahim317/ums-updates). Keep the repositories side by side. Follow the service README to publish a new sequence. Keep the pilot signing key on the signing machine. The Android client uses only the public verification key.

Rukn manages the service at `ums-updates.iaboelsoud.com` as application `qztflxz1arhh4osd6i6ny0au`. Use an in-place update for future changes. The first successful deployment was job `3c311eed5b39b979031c371177006571`, commit `bcb064542f7f9d42e97fc274072a1532a31a8413`. The container serves the public feed included at image build time. Validate `/healthz` (204), the latest manifest and its referenced ZIP after each deployment.

## Publish from ums-frontend

This command targets **Android pilot build 23 only**. It packages committed `public/` assets. Native changes require an APK release. Desktop `server.js` and `src/` changes follow the desktop distribution process.

On the trusted Linux signing machine use Node 24, `npm ci`, Go 1.22+, Git, OpenSSL, Bash, tar, coreutils and `flock`. Keep the trusted `ums-updates` checkout next to `ums-frontend`. Both must be on `main` with the correct GitHub origins. The Go helper expects the owner-only pilot key at `~/.config/sgp/ums-updates-pilot.pem` or `SGP_PILOT_KEY` outside both checkouts. Only use reviewed source and dependencies on the signing machine.

```sh
# Optional preview; includes local public/ files and uses a disposable test key
npm run publish:web -- --dry-run

# After reviewing, committing and pushing the frontend changes to main
npm run publish:web
```

The first publish prints a local browser link. Approve **SGP Web Publisher** on Rukn with callback `http://127.0.0.1:53687/callback`. This is a dedicated OAuth connection with owner access to all Rukn apps. It can be revoked in Connections → Connected agents. The SDK renews access using the OS keyring; a memory-only Linux keyring may require signing in again after reboot. Never put tokens in project files.

The publisher checks GitHub main, the installed public key, the service health, the live signature and the ZIP hash. It runs the frontend tests, checks the Rukn target, runs the Go tests and signs the next sequence. It commits only the manifest and bundle to `ums-updates`, pushes the release and deploys that exact SHA using the existing Dockerfile. It checks Coolify health, the 128 MiB limit and the public HTTPS files. No GitHub release or APK version change is needed. Devices activate the download on the next cold start.

**If interrupted after the release commit:** check the Rukn dashboard and run `npm run publish:web -- --resume` with the same frontend commit. This reuses the signed release, checks for an existing deployment and follows it when possible. If signing or committing failed earlier, review the changes in `ums-updates` before retrying. A dirty tree, GitHub mismatch, unexpected rollout policy or conflicting deployment stops publication. Exit 75 indicates another publisher holds the lock. Refresh the signed feed before the 30-day expiry even if the assets have not changed.

## Manual fallback

1. Test and commit the reviewed frontend changes. Keep native/API changes in APK releases. Make sure the publisher has that exact frontend commit checked out.
2. In the sibling `ums-updates` checkout on a trusted workstation or isolated private server account, run `git pull --ff-only` and `bash scripts/prepare-pilot.sh 3` for the next pilot after sequence 2. Increase the number each time. The helper checks the key and build number and signs an export of the committed assets.
3. Review `feed/v1/pilot/23/`, then `git add feed/v1/pilot/23`, `git commit -m "Publish pilot 23 sequence 3"`, `git push origin main` and `git rev-parse HEAD`.
4. Deploy that exact commit in place on the Rukn application above. Verify the HTTPS manifest and ZIP. [Detailed commands, private server signing and rollback](https://github.com/ibrahim317/ums-updates#readme).

## Verify the live pilot

**28 December 2026:** Rukn job `35e06da5a25fc8eea7ea56a3fceb03ad` deployed [commit f2dfd6d](https://github.com/ibrahim317/ums-updates/commit/f2dfd6d3e936eb160202e7737df72556061fc0e9) and reported `running:healthy`. The build-23 sequence-2 manifest expires **27 January 2027, 11:57:49 UTC**. Publish a higher sequence before expiry for fresh installations. The 275,973-byte ZIP matched the signed SHA-256 digest. An Android 15 emulator kept the old subtitle on resume and displayed the new one on cold start without an update prompt. A synthetic account verified provisional access, restart and deletion. UMS rejection and recovery were simulated. Live UMS authentication and forced reset still need a controlled test account.

The debug APK uses `https://ums-updates.iaboelsoud.com/v1/pilot/23/`. Sequence 2 adds provisional sign-in during outages and retains the Arabic sign-in subtitle used to check activation. Test it with a disposable emulator and a fresh debug installation. The smoke test runs without student credentials and does not clear app data.

```sh
npx cap sync android
cd android
./gradlew installDebug
cd ..
adb devices
python3 tests/ota-pilot.py emulator-5584
```

Replace `emulator-5584` with the serial printed by `adb devices`. The test checks the staged digest on resume and the active digest after cold start. Sequence 2 also checks the subtitle change. Later sequences expect the Arabic login button. Screenshots go to `build/ota-pilot/`.

For a local feed, supply both `SGP_UPDATE_ORIGIN=http://127.0.0.1:8088` and `SGP_UPDATE_PUBLIC_KEY=/absolute/path/to/test.pem.pub` before building the debug APK. Run `adb reverse tcp:8088 tcp:8088`. The live smoke test expects the public HTTPS endpoint.
