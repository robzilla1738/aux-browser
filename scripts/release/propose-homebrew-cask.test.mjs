import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import test from 'node:test';
import {proposeCask} from './propose-homebrew-cask.mjs';

const dmg = 'signed test disk image';
const sha256 = createHash('sha256').update(dmg).digest('hex');
const release = {version: '1.0.0', build: '900', url: 'https://withaux.com/downloads/Aux-1.0.0-900.dmg', sha256};
const old = `  version "1.0.0,899"\n  sha256 "${'0'.repeat(64)}"\n`;
const next = `  version "1.0.0,900"\n  sha256 "${sha256}"\n`;
const path = 'packaging/homebrew/Casks/aux.rb';
const branch = 'release/cask-900';
const ref = `refs/heads/${branch}`;

function fixture() {
  const writes = [];
  const state = {
    user: {login: 'robzilla1738', id: 100},
    release: {draft: false, published_at: '2026-12-01', tag_name: 'v1.0.0-900',
      assets: [{state: 'uploaded', name: 'Aux-1.0.0-900.dmg', digest: `sha256:${sha256}`}]},
    files: {base: old, head: next},
    refs: [], pulls: [], changes: [{filename: path, status: 'modified'}],
  };

  function api(endpoint, body) {
    if (body) writes.push(body);
    const route = endpoint.replace(/^repos\/robzilla1738\/aux-browser\//, '');
    switch (route) {
      case 'user': return state.user;
      case 'commits/main?per_page=1': return {sha: 'base', commit: {tree: {sha: 'base-tree'}}};
      case 'releases/tags/v1.0.0-900': return state.release;
      case `contents/${path}?ref=base`:
      case `contents/${path}?ref=head`:
        return {type: 'file', encoding: 'base64', content: Buffer.from(state.files[route.split('=')[1]]).toString('base64')};
      case `git/matching-refs/heads/${branch}`: return state.refs;
      case 'compare/base...head': return {ahead_by: 1, files: state.changes};
      case `pulls?state=all&base=main&head=robzilla1738:${branch}`: return state.pulls;
      case 'git/trees': return {sha: 'new-tree'};
      case 'git/commits': return {sha: 'head'};
      case 'git/refs':
        state.refs.push({ref: body.ref, object: {sha: body.sha}});
        return state.refs[0];
      case 'pulls':
        state.pulls.push({head: {sha: 'head'}, state: 'open', html_url: 'pull-url'});
        return state.pulls[0];
      default: assert.fail(endpoint);
    }
  }
  return {api, state, writes, download: () => new Response(dmg)};
}

test('only the cask changes, based on current main, and reruns return the existing PR', async () => {
  const github = fixture();
  assert.match(await proposeCask(release, {...github, check: true}), /Ready/);
  assert.equal(github.writes.length, 0);
  assert.equal(await proposeCask(release, github), 'pull-url');
  assert.equal(await proposeCask(release, github), 'pull-url');
  assert.equal(github.writes.length, 4);
  const [tree, commit, create, pull] = github.writes;
  assert.deepEqual(tree, {base_tree: 'base-tree', tree: [{path, mode: '100644', type: 'blob', content: next}]});
  assert.equal(commit.tree, 'new-tree');
  assert.deepEqual(commit.parents, ['base']);
  assert.equal(commit.author.email, '100+robzilla1738@users.noreply.github.com');
  assert.deepEqual(create, {ref, sha: 'head'});
  assert.equal(pull.head, branch);
  assert.equal(pull.base, 'main');
});

test('resume after branch creation, respecting a closed PR and unrelated changes', async () => {
  const github = fixture();
  github.state.refs.push({ref, object: {sha: 'head'}});
  assert.equal(await proposeCask(release, github), 'pull-url');
  github.state.pulls[0].state = 'closed';
  await assert.rejects(proposeCask(release, github), /previous pull request/);
  github.state.changes.push({filename: 'README.md'});
  await assert.rejects(proposeCask(release, github), /conflicting changes/);
  assert.equal(github.writes.length, 1);
});

test('the current build is a no-op and an older release never replaces it', async () => {
  const github = fixture();
  github.state.files.base = next;
  assert.match(await proposeCask(release, github), /already matches/);
  github.state.files.base = next.replace(',900', ',901');
  await assert.rejects(proposeCask(release, github), /newer build/);
  assert.equal(github.writes.length, 0);
});

test('require the owner, a published release and matching GitHub and website bytes before writing', async () => {
  const github = fixture();
  await assert.rejects(proposeCask({...release, url: release.url.replace('withaux.com', 'example.org')}, github), /production DMG/);
  await assert.rejects(proposeCask(release, {...github, download: () => new Response('different')}), /checksum/);
  github.state.release.draft = true;
  await assert.rejects(proposeCask(release, github), /published/);
  github.state.release.draft = false;
  github.state.release.assets[0].digest = 'wrong';
  await assert.rejects(proposeCask(release, github), /digest/);
  github.state.user.login = 'other';
  await assert.rejects(proposeCask(release, github), /account/);
  assert.equal(github.writes.length, 0);
});
