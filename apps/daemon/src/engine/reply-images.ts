// A reply can refer to a screenshot by the Mac path the model used to inspect it.
// Match against this turn's successful reads only. Never open a path from reply text.
import type {AgentMessage} from '@earendil-works/pi-agent-core';
import type {AssistantMessage} from '@earendil-works/pi-ai';
import {MAX_CODEX_IMAGE_BYTES, type CodexImageReceipt} from '../data/codex-image-receipts.ts';
import {ATTACH_IMAGE, saveChatImage} from '../tools/attach-image.ts';
import {sniffImage} from '../tools/files.ts';

const tmpAlias = (file: string) => file.startsWith('/private/tmp/') ? file.slice('/private'.length) : file;

/** A complete reference, including Markdown links or code. A prefix of a longer filename,
 * a suffix of another path or part of a URL does not select a picture. */
function reference(text: string, file: string): number {
  for (let at = text.indexOf(file); at >= 0; at = text.indexOf(file, at + 1)) {
    if (at && !/[\s`"'(<\[]/.test(text[at - 1]!)) continue;
    const end = at + file.length;
    if (end === text.length || /^[\s`"')>\]]|^[.,!?:;](?:\s|$)/.test(text.slice(end))) return at;
  }
  return -1;
}

export function replyImages(folder: string, reply: AssistantMessage, messages: readonly AgentMessage[], failed: () => void): CodexImageReceipt[] {
  const text = reply.content.flatMap(part => part.type === 'text' ? [part.text] : []).join('\n').replaceAll('/private/tmp/', '/tmp/');
  if (!text.includes('/')) return [];
  const requests = new Map<string, string>(), attached = new Set<string>();
  const reads = new Map<string, {at: number; requested: string; data: string; mimeType: string}>();
  for (const row of messages) {
    if (row.role === 'assistant') {
      for (const call of row.content) {
        if (call.type !== 'toolCall' || (call.name !== 'read_file' && call.name !== ATTACH_IMAGE)) continue;
        if (typeof call.arguments?.path === 'string') requests.set(call.id, tmpAlias(call.arguments.path));
      }
      continue;
    }
    if (row.role !== 'toolResult' || row.isError !== false) continue;
    const requested = requests.get(row.toolCallId);
    if (row.toolName === ATTACH_IMAGE && requested) attached.add(requested);
    if (row.toolName !== 'read_file') continue;
    const {auxFile} = (row.details ?? {}) as {auxFile?: {path?: string; access?: string}};
    if (auxFile?.access !== 'read' || typeof auxFile.path !== 'string' || !auxFile.path.startsWith('/')) continue;
    const file = tmpAlias(auxFile.path);
    const at = reference(text, file);
    if (at === -1) continue;
    const picture = row.content.find(part => part.type === 'image');
    if (picture && typeof picture.data === 'string' && picture.data.length <= 4 * Math.ceil(MAX_CODEX_IMAGE_BYTES / 3))
      reads.set(file, {at, requested: requested ?? file, data: picture.data, mimeType: picture.mimeType});
  }
  const images = [];
  for (const [file, picture] of [...reads].sort(([, a], [, b]) => a.at - b.at)) {
    if (attached.has(file) || attached.has(picture.requested)) continue;
    const bytes = Buffer.from(picture.data, 'base64');
    if (sniffImage(bytes) !== picture.mimeType || bytes.length > MAX_CODEX_IMAGE_BYTES) continue;
    try {
      images.push(saveChatImage(folder, bytes));
    } catch {
      failed();
    }
  }
  return images;
}
