# Building UMS Dashboard and Android App

This document describes how to build standalone executables for Linux and Windows, as well as the mobile Android application.

## Prerequisites

1. Install **Node.js** (v18 is recommended as specified in `package.json`).
2. Install project dependencies:
   ```bash
   npm install
   ```

## Step 1: Package Executables using `pkg`

The application uses `pkg` to package the Node.js application into single executables. The build targets and asset configuration are defined in `package.json` under the `"pkg"` property.

Run the following command to compile the Linux and Windows binaries:
```bash
npx pkg . --out-path dist
```
This command generates:
- `dist/ums-linux` (Linux executable)
- `dist/ums-win.exe` (Windows executable)

## Step 2: Bundle with Platform Dependencies

Because the app depends on native SQLite bindings (`better-sqlite3`) and external launcher utilities (`xdg-open`), these native assets must be distributed alongside the executables. Start with clean release directories. Never distribute `auth.db`, its journals, or existing archives containing them. The desktop server creates its own cache database. The first launch drops the legacy `users` table, which contained plaintext passwords. Schedule and Settings can open during an outage; academic data requires online verification. Previous backups and archives require separate cleanup.

### For Linux:
1. Keep/copy the existing files in `build/linux/`:
   - `better_sqlite3.node` (Native SQLite addon)
   - `test_extension.node` (Helper native extension)
   - `xdg-open` (URL launcher tool)
2. Replace the old `build/linux/ums-linux` with the new one generated in `dist/ums-linux`:
   ```bash
   cp dist/ums-linux build/linux/ums-linux
   ```

### For Windows:
1. Keep/copy the existing files in `build/win/`:
   - `better_sqlite3.node` (Native SQLite addon)
2. Replace the old `build/win/ums-win.exe` with the new one generated in `dist/ums-win.exe`:
   ```bash
   cp dist/ums-win.exe build/win/ums-win.exe
   ```

## Step 3: Create Zipped Releases

Zip the contents of the final build directories directly (do not include the outer directory name in the archive paths) using the naming convention `<os>-<version>.zip`.

For example, if the current version in `package.json` is `1.2.0`:

### Linux Release:
Set your terminal working directory to `build/linux` and run:
```bash
zip ../linux-1.2.0.zip ums-linux better_sqlite3.node test_extension.node xdg-open
```
This produces `build/linux-1.2.0.zip`.

### Windows Release:
Set your terminal working directory to `build/win` and run:
```bash
zip ../win-1.2.0.zip ums-win.exe better_sqlite3.node
```
This produces `build/win-1.2.0.zip`.

## Step 4: Cleanup
You can safely remove the temporary `dist/` directory after files are copied:
```bash
rm -rf dist
```

---

## Building the Android Mobile App

The mobile application is built using Capacitor.

### Prerequisites

1. Set up the Android SDK (Android Studio is recommended).
2. Set the `ANDROID_HOME` or `ANDROID_SDK_ROOT` environment variables if they are not already set.
3. Use JDK 21. `./gradlew assembleDebug` uses the `.debug` app ID, the pilot at `https://ums-updates.iaboelsoud.com`, and `android/app/pilot-public.der`. The pilot is for testing without student credentials. Run `./gradlew installDebug` with a test emulator connected. See the [separate Go repository](https://github.com/ibrahim317/ums-updates) for publishing instructions.
4. For a release, set `SGP_UPDATE_ORIGIN=https://ums-updates.iaboelsoud.com`, `SGP_UPDATE_PUBLIC_KEY` to the absolute path of `android/app/production-public.der`, and `SGP_UPDATE_CHANNEL=production`. Gradle checks the origin and public key. The APK fixes these values until the next Android release. See the [rollout notes](docs/android-updates.md) before distribution.
5. Supply `SGP_ANDROID_KEYSTORE` (absolute path), `SGP_ANDROID_KEY_ALIAS`, `SGP_ANDROID_STORE_PASSWORD` and `SGP_ANDROID_KEY_PASSWORD` through the build environment's secret store. Use the approved Android signing identity for existing installations. Keep its backup and the separate web signing key outside the repository. Removing previously tracked signing files does not remove copies from Git history.

### Build Steps

1. Sync the web assets (from the `public` directory) with Capacitor:
   ```bash
   npx cap sync android
   ```
2. Build the Android application in release mode using the Gradle wrapper:
   ```bash
   cd android
   ./gradlew assembleRelease
   ```
3. The generated release APK will be located at `android/app/build/outputs/apk/release/app-release.apk`.
4. Copy the compiled APK to the root directory, naming it based on the version in `package.json` (e.g. `SGP-v1.2.1.apk`):
   ```bash
   cp android/app/build/outputs/apk/release/app-release.apk ../SGP-v<version>.apk
   ```
