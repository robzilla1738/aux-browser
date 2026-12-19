/** Link a single crop to its own evidence. Unrelated JSON files remain ordinary attachments. */
type FileRef = {type?: string; id?: string; mimeType?: string; name?: string};
export const screenEvidenceId = (imageId: string) => 'screen-context-' + imageId;

export function screenPairs<T extends FileRef>(files: readonly T[]): Map<T, T> {
  const images = new Map<string, T>();
  for (const file of files) {
    if (file.type === 'file' && file.id && file.mimeType === 'image/png') images.set(screenEvidenceId(file.id), file);
  }
  const pairs = new Map<T, T>();
  for (const file of files) {
    if (file.type !== 'file' || !file.id || file.name !== 'screen-selection.json' || file.mimeType !== 'application/json') continue;
    const image = images.get(file.id);
    if (image) pairs.set(image, file);
  }
  return pairs;
}
