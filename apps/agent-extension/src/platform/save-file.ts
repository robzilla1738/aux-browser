// Saves text as a file through the browser's download, as Settings saves a Space's export.
export type SavedFile = {fileName: string; mimeType: string; text: string};

export function saveFile(file: SavedFile) {
  const link = Object.assign(document.createElement('a'), {href: URL.createObjectURL(new Blob([file.text], {type: file.mimeType})), download: file.fileName});
  link.click();
  URL.revokeObjectURL(link.href);
}
