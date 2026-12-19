import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {after, test} from 'node:test';
import {startTestDaemon} from './helpers.mjs';

const {sessionFeedback, uploadTarget, FEEDBACK_TEXT} = await import(new URL('../src/namespaces/session-feedback.ts', import.meta.url).href);
const ID = '0123abcd-0123-4567-89ab-0123456789ab';

function service({uploadUrl = `https://api.getaux.test/api/v1/attachments/${ID}/object-upload`, receipt = {}, account = {id: 0, incarnationId: 'i', userId: 'u', createdAt: 1}, chat = {id: 's', createdAt: 5}} = {}) {
  const calls = [], state = {account, chat, sent: undefined};
  const deps = {
    account: () => state.account, signedIn: () => true, chat: () => state.chat,
    contents: async () => ({messages: [{role: 'user'}], messageRows: [{id: '1'}], runs: [{turnId: 't'}], tabs: []}),
    async json(_accountId, method, route, body) {
      calls.push([method, route]);
      if (route === '/attachments/intents') return (state.intent = body, {id: ID});
      if (route.endsWith('/upload-url')) return {url: uploadUrl};
      throw Error(`unexpected ${route}`);
    },
    async request(_accountId, method, route, init) {
      calls.push([method, route, 'session']);
      // The commit waits on the service's read-back: its limit is sized to the report (transfer-fetch.ts commitTimeoutMs).
      if (route.endsWith('/commit')) {
        state.commitLimit = init.timeoutMs;
        const {name, contentType, size, sha256} = state.intent;
        return Response.json({id: ID, sha256, size, state: 'ready', purpose: 'feedback', name, contentType, contentUrl: `/attachments/${ID}/content`, ...receipt});
      }
      state.sent = init.body;
      return new Response(null, {status: 200});
    },
    async fetch(url, init) { calls.push(['PUT', url, init.redirect]); state.sent = init.body; return new Response(null, {status: 200}); },
    awaited: work => work(), version: '9.9.9', now: () => 0,
  };
  return {deps, calls, state};
}

test('feedback goes up as a private feedback attachment, with the chat\'s dump, and answers {ok: true}', async () => {
  const {deps, calls, state} = service();
  assert.deepEqual(await sessionFeedback(deps)(0, 's', 'It froze.'), {ok: true});
  assert.deepEqual(calls.map(call => call.slice(0, 2)), [['POST', '/attachments/intents'], ['POST', `/attachments/${ID}/upload-url`], ['PUT', `/attachments/${ID}/object-upload`], ['POST', `/attachments/${ID}/commit`]]);
  assert.equal(calls[2][2], 'session');
  assert.equal(state.commitLimit, 21_000, 'a second more than 20 s for its first MiB');
  const report = JSON.parse(state.sent.toString('utf8'));
  assert.deepEqual([report.format, report.auxComponentVersion, report.comment, report.sessionId, report.sessionDump.version, report.sessionDump.runs], ['aux.session-feedback.v1', '9.9.9', 'It froze.', 's', 2, [{turnId: 't'}]]);
  assert.deepEqual([state.intent.purpose, state.intent.contentType, state.intent.sha256], ['feedback', 'application/json', createHash('sha256').update(state.sent).digest('hex')]);
  assert.match(state.intent.name, /^session-feedback-[0-9a-f-]{36}\.json$/);
  // A Vercel Blob address gets the bytes without the session, redirects refused.
  const blob = service({uploadUrl: 'https://store-1.public.blob.vercel-storage.com/x?token=1'});
  await sessionFeedback(blob.deps)(0, 's');
  assert.deepEqual(blob.calls[2], ['PUT', 'https://store-1.public.blob.vercel-storage.com/x?token=1', 'error']);
});

test('feedback is refused: no cloud account, a private chat, another upload origin, over 8 MiB, a commit or receipt that does not match, a changed account', async () => {
  const signedOut = service();
  signedOut.deps.signedIn = () => false;
  await assert.rejects(sessionFeedback(signedOut.deps)(0, 's'), {message: FEEDBACK_TEXT.needsCloud});
  await assert.rejects(sessionFeedback(service({chat: {id: 's', createdAt: 5, ephemeral: true}}).deps)(0, 's'), {message: FEEDBACK_TEXT.privateChat});
  for (const url of ['http://api.getaux.test/x', 'https://evil.test/api/v1/attachments/x/object-upload', 'https://u:p@blob.vercel-storage.com/x', 'https://vercel.com/api/blob/other']) assert.throws(() => uploadTarget(url, ID), {message: FEEDBACK_TEXT.badOrigin});
  const big = service();
  big.deps.contents = async () => ({messages: ['x'.repeat(9 * 1024 * 1024)], messageRows: [], runs: [], tabs: []});
  await assert.rejects(sessionFeedback(big.deps)(0, 's'), {message: FEEDBACK_TEXT.tooLarge});
  await assert.rejects(sessionFeedback(service({receipt: {size: 1}}).deps)(0, 's'), {message: FEEDBACK_TEXT.commitFailed});
  await assert.rejects(sessionFeedback(service({receipt: {state: 'pending'}}).deps)(0, 's'), {message: FEEDBACK_TEXT.notConfirmed});
  const moved = service(), json = moved.deps.json;
  moved.deps.json = async (...args) => { const answer = await json(...args); moved.state.account = {...moved.state.account, userId: 'someone-else'}; return answer; };
  await assert.rejects(sessionFeedback(moved.deps)(0, 's'), {message: FEEDBACK_TEXT.accountChanged});
});

test('through the procedure: the local account is told feedback needs an Aux cloud account', async () => {
  const server = await startTestDaemon();
  after(() => server.close());
  const api = await server.running.api(), caller = api.core.createCallerFactory(api.router)({honoCtx: undefined, clientKind: undefined});
  const {id} = await caller.sessions.create({accountId: 0, title: 'Feedback'});
  await assert.rejects(caller.sessions.reportFeedback({accountId: 0, sessionId: id, comment: 'Hi'}), {message: FEEDBACK_TEXT.needsCloud});
});
