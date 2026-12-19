import {readFileSync} from 'node:fs';
import os from 'node:os';

const PREFERENCES = '/Library/Preferences/SystemConfiguration/preferences.plist';
const ENTITIES: Record<string, string> = {amp: '&', lt: '<', gt: '>', quot: '"', apos: "'"};
const HIDDEN = /[\p{C}\u2028\u2029\u115F\u1160\u3164\uFFA0]/gu;
const graphemes = new Intl.Segmenter(undefined, {granularity: 'grapheme'});
/** A device's name as Aux shows it and sends it: without HIDDEN, trimmed, and cut at a whole character to at most 64 UTF-16
 * units. Empty when nothing is left. */
export function deviceLabel(name: string): string {
  let label = '';
  for (const {segment} of graphemes.segment(name.replace(HIDDEN, '').trim())) {
    if (label.length + segment.length > 64) break;
    label += segment;
  }
  return label.trimEnd();
}

/** The Computer Name in an XML preferences plist (System › System › ComputerName), or null. */
export function computerName(plist: string): string | null {
  const system = /<key>System<\/key>\s*<dict>[\s\S]*?<key>System<\/key>\s*<dict>([\s\S]*?)<\/dict>/.exec(plist)?.[1];
  const raw = system && /<key>ComputerName<\/key>\s*<string>([^<]*)<\/string>/.exec(system)?.[1];
  const name = raw?.replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (whole, entity: string) => entity[0] === '#'
    ? String.fromCodePoint(entity[1]?.toLowerCase() === 'x' ? parseInt(entity.slice(2), 16) : parseInt(entity.slice(1), 10))
    : ENTITIES[entity] ?? whole);
  return (name && deviceLabel(name)) || null;
}

/** The host name without its network suffix, or "Mac". */
export const hostName = (hostname = os.hostname()) => hostname.replace(/\.(local|lan|home)$/i, '') || 'Mac';

let cached: string | undefined;
/** This Mac's name: its Computer Name where macOS has one, else its host name. Read once per process. */
export function macName({platform = process.platform, read = () => readFileSync(PREFERENCES, 'utf8'), hostname = () => os.hostname()} = {}): string {
  if (cached !== undefined) return cached;
  let name: string | null = null;
  if (platform === 'darwin') try { name = computerName(read()); } catch {}
  return cached = name ?? hostName(hostname());
}
