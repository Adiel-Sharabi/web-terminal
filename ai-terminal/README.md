# AiTerminal — the Web Terminal companion app

A native [Flutter](https://flutter.dev) client for [Web Terminal](../README.md), built for **Android, Windows and macOS**. It talks to the same REST/WebSocket API the browser app uses, so it is a second *client*, never a second server — anything the server derives (status, usage metrics, transcripts, recaps, the agent catalogue) reaches the app from the same endpoints, and adding an agent or a field needs no app release.

The browser app needs nothing installed and remains the primary client. Install this one for what a browser tab structurally cannot do.

## What it adds over the browser

- **Chat lens** — the reason the app exists. It renders the agent's transcript as a conversation instead of a screen scrape: prose separated from tool calls, rich cards for shell commands / file edits / web searches, a live drill-in to running subagents, the agent's task list pinned above the thread, and a banner naming what a blocked session is waiting for. Runs of purely mechanical tool turns fold into one marker so prompts and replies stay readable. Both server-side transcript parsers emit one typed turn shape, so Claude and Codex render identically with no per-agent code here.
- **Push while the app is closed** — a browser can only notify while a tab is alive. The app registers an FCM device token with the server and receives **data-only, content-free** wake-ups; the message text is fetched from your server over your own private network afterwards. Google sees a device token and a timestamp, never the conversation. Android only — push is guarded off on the Windows build (`pushSupported` in `lib/main.dart`).
- **Terminal lens** — the live PTY, on every platform, drivable (not read-only) including on a phone.
- **Read-aloud** through Android's own offline `TextToSpeech`, via a hand-rolled `wt/speech` MethodChannel in `MainActivity.kt`. Deliberately not the `flutter_tts` package: its Windows build needs `nuget.exe`, and this project still ships a Windows desktop build.
- **Answering what waits on you** - on Mission Control's Now (below): a question Claude asked is answered with the same panel the session screen uses, a reported wait or an ask takes a reply. Before any key is written the app re-checks that the same wait is still there, and writes nothing if it is not, cannot be checked, or has changed. Hebrew text is laid out right-to-left.
- **Mission Control** (#507, part of #501) - a second home beside the session list, in the same build: the slim "Mission Control" row under the session list's bar opens it, its swap button returns, and each home keeps its state across the switch. Settings > "Home on launch" picks which one the app opens on (default: Mission Control, on every platform, since #513; a device that chose the session list keeps it). Desktop has a side nav (Now, Missions, Board, Sessions, Machines), a phone a bottom bar (Now, Missions, Board, Machines); there is no Lines/Projects tab (dropped 2026-11, #561). **Now** is the **one home** (#589) when the authority serves `GET /api/mc/home`: your projects (each folds), under each the missions that run there (state, machines, what it does, the verdict, a Needs you (n) badge; a mission opens to its work items, its live sessions with Open and Message, its closed sessions folded, and the arrow opens its page), every card that waits on you placed once on the item or mission it is about and answered in place, a "Waiting on you (N) ‹ ›" bar that walks them in order and scrolls to each, a search bar that filters missions, sessions, items and questions (a match keeps its project and mission), and the work nobody runs folded per project. Its cards answer in place or through the answer sheet; Later hides one for 1-24 h and To my to-do parks it, and My to-do sits on the same page. It is computed on one server per cluster: the app asks its servers in order and follows a peer's answer to that server; a server without Mission Control, or without this view, says so instead of a list (the two older screens behind Now are gone, #829). A line named on Now opens its page over Now (#523; Back returns to Now); a project's page has a header with its tracker and the same counts Now shows, area tabs (the needs-you count in orange), filters (everything active, needs you, waits on others, done this week) and its subjects from `GET /api/mc/subjects`, grouped under their run (started, machine, the orchestrator's state, its children): each row has ref, title, type / area / opener, severity, the 8-step stage track, the current step and what it waits on, machine chips and age. A row opens the **Subject** screen (#509, `GET /api/mc/subjects/:key`): the progress track with the time and evidence of each step, the subject's open question (the same card as Now), the work item from the tracker (type, state, severity, opener, area, PRs, a link), the sessions on it as the server's tree (machine, state, last report, Open), and Pause this subject: after a confirm, one fixed line to every live session through the gated prompt on its own server, each answer (told, or refused and why) shown. Machines is the board's machines and leases view. **Since you looked** (#709): opened after 30 minutes or more away, Now starts with one dismissible strip - "Since you looked, 3h ago: 2 new questions · 1 newly stuck · 4 cleared · 2 finished · 1 merged" - worked out on the device from the last Now it saw (kept in the app's preferences) against the latest live read; a strip left unread stays for the next open.
- **Your sign-in renews itself** (#781) - an app token lives 90 days, and the app used to stay locked out of a server it was signed in to by hand until the password was typed again. Every pass over the servers (at the start and on a pull) asks each one how long its token has left (`GET /api/cluster/token`) and exchanges it for a fresh one under 30 days (`POST /api/cluster/token/renew`; the old one keeps working for a week, so an answer that was lost is simply asked again), directly at the server that minted it. A server that already answers 401 gets a new token through another server that can vouch for it, for typed-in entries too (only the token changes; name, URL and origin stay). Under 14 days left, Settings > Servers shows the days under the server and the session list shows a banner. A server older than #415 is left alone. The rules live in `lib/services/token_renewal.dart`, pinned to the server's numbers by `test/token_renewal_constants_test.dart`.
- **Windows share one settings file safely** (#845) - on Windows a detached session window is a second process on the same `shared_preferences.json`. The prefs plugin rewrote the whole file from the copy each process read at start, so a detached window could put a replaced server token back. The app now runs `SharedPreferences` on its own store (`lib/services/shared_prefs_store.dart` over `shared_json_file.dart`): every save takes a lock file, reads the file as it is now, changes only its own key and replaces the file by rename. Every window re-reads the server list every 30 s and when it comes to the front, so a renewed or healed token reaches an open detached window.
- **A crash cannot lock you out** (#486) - on Windows every setting lives in one `shared_preferences.json`, which the prefs plugin rewrote in place (until #845), so a crash or power loss mid-write could leave it zero-filled; that used to stop the app before its window appeared. Each launch now keeps `shared_preferences.json.lastgood` beside it (written via a temp file and rename). If the file is unreadable at startup, the app moves it aside as `.corrupt-<time>`, restores the last-good copy (or starts with defaults when there is none) and says which in a dialog. Any other failure before the first frame shows an error screen instead of an invisible process (`lib/services/prefs_file_guard.dart`).
- **Dictation without the keyboard** (#291) — a mic in the compose bar dictates straight into the message box with the soft keyboard closed, keeping the ~40% of the screen a keyboard takes for the conversation. It keeps listening through pauses until you tap it again, switches English ⇄ Hebrew from its status line, and tapping the box opens the keyboard as usual. It is the phone's own speech service (Android `SpeechRecognizer`, the one the keyboard's mic uses) through a hand-rolled `wt/dictation` channel pair (`Dictation.kt`), for the same Windows-build reason as read-aloud. Android only.
  - **Through a Bluetooth headset** (#683) — with earbuds or a headset connected (Android 13+), the app records from the headset's microphone itself (`HeadsetMic.kt`) and feeds that audio to the same recognizer (`RecognizerIntent.EXTRA_AUDIO_SOURCE`). Android only keeps a headset's call link up for an app that is itself recording, so asking on the speech service's behalf is not enough. The status line names the microphone Android reports the recording uses ("Listening · English · AirPods"). Music in the headset drops to call quality while the mic is open. With several headsets, the one media plays to is used. With no headset, if its link is not up within 3 s, or if the recording or the speech service fails on it, the phone's own mic is used, and the line says so.
  - **No restart at a pause** (#697) — on Android 13+ the app also records the phone's or tablet's own microphone and feeds it as one long listening session. Left to record for itself, the speech service stops at every pause and loses the start of the next word while it restarts. A speech service that does not take an app's audio gets its own recording back.
  - **On the New session sheet** (#684) — the "What should it do?" description has the same mic, status line and language switch (`dictation_controls.dart`, one copy for both fields); Create and closing the sheet end dictation first, so the words on screen are what starts the session.

## Layout

| Path | Contents |
|---|---|
| `PRODUCT.md`, `DESIGN.md` | Who the app is for and its jobs; the design SSOT (tokens, status vocabulary, card lifecycle, density) that UI changes cite (#704) |
| `lib/api/` | REST + WebSocket client and the typed models the server publishes |
| `lib/screens/` | Dashboard, session, settings; `home_shell.dart` runs both homes, `mission_control/` is Mission Control |
| `lib/widgets/` | Chat lens, compose bar, session cards, meta bar, overlays |
| `lib/services/` | Server store, favourites, notifications, speech |
| `test/` | Dart tests — run with `flutter test` (separate from the repo's Playwright suite) |
| `tool/` | Probe harnesses driven by real OS input events (see below) |
| `third_party/xterm/` | Vendored, patched xterm — read the warning below before touching |

## Building

Full instructions, prerequisites, and install steps: **[WINDOWS-BUILD.md](WINDOWS-BUILD.md)**.

Two **gitignored** local files must exist in your working tree before a build — recreate them after a fresh clone:

- `lib/spike_config.dart` — seed server list, imported by `server_store.dart`. **Copy the committed template:** `cp lib/spike_config.example.dart lib/spike_config.dart`. Empty values are supported — the app just starts with no servers and you add them in the UI. The real file is gitignored because it holds bearer tokens
- `android/app/google-services.json` — FCM config, **Android build only**

```bash
# Android
# The version comes from pubspec.yaml ONLY - bump it there. Both scripts refuse a
# checkout behind origin/master (#278); --allow-stale is for deliberate test builds.
bash scripts/build-apk.sh

# Windows — builds from a scratch copy with the Firebase bits stripped
# (firebase_core has no working Windows build); the canonical tree is untouched
bash scripts/build-windows.sh

# macOS — needs full Xcode (license accepted, first launch run); no CocoaPods:
# every macOS plugin resolves through Swift Package Manager
flutter config --enable-swift-package-manager
flutter build macos --release
ditto build/macos/Build/Products/Release/AiTerminal.app /Applications/AiTerminal.app
```

Windows additionally needs **Developer Mode ON** (Flutter's plugin symlinks require it) and Visual Studio 2022 with "Desktop development with C++".

The macOS build is ad-hoc signed (runs on the machine that built it) and, like Windows, has push guarded off — Firebase is linked but never initialised.

**Keep the Android and Windows builds version-matched** and deploy both after any change. The version lives in [`pubspec.yaml`](pubspec.yaml).

## The vendored xterm patch — do not undo it

`third_party/xterm/` is stock `xterm` 4.0.0 **plus one fix**, wired in through `dependency_overrides`. Upstream's `Buffer.scrollUp` / `scrollDown` / `deleteLines` shifted a line by copying the *reference*, leaving the same line in two slots; the next iteration then detached the line the previous one had just moved. Detached lines still paint, so the visible symptom was subtle — text you could see but not select — while a later move on such a line threw out of `Terminal.write` in **release** builds (the debug `assert` is compiled out) and blanked the terminal.

Every changed hunk is marked `WEB-TERMINAL PATCH (#81)`. **Grep for that marker before re-vendoring or "upgrading"**: 4.0.0 is the latest release, so a bare re-vendor silently restores the bug. Verification recipe — run upstream's own suite against pristine and patched copies and compare — is in [`third_party/xterm/README-PATCH.md`](third_party/xterm/README-PATCH.md).

## Testing

```bash
flutter test
```

Widget tests cannot prove input behaviour: synthetic key and pointer events never traverse the OS text-input path, so a widget test passes while the shipped app is broken. Anything touching keyboard submit or mouse selection must be verified with real injected OS events — see the probe harnesses in `tool/` and their PowerShell drivers under `../scripts/rig/`.

## Contributing

The same gates apply as for the server — see [CONTRIBUTING.md](../CONTRIBUTING.md).
