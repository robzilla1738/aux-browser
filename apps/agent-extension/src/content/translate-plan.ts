import {supportedLanguage} from '../worker/languages.ts';

export const ERRORS = {
  unavailable: 'Chrome Translator is not available in this browser.',
  undetected: 'Could not detect a Chrome Translator-supported source language.',
  noText: 'Could not find text to translate on this page.',
  unsupported: (source: string, target: string) => `Chrome Translator does not support ${source} to ${target}.`,
};
export const DETECT_CHARS = 20_000;

export type Language = {code: string; displayName: string};
export const languageObject = (code: string): Language => ({code, displayName: new Intl.DisplayNames([code], {type: 'language'}).of(code) ?? code});
/** The code in what a frame sends: a language object, or a bare code. */
export const codeOf = (language: unknown): string | undefined => (typeof language === 'string' ? language : typeof (language as Partial<Language> | null)?.code === 'string' ? (language as Language).code : undefined);
/** The pill's SYNC for a status from the worker (codes): every field, the languages as objects, as the frame replaces its whole state. */
export function statusSync({targetLanguage, sourceLanguage, ...rest}: {targetLanguage: string; sourceLanguage?: string} & Record<string, unknown>) {
  return {type: 'TRANSLATE_STATUS_SYNC', ...rest, targetLanguage: languageObject(targetLanguage), ...(sourceLanguage ? {sourceLanguage: languageObject(sourceLanguage)} : {})};
}
export const BATCH = {units: 20, chars: 1_000};

/** The source language: the one given, else the one detected, else the document's; it must be one of the 39. */
export function sourceLanguage(given: string | undefined, detected: string | undefined, documentLanguage: string | undefined): string {
  for (const candidate of [given, detected, documentLanguage]) {
    const supported = candidate ? supportedLanguage(candidate) : undefined;
    if (supported) return supported;
    // A language that was named but is not offered is an error, not a reason to guess from the next source.
    if (candidate === given && given) break;
  }
  throw new Error(ERRORS.undetected);
}

/** Units in document order, in batches of at most 20 units and about 1,000 characters: a batch closes before the unit that would pass either. */
export function batches<Unit extends {text: string}>(units: Unit[]): Unit[][] {
  const all: Unit[][] = [];
  let batch: Unit[] = [];
  let chars = 0;
  for (const unit of units) {
    if (batch.length && (batch.length >= BATCH.units || chars + unit.text.length > BATCH.chars)) {
      all.push(batch);
      batch = [];
      chars = 0;
    }
    batch.push(unit);
    chars += unit.text.length;
  }
  if (batch.length) all.push(batch);
  return all;
}

/** A sentence's translation in its order: plain text, or an inline part (its index in the original). */
export type Piece = {text: string; part?: number};
export type Cut = {pieces: Piece[]; missing: number[]};

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** Every place `text` occurs in `sentence`, ignoring case; then, if none, a looser search that lets punctuation and spacing differ between its words. */
function occurrences(sentence: string, text: string): {at: number; length: number}[] {
  const find = (pattern: RegExp) => [...sentence.matchAll(pattern)].map(found => ({at: found.index, length: found[0].length}));
  const exact = find(new RegExp(escape(text), 'gi'));
  if (exact.length) return exact;
  const words = text.match(/[\p{L}\p{N}]+/gu);
  return words ? find(new RegExp(words.map(escape).join('[^\\p{L}\\p{N}]+'), 'giu')) : [];
}

export function cutSentence(sentence: string, parts: {text: string; position: number}[]): Cut {
  const placed: {part: number; at: number; length: number}[] = [];
  const missing: number[] = [];
  const order = parts.map((part, index) => ({...part, index})).sort((a, b) => b.text.length - a.text.length);
  for (const {text, position, index} of order) {
    const free = text.trim() ? occurrences(sentence, text.trim()).filter(found => !placed.some(other => found.at < other.at + other.length && other.at < found.at + found.length)) : [];
    const nearest = free.sort((a, b) => Math.abs(a.at / sentence.length - position) - Math.abs(b.at / sentence.length - position))[0];
    if (nearest) placed.push({part: index, ...nearest});
    else missing.push(index);
  }
  placed.sort((a, b) => a.at - b.at);
  const pieces: Piece[] = [];
  let from = 0;
  for (const {part, at, length} of placed) {
    if (at > from) pieces.push({text: sentence.slice(from, at)});
    pieces.push({text: sentence.slice(at, at + length), part});
    from = at + length;
  }
  if (from < sentence.length) pieces.push({text: sentence.slice(from)});
  return {pieces, missing: missing.sort((a, b) => a - b)};
}
