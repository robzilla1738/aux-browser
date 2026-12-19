import {isIP} from 'node:net';

export const IMAGE_PLACEHOLDER = '{image}', NO_IMAGE_WORDS = 'the selected image';
const MAX_PREVIEW_BYTES = 5 * 1024 * 1024, PREVIEW_TIMEOUT_MS = 30_000, MAX_REDIRECTS = 5;
const ZERO_USAGE = {input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0}};

type Element = {selector: string; tagName: string; role?: string; text?: string; alt?: string; src?: string; href?: string};
export type Selection = {text: string; selectionKind: 'text' | 'region'; sourceKind?: string; code?: {kind: string; codexPrompt: string}; previewImage?: string;
  elementSummary?: string; elements?: Element[]};
export type Entry = {role: 'user' | 'assistant'; content: string};
type Part = {type: string; text?: string; textSignature?: string};

/** The popup shows one answer. Keep code and whitespace verbatim, including literal examples of provider
 * directives. The phase belongs to the provider's text signature, never to the words in the answer. */
export function overlayAnswer(reply?: {content?: Part[]}): string {
  const plain: string[] = [], final: string[] = [];
  for (const part of reply?.content ?? []) {
    if (part.type !== 'text' || !part.text) continue;
    let phase: unknown;
    if (part.textSignature?.startsWith('{')) {
      try { phase = JSON.parse(part.textSignature).phase; } catch { /* Opaque provider signature. */ }
    }
    if (phase === 'final_answer') final.push(part.text);
    else if (phase !== 'commentary') plain.push(part.text);
  }
  return (final.length ? final : plain).join('\n\n');
}
type Image = {type: 'image'; data: string; mimeType: string};
/** Whether the account's network permission allows an address (the lasso has no chat); an `ask` counts as refused. */
export type PreviewGate = (url: string) => boolean | Promise<boolean>;

const escape = (value: string) => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
const block = (tag: string, value: string | undefined) => value ? [`<${tag}>`, escape(value), `</${tag}>`] : [];

/** The image type by its bytes: PNG, JPEG, GIF or WebP. */
export function sniffImage(bytes: Uint8Array): string | undefined {
  const at = (offset: number, ...expected: number[]) => expected.every((byte, index) => bytes[offset + index] === byte);
  if (at(0, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return 'image/png';
  if (at(0, 0xff, 0xd8, 0xff)) return 'image/jpeg';
  if (at(0, 0x47, 0x49, 0x46, 0x38) && (bytes[4] === 0x37 || bytes[4] === 0x39) && bytes[5] === 0x61) return 'image/gif';
  if (at(0, 0x52, 0x49, 0x46, 0x46) && at(8, 0x57, 0x45, 0x42, 0x50)) return 'image/webp';
  return undefined;
}

const imagePart = (bytes: Uint8Array): Image | undefined => {
  const mimeType = sniffImage(bytes);
  return mimeType ? {type: 'image', data: Buffer.from(bytes).toString('base64'), mimeType} : undefined;
};

/** A loopback, link-local, private or unique-local address (IPv4, IPv6, or IPv4 mapped into IPv6). */
export function isPrivateAddress(address: string): boolean {
  const mapped = address.toLowerCase().match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (mapped) return isPrivateAddress(mapped[1]!);
  if (isIP(address) === 4) {
    const [a, b] = address.split('.').map(Number) as [number, number];
    return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
  }
  const lower = address.toLowerCase();
  return lower === '::' || lower === '::1' || /^fe[89ab]/.test(lower) || /^f[cd]/.test(lower);
}

/** An http(s) preview's bytes, fetched under D20's rules; undefined on any refusal or failure. */
export async function fetchPreview(href: string, permit: PreviewGate | undefined, fetcher: typeof fetch = fetch): Promise<Uint8Array | undefined> {
  if (!permit) return undefined;
  const signal = AbortSignal.timeout(PREVIEW_TIMEOUT_MS);
  try {
    let target = new URL(href);
    for (let redirects = 0; ; redirects++) {
      if (target.protocol !== 'http:' && target.protocol !== 'https:') return undefined;
      if (!await permit(target.href)) return undefined;
      const response = await fetcher(target, {redirect: 'manual', signal});
      const location = response.status >= 300 && response.status < 400 ? response.headers.get('location') : null;
      if (location) {
        await response.body?.cancel();
        if (redirects >= MAX_REDIRECTS) return undefined;
        target = new URL(location, target);
        continue;
      }
      if (!response.ok || Number(response.headers.get('content-length') ?? 0) > MAX_PREVIEW_BYTES) {
        await response.body?.cancel().catch(() => undefined);
        return undefined;
      }
      const chunks: Uint8Array[] = [];
      let size = 0, oversized = false;
      for await (const chunk of (response.body ?? []) as AsyncIterable<Uint8Array>) {
        size += chunk.byteLength;
        if (size > MAX_PREVIEW_BYTES) {
          oversized = true;
          break;
        }
        chunks.push(chunk);
      }
      if (oversized) {
        await response.body?.cancel().catch(() => undefined);
        return undefined;
      }
      return Buffer.concat(chunks);
    }
  } catch {
    return undefined;
  }
}

/** The region's preview as an image part, or undefined when it does not resolve. */
async function previewImage(selection: Selection, permit: PreviewGate | undefined): Promise<Image | undefined> {
  const preview = selection.selectionKind === 'region' ? selection.previewImage : undefined;
  if (!preview) return undefined;
  const data = preview.match(/^data:image\/[^;,]+;base64,([\s\S]*)$/i);
  if (data) return imagePart(Buffer.from(data[1]!.replace(/\s+/g, ''), 'base64'));
  if (/^https?:\/\//i.test(preview)) {
    const bytes = await fetchPreview(preview, permit);
    return bytes && imagePart(bytes);
  }
  return undefined;
}

/** The context message's text from the selection (11a, 1). */
export function contextText(selection: Selection): string {
  const code = selection.code ? block('selected_code', selection.code.codexPrompt) : [];
  const lines = selection.selectionKind === 'region'
    ? [...block('selected_region_summary', selection.elementSummary || selection.text), ...block('selected_text', selection.text), ...code, ...block('selected_region_preview', selection.previewImage),
      ...selection.elements?.length ? ['<selected_region_elements>', ...selection.elements.map(element => escape(JSON.stringify(element))), '</selected_region_elements>'] : []]
    : [...block('selected_text', selection.text), ...code];
  return ['Selection context:', ...lines].filter(line => line !== '').join('\n');
}

/** The messages sent to the model (11a): the context message now, then each entry 1 ms after the one before. */
export async function createOverlayMessages(selection: Selection, messages: Entry[], {permit, now = Date.now}: {permit?: PreviewGate; now?: () => number} = {}) {
  const at = now(), image = messages.some(entry => entry.role === 'user' && entry.content.includes(IMAGE_PLACEHOLDER)) ? await previewImage(selection, permit) : undefined;
  const user = (content: string) => {
    if (!content.includes(IMAGE_PLACEHOLDER)) return content;
    if (!image) return content.replaceAll(IMAGE_PLACEHOLDER, NO_IMAGE_WORDS);
    return content.split(IMAGE_PLACEHOLDER).flatMap((piece, index) => [...index ? [image] : [], ...piece ? [{type: 'text' as const, text: piece}] : []]);
  };
  return [
    {role: 'user' as const, content: contextText(selection), timestamp: at},
    ...messages.map((entry, index) => entry.role === 'assistant'
      ? {role: 'assistant' as const, content: [{type: 'text' as const, text: entry.content}], api: 'openai-responses', provider: 'openai', model: 'lasso', usage: ZERO_USAGE, stopReason: 'stop' as const, timestamp: at + index + 1}
      : {role: 'user' as const, content: user(entry.content), timestamp: at + index + 1}),
  ];
}
