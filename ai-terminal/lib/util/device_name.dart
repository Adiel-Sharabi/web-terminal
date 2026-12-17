/// The name a device registers under for push (`POST /api/push/devices`).
///
/// SSOT for the label: the server's device list shows it, so two phones must
/// not both read "S25". Built from what Android reports, never hardcoded.
library;

/// `Samsung SM-X306B` from manufacturer + model. The manufacturer is dropped
/// when the model already starts with it (Pixel reports model `Pixel 8` and
/// manufacturer `Google`; some OEMs repeat the brand in the model). Falls back
/// to [fallback] when neither is known.
String pushDeviceName(String? manufacturer, String? model,
    {String fallback = 'Android'}) {
  final make = (manufacturer ?? '').trim();
  final mod = (model ?? '').trim();
  if (mod.isEmpty && make.isEmpty) return fallback;
  if (mod.isEmpty) return _title(make);
  if (make.isEmpty || mod.toLowerCase().startsWith(make.toLowerCase())) {
    return mod;
  }
  return '${_title(make)} $mod';
}

String _title(String s) => s.isEmpty ? s : s[0].toUpperCase() + s.substring(1);
