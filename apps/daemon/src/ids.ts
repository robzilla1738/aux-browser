import {randomBytes} from 'node:crypto';

const ID_ALPHABET = '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ';
export function nanoid(): string {
  let id = '';
  while (id.length < 16) for (const byte of randomBytes(32)) if ((byte & 63) < 62 && id.length < 16) id += ID_ALPHABET[byte & 63];
  return id;
}
