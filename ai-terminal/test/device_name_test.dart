import 'package:flutter_test/flutter_test.dart';
import 'package:ai_terminal/util/device_name.dart';

void main() {
  test('manufacturer and model are joined', () {
    expect(pushDeviceName('samsung', 'SM-X306B'), 'Samsung SM-X306B');
  });
  test('two different devices never share a name', () {
    expect(pushDeviceName('samsung', 'SM-S938B'),
        isNot(pushDeviceName('samsung', 'SM-X306B')));
  });
  test('a model that already starts with the brand is not doubled', () {
    expect(pushDeviceName('OnePlus', 'OnePlus 3'), 'OnePlus 3');
  });
  test('unknown values fall back, not to a phone model', () {
    expect(pushDeviceName(null, null), 'Android');
    expect(pushDeviceName('', '  '), 'Android');
    expect(pushDeviceName('Google', null), 'Google');
  });
}
