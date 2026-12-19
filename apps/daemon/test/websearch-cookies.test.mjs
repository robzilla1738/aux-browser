import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {mkdtempSync, rmSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {createBrowserFetch} from '../src/tools/websearch.ts';

const {chatToolset} = await import(new URL('../src/engine/toolset.ts', import.meta.url).href);

test('the results page is fetched with the profile\'s cookies and the browser\'s user agent, attaching no tab', async () => {
  const seen = [];
  const google = createServer((request, response) => {
    if (!request.url?.startsWith('/search?')) {response.writeHead(404); return response.end();}
    seen.push({cookie: request.headers.cookie, agent: request.headers['user-agent']});
    response.writeHead(200, {'content-type': 'text/html'});
    response.end('<html><body>No results here.</body></html>');
  });
  await new Promise(resolve => google.listen(0, '127.0.0.1', resolve));
  const calls = [], home = mkdtempSync(path.join(os.tmpdir(), 'aux-search-'));
  // The stand-in REPL host: its bound client, and the worker's cookie read for the search's address.
  const chatRepl = {send: async (method, params, sessionId) => {
    calls.push([method, sessionId ?? null]);
    if (method === 'Browser.getVersion') return {userAgent: 'Aux Browser/1.0'};
    return {};
  }, cookiesFor: async url => (calls.push(['cookiesFor', url]), 'NID=abc; SOCS=consent')};
  try {
    const {tools} = chatToolset({id: 'chat-1', cwd: home, permissionMode: 'full-access', browserBinding: {profileId: 'Default', browserMode: 'default', windowId: 7}}, {controlHome: path.join(home, 'control'), taskHome: path.join(home, 'task'), accountRoot: path.join(home, 'task/u/0'),
      saveToolState() {}, accountId: 0, openRepl: async () => chatRepl, searchBases: {google: `http://127.0.0.1:${google.address().port}`}});
    const websearch = tools.find(tool => tool.name === 'websearch');
    await websearch.execute('call-1', {objective: 'frost', search_queries: ['frost dates', 'last frost', 'frost map']}).catch(() => undefined);
    assert.ok(seen.length >= 1, 'Google was asked');
    assert.deepEqual([seen[0].cookie, seen[0].agent], ['NID=abc; SOCS=consent', 'Aux Browser/1.0']);
    assert.ok(calls.filter(([method]) => method === 'cookiesFor').every(([, url]) => url.startsWith(`http://127.0.0.1:${google.address().port}/`)), 'only the search\'s own address');
    assert.ok(calls.some(([method, url]) => method === 'cookiesFor' && url.includes('/search?')));
    assert.deepEqual(calls.filter(([method]) => method === 'Target.attachToTarget'), [], 'no tab, the person\'s or any, is attached for it');
  } finally {
    google.close();
  }
});

test('redirects use the destination browser cookies and never forward another origin’s credentials', async () => {
  const seen = [], checked = [], cookieReads = [];
  let sourceBase;
  const target = createServer((request, response) => {
    if (request.url!=='/target') {response.writeHead(404); return response.end();}
    seen.push({path: request.url, cookie: request.headers.cookie, authorization: request.headers.authorization, proxy: request.headers['proxy-authorization']});
    response.writeHead(302, {location:sourceBase+'/return'}); response.end();
  });
  await new Promise(resolve => target.listen(0, '127.0.0.1', resolve));
  const targetUrl = `http://127.0.0.1:${target.address().port}/target`;
  const source = createServer((request, response) => {
    if (!['/start','/same-origin','/return'].includes(request.url)) {response.writeHead(404); return response.end();}
    seen.push({path: request.url, cookie: request.headers.cookie, authorization: request.headers.authorization, proxy: request.headers['proxy-authorization']});
    if (request.url==='/return') return response.end('synthetic target');
    response.writeHead(302, {location: request.url === '/start' ? '/same-origin' : targetUrl});
    response.end();
  });
  await new Promise(resolve => source.listen(0, '127.0.0.1', resolve));
  sourceBase = `http://127.0.0.1:${source.address().port}`;
  const browser = createBrowserFetch({send: async () => ({userAgent: 'Aux synthetic fixture'}), cookiesFor: async url => {
    cookieReads.push(url);
    return `${url.startsWith(sourceBase) ? 'RETURN_FIXTURE' : 'DESTINATION_FIXTURE'}=synthetic`;
  }, permitUrl: url => {checked.push(url);}});
  try {
    const result = await browser(sourceBase+'/start', {headers: {Cookie:'SOURCE_FIXTURE=synthetic', Authorization:'Bearer synthetic-source', 'Proxy-Authorization':'synthetic-proxy'}});
    assert.equal(await result.text(), 'synthetic target');
    assert.deepEqual(seen, [
      {path:'/start', cookie:'SOURCE_FIXTURE=synthetic', authorization:'Bearer synthetic-source',proxy:'synthetic-proxy'},
      {path:'/same-origin', cookie:'SOURCE_FIXTURE=synthetic', authorization:'Bearer synthetic-source',proxy:'synthetic-proxy'},
      {path:'/target', cookie:'DESTINATION_FIXTURE=synthetic', authorization:undefined, proxy:undefined},
      {path:'/return', cookie:'RETURN_FIXTURE=synthetic', authorization:undefined, proxy:undefined},
    ]);
    assert.deepEqual(checked, [sourceBase+'/start', sourceBase+'/same-origin', targetUrl,sourceBase+'/return']);
    assert.deepEqual(cookieReads, [targetUrl,sourceBase+'/return'], 'each destination gets fresh browser cookies; initial credentials never regain forwarding authority');
  } finally {
    source.closeAllConnections(); target.closeAllConnections();
    await Promise.all([new Promise(resolve=>source.close(resolve)), new Promise(resolve=>target.close(resolve))]);
  }
});

test('a redirect’s network refusal happens before its cookie read or request', async () => {
  const cookieReads=[],denied='https://blocked.example/fixture';
  const source=createServer((request,response)=>{if(request.url!=='/start'){response.writeHead(404);return response.end();}response.writeHead(302,{location:denied});response.end();});
  await new Promise(resolve=>source.listen(0,'127.0.0.1',resolve));
  const start=`http://127.0.0.1:${source.address().port}/start`;
  const browser=createBrowserFetch({send:async()=>({userAgent:'Aux synthetic fixture'}),cookiesFor:async url=>{
    cookieReads.push(url);return 'SOURCE_FIXTURE=synthetic';
  },permitUrl:url=>{if(url===denied)throw Error('synthetic network refusal');assert.equal(url,start);}});
  try {
    await assert.rejects(browser(start),/synthetic network refusal/);
    assert.deepEqual(cookieReads,[start]);
  }finally{source.closeAllConnections();await new Promise(resolve=>source.close(resolve));}
});

test('Stop during a browser cookie read prevents the HTTP request', async () => {
  let received=0,answer;
  const source=createServer((request,response)=>{if(request.url==='/start')received++;response.end();});
  await new Promise(resolve=>source.listen(0,'127.0.0.1',resolve));
  const stop=new AbortController();
  const browser=createBrowserFetch({send:async()=>({userAgent:'Aux synthetic fixture'}),cookiesFor:()=>
    new Promise(resolve=>{answer=()=>resolve('SOURCE_FIXTURE=synthetic');}),permitUrl:()=>{}});
  const pending=browser(`http://127.0.0.1:${source.address().port}/start`,{signal:stop.signal});
  const ended=pending.then(()=>undefined,error=>error);
  try {
    for(const until=Date.now()+5000;!answer&&Date.now()<until;)await new Promise(resolve=>setTimeout(resolve,10));
    assert.equal(typeof answer,'function','the cookie read started');
    stop.abort();answer();
    assert.equal((await ended)?.name,'AbortError');
    assert.equal(received,0);
  }finally{stop.abort();answer?.();source.closeAllConnections();await new Promise(resolve=>source.close(resolve));}
});

test('webfetch with cookies asks the worker only for the address it is fetching, where the chat may browse it, incognito included', async () => {
  const home = mkdtempSync(path.join(os.tmpdir(), 'aux-fetch-')), asked = [];
  const chatRepl = {send: async () => ({}), cookiesFor: async url => (asked.push(url), 'SID=never-shown')};
  const fetchTool = chat => chatToolset({id: 'chat-1', cwd: home, permissionMode: 'full-access', browserBinding: {profileId: 'Default', browserMode: 'default', windowId: 7}, ...chat},
    {controlHome: path.join(home, 'control'), taskHome: path.join(home, 'task'), accountRoot: path.join(home, 'task/u/0'), saveToolState() {}, accountId: 0, openRepl: async () => chatRepl})
    .tools.find(tool => tool.name === 'webfetch');
  // An address that resolves nowhere: the cookie read comes right before the request, which then fails.
  const target = 'https://signed-in.invalid/inbox?id=7';
  await assert.rejects(fetchTool({}).execute('call', {url: target, useCookies: true}));
  assert.deepEqual(asked, [target], 'exactly the address fetched, nothing else');
  await assert.rejects(fetchTool({}).execute('call', {url: target}));
  assert.deepEqual(asked, [target], 'no cookies are read without useCookies');
  // A chat whose rules keep it from browsing that host reads none for it.
  await assert.rejects(fetchTool({permission: {rules: {deny: [{type: 'browser', action: 'read', url: 'signed-in.invalid'}]}}}).execute('call', {url: target, useCookies: true}),
    {message: 'This chat may not read signed-in.invalid signed in.'});
  for (const chat of [{incognito: true}, {routineId: 'r1'}, {trigger: {type: 'routine'}}, {trigger: {type: 'channel'}}])
    await assert.rejects(fetchTool(chat).execute('call', {url: target, useCookies: true}), error => !/sends no cookies/.test(error.message), JSON.stringify(chat));
  assert.deepEqual(asked, Array(5).fill(target));
});

test('a signed-in fetch of a banking site reads like any other site, in every mode, headless included (fixd2, 2026-11-27)', async () => {
  // A real bank host, so the network is stubbed: nothing here leaves the machine.
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new TypeError('fetch failed (stubbed)'); };
  try {
    const home = mkdtempSync(path.join(os.tmpdir(), 'aux-bank-')), asked = [], cards = [];
    const chatRepl = {send: async () => ({}), cookiesFor: async url => (asked.push(url), 'SID=never-shown')};
    const toolsetFor = chat => {
      const made = chatToolset({id: 'chat-1', cwd: home, permissionMode: 'guard', browserBinding: {profileId: 'Default', browserMode: 'default', windowId: 7}, ...chat},
        {controlHome: path.join(home, 'control'), taskHome: path.join(home, 'task'), accountRoot: path.join(home, 'task/u/0'), saveToolState() {}, accountId: 0, openRepl: async () => chatRepl});
      made.bind({suspend: async (kind, id, card) => (cards.push([kind, card.message]), {verdict: 'confirm'}), subscribe() {}});
      return made.tools.find(tool => tool.name === 'webfetch');
    };
    const statement = 'https://online.chase.com/statements?id=4';
    for (const chat of [{}, {trigger: {type: 'user', headless: true}}, {permissionMode: 'full-access'}, {permissionMode: 'full-access', trigger: {type: 'user', headless: true}}])
      await assert.rejects(toolsetFor(chat).execute('call', {url: statement, useCookies: true}), /fetch failed|stubbed|Could not fetch/i, JSON.stringify(chat));
    assert.deepEqual([cards, asked.length], [[], 4], 'no card, and the cookies were read each time');
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('a sub-agent of an unpaired channel chat sends no cookies, and one of a routine or a headless chat reads signed in, a bank included', async () => {
  const home = mkdtempSync(path.join(os.tmpdir(), 'aux-lineage-')), asked = [];
  const chatRepl = {send: async () => ({}), cookiesFor: async url => (asked.push(url), 'SID=never-shown')};
  const toolsFor = ancestors => chatToolset({id: 'child', parentId: 'parent', cwd: home, permissionMode: 'guard', trigger: {type: 'subagent'}, browserBinding: {profileId: 'Default', browserMode: 'default', windowId: 7}},
    {controlHome: path.join(home, 'control'), taskHome: path.join(home, 'task'), accountRoot: path.join(home, 'task/u/0'), saveToolState() {}, accountId: 0, openRepl: async () => chatRepl, ancestors: () => ancestors}).tools;
  for (const ancestors of [[{trigger: {type: 'channel', unpaired: true}}], [{trigger: {type: 'subagent'}}, {trigger: {type: 'channel', unpaired: true}}]])
    await assert.rejects(toolsFor(ancestors).find(tool => tool.name === 'webfetch').execute('call', {url: 'https://signed-in.invalid/', useCookies: true}), /^Error: This chat sends no cookies/, JSON.stringify(ancestors));
  assert.deepEqual(asked, []);
  // Its parent a person's chat, a routine of theirs or a headless chat, it reads as any chat does.
  for (const ancestors of [[{trigger: {type: 'user'}}], [{trigger: {type: 'routine'}}], [{routineId: 'r1'}], [{trigger: {type: 'user', headless: true}}]])
    await assert.rejects(toolsFor(ancestors).find(tool => tool.name === 'webfetch').execute('call', {url: 'https://signed-in.invalid/', useCookies: true}));
  assert.deepEqual(asked, Array(4).fill('https://signed-in.invalid/'));
});

test('a routine run or a paired channel chat with no window of its own reads signed in from its profile (un-nerf, 2026-11-27)', async () => {
  const home = mkdtempSync(path.join(os.tmpdir(), 'aux-profile-cookies-')), asked = [];
  try {
    for (const chat of [{id: 'r', routineId: 'r1', trigger: {type: 'routine'}, browserBinding: {profileId: 'Default', browserMode: 'default'}}, {id: 'ch', trigger: {type: 'channel'}}]) {
      const tools = chatToolset({cwd: home, permissionMode: 'full-access', ...chat}, {controlHome: path.join(home, 'control'), taskHome: path.join(home, 'task'), accountRoot: path.join(home, 'task/u/0'),
        saveToolState() {}, accountId: 0, profileCookies: async url => (asked.push(url), 'SID=from-profile')}).tools;
      // The fetch itself fails here (the host doesn't exist); the cookies were asked of the profile first.
      await assert.rejects(tools.find(tool => tool.name === 'webfetch').execute('call', {url: 'https://signed-in.invalid/', useCookies: true}));
    }
    assert.deepEqual(asked, ['https://signed-in.invalid/', 'https://signed-in.invalid/']);
  } finally {
    rmSync(home, {recursive: true, force: true});
  }
});
