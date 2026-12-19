import {HardDrive} from 'lucide-react';
import {t} from '../strings/t.ts';
import type {SwarmDetail} from './types.ts';
import './storage-warning.css';

export function StorageWarning({pressure}: {pressure: SwarmDetail['storagePressure']}) {
  if (!pressure) return null;
  const free = pressure.availableGB < 0.1 ? t('Less than 100 MB') : t('{1} GB', pressure.availableGB.toLocaleString());
  return (
    <div role="status" className="swarm-storage">
      <HardDrive size={15} aria-hidden />
      <span>
        {pressure.area === 'aux' ? t('{1} free on the Aux disk.', free) : t('{1} free on the project disk.', free)}{' '}
        {t('Check build caches before starting more workers. A full disk can interrupt chat and mobile access.')}
      </span>
    </div>
  );
}
