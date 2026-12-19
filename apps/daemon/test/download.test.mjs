import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdir, mkdtemp, readFile, readdir, rm} from 'node:fs/promises';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {after, test} from 'node:test';
import {fetch as httpFetch} from 'undici';
import {buildCliPrompt} from '../src/prompts/cli.ts';
import {MCP_TOOLS} from '../src/provider-cli/aux-daemon.mjs';
import {createDownloadTool, DOWNLOAD_TOOL} from '../src/tools/download.ts';

const realFetch = globalThis.fetch, realHome = process.env.HOME;
const home = await mkdtemp(path.join(tmpdir(), 'aux-download-test-'));
const downloads = path.join(home, 'Downloads'), taskDir = path.join(home, 'chat');
const cwd = home, memoryDir = path.join(home, 'memory');
process.env.HOME = home;
after(async () => {
  globalThis.fetch = realFetch;
  if (realHome === undefined) delete process.env.HOME;
  else process.env.HOME = realHome;
  await rm(home, {recursive: true, force: true});
});

const revision = '0123456789abcdef0123456789abcdef01234567';
const requests = [];
const modelFiles = new Map([
  ['.gitattributes', '*.safetensors filter=lfs'],
  ['config.json', '{"model_type":"fixture"}'],
  ['weights/model weights.safetensors', 'synthetic weights'],
]);
let siblings = [...modelFiles].map(([rfilename, content]) => {
  const size = Buffer.byteLength(content);
  return rfilename.endsWith('.safetensors')
    ? {rfilename, size, lfs: {size, sha256: createHash('sha256').update(content).digest('hex')}}
    : {rfilename, size, blobId: createHash('sha1').update(`blob ${size}\0`).update(content).digest('hex')};
});
let missing, started;
const server = createServer((req, res) => {
  const request = new URL(req.url, 'http://localhost'), incoming = request.pathname;
  requests.push([req.headers['x-fixture-host'], incoming, req.headers.cookie]);
  if (incoming === '/file') {
    res.writeHead(200, {'Content-Disposition': 'attachment; filename=fixture.bin'});
    return res.end('test download');
  }
  if (incoming === '/missing') return res.writeHead(404).end();
  if (incoming === '/slow') {
    res.writeHead(200, {'Content-Disposition': 'attachment; filename=incomplete.bin'});
    res.write('first');
    started?.();
    return;
  }
  if (incoming === '/api/models/model-fixture/revision/main') {
    return res.writeHead(302, {Location: '/api/models/publisher/model-fixture/revision/release?blobs=true'}).end();
  }
  if (incoming === '/api/models/publisher/model-fixture/revision/release') {
    assert.equal(request.searchParams.get('blobs'), 'true');
    res.writeHead(200, {'Content-Type': 'application/json'});
    return res.end(JSON.stringify({id: 'publisher/model-fixture', sha: revision, siblings}));
  }
  if (incoming === '/publisher/model-fixture/resolve/release/html-instead.safetensors') return res.writeHead(200, {'Content-Type': 'text/html'}).end('<h1>Sign in</h1>');
  if (incoming === '/publisher/model-fixture/resolve/release/config.json') return res.end(modelFiles.get('config.json'));
  if (incoming === `/publisher/model-fixture/resolve/${revision}/weights/model%20weights.safetensors`) {
    return res.writeHead(302, {Location: 'https://cdn.fixture.invalid/weight'}).end();
  }
  const base = `/publisher/model-fixture/resolve/${revision}/`;
  const name = incoming.startsWith(base) ? decodeURIComponent(incoming.slice(base.length))
    : incoming === '/weight' ? 'weights/model weights.safetensors' : '';
  if (!modelFiles.has(name) || name === missing) return res.writeHead(404).end();
  res.end(modelFiles.get(name));
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const endpoint = `http://127.0.0.1:${server.address().port}`;
after(() => new Promise(resolve => {
  server.close(resolve);
  server.closeAllConnections();
}));

// The downloader still speaks real HTTP. The fixture only substitutes local servers for the real Hub and CDN.
globalThis.fetch = (target, init) => {
  const {host, pathname, search} = new URL(target);
  return httpFetch(endpoint + pathname + search, {...init, headers: {...Object.fromEntries(init.headers), 'x-fixture-host': host}});
};
const tool = (overrides = {}) => createDownloadTool({cwd, taskDir, memoryDir, permitDirectory: async directory => directory}, {
  taskDir, local: () => false, lookup: async () => [{address: '127.0.0.1', family: 4}],
  permitUrl() {}, ...overrides,
});

test('explicit downloads use Downloads, an explicit directory is honored, and concurrent names never overwrite', async () => {
  const download = tool(), url = endpoint + '/file';
  try {
    const results = await Promise.all([download.execute('one', {url}), download.execute('two', {url})]);
    assert.deepEqual(results.map(({details}) => details.saved).sort(), ['fixture-2.bin', 'fixture.bin'].map(file => path.join(downloads, file)));
    for (const {details} of results) assert.equal(await readFile(details.saved, 'utf8'), 'test download');
    const {details} = await download.execute('three', {url, directory: '~/Named destination'});
    assert.equal(details.saved, path.join(home, 'Named destination', 'fixture.bin'));
    assert.deepEqual((await readdir(downloads)).sort(), ['fixture-2.bin', 'fixture.bin']);
    assert.ok(MCP_TOOLS.includes(DOWNLOAD_TOOL));
    assert.match(buildCliPrompt({tools: [DOWNLOAD_TOOL]}), /Downloads folder.*Hugging Face/);
  } finally {
    await download.close();
  }
});

test('the Hub resolves one immutable snapshot, downloads nested files including redirects, and preserves an existing folder', async () => {
  const downloaded = path.join(downloads, 'model-fixture');
  await mkdir(downloaded);
  const checked = [];
  const download = tool({permitUrl: async url => checked.push(url), cookiesFor: async url => new URL(url).host === 'huggingface.co' ? 'hf-session=fixture' : ''});
  try {
    const updates = [], from = requests.length;
    const result = await download.execute('hub', {url: 'https://huggingface.co/publisher/model-fixture/tree/release', useCookies: true}, undefined, update => updates.push(update));
    const {saved, count, size} = result.details;
    assert.deepEqual([saved, count, size, result.details.revision], [downloaded + '-2', modelFiles.size, [...modelFiles.values()].join('').length, revision]);
    assert.deepEqual(await readdir(downloaded), []);
    for (const [name, data] of modelFiles) assert.equal(await readFile(path.join(saved, name), 'utf8'), data);
    assert.equal(updates.length, modelFiles.size + 1);
    assert.ok(checked.includes('https://cdn.fixture.invalid/weight'), 'the redirect was checked');
    const attempted = requests.slice(from);
    assert.ok(attempted.filter(([host]) => host === 'huggingface.co').every(([, , cookie]) => cookie === 'hf-session=fixture'));
    assert.deepEqual(attempted.find(([host]) => host === 'cdn.fixture.invalid'), ['cdn.fixture.invalid', '/weight', undefined]);
    const {details} = await download.execute('blob', {url: 'https://huggingface.co/publisher/model-fixture/blob/release/config.json'});
    assert.equal(details.saved, path.join(downloads, 'config.json'));
    assert.equal(await readFile(details.saved, 'utf8'), modelFiles.get('config.json'));
    const alias = await download.execute('alias', {url: 'https://huggingface.co/model-fixture'});
    assert.equal(alias.details.count, modelFiles.size, 'the result counts files even with no progress subscriber');
    assert.equal(await readFile(path.join(alias.details.saved, 'config.json'), 'utf8'), modelFiles.get('config.json'));
  } finally {
    await download.close();
  }
});

test('invalid metadata, HTTP errors, and a failed member never publish incomplete downloads', async () => {
  const download = tool();
  const before = (await readdir(downloads)).sort(), url = 'https://huggingface.co/publisher/model-fixture/tree/release';
  try {
    await assert.rejects(download.execute('missing', {url: endpoint + '/missing'}), /HTTP 404/);
    await assert.rejects(download.execute('html', {url: 'https://huggingface.co/publisher/model-fixture/blob/release/html-instead.safetensors'}), /web page instead of the model file/);
    missing = 'config.json';
    await assert.rejects(download.execute('broken', {url}), /HTTP 404/);
    missing = undefined;
    const original = siblings;
    siblings = siblings.map(file => file.rfilename === 'config.json' ? {...file, blobId: revision} : file);
    await assert.rejects(download.execute('modified', {url}), /checksum for config.json/);
    siblings = [{rfilename: '../escape.txt'}];
    try {
      await assert.rejects(download.execute('escape', {url}), /invalid or duplicate file path/);
    } finally {
      siblings = original;
    }
    assert.deepEqual((await readdir(downloads)).sort(), before);
  } finally {
    missing = undefined;
    await download.close();
  }
});

test('stopping an active transfer removes its partial files', async () => {
  const download = tool(), abort = new AbortController();
  const before = (await readdir(downloads)).sort();
  const began = new Promise(resolve => (started = resolve));
  try {
    const transfer = download.execute('slow', {url: endpoint + '/slow'}, abort.signal);
    const stopped = assert.rejects(transfer, /abort/i);
    await began;
    abort.abort();
    await stopped;
    assert.deepEqual((await readdir(downloads)).sort(), before);
  } finally {
    abort.abort();
    started = undefined;
    await download.close();
  }
});
