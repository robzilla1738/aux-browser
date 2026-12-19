// Defers loading FileMark (and its ~41 KB simple-icons chunk) until a file or memory mark is actually rendered.
import {File} from 'lucide-react';
import {lazy, Suspense, type ComponentType} from 'react';
import {MarkTile} from './ProviderLogo.tsx';

type FileMarkProps = {path: string; size: number};
let loaded: ComponentType<FileMarkProps> | undefined;
const LazyFileMark = lazy(() => import('./FileMark.tsx').then(module => ({default: (loaded = module.FileMark)})));

export function DeferredFileMark(props: FileMarkProps) {
  const Mark = loaded;
  if (Mark) return <Mark {...props} />;
  return (
    <Suspense fallback={<MarkTile size={props.size} icon={File} />}>
      <LazyFileMark {...props} />
    </Suspense>
  );
}
