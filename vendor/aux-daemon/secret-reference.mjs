/** A 1Password secret reference (`op://vault/item/[section/]field`, optionally `?attribute=…`), as 1Password's Copy Secret
 * Reference gives it: what a person may enter in Settings in place of a key or an MCP value. One grammar for the daemon that
 * reads it (apps/daemon/src/secret-references.ts) and the pages that are shown it: a reference is no secret, so a value that
 * holds one is shown as typed, and any other stays hidden. */
const REFERENCE = /^op:\/\/[^/?\x00-\x1f]+(?:\/[^/?\x00-\x1f]+){2,3}(?:\?[A-Za-z-]+=[\w-]+)?$/;

/** The reference a value holds: all of it, or what follows text and a space (`Bearer op://…`); undefined for a plain value. */
export function referenceIn(value) {
  const at = value.indexOf('op://');
  if (at < 0 || (at > 0 && !/\s$/.test(value.slice(0, at)))) return undefined;
  const reference = value.slice(at);
  return REFERENCE.test(reference) ? {prefix: value.slice(0, at), reference} : undefined;
}
export const holdsReference = value => typeof value === 'string' && referenceIn(value) !== undefined;
