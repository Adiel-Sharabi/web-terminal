// The keys a session screen keeps its compose draft and its raw/compose mode under (SharedPreferences,
// per session id), and #650's "paste the first prompt": a start whose first prompt did not fit the launch
// command (`firstPrompt` of POST /api/mc/start, or a New session description over the command's limit that
// the server did not take to type itself, #659)
// opens with that prompt in the compose bar, in compose mode, for the person to send. Never auto-sent
// (clients gate submit on readiness and never send on ready).

import 'package:shared_preferences/shared_preferences.dart';

/// The compose draft of session [id].
String sessionDraftKey(String id) => 'wt_draft_$id';

/// Whether session [id] shows the terminal (raw) rather than the compose bar.
String sessionRawModeKey(String id) => 'wt_rawmode_$id';

/// #650 - puts [prompt] in session [id]'s compose bar for when its screen opens, and opens it in compose
/// mode so the prompt is in view. A draft already there is kept (the person's own words win).
Future<void> stageFirstPrompt(String id, String prompt) async {
  if (prompt.trim().isEmpty) return;
  final prefs = await SharedPreferences.getInstance();
  final had = prefs.getString(sessionDraftKey(id));
  if (had != null && had.isNotEmpty) return;
  await prefs.setString(sessionDraftKey(id), prompt);
  await prefs.setBool(sessionRawModeKey(id), false);
}
