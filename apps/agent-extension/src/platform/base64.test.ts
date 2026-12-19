// Native Base64 encoding/decoding (Uint8Array.prototype.toBase64 / Uint8Array.fromBase64),
// multiple-of-3 chunk boundary invariants, yielding cadence, and fallback path parity.
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {BASE64_CHUNK_BYTES, base64ToBytes, blobToBase64, bytesToBase64, bytesToBase64Chunked} from './base64.ts';

const patternBytes = (length: number): Uint8Array<ArrayBuffer> => {
  const bytes = new Uint8Array(length);
  for (let i = 0; i < length; i++) bytes[i] = (i * 37 + 13) & 0xff;
  return bytes;
};

const refEncode = (bytes: Uint8Array): string => Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64');

function withoutNativeBase64<T>(work: () => T): T {
  const protoDesc = Object.getOwnPropertyDescriptor(Uint8Array.prototype, 'toBase64');
  const ctorDesc = Object.getOwnPropertyDescriptor(Uint8Array, 'fromBase64');
  Object.defineProperty(Uint8Array.prototype, 'toBase64', {value: undefined, configurable: true, writable: true});
  Object.defineProperty(Uint8Array, 'fromBase64', {value: undefined, configurable: true, writable: true});
  const restore = () => {
    if (protoDesc) Object.defineProperty(Uint8Array.prototype, 'toBase64', protoDesc);
    else delete (Uint8Array.prototype as {toBase64?: unknown}).toBase64;
    if (ctorDesc) Object.defineProperty(Uint8Array, 'fromBase64', ctorDesc);
    else delete (Uint8Array as {fromBase64?: unknown}).fromBase64;
  };
  let result: T;
  try {
    result = work();
  } catch (error) {
    restore();
    throw error;
  }
  if (result instanceof Promise) {
    return result.finally(restore) as T;
  }
  restore();
  return result;
}

test('bytesToBase64 and base64ToBytes match Buffer across lengths, all 256 bytes, subarrays, and unpadded input', () => {
  for (const length of [0, 1, 2, 3, 4, 5, 6, 7, 15, 16, 17, 255, 256, 257]) {
    const bytes = patternBytes(length);
    const encoded = bytesToBase64(bytes);
    assert.equal(encoded, refEncode(bytes), `length=${length}`);
    assert.deepEqual(base64ToBytes(encoded), bytes, `roundtrip length=${length}`);
  }

  // Full 0x00..0xFF byte range.
  const allBytes = Uint8Array.from({length: 256}, (_, i) => i);
  const allEncoded = bytesToBase64(allBytes);
  assert.equal(allEncoded, refEncode(allBytes));
  assert.deepEqual(base64ToBytes(allEncoded), allBytes);

  // Subarray view with non-zero byteOffset and trailing bytes.
  const backing = patternBytes(32);
  const slice = backing.subarray(5, 22);
  assert.equal(bytesToBase64(slice), refEncode(slice));
  assert.deepEqual(base64ToBytes(bytesToBase64(slice)), new Uint8Array(slice));

  // Unpadded and whitespace-containing Base64 decode identically to Buffer.
  for (const [input, expected] of [
    ['', []],
    ['YQ', [0x61]],
    ['YWI', [0x61, 0x62]],
    ['YWJj', [0x61, 0x62, 0x63]],
    [' aGVs\nbG8= ', [0x68, 0x65, 0x6c, 0x6c, 0x6f]],
  ] as const) {
    assert.deepEqual([...base64ToBytes(input)], [...expected], `decode ${JSON.stringify(input)}`);
  }
});

test('bytesToBase64Chunked and blobToBase64 preserve exact output and yield cadence across chunk boundaries', async () => {
  assert.equal(BASE64_CHUNK_BYTES % 3, 0, 'default chunk size must be a multiple of 3');

  const chunkSize = 30;
  const cases: Array<[length: number, expectedYields: number]> = [
    [0, 0],
    [1, 0],
    [2, 0],
    [3, 0],
    [4, 0],
    [5, 0],
    [6, 0],
    [chunkSize - 1, 0],
    [chunkSize, 0],
    [chunkSize + 1, 1],
    [2 * chunkSize, 1],
    [2 * chunkSize + 1, 2],
    [2 * chunkSize + 2, 2],
  ];

  for (const [length, expectedYields] of cases) {
    const bytes = patternBytes(length);
    const expected = refEncode(bytes);

    let chunkYields = 0;
    const fromBytes = await bytesToBase64Chunked(bytes, chunkSize, async () => {
      chunkYields++;
    });
    assert.equal(fromBytes, expected, `bytesToBase64Chunked length=${length}`);
    assert.equal(chunkYields, expectedYields, `bytesToBase64Chunked yields length=${length}`);

    let blobYields = 0;
    const fromBlob = await blobToBase64(new Blob([bytes]), chunkSize, async () => {
      blobYields++;
    });
    assert.equal(fromBlob, expected, `blobToBase64 length=${length}`);
    assert.equal(blobYields, expectedYields, `blobToBase64 yields length=${length}`);
  }

  // Non-multiple-of-3 chunk sizes are aligned down to a multiple of 3 (min 3) so no mid-stream `=` padding occurs.
  const payload = patternBytes(107);
  const expectedPayload = refEncode(payload);
  for (const weirdChunk of [0, 1, 2, 4, 5, 7, 10, 17, 31, 100]) {
    assert.equal(await bytesToBase64Chunked(payload, weirdChunk, async () => {}), expectedPayload, `bytes chunk=${weirdChunk}`);
    assert.equal(await blobToBase64(new Blob([payload]), weirdChunk, async () => {}), expectedPayload, `blob chunk=${weirdChunk}`);
  }
});

test('blobToBase64 matches Buffer around default BASE64_CHUNK_BYTES and guards mid-read size changes', async () => {
  for (const length of [BASE64_CHUNK_BYTES - 1, BASE64_CHUNK_BYTES, BASE64_CHUNK_BYTES + 1, 2 * BASE64_CHUNK_BYTES + 2]) {
    const bytes = patternBytes(length);
    let yields = 0;
    const encoded = await blobToBase64(new Blob([bytes]), BASE64_CHUNK_BYTES, async () => {
      yields++;
    });
    assert.equal(encoded, refEncode(bytes), `default chunk length=${length}`);
    const expectedYields = length <= BASE64_CHUNK_BYTES ? 0 : Math.ceil(length / BASE64_CHUNK_BYTES) - 1;
    assert.equal(yields, expectedYields, `default chunk yields length=${length}`);
  }

  // A Blob whose slice returns fewer bytes than expected (e.g. concurrently truncated file) throws instead of emitting corrupt mid-padding.
  const mutatingBlob = {
    size: 100,
    arrayBuffer: async () => new ArrayBuffer(100),
    slice: (_start?: number, _end?: number) => new Blob([new Uint8Array(10)]),
  } as unknown as Blob;
  await assert.rejects(() => blobToBase64(mutatingBlob, 30, async () => {}), /size changed/);

  // A Blob with an own arrayBuffer override uses that override instead of bypassing it via slice().
  const customBytes = patternBytes(65);
  const customBlob = Object.assign(new Blob([new Uint8Array(65)]), {
    arrayBuffer: async () => customBytes.buffer.slice(0),
  });
  assert.equal(await blobToBase64(customBlob, 30, async () => {}), refEncode(customBytes));
});

test('fallback path without Uint8Array toBase64/fromBase64 matches Buffer across small, multi-piece, and chunked payloads', async () => {
  const fallbackPiece = 3 * 0x2000;
  await withoutNativeBase64(async () => {
    for (const length of [0, 1, 2, 3, 4, 5, 6, 256, fallbackPiece - 1, fallbackPiece, fallbackPiece + 1, 2 * fallbackPiece + 2]) {
      const bytes = patternBytes(length);
      const expected = refEncode(bytes);
      const encoded = bytesToBase64(bytes);
      assert.equal(encoded, expected, `fallback encode length=${length}`);
      assert.deepEqual(base64ToBytes(encoded), bytes, `fallback decode length=${length}`);
    }

    const backing = patternBytes(64);
    const view = backing.subarray(7, 50);
    assert.equal(bytesToBase64(view), refEncode(view));

    const chunkedInput = patternBytes(2 * fallbackPiece + 5);
    let yields = 0;
    const encodedChunked = await blobToBase64(new Blob([chunkedInput]), fallbackPiece, async () => {
      yields++;
    });
    assert.equal(encodedChunked, refEncode(chunkedInput));
    assert.equal(yields, 2);
  });
});
