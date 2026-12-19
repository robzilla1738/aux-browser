// Enough PNG for joining screenshots: 8-bit RGB or RGBA, not interlaced (what Chromium's `Page.captureScreenshot` writes) in,
// 8-bit RGBA out. Node's zlib does the compression and the checksums.
import {crc32, deflateSync, inflateSync} from 'node:zlib';

export type Image = {width: number; height: number; pixels: Buffer};

const SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

export function decodePng(data: Buffer): Image {
  if (!data.subarray(0, 8).equals(SIGNATURE)) throw new Error('Not a PNG image.');
  let width = 0, height = 0, channels = 0;
  const compressed: Buffer[] = [];
  for (let at = 8; at < data.length;) {
    const length = data.readUInt32BE(at), type = data.toString('latin1', at + 4, at + 8), chunk = data.subarray(at + 8, at + 8 + length);
    if (type === 'IHDR') {
      width = chunk.readUInt32BE(0);
      height = chunk.readUInt32BE(4);
      const depth = chunk[8], color = chunk[9], interlace = chunk[12];
      channels = color === 6 ? 4 : color === 2 ? 3 : 0;
      if (depth !== 8 || !channels || interlace !== 0) throw new Error('Unsupported PNG format.');
    } else if (type === 'IDAT') compressed.push(chunk);
    else if (type === 'IEND') break;
    at += 12 + length;
  }
  const raw = inflateSync(Buffer.concat(compressed)), stride = width * channels, rows = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)], line = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1)), out = y * stride;
    for (let x = 0; x < stride; x++) {
      const left = x >= channels ? rows[out + x - channels]! : 0, up = y > 0 ? rows[out - stride + x]! : 0, corner = y > 0 && x >= channels ? rows[out - stride + x - channels]! : 0;
      let value = line[x]!;
      if (filter === 1) value += left;
      else if (filter === 2) value += up;
      else if (filter === 3) value += (left + up) >> 1;
      else if (filter === 4) {
        const p = left + up - corner, pa = Math.abs(p - left), pb = Math.abs(p - up), pc = Math.abs(p - corner);
        value += pa <= pb && pa <= pc ? left : pb <= pc ? up : corner;
      }
      rows[out + x] = value & 0xff;
    }
  }
  if (channels === 4) return {width, height, pixels: rows};
  const pixels = Buffer.alloc(width * height * 4, 0xff);
  for (let i = 0, o = 0; i < rows.length; i += 3, o += 4) rows.copy(pixels, o, i, i + 3);
  return {width, height, pixels};
}

const chunkOf = (type: string, body: Buffer) => {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(body.length, 0);
  head.write(type, 4, 'latin1');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), body])) >>> 0, 0);
  return Buffer.concat([head, body, crc]);
};

export function encodePng({width, height, pixels}: Image): Buffer {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 6;
  const stride = width * 4, raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) pixels.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  return Buffer.concat([SIGNATURE, chunkOf('IHDR', header), chunkOf('IDAT', deflateSync(raw)), chunkOf('IEND', Buffer.alloc(0))]);
}
