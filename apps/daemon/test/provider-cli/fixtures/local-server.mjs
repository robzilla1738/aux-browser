// Minimal OpenCode server for subprocess lifecycle tests. It has no model backend.
import assert from 'node:assert/strict';
import {createServer} from 'node:http';

assert.deepEqual(process.argv.slice(2), ['serve', '--hostname', '127.0.0.1', '--port', '0']);
const server = createServer((request, response) => {
  if (request.url === '/api/info') {
    response.writeHead(200, {'Content-Type': 'application/json'});
    response.end(JSON.stringify({version: '2.0.0'}));
  } else if (request.url === '/api/event') {
    response.writeHead(200, {'Content-Type': 'text/event-stream'});
    response.write(': idle\n\n');
  } else response.writeHead(404).end();
});
server.listen(0, '127.0.0.1', () => console.log('http://127.0.0.1:' + server.address().port));
