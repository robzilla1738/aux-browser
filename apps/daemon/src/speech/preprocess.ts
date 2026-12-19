// Text preprocessing, LaTeX-to-speech conversion, WAV PCM parsing, and audio-energy-guided
// word-level forced alignment for Aux Read-Aloud TTS.

export interface SpeechWord {
  index: number;
  text: string;
  speakText: string;
  startOffset: number;
  endOffset: number;
  sentenceIndex: number;
}

export interface PreparedSpeech {
  spokenText: string;
  words: SpeechWord[];
  skippedCodeBlocks: number;
}

export interface WordTimingSpan {
  index: number;
  word: string;
  startOffset: number;
  endOffset: number;
  startMs: number;
  endMs: number;
}

const GREEK: Readonly<Record<string, string>> = {
  alpha: 'alpha', beta: 'beta', gamma: 'gamma', delta: 'delta', epsilon: 'epsilon',
  varepsilon: 'epsilon', zeta: 'zeta', eta: 'eta', theta: 'theta', iota: 'iota',
  kappa: 'kappa', lambda: 'lambda', mu: 'mu', nu: 'nu', xi: 'xi', pi: 'pi',
  rho: 'rho', sigma: 'sigma', tau: 'tau', upsilon: 'upsilon', phi: 'phi',
  varphi: 'phi', chi: 'chi', psi: 'psi', omega: 'omega',
  Gamma: 'capital gamma', Delta: 'capital delta', Theta: 'capital theta',
  Lambda: 'capital lambda', Pi: 'capital pi', Sigma: 'capital sigma',
  Phi: 'capital phi', Psi: 'capital psi', Omega: 'capital omega',
};

const SYMBOLS: Readonly<Record<string, string>> = {
  times: 'times', cdot: 'times', div: 'divided by', pm: 'plus or minus',
  mp: 'minus or plus', leq: 'less than or equal to', le: 'less than or equal to',
  geq: 'greater than or equal to', ge: 'greater than or equal to',
  neq: 'not equal to', ne: 'not equal to', approx: 'approximately equal to',
  equiv: 'equivalent to', infty: 'infinity', to: 'approaches', rightarrow: 'implies',
  Rightarrow: 'implies', leftarrow: 'from', leftrightarrow: 'if and only if',
  in: 'in', notin: 'not in', subset: 'subset of', subseteq: 'subset or equal to',
  cup: 'union', cap: 'intersection', forall: 'for all', exists: 'there exists',
  partial: 'partial', nabla: 'del', sum: 'the sum of', prod: 'the product of',
  int: 'the integral of', lim: 'the limit of', log: 'log', ln: 'natural log',
  sin: 'sine', cos: 'cosine', tan: 'tangent', exp: 'exponential',
  ldots: 'and so on', cdots: 'and so on', dots: 'and so on',
};

/** Converts common LaTeX math expressions into natural spoken English. */
export function latexToSpeech(tex: string): string {
  let out = tex.trim();
  // Unwrap \left / \right and formatting commands first.
  out = out.replace(/\\(?:left|right|big|Big|bigg|Bigg)\b/g, '');
  out = out.replace(/\\(?:text|mathrm|mathbf|mathit|operatorname)\{([^{}]*)\}/g, ' $1 ');
  // Fractions: iterate a few passes for nested \frac{a}{b}.
  for (let pass = 0; pass < 3; pass++) {
    const next = out.replace(/\\(?:d?frac)\{([^{}]*)\}\{([^{}]*)\}/g, ' $1 over $2 ');
    if (next === out) break;
    out = next;
  }
  // Roots: \sqrt[n]{x} and \sqrt{x}.
  out = out.replace(/\\sqrt\[([^\]]+)\]\{([^{}]*)\}/g, ' root $1 of $2 ');
  out = out.replace(/\\sqrt\{([^{}]*)\}/g, ' square root of $1 ');
  // Superscripts and subscripts.
  out = out.replace(/\^\{2\}|\^2(?![0-9])/g, ' squared ');
  out = out.replace(/\^\{3\}|\^3(?![0-9])/g, ' cubed ');
  out = out.replace(/\^\{([^{}]+)\}/g, ' to the power of $1 ');
  out = out.replace(/\^([A-Za-z0-9])/g, ' to the power of $1 ');
  out = out.replace(/_\{([^{}]+)\}/g, ' sub $1 ');
  out = out.replace(/_([A-Za-z0-9])/g, ' sub $1 ');
  // Named LaTeX commands.
  out = out.replace(/\\([A-Za-z]+)/g, (_, name: string) => {
    if (GREEK[name]) return ` ${GREEK[name]} `;
    if (SYMBOLS[name]) return ` ${SYMBOLS[name]} `;
    return ' ';
  });
  // Basic operators.
  out = out
    .replace(/\s*=\s*/g, ' equals ')
    .replace(/\s*\+\s*/g, ' plus ')
    .replace(/(?<=\S)\s*-\s*(?=\S)/g, ' minus ')
    .replace(/\s*<\s*/g, ' less than ')
    .replace(/\s*>\s*/g, ' greater than ')
    .replace(/[{}\\]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return out;
}

interface TextSegment {
  display: string;
  spoken: string;
  startOffset: number;
  endOffset: number;
}

/** Prepares Markdown for read-aloud TTS: skips fenced code blocks by default, translates LaTeX math,
 * and maps every spoken word back to its character range in the original input. */
export function prepareForSpeech(
  markdown: string,
  options: {skipCodeBlocks?: boolean; readMath?: boolean} = {},
): PreparedSpeech {
  const skipCodeBlocks = options.skipCodeBlocks ?? true;
  const readMath = options.readMath ?? true;
  let skippedCodeBlocks = 0;
  const segments: TextSegment[] = [];

  // Tokenize fenced code blocks, display math, inline math, markdown links, inline code, and plain text.
  const tokenPattern = /(```[\s\S]*?```|~~~[\s\S]*?~~~|\$\$[\s\S]+?\$\$|(?<!\\)\$(?!\s)([^$\n]+?)(?<!\s)\$|\[([^\]]+)\]\([^)]+\)|`([^`\n]+)`|【[^】]*】)/g;
  let cursor = 0;
  let match: RegExpExecArray | null;

  const pushPlain = (raw: string, baseOffset: number) => {
    const cleaned = raw
      .replace(/^#{1,6}\s+/gm, '')
      .replace(/^\s*[-*+]\s+/gm, '')
      .replace(/^\s*>\s?/gm, '')
      .replace(/(\*\*|__|\*|~~)/g, '');
    if (cleaned.trim()) {
      segments.push({display: cleaned, spoken: cleaned, startOffset: baseOffset, endOffset: baseOffset + raw.length});
    }
  };

  while ((match = tokenPattern.exec(markdown)) !== null) {
    if (match.index > cursor) pushPlain(markdown.slice(cursor, match.index), cursor);
    const full = match[0]!;
    const start = match.index;
    const end = start + full.length;

    if (full.startsWith('```') || full.startsWith('~~~')) {
      if (skipCodeBlocks) {
        skippedCodeBlocks += 1;
      } else {
        const inner = full.replace(/^(?:```|~~~)[^\n]*\n?/, '').replace(/(?:```|~~~)$/, '').trim();
        if (inner) segments.push({display: inner, spoken: inner, startOffset: start, endOffset: end});
      }
    } else if (full.startsWith('$$') && full.endsWith('$$')) {
      const tex = full.slice(2, -2);
      const spoken = readMath ? latexToSpeech(tex) : tex;
      if (spoken) segments.push({display: spoken, spoken, startOffset: start, endOffset: end});
    } else if (match[2] !== undefined) {
      const spoken = readMath ? latexToSpeech(match[2]) : match[2];
      if (spoken) segments.push({display: spoken, spoken, startOffset: start, endOffset: end});
    } else if (match[3] !== undefined) {
      // Markdown link [label](url): speak only the label.
      segments.push({display: match[3], spoken: match[3], startOffset: start + 1, endOffset: start + 1 + match[3].length});
    } else if (match[4] !== undefined) {
      // Inline code: speak short identifiers cleanly, skip long inline snippets only if huge.
      const inline = match[4].trim();
      if (inline) segments.push({display: inline, spoken: inline, startOffset: start + 1, endOffset: start + 1 + inline.length});
    }
    // Citation brackets 【...】 are silently omitted from speech.
    cursor = end;
  }
  if (cursor < markdown.length) pushPlain(markdown.slice(cursor), cursor);

  const words: SpeechWord[] = [];
  let sentenceIndex = 0;
  const wordRegex = /\S+/g;

  for (const seg of segments) {
    let wordMatch: RegExpExecArray | null;
    wordRegex.lastIndex = 0;
    const segLen = Math.max(1, seg.spoken.length);
    const origLen = Math.max(1, seg.endOffset - seg.startOffset);
    while ((wordMatch = wordRegex.exec(seg.spoken)) !== null) {
      const rawWord = wordMatch[0]!;
      const speakText = rawWord.replace(/^["'([{]+|["')\]}]+$/g, '') || rawWord;
      if (!/[A-Za-z0-9\p{L}\p{N}]/u.test(speakText)) continue;
      const ratioStart = wordMatch.index / segLen;
      const ratioEnd = (wordMatch.index + rawWord.length) / segLen;
      const startOffset = seg.startOffset + Math.floor(ratioStart * origLen);
      const endOffset = Math.min(seg.endOffset, Math.max(startOffset + 1, seg.startOffset + Math.ceil(ratioEnd * origLen)));
      words.push({index: words.length, text: rawWord, speakText, startOffset, endOffset, sentenceIndex});
      if (/[.!?]["')\]]*$/.test(rawWord)) sentenceIndex += 1;
    }
  }

  return {
    spokenText: words.map(word => word.text).join(' '),
    words,
    skippedCodeBlocks,
  };
}

/** Parses an uncompressed 16-bit mono/stereo RIFF WAVE buffer into mono Int16 PCM + sample rate. */
export function parseWavPcm(buffer: Buffer): {pcm: Int16Array; sampleRate: number; channels: number; durationMs: number} | undefined {
  if (buffer.length < 44) return undefined;
  if (buffer.toString('ascii', 0, 4) !== 'RIFF' || buffer.toString('ascii', 8, 12) !== 'WAVE') return undefined;
  let offset = 12;
  let audioFormat = 1;
  let channels = 1;
  let sampleRate = 22050;
  let bitsPerSample = 16;
  let dataStart = -1;
  let dataSize = 0;

  while (offset + 8 <= buffer.length) {
    const id = buffer.toString('ascii', offset, offset + 4);
    const size = buffer.readUInt32LE(offset + 4);
    const body = offset + 8;
    if (id === 'fmt ' && body + 16 <= buffer.length) {
      audioFormat = buffer.readUInt16LE(body);
      channels = buffer.readUInt16LE(body + 2);
      sampleRate = buffer.readUInt32LE(body + 4);
      bitsPerSample = buffer.readUInt16LE(body + 14);
    } else if (id === 'data') {
      dataStart = body;
      dataSize = Math.min(size, buffer.length - body);
      break;
    }
    offset = body + size + (size % 2);
  }

  if (audioFormat !== 1 || bitsPerSample !== 16 || dataStart < 0 || channels < 1 || sampleRate < 1) return undefined;
  const frameBytes = channels * 2;
  const frames = Math.floor(dataSize / frameBytes);
  const pcm = new Int16Array(frames);
  for (let i = 0; i < frames; i++) {
    let sum = 0;
    for (let ch = 0; ch < channels; ch++) {
      sum += buffer.readInt16LE(dataStart + i * frameBytes + ch * 2);
    }
    pcm[i] = Math.round(sum / channels);
  }
  return {pcm, sampleRate, channels, durationMs: Math.round((frames / sampleRate) * 1000)};
}

/** Encodes mono 16-bit PCM samples as a standard RIFF WAVE buffer. */
export function encodeWavPcm(pcm: Int16Array, sampleRate: number): Buffer {
  const dataBytes = pcm.length * 2;
  const out = Buffer.allocUnsafe(44 + dataBytes);
  out.write('RIFF', 0, 'ascii');
  out.writeUInt32LE(36 + dataBytes, 4);
  out.write('WAVE', 8, 'ascii');
  out.write('fmt ', 12, 'ascii');
  out.writeUInt32LE(16, 16);
  out.writeUInt16LE(1, 20);
  out.writeUInt16LE(1, 22);
  out.writeUInt32LE(sampleRate, 24);
  out.writeUInt32LE(sampleRate * 2, 28);
  out.writeUInt16LE(2, 32);
  out.writeUInt16LE(16, 34);
  out.write('data', 36, 'ascii');
  out.writeUInt32LE(dataBytes, 40);
  for (let i = 0; i < pcm.length; i++) out.writeInt16LE(pcm[i]!, 44 + i * 2);
  return out;
}

/** Rough syllable + punctuation pause weight for aligning words against spoken duration. */
function wordWeight(word: string): {speak: number; pause: number} {
  const clean = word.toLowerCase().replace(/[^a-z0-9]/g, '');
  const vowels = clean.match(/[aeiouy]+/g)?.length ?? 0;
  const syllables = Math.max(1, vowels, Math.ceil(clean.length / 3.5));
  const speak = 0.6 + syllables * 0.9;
  const pause = /[.!?]["')\]]*$/.test(word) ? 2.6 : /[,;:]["')\]]*$/.test(word) ? 1.2 : 0.2;
  return {speak, pause};
}

/** Finds leading/trailing active audio window in PCM so alignment excludes silence padding. */
function activeAudioWindow(pcm: Int16Array, sampleRate: number): {startMs: number; endMs: number} {
  const frameSamples = Math.max(1, Math.floor((sampleRate * 10) / 1000));
  const frameCount = Math.floor(pcm.length / frameSamples);
  const totalMs = Math.round((pcm.length / sampleRate) * 1000);
  if (frameCount === 0) return {startMs: 0, endMs: totalMs};

  const rms: number[] = [];
  let peak = 0;
  for (let f = 0; f < frameCount; f++) {
    let sumSq = 0;
    const base = f * frameSamples;
    for (let s = 0; s < frameSamples; s++) {
      const sample = pcm[base + s]! / 32768;
      sumSq += sample * sample;
    }
    const level = Math.sqrt(sumSq / frameSamples);
    rms.push(level);
    if (level > peak) peak = level;
  }
  const threshold = Math.max(0.008, peak * 0.05);
  let first = 0;
  while (first < frameCount && rms[first]! < threshold) first++;
  let last = frameCount - 1;
  while (last > first && rms[last]! < threshold) last--;
  if (first >= frameCount) return {startMs: 0, endMs: totalMs};
  return {
    startMs: Math.max(0, first * 10 - 15),
    endMs: Math.min(totalMs, (last + 1) * 10 + 15),
  };
}

/** Computes word-level timing spans aligned to the actual spoken audio window. */
export function estimateWordSpans(
  words: readonly SpeechWord[],
  durationMs: number,
  pcm?: Int16Array,
  sampleRate?: number,
): WordTimingSpan[] {
  if (!words.length || durationMs <= 0) return [];
  const window = pcm && sampleRate ? activeAudioWindow(pcm, sampleRate) : {startMs: 0, endMs: durationMs};
  const spanDuration = Math.max(1, window.endMs - window.startMs);
  const weights = words.map(word => wordWeight(word.text));
  const totalWeight = weights.reduce((sum, item, idx) => sum + item.speak + (idx < weights.length - 1 ? item.pause : 0), 0);

  const spans: WordTimingSpan[] = [];
  let acc = 0;
  for (let i = 0; i < words.length; i++) {
    const word = words[i]!;
    const weight = weights[i]!;
    const startMs = Math.round(window.startMs + (acc / totalWeight) * spanDuration);
    acc += weight.speak;
    const endMs = Math.max(startMs + 20, Math.round(window.startMs + (acc / totalWeight) * spanDuration));
    if (i < words.length - 1) acc += weight.pause;
    spans.push({
      index: word.index,
      word: word.text,
      startOffset: word.startOffset,
      endOffset: word.endOffset,
      startMs,
      endMs: Math.min(durationMs, endMs),
    });
  }
  return spans;
}
