import assert from 'node:assert/strict';
import {test} from 'node:test';
import {DaemonError} from '../platform/daemon.ts';
import {plainMessage} from './toasts.ts';

const FALLBACK = 'There was an error revealing the file in Finder.';

test("a refusal shows the daemon's own line; anything else, the page's fallback", () => {
  for (const line of ['Aux can’t open or show a file in its own folders yet.', 'This file runs code when opened, so Aux doesn’t open it from a chat: show it in Finder instead.', 'File not found'])
    assert.equal(plainMessage(new DaemonError(line, 400, 'BAD_REQUEST'), FALLBACK), line);
  for (const failure of [undefined, new Error(''), new TypeError('Failed to fetch'), new Error('TypeError: x is not a function\n    at open (meta.ts:12:3)'), new Error('INTERNAL_SERVER_ERROR'), new Error('spawn open ENOENT'), new Error('{"code":-32603}'), new Error('x'.repeat(400))])
    assert.equal(plainMessage(failure, FALLBACK), FALLBACK);
});
