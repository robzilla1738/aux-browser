import path from 'node:path';
import {repoRoot} from '../lib/repo-root.mjs';

export const owner = path.join(repoRoot, 'apps/daemon/native/owner');
/** The Swift a software pq_v1 authority and a p256_v1 installation's successor are made of, and the test that drives them. */
export const successionSources = ['EnvelopeRecords', 'PqEnvelopeRecords', 'P256InstallationAuthority', 'SecureEnclavePqAuthority',
  'P256InstallationSigningAuthority', 'SecureEnclavePqSigningAuthority', 'AuxNativeEnvelopeV2', 'AuxBenignMetadata', 'AuxInboxV2Key',
  'AuxInstallationCommandCore', 'AuxSoftwarePqAuthority', 'AuxKeychainPlacement', 'AuxInstallationSuccession', 'AuxFreshInstallationFactory',
  'AuxFreshFourRowPreparation'].map(name => path.join(owner, `swift/${name}.swift`)).concat(path.join(owner, 'test/InstallationSuccessionTests.swift'));
