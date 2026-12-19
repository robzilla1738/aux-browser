#!/usr/bin/env node
// Sparkle's EdDSA keys without the Keychain, for package.py.
//   ed25519.mjs public <private key file>                 the base64 public key of a key file as generate_keys -x writes it
//   ed25519.mjs verify <public key> <signature> <file> [length]   exit 0 when the signature covers the file (or its first length bytes)
import {createPrivateKey, createPublicKey, verify} from 'node:crypto';
import {readFileSync} from 'node:fs';

const base64url = bytes => bytes.toString('base64url');

/** The private key of a Sparkle key file: base64 of the 32-byte seed, or of the older 96-byte form that starts with it. */
export function privateKey(text) {
  const raw = Buffer.from(text.trim(), 'base64');
  if (raw.length !== 32 && raw.length !== 96) throw new Error('Expected a Sparkle EdDSA private key');
  const seed = raw.subarray(0, 32);
  const key = createPrivateKey({key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), seed]),
    format: 'der', type: 'pkcs8'});
  if (raw.length === 96 && !publicKey(key).equals(raw.subarray(64))) throw new Error('The key file holds a mismatched public key');
  return key;
}

export function publicKey(key) {
  return Buffer.from(createPublicKey(key).export({format: 'jwk'}).x, 'base64url');
}

export function verifies(publicBase64, signatureBase64, bytes) {
  const key = createPublicKey({key: {kty: 'OKP', crv: 'Ed25519', x: base64url(Buffer.from(publicBase64, 'base64'))}, format: 'jwk'});
  return verify(null, bytes, key, Buffer.from(signatureBase64, 'base64'));
}

if (import.meta.main) {
  const [command, ...args] = process.argv.slice(2);
  try {
    if (command === 'public' && args.length === 1) {
      console.log(publicKey(privateKey(readFileSync(args[0], 'utf8'))).toString('base64'));
    } else if (command === 'verify' && (args.length === 3 || args.length === 4)) {
      let bytes = readFileSync(args[2]);
      if (args[3] !== undefined) bytes = bytes.subarray(0, Number(args[3]));
      process.exitCode = verifies(args[0], args[1], bytes) ? 0 : 1;
    } else {
      throw new Error('usage: ed25519.mjs public KEYFILE | verify PUBLIC SIGNATURE FILE [LENGTH]');
    }
  } catch (error) {
    console.error(`ed25519: ${error.message}`);
    process.exitCode = 2;
  }
}
