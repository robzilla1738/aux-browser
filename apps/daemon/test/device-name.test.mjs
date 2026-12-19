// The Mac's name for the phone and the device list: its Computer Name, else its host name.
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {computerName, deviceLabel, hostName} from '../src/auth/device-name.ts';

const plist = name => `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
  <key>NetworkServices</key><dict><key>ComputerName</key><string>Not this one</string></dict>
  <key>System</key><dict>
    <key>Network</key><dict><key>HostNames</key><dict><key>LocalHostName</key><string>Alexs-MacBook-Pro-8</string></dict></dict>
    <key>System</key><dict>
      <key>ComputerName</key><string>${name}</string>
      <key>ComputerNameEncoding</key><integer>0</integer>
    </dict>
  </dict>
</dict></plist>`;

test('the Computer Name is read from System › System, with its entities', () => {
  assert.equal(computerName(plist('Alex&apos;s MacBook Pro')), "Alex's MacBook Pro");
  assert.equal(computerName(plist('Alex’s Studio &amp; Lab')), 'Alex’s Studio & Lab');
  assert.equal(computerName(plist('  ')), null);
  assert.equal(computerName('<plist><dict></dict></plist>'), null);
});

test('without one, the host name loses its network suffix', () => {
  assert.equal(hostName('Alexs-MacBook-Pro-8.local'), 'Alexs-MacBook-Pro-8');
  assert.equal(hostName(''), 'Mac');
});

test('a shown name has no control, bidi, invisible or separator characters, and is cut at a whole character', () => {
  assert.equal(deviceLabel('Rob\u202e\u2066s\u2028 iPhone\u0000\u200b\u3164'), 'Robs iPhone');
  // A cut never splits a character: 63 letters and an emoji keep the letters alone.
  assert.equal(deviceLabel(`${'a'.repeat(63)}😀`), 'a'.repeat(63));
  assert.equal(deviceLabel('\u200b\u3164'), '');
  // A Computer Name the service would refuse (a joined emoji's ZWJ) is sent without what it refuses.
  assert.equal(computerName(plist('Rob’s 👨‍💻 Mac')), 'Rob’s 👨💻 Mac');
});
