export const MAX_CODEX_IMAGE_BYTES = 24 * 1024 * 1024;
export const CODEX_IMAGE_PATH = /^artifacts\/[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?-image-[0-9a-f]{16}\.(png|jpg|webp|gif)$/;
const ATTACHED_IMAGE_PATH = /^artifacts\/aux-image-[0-9a-f]{16}\.(png|jpg|webp|gif)$/;
const MIME = {png: 'image/png', jpg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif'} as const;

export interface CodexImageReceipt {path: string; mimeType: string; bytes: number}

export function codexImageReceipts(message: Record<string, unknown>): CodexImageReceipt[] {
  const details = message.details as {providerName?: unknown; images?: unknown; results?: unknown} | undefined;
  if (message.role === 'toolResult' && message.toolName === 'tool_call' && message.isError === false && Array.isArray(details?.results)) {
    return details.results.flatMap(result => result?.name === 'attach_image' && result.isError === false
      ? codexImageReceipts({role: 'toolResult', toolName: 'attach_image', isError: false, details: result.details}) : []);
  }
  const result = message.role === 'toolResult' && message.isError === false;
  const attached = message.role === 'assistant' && message.stopReason === 'stop'
    || result && message.toolName === 'attach_image' && details?.providerName === 'Aux';
  if (!attached && !(result && message.toolName === 'generate_image')) return [];
  // Any provider's receipted images, not Codex's alone: the path's form and the size and type checks are what hold.
  if (typeof details?.providerName !== 'string' || !details.providerName || !Array.isArray(details.images)) return [];
  return (attached ? details.images : details.images.slice(0, 10)).flatMap((image: Partial<CodexImageReceipt> | null) => {
    const path = image?.path, bytes = image?.bytes, mimeType = image?.mimeType;
    const match = typeof path === 'string' ? (attached ? ATTACHED_IMAGE_PATH : CODEX_IMAGE_PATH).exec(path) : null;
    return path && match && typeof bytes === 'number' && Number.isSafeInteger(bytes) && bytes > 0 && bytes <= MAX_CODEX_IMAGE_BYTES
      && mimeType === MIME[match[1] as keyof typeof MIME] ? [{path, bytes, mimeType}] : [];
  });
}
