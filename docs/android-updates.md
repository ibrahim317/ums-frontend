# Fewer Android installs for Student Grades Portal

## v2.2.0 · Android build 23

**Student experience:** Installing v2.2.0 enables automatic web updates. A new Settings feature downloads and verifies in the background. The current screen stays open. The feature appears on the next cold start, without a dialog, notification, progress bar or restart request. Returning from another app keeps the current session. Only a new native APK can prompt for installation.

1. **Pilot (implemented).** Android verifies a signed release from the [separate Go service](https://github.com/ibrahim317/ums-updates) and selects an app-private directory through Capacitor's `Bridge.Builder.setServerPath()` before loading the WebView. This replaces the proposed Capawesome dependency below. The native client owns the URL, target build, trusted key, rollout, staging and recovery. The web app acknowledges startup. The Schedule contact switch travels with the signed release. A new revision with the same active digest changes the switch without reinstalling the ZIP.
2. **Credential protection.** Build 23 introduces the native vault described below. Install the new APK once. Never target it with the earlier build-22 web files. Review exposure of the APK signing material in Git history and preserve the Android upgrade path. Use disposable accounts for all pilot tests.
3. **Offline upgrade.** Install the published v2.1.1 APK on a disposable device. Enter a synthetic offline account and student ID. With networking disabled, install the signed release over it using `adb install -r SGP-v2.2.0.apk`. Check that Android kept the original installation time, Schedule opens, Settings retains the ID after a cold start and academic data stays locked. Run `npm test` for verified and multiple-account fixtures, failed imports and interrupted migration. Recheck live authentication, password resets and synchronization when UMS returns.
4. **Production.** Back up the separate signing keys securely. Once approved, publish `SGP-v2.2.0.apk` as the GitHub release for legacy clients. Students should update in place without uninstalling or clearing app data. The APK works from its bundled files while the production feed is empty. `npm run publish:web` targets pilot only. Reserve GitHub's latest release for APKs. A web rollback cannot undo a native migration: a native fix needs a higher version code and the same Android signing identity.

**Verified locally:** An Android 15 emulator staged a signed test ZIP, ran it on the next cold start with the feed disconnected, rejected a bad signature and a partial ZIP, and recovered from a missing readiness signal. A signed withdrawal returned the app to the built-in copy.

**Historical build 22 test, 28 December 2026:** The Android 15 debug build fetched sequence 1 from `https://ums-updates.iaboelsoud.com/v1/pilot/22/`. The login subtitle stayed unchanged on resume and changed after a cold start without an install prompt. This APK stores passwords in plaintext. Retire it and use the [build 23 procedure](../updates/README.md).

### Credentials and trust boundaries

- Android imports legacy passwords before replacing `ums_credentials` and `ums_saved_accounts` with username and status metadata. An interrupted import can retry on startup. Failure to store a password preserves the active session and its caches; synchronization may require re-entry. Deleting a logical record cannot guarantee physical erasure of older WebView storage, device backups or prior copies.
- v2.1.1 used `local_session` for both verified and offline users. A legacy pending marker keeps the student on Schedule and Settings. Inactive saved accounts have no reliable verification history and require online confirmation before opening academic data. A session without an identifiable owner retains ID-keyed timetables and discards unowned academic caches.
- **Account-specific cache web update:** Only the verified account active on first launch can claim legacy marks, GPA, years and courses. Arabic and English records stay separate. Profile details expire on logout. Removing a saved account deletes its grade records. If the WebView is full, records that cannot be copied remain readable for the current session and migration retries on restart; signing out discards those unmigrated records. The original v2.2.0 bundled UI cannot read or manage the new keys. To preserve offline access during a rollback, publish a compatible web bundle.
- The Android signing identity was kept for in-place upgrades. The keystore and embedded signing credentials were removed from the current branch. Historical copies still allow others to sign APKs. Direct students only to the official distribution channel.
- Android Keystore generates a non-exportable AES-256 key. Authenticated encryption (GCM) uses a fresh IV per write and binds the account name to each record. Hardware backing depends on the device. Locked devices cannot open the vault. The app disables backup and cleartext traffic in release builds, blocks release screenshots and disables Capacitor logging.
- The native bridge can save, check availability, forget, or use a saved password for a POST to `https://ums.asu.edu.eg/App/Login_Form` without following redirects. It has no password read API. A previously verified saved account can reopen offline on an unlocked device. Logging out ends the session; remove a saved account to delete its encrypted password. There is no separate biometric check. Use a device lock.
- **First use during an outage (Android, build 23 pilot sequence 2):** A new username and password create a temporary session only after Android encrypts the password. The student can open Schedule and Settings. A fresh timetable requires the separate Schedule API and an internet connection. A provisional student ID is kept separate from verified accounts. Grades, account data, search and questionnaires stay locked, including cached results. Offline input cannot overwrite an existing saved account.
- The pending Android session survives a restart. The app checks UMS on startup, reconnect, return to the foreground and every 30 seconds while visible. Only a successful online login promotes the account. A rejected login pauses retries and allows correction. Logging out before verification discards the temporary credentials.
- Newly typed passwords still pass through the WebView. The app handles active UMS cookies and caches academic information. A malicious signed web release could abuse a session or capture new input. Protect and review the signing process as carefully as the APK release process. The update service receives no UMS login data.
- The desktop server listens on loopback and uses a random HttpOnly, SameSite=Strict cookie with a 30-minute in-memory session (10 minutes for pending password resets). During a UMS outage, the server encrypts a temporary password with AES-256-GCM using a process-local key. Neither is written to the database or browser storage. This protects against persistent copies, not compromise of the running server. Pending sessions can open Schedule and Settings and survive a page refresh. Expiry, server restart or logout requires re-entry. The server discards rejected credentials and rotates the session cookie after verification. Desktop saved accounts remember usernames only.
- Android verifies a signed manifest with the public key compiled into the APK, then verifies the ZIP hash. A new APK is needed to change that trust anchor. The Go distribution service has no signing credentials. See [publishing and recovery](../updates/README.md).

## Original proposal

**Recommendation for v2.1.1 · 28 December 2026**

Ship one Android release that can read remote settings and install signed updates to the web files in `public/`. Start with a switch for the Schedule contact card and a cosmetic web update. Keep native releases for Android changes and use them periodically to refresh the built-in offline copy.

**The biggest benefit here comes from web updates.** A switch can hide the existing WhatsApp card. The Schedule HTTP 304 fix needed new JavaScript. A small web download could have delivered that fix without an Android install prompt. Current users need the initial APK once before either mechanism works.

For example, suppose the next APK has Android version code 22. A developer fixes a Schedule bug and pushes a commit. CI builds a preview. After testing, the developer promotes web bundle 42 for build 22. A student opens the app and sees their cached schedule immediately while the fix downloads. On the next cold start the fix is active. Settings shows Android 22, web 42 and config 7. There is no APK download dialog and no need to install intermediate web releases.

## What the release history shows

I compared consecutive Git tags from the `v1.2.1` baseline through `v2.1.1`. **10 of 11 updates** had no Android changes beyond version fields. Capacitor configuration and dependency versions stayed the same. This is a technical upper bound on potential web releases. The risk of a change also matters.

| Releases | Examples | How I would ship them |
| --- | --- | --- |
| 1.2.5, 1.2.7, 2.1.1 | Floating button, search fixes, Schedule cache handling | Signed web bundle after focused tests |
| 1.2.2–1.2.4 | GPA calculations, fee handling, questionnaire submission | Web-compatible, with fixture tests and a limited rollout for changes affecting academic data or submissions |
| 1.2.8, 1.3.0, 2.1.0 | Password reset, credential changes, offline sign-in | Web-compatible, but keep these in reviewed APK releases during the pilot |
| 2.0.0 | Navigation redesign, Schedule tab and contact card | Deliver the UI in a bundle, then enable it gradually with a flag |
| 1.2.6 | Native downloader began reporting byte counts | APK for the new Java plugin behavior |

The six local APKs from 1.2.7 through 2.1.1 confirm this pattern. Every archive entry outside `assets/public/` was byte-identical across consecutive APKs except the manifest. Decoding the manifests with Android's `aapt` showed only version code and name changes. Each tag's tracked `public/` files matched its APK.

| Direct download | Full APK | ZIP of web files |
| --- | ---: | ---: |
| 2.1.1 | 4,511,485 bytes | 130,556 bytes |
| All six, assuming a user took each update | 25.69 MiB | 0.63 MiB |

That is **97.1% less data for 2.1.1**, or about 4.08 GiB saved per 1,000 downloads. I compressed each tag's `public/` contents with ZIP Deflate level 9 and `index.html` at the root. These are estimates for direct APK replacements. They exclude delivery metadata, retries, future bundled libraries and any Play Store optimizations. Full web ZIPs are small enough to skip delta updates initially.

**Compatibility check.** In a local Node test, the Schedule service from the 2.1.0 APK cached a synthetic event. The 2.1.1 service reused its ETag, handled a mocked native 304 and preserved the event. The older service could still read it offline. This tested the cache across versions. Plugin installation, delivery and recovery on an Android device remain untested.

## Three ways to ship a change

1. **Remote configuration** selects behavior already on the device. [Meta describes this rollout pattern](https://engineering.fb.com/2024/06/11/core-infra/mobileconfig-meta-mixed-reality-mr/) but that does not establish how any particular WhatsApp change shipped. A small JSON file can also supply plain text or select predefined card layouts. Building a general server-driven UI renderer would add a layout schema and backward-compatibility work for little gain here.
2. **Over-the-air web updates** replace HTML, CSS, JavaScript and local assets together. They can use any native method already present on the target build. A background download takes effect on the next clean start. The Android version stays unchanged.
3. **Android releases** deliver new native plugins or methods, permissions, Capacitor upgrades, native configuration, icons, splash screens and signing changes. Ship a complete working web copy inside every APK.

The app uses [Capacitor 8 with a local web directory](../capacitor.config.json). [The Android API path](../public/js/api.js) talks to UMS through Capacitor HTTP and local JavaScript. The browser and packaged desktop apps use Express. Deploy changes to `server.js`, `src/` or the Schedule API separately and keep older clients working. Adding a route only to local Express would not reach Android devices.

## Recommended tools

| Choice | Fit for this repository |
| --- | --- |
| **Static HTTPS hosting + [Capawesome Live Update](https://capawesome.io/docs/sdks/capacitor/live-update/) 8.x** | My first choice for a low-cost pilot. Pin a tested 8.x release for Capacitor 8.4.0. Its [minimum Android SDK of 24](https://github.com/capawesome-team/capacitor-plugins/blob/main/packages/live-update/BREAKING.md) matches the app. It supports self-hosted ZIPs, signature verification, staged activation and startup recovery. We own release selection, rollout percentages, monitoring and hosting. |
| **[Capawesome Cloud](https://capawesome.io/pricing/)** | Use the same plugin with managed channels and rollouts if operating the release service takes too much time. Standard lists $19/month including 10,000 monthly active users at the time of this study. |
| **[Capgo](https://capgo.app/docs/plugins/updater/self-hosted/manual-update/)** | Also supports self-hosting and [startup recovery](https://capgo.app/docs/plugins/updater/notify-app-ready/). A reasonable alternative if its managed workflow is preferred. Capawesome's explicit signed-ZIP and native version APIs fit this small static app. |
| **[Firebase Remote Config](https://firebase.google.com/docs/remote-config/use-cases/percentage-rollouts)** | Useful if a dashboard, targeting or experiments become important. There is no existing Firebase SDK dependency. A static file suffices for a few switches. Flags alone cannot deliver new code. |

Avoid pointing Capacitor at a live website. Its [v8 configuration guide](https://capacitorjs.com/docs/v8/config) reserves `server.url` for development. Local assets preserve offline startup, the current storage origin and a recovery copy if the host goes down.

## How the pilot would work

### 1. Prepare one Android release

- **Protect release signing first.** The repository tracks the release keystore and Gradle contains its passwords. Assess who had access, treat shared copies as potentially compromised, move signing material out of source control and plan remediation that preserves updates for existing installs. Deleting the current file cannot revoke copies. Changing the signing key blindly can break upgrades. See [Android app signing](https://developer.android.com/studio/publish/app-signing).
- **Limit what downloaded code can access.** [UmsService](../public/js/services/UmsService.js) persists passwords in JavaScript-readable storage. Reduce password retention and move reusable credentials behind narrowly scoped native operations before broad rollout. [OWASP explains the storage risk](https://cheatsheetseries.owasp.org/cheatsheets/HTML5_Security_Cheat_Sheet.html). Bundle a pinned Chart.js locally and remove blocking remote font dependencies from [the startup page](../public/index.html). A signed ZIP cannot vouch for a script fetched later.
- Add the plugin to the Android build and test its injected `window.Capacitor.Plugins.LiveUpdate` interface behind a small adapter. This project loads browser ES modules directly. A bare npm import in `public/js/main.js` would need a build step. Leave browser and desktop startup independent of the plugin.
- Separate the installed Android version, active bundle ID and config revision in Settings. [UpdaterService](../public/js/services/UpdaterService.js) currently compares GitHub's latest tag to a [JavaScript constant](../public/js/services/AppState.js). Read the installed version from native code instead. Keep GitHub's latest release reserved for APKs so legacy clients can still find the bootstrap release.
- Reduce repeat prompts immediately in this release. The existing updater clears dismissal state on launch and checks again on every foreground event. Remember dismissal per optional APK version, throttle automatic checks and retain the manual Settings button.

### 2. Prove a remote switch

Serve a signed settings file from a dedicated HTTPS host we control. This example shows the data inside the signed envelope for [the Schedule card](../public/js/components/ScheduleRenderer.js).

```json
{
  "schema": 1,
  "revision": 7,
  "scheduleContactCard": true
}
```

Start from bundled defaults or a valid cached revision. Fetch asynchronously on launch and occasionally on resume, for example at most every 30 minutes. Verify the signature and expiry, then validate types and supported keys. Apply changes at the next safe render, following [Firebase's guidance on separating fetch and activation](https://firebase.google.com/docs/remote-config/loading). Keep the contact destination in the reviewed app. Exclude arbitrary URLs, scripts, HTML, authentication decisions and personal data. A disconnected phone keeps working and will see a switch only after a successful refresh.

### 3. Prove a signed web update

1. **Publish deliberately.** Test a reviewed commit and package the web assets only. Reject a web-only release if it depends on unshipped native changes. Sign the ZIP with a dedicated protected key, separate from Android signing. Upload the immutable ZIP first, then publish signed release metadata. Include the channel, target Android version code, increasing release sequence, expiry, bundle ID, digest and signature. Keep production promotion separate from ordinary pushes.
2. **Check in the background.** Start locally. Verify the release metadata against a trusted key, enforce the intended channel and build, and skip expired, older, already installed, pending or previously failed releases. Restrict downloads to the approved HTTPS host. Use the plugin's `downloadBundle()` with checksum and signature and a public key packaged in the APK. Reject missing or invalid signatures. Follow [Android's integrity guidance](https://developer.android.com/privacy-and-security/risks/dynamic-code-loading).
3. **Activate safely.** Call `setNextBundle()` only after verification. Let the next cold start activate it. Never reload during sign-in, password reset or questionnaire submission. Keep local data formats backward compatible with the bundled copy.
4. **Recover offline.** Set `readyTimeout` to 10 seconds for testing (disabled by default) and enable `autoBlockRolledBackBundles`. In [main.js](../public/js/main.js), call `ready()` once the local UI and controllers work, before checking for another bundle. Do not wait for UMS or network success. A missed deadline should restore the APK's built-in copy. Have the self-hosted updater consult `getBlockedBundles()` before scheduling any download to prevent a loop. Check these [plugin settings](https://capawesome.io/docs/sdks/capacitor/live-update/#configuration) against the pinned 8.x version.
5. **Handle bugs after startup.** A working screen can still calculate a wrong grade. Pause rollout, turn off the affected feature if gated, or republish known-good content under a higher signed release sequence. Test both this path and automatic recovery.

### 4. Decide whether to expand

Start with testers, then 5%, 25% and 100% using a stable random installation bucket. Keep student IDs, grades and credentials out of targeting and logs. Track aggregate update success, startup rollbacks, failed sign-ins and Schedule errors against the previous build. Pause on any unexplained regression. Require device tests for offline cold starts, invalid signatures, interrupted downloads, incompatible builds, a broken startup, a native upgrade with a pending bundle and an uninterrupted questionnaire.

## Distribution boundary

The repository shows direct GitHub APK delivery. For that channel, reserve the user-confirmed [APK installer](../android/app/src/main/java/com/ums/studentportal/AppUpdaterPlugin.java) for native updates. For a Google Play build, exclude the installer, its registration, download prompts and [`REQUEST_INSTALL_PACKAGES`](../android/app/src/main/AndroidManifest.xml) at build time. Use [Play In-App Updates](https://developer.android.com/guide/playcore/in-app-updates) for native releases.

[Google Play's device policy](https://support.google.com/googleplay/android-developer/answer/16559646) recognizes interpreted WebView JavaScript with indirect Android API access. It prohibits external native self-updates and requires remotely loaded code to comply with all Play policies. The [package installation permission policy](https://support.google.com/googleplay/android-developer/answer/16558241?hl=en) also restricts self-updates. Review the actual bridge and downloaded behavior before Play distribution. Keep major changes to app purpose, permissions or data use in reviewed store releases.
