# Vendored `flutter_local_notifications` 22.0.1 - local patch (#1026)

Stock **22.0.1** from the pub cache (`android/`, `lib/`, `ios/`, `macos/`, `pubspec.yaml`,
`LICENSE`; no example, no tests), plus the patch below. It is wired in by
`dependency_overrides` in `ai-terminal/pubspec.yaml`.

Every patched hunk is marked `WEB-TERMINAL PATCH (#1026)`. **Grep for that marker before
re-vendoring or upgrading**: a plain copy drops the unlock an answer button needs.
`test/notification_plugin_patch_test.dart` fails when a patched file loses it.

```
grep -rn "WEB-TERMINAL PATCH" lib/ android/
```

## Why

A notification button answers an agent's question without opening the app, so the press
must need the phone unlocked. The plugin has no way to ask for that (neither does 23.2.0,
checked 2026-12-29).

## What is patched

- `AndroidNotificationAction.authenticationRequired` (Dart field, channel mapper, Java model)
  → `Action.Builder.setAuthenticationRequired` on Android 12+. **Below Android 12 such an
  action is not added at all**, since nothing there can ask for the unlock; the app's
  `answer-page-` button goes with it.
- A press of such a button while the device is locked never reaches the app as that action: a
  watch or a notification listener can fire it without the unlock the shade asks for. The
  receiver asks again for 2 s (the shade's own unlock may still be settling), then hands it on
  as `locked:<actionId>`, so the app says nothing was sent.
- The receiver calls `goAsync()`, so an app that was not running is not frozen or killed
  halfway through a send. It ends when Dart calls `actionHandled(id, actionId)`, else after 9 s.
- A broadcast action's intent carries its own data URI (payload and action), so
  `FLAG_UPDATE_CURRENT` cannot rebind a press in flight to the next notification's payload.
- The plugin's `ACTION_ID` is package-visible (was private), for the receiver to read.
- `androidx.core` 1.9.0 (was 1.3.0), for `setAuthenticationRequired`.

The app's manifest must declare
`com.dexterous.flutterlocalnotifications.ActionBroadcastReceiver`; without it a press does
nothing.
