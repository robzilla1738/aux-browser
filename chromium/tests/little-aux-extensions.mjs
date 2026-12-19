// Run in a disposable guest with little-aux-extension/ installed. Keep Main
// open, then open the second address in Little Aux. Only that page should
// change when invoking the extension through Site Controls or the page button.
import {createServer} from 'node:http';

const pages = new Map([
  ['/aux-extension-check/main', 'Main'],
  ['/aux-extension-check/little', 'Little Aux'],
]);
const server = createServer((request, response) => {
  const title = pages.get(request.url);
  if (!title) return response.writeHead(404).end();
  response.writeHead(200, {'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store'});
  response.end(`<!doctype html><title>${title}</title>
    <h1>${title}</h1><p data-aux-window-check>Waiting for content script</p>
    <button data-request="popup">Request extension popup</button>
    <button data-request="panel">Request side panel</button>`);
});
server.listen(0, '127.0.0.1', () => {
  for (const path of pages.keys()) console.log(`http://127.0.0.1:${server.address().port}${path}`);
});
