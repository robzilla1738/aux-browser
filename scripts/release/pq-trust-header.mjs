#!/usr/bin/env node
// Build-time bridge input. The private release key never enters this process.
import {open, readFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {installedReleaseRootMaterial, parseInstalledReleaseRoots} from './pq-release-trust.mjs';

export async function writePqTrustHeader(rootsPath, outputPath) {
  const registry = parseInstalledReleaseRoots(JSON.parse(await readFile(rootsPath, 'utf8')));
  if (registry.kind !== 'mac') throw new Error('Sparkle requires Mac release roots');
  const roots = installedReleaseRootMaterial(registry);
  const arrays = roots.flatMap((root, index) => {
    const bytes = [...root.rawPublicKey].map(value => `0x${value.toString(16).padStart(2, '0')}`);
    const rows = Array.from({length: Math.ceil(bytes.length / 16)}, (_, row) =>
      `    ${bytes.slice(row * 16, row * 16 + 16).join(', ')},`);
    return [`static const uint8_t kAuxPqReleaseRoot${index}[1952] = {`, ...rows, '};'];
  });
  const entries = roots.map((root, index) =>
    `    {kAuxPqReleaseRoot${index}, sizeof(kAuxPqReleaseRoot${index}), "${root.id}", ${root.epoch}ULL, ${root.fromSequence}ULL, ${root.throughSequence ?? 0}ULL},`);
  const source = [
    '#ifndef AUX_PQ_RELEASE_TRUST_H_',
    '#define AUX_PQ_RELEASE_TRUST_H_',
    '#include "pq-native-verifier.h"',
    ...arrays,
    'static const AuxPqReleaseRoot kAuxPqReleaseRoots[] = {',
    ...entries,
    '};',
    '// Deliberately dormant: replace with a reviewed, protected Keychain reader before release.',
    'static inline int AuxPqUnimplementedFloorReader(void *context, AuxPqReleaseFloor *out_floor) {',
    '  (void)context; (void)out_floor; return 0;',
    '}',
    '// Feed discovery uses only the embedded static minimum. The protected floor',
    '// is checked by the entitled broker against the selected archive before extraction.',
    'static inline int AuxPqFeedStaticFloorReader(void *context, AuxPqReleaseFloor *out_floor) {',
    '  (void)context; if (out_floor == NULL) return 0;',
    '  *out_floor = (AuxPqReleaseFloor){0, 0, 0}; return 1;',
    '}',
    'static inline AuxPqReleaseTrust AuxPqInstalledReleaseTrust(AuxPqReadReleaseFloor read_floor, void *context, uint64_t selected_build, const char *selected_version) {',
    `  const AuxPqReleaseTrust trust = {1, ${registry.generation}ULL, kAuxPqReleaseRoots, sizeof(kAuxPqReleaseRoots) / sizeof(kAuxPqReleaseRoots[0]), "${registry.channel}", ${registry.minimumSequence}ULL, ${registry.minimumBuild}ULL, ${registry.minimumEpoch}ULL, read_floor, context, selected_build, selected_version};`,
    '  return trust;',
    '}',
    '#endif',
    '',
  ].join('\n');
  const handle = await open(outputPath, 'wx', 0o600);
  try { await handle.writeFile(source); await handle.sync(); }
  finally { await handle.close(); }
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  const [rootsPath, outputPath] = process.argv.slice(2);
  if (!rootsPath || !outputPath || process.argv.length !== 4) {
    console.error('usage: node pq-trust-header.mjs <installed-roots.json> <new-header>');
    process.exitCode = 2;
  } else {
    try { await writePqTrustHeader(rootsPath, outputPath); }
    catch (error) { console.error(`Aux release root header failed: ${error.message}`); process.exitCode = 1; }
  }
}
