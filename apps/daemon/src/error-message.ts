// `errorMessage` (server-shell.md, the bound names): the text of any thrown value.
export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === 'string') return error;
  if (error !== null && typeof error === 'object') {
    try {
      return JSON.stringify(error);
    } catch {
      // A cycle or a BigInt: fall back to the string form.
    }
  }
  return String(error);
}
