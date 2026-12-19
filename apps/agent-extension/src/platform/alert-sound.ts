// Aux's short sounds as the browser plays them: chrome.auxBrowserPreferences.playAlertSound hands one file to the system's
// sound server, so Aux opens no audio device. (Web audio starts audio from Aux itself, and macOS then asks for the microphone
// whenever the output device also has inputs.) The system reads WAV, MP3, M4A and AAC; a sound of another kind (OGG, WebM)
// is decoded here, with no audio device, and handed over as WAV.

import {base64ToBytes, bytesToBase64} from './base64.ts';

export type SoundData = {mimeType: string; data: string};
/** Decoded audio: one Float32Array of samples per channel. */
export type Pcm = {sampleRate: number; channels: Float32Array[]};

/** The types the system's sound server reads as they are. */
export const SYSTEM_SOUND_TYPES: ReadonlySet<string> = new Set(['audio/wav', 'audio/mpeg', 'audio/mp4', 'audio/aac']);

export const toBase64 = bytesToBase64;
export const fromBase64 = base64ToBytes;

/** A 16-bit PCM WAV file of the audio, its channels interleaved. */
export function encodeWav({sampleRate, channels}: Pcm): Uint8Array {
  const frames = channels[0]?.length ?? 0, width = channels.length * 2, size = frames * width;
  const view = new DataView(new ArrayBuffer(44 + size));
  const text = (at: number, value: string) => [...value].forEach((character, index) => view.setUint8(at + index, character.charCodeAt(0)));
  text(0, 'RIFF');
  view.setUint32(4, 36 + size, true);
  text(8, 'WAVEfmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, channels.length, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * width, true);
  view.setUint16(32, width, true);
  view.setUint16(34, 16, true);
  text(36, 'data');
  view.setUint32(40, size, true);
  for (let frame = 0; frame < frames; frame++) {
    channels.forEach((samples, channel) => {
      const sample = Math.max(-1, Math.min(1, samples[frame] ?? 0));
      view.setInt16(44 + frame * width + channel * 2, Math.round(sample * (sample < 0 ? 0x8000 : 0x7fff)), true);
    });
  }
  return new Uint8Array(view.buffer);
}

/** The sound as the system can play it: itself, or a WAV of what `decode` makes of it. */
export async function systemSound(sound: SoundData, decode: (bytes: ArrayBuffer) => Promise<Pcm>): Promise<SoundData> {
  if (SYSTEM_SOUND_TYPES.has(sound.mimeType)) return sound;
  return {mimeType: 'audio/wav', data: toBase64(encodeWav(await decode(fromBase64(sound.data).buffer)))};
}

/** The browser's own decoder. An offline context renders to memory: no audio device is opened. */
export async function decodeAudio(bytes: ArrayBuffer): Promise<Pcm> {
  const audio = await new OfflineAudioContext(1, 1, 44_100).decodeAudioData(bytes);
  return {sampleRate: audio.sampleRate, channels: Array.from({length: audio.numberOfChannels}, (_, channel) => audio.getChannelData(channel))};
}

/** One of Aux's packaged sounds, read from its address. */
export async function packagedSound(url: string): Promise<SoundData> {
  const reply = await fetch(url);
  if (!reply.ok) throw new Error(`The sound could not be read: ${reply.status}`);
  return {mimeType: 'audio/wav', data: toBase64(new Uint8Array(await reply.arrayBuffer()))};
}
