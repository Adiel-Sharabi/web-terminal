# Building AiTerminal (Android + Windows)

AiTerminal lives in `web-terminal/ai-terminal/` and builds from here — no
separate repo/worktree. Keep the Windows and Android builds **version-matched**
and deploy **both** after any change.

## Android: one way, on every PC (#698)
`scripts/companion.js` is the only supported way to build and install the Android app. It needs only Node and Git for Windows.
```bash
node scripts/companion.js doctor          # what is missing here; starts adb and connects to the configured tcp devices
node scripts/companion.js setup           # Windows only; per user, no admin: Flutter, JDK 17, Android SDK
node scripts/companion.js build           # build-apk.sh, then checks version and signature
node scripts/companion.js deploy --dry-run   # what would happen on each device
node scripts/companion.js deploy             # adb install -r, never uninstall, never a downgrade
```
- **Tools folder:** `--tools DIR` (or `WT_COMPANION_TOOLS`), default `~/.wt-companion-tools`; use another drive when C: is short. The choice is remembered in `companion.json`. `setup` writes only the tools folder and that file; it never deletes or writes into an install outside the tools folder (a `paths` entry that does not meet the pins is reported and `setup` stops). The tools folder must not contain spaces or cmd.exe syntax characters (`& ^ % | < > ( ) ! " ; , =`). `build` enforces the same pin check that `doctor` shows. An unknown flag, a flag without its value or a flag of another command is refused (`deploy --dryrun` does nothing). The script sets its own child environment: it never changes PATH or JAVA_HOME. Versions are pinned in `PINS` at the top of the script, nowhere else.
- **Downloads** come only from Google (Flutter, Android SDK) and Adoptium (JDK), each checked against the checksum the source publishes. `setup` accepts the Android SDK licences for the pinned packages.
- **Local files (git-ignored, never committed):** `~/.config/web-terminal/google-services.json` is the FCM config's one home; `build` copies it to `android/app/` and refuses to overwrite a different file there. `lib/spike_config.dart` is made from `lib/spike_config.example.dart` when absent. `~/.config/web-terminal/companion.json` holds `toolsDir`, optional `paths` (reuse an existing Flutter/JDK/SDK/Gradle/pub cache) and `devices` (`{"name": "<adb serial or host:port>"}`; device addresses are private, so they live here only).
- **Signing:** release builds use `~/.android/debug.keystore`, which must be the same file on every build PC. `build` and `deploy` check the APK's signing certificate against the expected SHA-256 fingerprint in `PINS.signerSha256` and refuse a mismatch, because such an APK cannot update the installed app.
- **Devices:** a device must trust the PC (the "Allow USB debugging" prompt); `unauthorized` is reported and skipped. `--device` only picks among the configured `devices` (by name or address). `deploy` reads versionName/versionCode back with `dumpsys`. It never uninstalls, clears data or drives a screen.

## The version label (#278)
Both release scripts (`build-apk.sh` through `companion.js build`) source `scripts/release-preflight.sh`. It reads the version from
`pubspec.yaml` (there is no version argument - bump `pubspec.yaml` to ship a new
build), **refuses a checkout that does not contain `origin/master`**, and warns on
uncommitted changes. `1.66.12+152` was built from a stale 1.66.9 tree with
`--build-name=1.66.12`, so its label lied and #237's fix never reached a device.
Pass `--allow-stale` only for a deliberate test build of an old branch.

## Android (FCM / Firebase)
Built from this directory (Firebase is Android-only) by `node scripts/companion.js build`, which runs `scripts/build-apk.sh` with the pinned toolchain; see the section above. Output: `build/app/outputs/flutter-apk/app-release.apk`.

## Windows (Firebase stripped)
`firebase_core`'s Windows plugin tries to download+extract the Firebase C++ SDK
and fails (`Unable to generate build files` / `firebase_cpp_sdk_windows_*.zip`),
and `firebase_messaging` has no Windows support. Push is guarded off on desktop
anyway (`pushSupported` in `lib/main.dart`), so Firebase is dead weight there.

`scripts/build-windows.sh` copies the tree to a scratch dir, strips the (fully
isolated) Firebase bits, and builds — the canonical tree is never modified:
```bash
export PATH="/c/src/flutter/bin:$PATH"
bash scripts/build-windows.sh
# -> <scratch>/ai-terminal-winbuild/build/windows/x64/runner/Release/
```
The scratch location is **not hard-coded here**: the script asks
`scripts/scratch-dirs.js`, the one place that decides where every generated tree
lives (`node scripts/scratch-dirs.js winbuild` prints it — today
`C:\dev\.wt-scratch\ai-terminal-winbuild`). See ARCHITECTURE.md →
"Generated trees outside the repo" for the full list and why they sit outside the
checkout. Delete any of them freely; the next build recreates it.
The strip is line-based (two imports + two call-lines in `main.dart`, two
`pubspec.yaml` deps); it leaves a harmless empty `if (pushSupported) {}`.

### Prerequisites
- Windows Developer Mode ON (Flutter plugin symlinks need it):
  `reg add "HKLM\SOFTWARE\Microsoft\Windows\CurrentVersion\AppModelUnlock" /v AllowDevelopmentWithoutDevLicense /t REG_DWORD /d 1 /f` (elevated).
- Visual Studio 2022 with "Desktop development with C++".

### Install (per-user, no admin)
Copy the whole `Release/` folder (exe + sibling DLLs + `data/`) to
`%LOCALAPPDATA%\Programs\AiTerminal\`, then relaunch `ai_terminal.exe`. The Dart
AOT lives in `data/app.so` — check its timestamp to confirm a fresh build.
