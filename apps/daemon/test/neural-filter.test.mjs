// Unit + integration tests for On-Device Neural Web Filter ("Semantic Adblock").
// Proves: natural-language & typo-resilient rule normalization, short-topic & descriptive hybrid
// lexical+semantic scoring, false-positive guards, cold-start lexical fallback, Space/global/host
// scoping, chunked batching, Ghost ephemeral cache bypass, and STRICTLY ZERO network/API calls.
import assert from 'node:assert/strict';
import {chmod, mkdtemp, rm, writeFile} from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {startTestDaemon} from './helpers.mjs';
import {createNeuralFilterStore, normalizeRuleTopic, ruleLabelOf} from '../src/neural-filter/store.ts';
import {createNeuralFilterMatcher, postWindows} from '../src/neural-filter/matcher.ts';

function encodeUnitSq8(values) {
  const norm = Math.hypot(...values);
  const unit = values.map(v => v / (norm || 1));
  const maxAbs = Math.max(...unit.map(Math.abs), 1e-6);
  const scale = maxAbs / 127;
  const bytes = new Int8Array(unit.map(v => Math.max(-127, Math.min(127, Math.round(v / scale)))));
  return {vectorSq8: Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64'), scale};
}

/** Deterministic semantic toy embedder over 6 concept axes:
 *  [dune/scifi, linkedin-bait, crypto-spam, cooking, aux-entity, web-browser/chromium]. */
function toyEmbed(text) {
  const s = text.toLowerCase();
  const vec = [
    /(dune|arrakis|sandworm|atreides|spoiler|harkonnen)/.test(s) ? 1.0 : 0.02,
    /(agree\?|thoughts\?|engagement|humbled|thrilled to announce|b2b saas|linkedin)/.test(s) ? 1.0 : 0.02,
    /(crypto|airdrop|100x|pump|whitelist|claim your token|free eth|sol memecoin)/.test(s) ? 1.0 : 0.02,
    /(sourdough|pasta|recipe|baking|kitchen|garlic|musubi)/.test(s) ? 1.0 : 0.02,
    /\baux\b/.test(s) ? 0.65 : 0.02,
    /(browser|chromium|sidebar|macos|reading mode)/.test(s) ? 0.7 : 0.02,
  ];
  return encodeUnitSq8(vec);
}

test('rule store normalizes mute verbs, natural frames, and command typos while preserving real topics', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'aux-nf-store-'));
  t.after(() => rm(dir, {recursive: true, force: true}));

  // Exact command prefixes and short topics
  assert.equal(normalizeRuleTopic('Aux'), 'Aux');
  assert.equal(normalizeRuleTopic('Mute spoilers for Dune'), 'spoilers for Dune');
  assert.equal(normalizeRuleTopic('Hide posts about crypto spam replies'), 'crypto spam replies');
  assert.equal(normalizeRuleTopic('Mute posts about Aux web browser'), 'Aux web browser');
  assert.equal(normalizeRuleTopic('Don’t show me tweets mentioning Dune spoilers.'), 'Dune spoilers');
  assert.equal(normalizeRuleTopic('No more videos related to politics!'), 'politics');
  assert.equal(normalizeRuleTopic('Mute "Aux".'), 'Aux');

  assert.equal(normalizeRuleTopic('Must posts about Aux web browser'), 'Aux web browser');
  assert.equal(normalizeRuleTopic('Mtue tweets about Dune'), 'Dune');
  assert.equal(normalizeRuleTopic('Hdie videos mentioning crypto'), 'crypto');
  assert.equal(normalizeRuleTopic('Fliter posts about AI hype'), 'AI hype');
  assert.equal(normalizeRuleTopic('Posts about Aux web browser'), 'Aux web browser');
  assert.equal(normalizeRuleTopic('I hate seeing posts about sports'), 'sports');

  // Genuine topics that happen to contain "Must", "on", or "about" stay intact
  assert.equal(normalizeRuleTopic('Must read books'), 'Must read books');
  assert.equal(normalizeRuleTopic('Attack on Titan'), 'Attack on Titan');
  assert.equal(normalizeRuleTopic('All About Eve'), 'All About Eve');

  assert.equal(ruleLabelOf('Hide LinkedIn engagement bait'), 'LinkedIn engagement bait');
  assert.equal(ruleLabelOf('Must posts about Aux web browser'), 'Aux web browser');

  const store = createNeuralFilterStore({accountRoot: () => dir});
  const {rule: globalRule} = store.addRule(0, {text: 'Mute spoilers for Dune', scope: 'global'});
  const {rule: spaceRule} = store.addRule(0, {text: 'Hide LinkedIn engagement bait', scope: 'space', spaceId: 'work'});
  assert.equal(globalRule.scope, 'global');
  assert.equal(spaceRule.scope, 'space');
  assert.equal(spaceRule.spaceId, 'work');

  // Legacy saved rules with stale un-normalized labels self-heal on disk reload.
  const store2 = createNeuralFilterStore({accountRoot: () => dir});
  assert.equal(store2.read(0).rules.length, 2);
  store2.addRule(0, {text: 'Must posts about Aux web browser', scope: 'global'});
  const store3 = createNeuralFilterStore({accountRoot: () => dir});
  const healed = store3.read(0).rules.find(r => r.text === 'Must posts about Aux web browser');
  assert.equal(healed?.label, 'Aux web browser');

  // Updating enabled keeps embedding; updating text invalidates cached embedding.
  const toggled = store3.updateRule(0, {id: globalRule.id, enabled: false});
  assert.equal(toggled.rule.enabled, false);
  const renamed = store3.updateRule(0, {id: globalRule.id, text: 'Hide crypto spam replies', enabled: true});
  assert.equal(renamed.rule.embedding, undefined);

  const removed = store3.removeRule(0, spaceRule.id);
  assert.equal(removed.removed, true);
  assert.equal(removed.state.rules.length, 2);
});

test('hybrid matcher reliably catches short topics, descriptive rules, typo rules, long posts, and rejects false positives', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'aux-nf-hybrid-'));
  t.after(() => rm(dir, {recursive: true, force: true}));

  // Simulate realistic low-cosine static embeddings (like bekko-embedding-v1-a8m) where short entities
  // alone sit around 0.25–0.45 and would have been missed by a naive 0.54 semantic-only threshold.
  const realisticEmbed = async texts => texts.map(text => {
    const s = text.toLowerCase();
    const vec = [
      /\baux\b/.test(s) ? 0.42 : 0.01,
      /(web|browser|chromium|mac|sidebar)/.test(s) ? 0.55 : 0.01,
      /(cable|stereo|car|music|road)/.test(s) ? 0.85 : 0.01,
      /(rust|engine|cli|logs)/.test(s) ? 0.80 : 0.01,
      /(taylor|eras|acoustic|tour)/.test(s) ? 0.55 : 0.01,
      /\bswift\b/.test(s) ? 0.32 : 0.01,
      /(xcode|concurrency|data race|compiler)/.test(s) ? 0.95 : 0.01,
      /(wine|bordeaux|leather|jacket|auxiliary)/.test(s) ? 0.90 : 0.01,
      0.08,
    ];
    return encodeUnitSq8(vec);
  });

  // 1. Short single-word rule "Aux"
  {
    const subDir = path.join(dir, 'short');
    const store = createNeuralFilterStore({accountRoot: () => subDir});
    store.addRule(0, {text: 'Aux', scope: 'global'});
    const matcher = createNeuralFilterMatcher({store, embedderFor: () => realisticEmbed});
    const res = await matcher.scoreBatch({
      accountId: 0,
      host: 'x.com',
      items: [
        {id: 'alex-tweet', text: 'Might hang this one. Part of the fun of building Aux has been being able to contribute to other projects it depends on. First Chromium contribution in the books'},
        {id: 'possessive', text: "Check out Aux's new sidebar design on macOS!"},
        {id: 'hashtag-camel', text: 'Just tried out #AuxBrowser today and the speed is insane'},
        {id: 'fp-bordeaux', text: 'Drinking a glass of Bordeaux wine by the fireplace'},
        {id: 'fp-faux', text: 'Faux leather jacket on sale today'},
        {id: 'fp-auxiliary', text: 'Auxiliary power unit maintenance checklist'},
      ],
    });
    assert.deepEqual(res.matches.map(m => m.id), ['alex-tweet', 'possessive', 'hashtag-camel']);
  }

  // 2. Descriptive typo rule "Must posts about Aux web browser"
  {
    const subDir = path.join(dir, 'desc');
    const store = createNeuralFilterStore({accountRoot: () => subDir});
    const {rule} = store.addRule(0, {text: 'Must posts about Aux web browser', scope: 'global'});
    assert.equal(rule.label, 'Aux web browser');
    const matcher = createNeuralFilterMatcher({store, embedderFor: () => realisticEmbed});
    const longPost = 'Today was such a wild week of debugging macOS window management, notarization pipelines, signing identities, keychain access groups, Sparkle delta updates, and memory leak profiling across three machines. Finally got everything green and ready to ship the next Aux browser beta release with Chromium 159!';
    assert.ok(postWindows(longPost).length >= 2, 'long post splits into multiple windows so 64-token graph never clips tail');
    const res = await matcher.scoreBatch({
      accountId: 0,
      host: 'x.com',
      items: [
        {id: 'alex-tweet', text: 'Might hang this one. Part of the fun of building Aux has been being able to contribute to other projects it depends on. First Chromium contribution in the books'},
        {id: 'explicit', text: 'Building a Chromium-based macOS web browser called Aux with an on-device agent'},
        {id: 'long-tail', text: longPost},
        {id: 'fp-cable', text: 'Using an aux cable in my car stereo to play music on a road trip'},
        {id: 'fp-rust-browser', text: 'Building a new web browser engine in Rust from scratch'},
      ],
    });
    assert.deepEqual(res.matches.map(m => m.id), ['alex-tweet', 'explicit', 'long-tail']);
    assert.equal(res.matches[0].ruleLabel, 'Aux web browser');
  }

  // 3. Topic typo resilience ("Aux web brower") & multi-word proper-name guard ("Taylor Swift")
  {
    const subDir = path.join(dir, 'typo-name');
    const store = createNeuralFilterStore({accountRoot: () => subDir});
    store.addRule(0, {text: 'Aux web brower', scope: 'global'});
    store.addRule(0, {text: 'Taylor Swift', scope: 'global'});
    const matcher = createNeuralFilterMatcher({store, embedderFor: () => realisticEmbed});
    const res = await matcher.scoreBatch({
      accountId: 0,
      host: 'x.com',
      items: [
        {id: 'typo-hit', text: 'Check out Aux browser — fastest way to browse on Mac!'},
        {id: 'ts-hit', text: 'Taylor Swift announces surprise acoustic track on Eras Tour'},
        {id: 'swift-fp', text: 'Swift 6 concurrency data race safety improvements in Xcode'},
      ],
    });
    assert.deepEqual(res.matches.map(m => m.id), ['typo-hit', 'ts-hit']);
  }

  // 4. Cold-start / embedder-unavailable fallback still catches exact lexical matches while signaling available: false
  {
    const subDir = path.join(dir, 'offline');
    const store = createNeuralFilterStore({accountRoot: () => subDir});
    store.addRule(0, {text: 'Aux', scope: 'global'});
    const matcher = createNeuralFilterMatcher({
      store,
      embedderFor: () => async () => { throw new Error('helper preparing'); },
    });
    const res = await matcher.scoreBatch({
      accountId: 0,
      host: 'x.com',
      items: [
        {id: 'exact-hit', text: 'Part of the fun of building Aux has been contributing to Chromium'},
        {id: 'unrelated', text: 'Made homemade garlic pasta for dinner'},
      ],
    });
    assert.equal(res.available, false);
    assert.deepEqual(res.matches.map(m => m.id), ['exact-hit']);
  }
});

test('matcher scores locally in <=32 chunks, caches rules & posts, respects Space/host scope, and bypasses cache for Ghost ephemeral tabs', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'aux-nf-match-'));
  t.after(() => rm(dir, {recursive: true, force: true}));

  const store = createNeuralFilterStore({accountRoot: () => dir});
  store.addRule(0, {text: 'Mute spoilers for Dune', scope: 'global'});
  store.addRule(0, {text: 'Hide LinkedIn engagement bait', scope: 'space', spaceId: 'work', hosts: ['linkedin.com']});

  const embedCalls = [];
  const matcher = createNeuralFilterMatcher({
    store,
    embedderFor: () => async texts => {
      assert.ok(texts.length >= 1 && texts.length <= 32, `chunk exceeded 32: ${texts.length}`);
      embedCalls.push([...texts]);
      return texts.map(toyEmbed);
    },
  });

  // First score embeds the rule once + the candidate posts.
  const first = await matcher.scoreBatch({
    accountId: 0,
    spaceId: 'personal',
    host: 'x.com',
    items: [
      {id: 'p1', text: 'Paul Atreides riding the giant sandworm on Arrakis!'},
      {id: 'p2', text: 'Best sourdough garlic pasta recipe for weeknight baking'},
      {id: 'p3', text: 'Thrilled to announce my B2B SaaS journey. Agree? Thoughts?'},
    ],
  });
  assert.equal(first.available, true);
  assert.deepEqual(first.matches.map(m => m.id), ['p1']);
  assert.equal(first.matches[0].ruleLabel, 'spoilers for Dune');

  // Second score of the exact same items hits BOTH the persisted rule cache AND the post LRU cache (0 embed calls!).
  const beforeCached = embedCalls.length;
  const second = await matcher.scoreBatch({
    accountId: 0,
    spaceId: 'personal',
    host: 'x.com',
    items: [
      {id: 'p1', text: 'Paul Atreides riding the giant sandworm on Arrakis!'},
      {id: 'p2', text: 'Best sourdough garlic pasta recipe for weeknight baking'},
    ],
  });
  assert.equal(embedCalls.length, beforeCached, 'rule & post embeddings must be served from local cache');
  assert.deepEqual(second.matches.map(m => m.id), ['p1']);

  // In 'work' Space on linkedin.com, the Space-scoped LinkedIn rule triggers too!
  const workLinkedIn = await matcher.scoreBatch({
    accountId: 0,
    spaceId: 'work',
    host: 'www.linkedin.com',
    items: [{id: 'li1', text: 'Humbled and thrilled to announce B2B SaaS insights. Agree?'}],
  });
  assert.deepEqual(workLinkedIn.matches.map(m => m.id), ['li1']);
  assert.equal(workLinkedIn.matches[0].ruleLabel, 'LinkedIn engagement bait');

  // Ephemeral mode (Ghost pane): scores accurately AND never writes Ghost post text into the post LRU cache.
  const ghostText = 'Secret Ghost Arrakis sandworm spoiler 99412';
  const ghost1 = await matcher.scoreBatch({
    accountId: 0,
    spaceId: 'personal',
    host: 'x.com',
    ephemeral: true,
    items: [{id: 'g1', text: ghostText}],
  });
  assert.deepEqual(ghost1.matches.map(m => m.id), ['g1']);
  const callsAfterGhost1 = embedCalls.length;
  await matcher.scoreBatch({
    accountId: 0,
    spaceId: 'personal',
    host: 'x.com',
    ephemeral: false,
    items: [{id: 'g2', text: ghostText}],
  });
  assert.equal(embedCalls.length, callsAfterGhost1 + 1, 'ephemeral Ghost text must never populate the shared post LRU cache');

  // Chunking >32 uncached posts splits cleanly into <=32 batches.
  const bigBatch = Array.from({length: 40}, (_, i) => ({id: `b${i}`, text: i % 10 === 0 ? `Arrakis sandworm spoiler #${i}` : `Sourdough recipe #${i}`}));
  const bigResult = await matcher.scoreBatch({accountId: 0, spaceId: 'personal', host: 'x.com', items: bigBatch});
  assert.equal(bigResult.matches.length, 4);
});

test('end-to-end daemon neuralFilter RPC makes STRICTLY ZERO network/API calls (local CoreML helper only)', async t => {
  const helperDir = await mkdtemp(path.join(os.tmpdir(), 'aux-nf-helper-'));
  t.after(() => rm(helperDir, {recursive: true, force: true}));
  const helperExe = path.join(helperDir, 'aux-memory');
  const modelDir = path.join(helperDir, 'model');
  await writeFile(helperExe, `#!${process.execPath}
const readline = require('node:readline');
function vec(text) {
  const s = String(text).toLowerCase();
  const raw = [
    /(dune|arrakis|sandworm|spoiler)/.test(s) ? 1.0 : 0.02,
    /(crypto|airdrop|100x|memecoin)/.test(s) ? 1.0 : 0.02,
    /(recipe|cooking|pasta)/.test(s) ? 1.0 : 0.02,
  ];
  const norm = Math.hypot(...raw) || 1.0;
  const unit = raw.map(x => x / norm);
  const scale = Math.max(...unit.map(Math.abs)) / 127.0;
  const bytes = Int8Array.from(unit, x => Math.max(-127, Math.min(127, Math.round(x / scale))));
  return {scale, vectorSq8: Buffer.from(bytes.buffer).toString('base64')};
}
const rl = readline.createInterface({input: process.stdin, crlfDelay: Infinity});
rl.on('line', line => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  const m = req.method;
  const id = req.id;
  if (m === 'shutdown') {
    process.stdout.write(JSON.stringify({id, result: {shutdown: true}}) + '\\n');
    process.exit(0);
  } else if (m === 'status') {
    process.stdout.write(JSON.stringify({id, result: {count: 1, error: null, indexing: false, processedFiles: 1, totalFiles: 1}}) + '\\n');
  } else if (m === 'embed_batch') {
    const res = (req.params?.texts || []).map(vec);
    process.stdout.write(JSON.stringify({id, result: res}) + '\\n');
  } else {
    process.stdout.write(JSON.stringify({id, error: 'unexpected method ' + m}) + '\\n');
  }
});
`, 'utf8');
  await chmod(helperExe, 0o755);
  await writeFile(modelDir, '', 'utf8');

  const server = await startTestDaemon();
  t.after(() => server.close());
  server.running.daemon.memoryHelper = {executable: helperExe, modelDir};
  server.running.daemon.data.accounts.ensureProfileAccount({profileId: 'Default', profileIndex: 0, profilePath: '/Profiles/Default'});

  const api = await server.running.api();
  const caller = api.core.createCallerFactory(api.router)({honoCtx: undefined, clientKind: 'agent-manager-extension'});

  // Trap EVERY outbound network primitive to prove strictly 0 network calls!
  const origFetch = globalThis.fetch;
  const origHttp = http.request;
  const origHttps = https.request;
  const origConnect = net.connect;
  const networkCalls = [];
  globalThis.fetch = (...args) => { networkCalls.push(['fetch', args[0]]); throw new Error('FORBIDDEN NETWORK CALL'); };
  http.request = (...args) => { networkCalls.push(['http', args[0]]); throw new Error('FORBIDDEN NETWORK CALL'); };
  https.request = (...args) => { networkCalls.push(['https', args[0]]); throw new Error('FORBIDDEN NETWORK CALL'); };
  net.connect = (...args) => { networkCalls.push(['net', args[0]]); throw new Error('FORBIDDEN NETWORK CALL'); };
  t.after(() => {
    globalThis.fetch = origFetch;
    http.request = origHttp;
    https.request = origHttps;
    net.connect = origConnect;
  });

  const added = await caller.neuralFilter.addRule({accountId: 0, text: 'Hide crypto spam replies', scope: 'global'});
  assert.equal(added.rule.hasEmbedding, true, 'rule embedding cached locally via memory-helper');

  const scored = await caller.neuralFilter.scoreBatch({
    accountId: 0,
    host: 'x.com',
    items: [
      {id: 't1', text: 'Claim your 100x crypto airdrop memecoin right now!'},
      {id: 't2', text: 'Made homemade garlic pasta for dinner tonight'},
    ],
  });
  assert.equal(scored.available, true);
  assert.deepEqual(scored.matches.map(m => m.id), ['t1']);
  assert.equal(networkCalls.length, 0, `expected 0 network calls, observed: ${JSON.stringify(networkCalls)}`);
});
