# Companion App — AiTerminal

The optional native client. Build instructions live in [`ai-terminal/WINDOWS-BUILD.md`](../ai-terminal/WINDOWS-BUILD.md);
the client's own overview is [`ai-terminal/README.md`](../ai-terminal/README.md).


The browser app is the primary client and needs nothing installed. **AiTerminal** ([`ai-terminal/`](../ai-terminal/)) is an optional native [Flutter](https://flutter.dev) client for **Android, Windows and macOS** that speaks the same REST/WebSocket API — so it is a second client, never a second server. Anything the server derives (status, metrics, transcripts, recaps) reaches both clients from the same endpoint; adding an agent or a field needs no app release.

**What it adds over the browser:**

| | Browser (`app.html`) | AiTerminal (Android + Windows + macOS) |
|---|:---:|:---:|
| Terminal lens | ✅ | ✅ |
| **Chat lens** — transcript as conversation, tool cards, subagent drill-in, task list, waiting banner | — | ✅ |
| Multi-server sidebar, favourites, session recap | ✅ | ✅ |
| Push when the app is **closed** | — | ✅ (FCM, Android) |
| Read-aloud | ✅ (browser speech) | ✅ (Android TTS) |
| Interactive-question overlay | ✅ | ✅ |
| Install required | no | yes |

- **Chat lens** — the reason the app exists. It renders the agent's transcript as a conversation rather than a screen scrape: prose separated from tool calls, rich cards for shells / file edits / web searches, a live drill-in to running subagents, the agent's task list pinned above the thread, and a banner naming what a blocked session is waiting for. Runs of purely mechanical tool turns fold into one marker so the prompts and replies stay readable. Because both transcript parsers emit one typed turn shape, Claude and Codex render identically with no per-agent code in the app.
- **Push that survives the app being closed** — the browser can only notify while a tab is alive. The app registers an FCM device token with the server (`push-devices.json`, gitignored) and receives **data-only, content-free** wake-ups; the message text is then fetched from your server over your private network. Google sees a device token and a timestamp, never the conversation. Android only — push is guarded off on the Windows and macOS builds.
- **Answer from the notification (#1026, Android 12+)** - a notification for one single-choice question with two to four options carries them as buttons (four show as two plus **More**). A press needs the phone unlocked, re-reads the question and types only if it is the same one; the server checks again (`expect` on `/answer`, so it needs server 1.220.0). Answered, changed or gone: nothing is typed and the notification says so. A press is never sent twice; when the outcome is unknown it says that. Several questions, multi-select, previews, free text and *Chat about this* open the app. The notification plugin is vendored and patched for the unlock: see [`README-PATCH.md`](../ai-terminal/third_party/flutter_local_notifications/README-PATCH.md) before upgrading it. A press while the phone is still locked sends nothing and says so.
- **Both lenses drive the session.** The compose bar is shared, and the Enter contract is chosen by **platform, not by lens**: hardware keyboard → Enter submits, Ctrl+Enter newlines; soft keyboard → Enter newlines, **Send** submits (Android's IME commits Enter as literal text, so binding submit to it is unreliable by construction).
- **The question card does what the terminal's selector does (#423).** Options, free text (a multi-select question too, combined with the ticks), and *Chat about this* in the header, which rejects the question so you can talk it over in the chat bar. On a several-question prompt the header names the open question and the tab chips show which are still unanswered (an empty circle) and which are done (a tick). Chat is greyed, with the reason in its tooltip, while an earlier question is unanswered.
- **Large and foldable screens (#1025)** — on a touch device whose window is at least 600 wide and 480 high, the session list sits beside the session. A button at the top of the session hides the list and brings it back; each unfold starts with it shown. Folding and unfolding keeps the same session, draft, scroll and lens. A session opened from Now or a notification shows beside the list, and Back returns to the tab it was opened from; one opened from a project page, the board or the machines covers it, so Back keeps the place.
- **Compare two options side by side (#1027)** — when a single-choice question has two or more previews and the card is at least 600 wide (window at least 480 high), two previews stand side by side, each with its own Choose button; Choose only selects and Send commits. With more than two options, chips pick which two. On a split screen whose session pane is narrower than that, a button in the card's header hides the session list. Narrow windows keep the list.
- **Two columns for Now (#1028)** — on the same windows (touch, at least 600 wide and 480 high), Now shows the waiting cards as short rows on the left and the selected card in full on the right: question, options, reply box, the session's last reply and the work items it names. After an answer the next card is offered, not forced. Words and picks are kept per card across a fold, a card switch and the answer sheet, and folding or unfolding never sends or approves anything. A permission or close-out card only opens its session. Narrow windows and the desktop keep the one-column Now.
- **Version parity is a rule, not a preference** — the Android and Windows builds ship together at the same version. Current app version is in [`ai-terminal/pubspec.yaml`](../ai-terminal/pubspec.yaml).

## Building it

Full instructions, including the two gitignored local files a fresh clone must recreate, are in **[`ai-terminal/WINDOWS-BUILD.md`](../ai-terminal/WINDOWS-BUILD.md)**. In short:

```bash
# Android (Firebase/FCM is Android-only)
# The version comes from pubspec.yaml ONLY - bump it there. Both scripts refuse a
# checkout behind origin/master (#278); --allow-stale is for deliberate test builds.
bash ai-terminal/scripts/build-apk.sh

# Windows — a helper script builds from a scratch copy with the
# Firebase bits stripped (firebase_core has no working Windows build),
# leaving the canonical tree untouched
bash ai-terminal/scripts/build-windows.sh

# macOS — needs full Xcode (license accepted, first launch run); no CocoaPods:
# every macOS plugin resolves through Swift Package Manager
flutter config --enable-swift-package-manager
(cd ai-terminal && flutter build macos --release)
ditto ai-terminal/build/macos/Build/Products/Release/AiTerminal.app /Applications/AiTerminal.app
```

Windows builds additionally need **Developer Mode ON** (Flutter's plugin symlinks require it) and Visual Studio 2022 with "Desktop development with C++". macOS builds need full Xcode; the app is sandboxed, with outgoing network and user-selected file access granted in `macos/Runner/*.entitlements`. The Dart tests run via `flutter test`, separately from the Playwright suite.

> **The companion vendors a patched `xterm`** under `ai-terminal/third_party/xterm` via `dependency_overrides` — stock 4.0.0 plus one fix for a buffer-aliasing bug that detached lines on scroll (which broke selection and could blank the terminal in release builds). Every hunk is marked `WEB-TERMINAL PATCH (#81)`; see [`ai-terminal/third_party/xterm/README-PATCH.md`](../ai-terminal/third_party/xterm/README-PATCH.md) before re-vendoring or upgrading — 4.0.0 is the latest release, so a bare re-vendor silently restores the bug.
