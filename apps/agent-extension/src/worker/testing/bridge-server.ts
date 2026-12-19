// The daemon's end of the bridge over a real local WebSocket, as little of a server as that takes: text frames
// under 64 KB. For the benchmark and for tests that need the real socket, not the fake one.
import {createHash} from 'node:crypto';
import {createServer, type Server} from 'node:http';

export type Frame = Record<string, unknown>;

export function bridgeServer(onFrame: (frame: Frame, send: (message: object) => void) => void): Promise<Server> {
  const server = createServer();
  server.on('upgrade', (request, socket) => {
    const accept = createHash('sha1').update(`${request.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
    const protocol = request.headers['sec-websocket-protocol'];
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n${protocol ? `Sec-WebSocket-Protocol: ${protocol}\r\n` : ''}\r\n`);
    const send = (message: object) => {
      const body = Buffer.from(JSON.stringify(message));
      socket.write(Buffer.concat([body.length < 126 ? Buffer.from([0x81, body.length]) : Buffer.from([0x81, 126, body.length >> 8, body.length & 255]), body]));
    };
    let pending = Buffer.alloc(0);
    socket.on('data', (chunk: Buffer) => {
      pending = Buffer.concat([pending, chunk]);
      for (;;) {
        if (pending.length < 2) return;
        let length = pending[1]! & 127;
        let at = 2;
        if (length === 126) {
          if (pending.length < 4) return;
          length = pending.readUInt16BE(2);
          at = 4;
        }
        if (pending.length < at + 4 + length) return;
        const mask = pending.subarray(at, at + 4);
        const body = Buffer.from(pending.subarray(at + 4, at + 4 + length).map((byte, index) => byte ^ mask[index % 4]!));
        const opcode = pending[0]! & 15;
        pending = pending.subarray(at + 4 + length);
        if (opcode === 8) return void socket.end();
        if (opcode === 1) onFrame(JSON.parse(body.toString()) as Frame, send);
      }
    });
    socket.on('error', () => {});
  });
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server)));
}
