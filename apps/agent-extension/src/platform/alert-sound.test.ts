// The sounds the browser plays through the system's sound server (alert-sound.ts): what goes as it is, what is
// decoded to WAV first, and the WAV file itself.
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {encodeWav, fromBase64, systemSound, toBase64} from './alert-sound.ts';

test('a sound of a kind the system reads is handed over untouched, and nothing is decoded', async () => {
  for (const mimeType of ['audio/wav', 'audio/mpeg', 'audio/mp4', 'audio/aac']) {
    const sound = {mimeType, data: 'QUJD'};
    assert.equal(await systemSound(sound, () => Promise.reject(new Error('decoded'))), sound);
  }
});

test('OGG and WebM are decoded and handed over as a 16-bit WAV of the same audio', async () => {
  const decoded: number[][] = [];
  const pcm = {sampleRate: 8000, channels: [Float32Array.of(0, 1, -1, 0.5), Float32Array.of(0, -1, 1, 2)]};
  for (const mimeType of ['audio/ogg', 'audio/webm']) {
    const made = await systemSound({mimeType, data: toBase64(Uint8Array.of(1, 2, 3))}, async bytes => (decoded.push([...new Uint8Array(bytes)]), pcm));
    assert.equal(made.mimeType, 'audio/wav');
    const file = fromBase64(made.data), view = new DataView(file.buffer);
    const text = (at: number) => String.fromCharCode(...file.subarray(at, at + 4));
    assert.deepEqual([text(0), text(8), text(12), text(36)], ['RIFF', 'WAVE', 'fmt ', 'data']);
    // PCM, two channels, 8 kHz, 32,000 bytes a second, 4 bytes a frame, 16 bits; 16 bytes of samples in a 60-byte file.
    assert.deepEqual([view.getUint16(20, true), view.getUint16(22, true), view.getUint32(24, true), view.getUint32(28, true), view.getUint16(32, true), view.getUint16(34, true), view.getUint32(40, true), view.getUint32(4, true), file.length], [1, 2, 8000, 32_000, 4, 16, 16, 52, 60]);
    // Interleaved left then right; full scale is kept and anything beyond it is clipped.
    assert.deepEqual(Array.from({length: 8}, (_, index) => view.getInt16(44 + index * 2, true)), [0, 0, 32_767, -32_768, -32_768, 32_767, 16_384, 32_767]);
  }
  assert.deepEqual(decoded, [[1, 2, 3], [1, 2, 3]]);
});

test('a sound that cannot be decoded is a failure, and audio with no samples is an empty WAV', async () => {
  await assert.rejects(systemSound({mimeType: 'audio/ogg', data: 'AA=='}, () => Promise.reject(new Error('Unable to decode audio data'))), /Unable to decode/);
  assert.equal(encodeWav({sampleRate: 44_100, channels: [new Float32Array(0)]}).length, 44);
});
