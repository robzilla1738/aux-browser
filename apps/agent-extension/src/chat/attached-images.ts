// A delivered image is an Aux artifact receipt. A path in prose or a tool argument
// is never permission to read it. Match the daemon's artifact name and MIME pair.
import type {ToolResultMessage} from './messages.ts';
import type {ToolStep} from './rows.ts';

export type AttachedImage = {path: string; mimeType: string; bytes: number};
const mime = {png: 'image/png', jpg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif'} as const;
export const isAttachmentTool = (name: string) => name === 'attach_image' || name === 'mcp__aux__attach_image';

export function attachmentImages(value: unknown): AttachedImage[] {
  const details = value as {providerName?: unknown; images?: unknown} | undefined;
  if (details?.providerName !== 'Aux' || !Array.isArray(details.images)) return [];
  return details.images.filter((image): image is AttachedImage => {
    const match = typeof image?.path === 'string' && /^artifacts\/aux-image-[0-9a-f]{16}\.(png|jpg|webp|gif)$/.exec(image.path);
    return !!match && image.mimeType === mime[match[1] as keyof typeof mime]
      && Number.isSafeInteger(image.bytes) && image.bytes > 0 && image.bytes <= 24 * 1024 * 1024;
  });
}

export function attachmentResults(message: ToolResultMessage): AttachedImage[] {
  if (message.isError !== false) return [];
  if (isAttachmentTool(message.toolName)) return attachmentImages(message.details);
  if (message.toolName === 'tool_call' && Array.isArray(message.details?.results)) {
    return message.details.results.flatMap(result =>
      result?.name === 'attach_image' && result.isError === false ? attachmentImages(result.details) : []);
  }
  return [];
}

/** A final reply or a projected result can carry receipts without a matching
 * tool call. Use the same card and file actions without mutating the transcript. */
export function attachmentStep(id: string, timestamp: number, images: AttachedImage[]): ToolStep {
  return {
    kind: 'tool', name: 'attach_image', id, arguments: {}, state: 'done', interactions: [],
    result: {role: 'toolResult', toolName: 'attach_image', toolCallId: id, timestamp, isError: false, content: [],
      details: {providerName: 'Aux', images}},
  };
}
