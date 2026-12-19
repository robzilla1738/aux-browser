import assert from 'node:assert/strict';
import {beforeEach, test} from 'node:test';
import {clearWebSearchCache, createWebSearchTool} from '../src/tools/websearch.ts';

const base = 'https://www.google.com';
const once = {objective:'synthetic query', search_queries:['synthetic query','synthetic query','synthetic query']};
const html = links => new Response(links.map((href, at) => `<div data-rpos="${at}"><a href="${href}"><h3>Result ${at}</h3></a></div>`).join(''), {headers:{'content-type':'text/html'}});
const link = token => `${base}/goto?url=${token}`;
const hold = '<!doctype html><title>Google</title><div role="button" disabled="">Continue</div><script>var delayMillis=575;var redirectUrl="/goto?url=synthetic-next";</script>';
const tool = browser => createWebSearchTool({accountId:0,incognito:true,braveKey:()=>undefined,browser});
const settle = async () => {for (let at=0;at<12;at++) await new Promise(setImmediate);};
beforeEach(() => {clearWebSearchCache();});

test('timed Google Continue pages stop lookups as a soft limit without following their scripts', async () => {
  const seen=[];
  const search=tool(async url => {
    seen.push(url);
    return new URL(url).pathname==='/search' ? html([link('hold')]) : new Response(hold,{headers:{'content-type':'text/html'}});
  });
  await assert.rejects(search.execute('fixture',once),/refused as automated/);
  assert.deepEqual(seen.map(url=>new URL(url).pathname),['/search','/goto']);
  assert.ok(!seen.some(url=>url.includes('synthetic-next')));
});

test('an earlier Google refusal does not discard later direct public results', async () => {
  const seen=[];
  const search=tool(async url => {
    seen.push(url);
    if (new URL(url).pathname==='/search') return html([link('limit'),link('missing1'),link('missing2'),'https://direct.test/kept']);
    return new Response(null,{status:403});
  });
  const result=await search.execute('fixture',once);
  assert.deepEqual(JSON.parse(result.content[0].text).results.map(result=>result.url),['https://direct.test/kept']);
  assert.ok(seen.every(url=>new URL(url).origin===base),'no destination was loaded');
});

test('lookups are not throttled: six links are six lookups at once, and Stop ends them', async () => {
  const asked=[],stop=new AbortController();
  const search=tool(async (url,init) => {
    if (new URL(url).pathname==='/search') return html(Array.from({length:6},(_,at)=>link(at)));
    asked.push(url);
    return new Promise((resolve,reject)=>init.signal.addEventListener('abort',()=>reject(init.signal.reason),{once:true}));
  });
  const ended=search.execute('fixture',once,stop.signal).then(()=>undefined,error=>error);
  await settle();
  assert.equal(asked.length,3,'the first batch of three is asked at once, with no window to wait for');
  stop.abort();
  assert.equal((await ended)?.name,'AbortError');
  await settle();
  assert.equal(asked.length,3,'nothing more after Stop');
});

test('a refusal ends the lookups not yet sent while retaining already requested answers', async () => {
  const asked=[];let answer;
  const search=tool(async url => {
    const target=new URL(url);
    if (target.pathname==='/search') return html([link('held'),link('limit'),link('queued'),link('never'),'https://direct.test/kept']);
    asked.push(target.searchParams.get('url'));
    if (target.searchParams.get('url')==='held') return new Promise(resolve=>{answer=()=>resolve(new Response(null,{status:302,headers:{location:'https://already-requested.test/'}}));});
    return new Response(null,{status:429});
  });
  const pending=search.execute('fixture',once);
  await settle();
  try {assert.deepEqual(asked,['held','limit','queued'],'one batch of three was asked; the fourth never started');}
  finally {answer();}
  const result=await pending;
  assert.deepEqual(JSON.parse(result.content[0].text).results.map(result=>result.url),['https://already-requested.test/','https://direct.test/kept']);
  assert.equal(result.details.auxLookups.refused,2,'both refusals of the batch are counted');
});

test('two same-origin lookup requests may end in an unwrapped URL without requesting the destination', async () => {
  const seen=[];
  const search=tool(async url=>{
    seen.push(url);
    const path=new URL(url).pathname;
    if(path==='/search')return html([link('chain')]);
    return new Response(null,{status:302,headers:{location:path==='/goto' ? base+'/url?token=synthetic' : base+'/url?q=https%3A%2F%2Fdestination.test%2Fkept'}});
  });
  const result=await search.execute('fixture',once);
  assert.deepEqual(JSON.parse(result.content[0].text).results.map(result=>result.url),['https://destination.test/kept']);
  assert.deepEqual(seen.map(url=>new URL(url).pathname),['/search','/goto','/url']);
});

test('a Google consent redirect is never returned as a public source or loaded', async () => {
  const seen=[];
  const search=tool(async url=>{
    seen.push(url);
    if(new URL(url).pathname==='/search')return html([link('consent'),'https://direct.test/kept']);
    return new Response(null,{status:302,headers:{location:'https://consent.google.com/ml?continue=synthetic'}});
  });
  const result=await search.execute('fixture',once);
  assert.deepEqual(JSON.parse(result.content[0].text).results.map(result=>result.url),['https://direct.test/kept']);
  assert.ok(seen.every(url=>new URL(url).origin===base));
});
