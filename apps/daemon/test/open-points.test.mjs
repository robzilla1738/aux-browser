import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createDrive} from '../src/sync/drive.ts';

test('a missing or empty drive requires a fresh head before reusing an ETag', async () => {
  const requests = [];
  const drive = createDrive({
    identity: () => ({userId: 'fixture', generation: 1}),
    async request(account, method, path, options) {
      requests.push({account, method, path, options});
      if (requests.length === 1) return new Response(null, {status: 404});
      return Response.json({formatVersion: 2, files: []}, {headers: {ETag: '"empty"'}});
    },
  });
  assert.equal(await drive.head(3), null);
  const head = await drive.head(3, '"previous"');
  assert.deepEqual(head, {etag: '"empty"', files: []});
  assert.deepEqual(await drive.head(3, head.etag), head);
  assert.equal(requests.length, 3);
  for (const request of requests) {
    assert.deepEqual(request, {account: 3, method: 'GET', path: '/drive/head?format=4', options: {}});
  }
});
