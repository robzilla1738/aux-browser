// The setup preview: the real steps and sign-in pages over a made-up browser and daemon. The address
// chooses the step and the state, so the index of previews can link to each.
import '../../tokens/tokens.css';
import '../../kit/kit.css';
import '../../settings/settings.css';
import '../setup.css';
import {useMemo, useState} from 'react';
import {createRoot} from 'react-dom/client';
import {SetupApp} from '../SetupApp.tsx';
import {standInSetup} from '../stand-in.ts';
import {STATES} from './states.ts';
import {applyPreviewDirection} from '../../strings/dir.ts';

applyPreviewDirection();


function Preview() {
  const asked = new URLSearchParams(location.search);
  const state = STATES[asked.get('state') ?? ''] ?? {};
  const [address, setAddress] = useState<{path: string; query: Record<string, string>}>({path: asked.get('path') ?? '/onboarding/glance', query: state.query ?? {}});
  const env = useMemo(() => standInSetup(state), []);
  env.path = address.path;
  env.query = new URLSearchParams(address.query);
  env.go = (path, query) => setAddress({path, query: query ?? {}});
  env.leave = () => env.toaster.show({kind: 'success', title: 'Setup is over: the window would hand off to the browser here.'});
  return <SetupApp env={env} />;
}

// The page paints nothing in Aux, where the setup window's own shade shows through; the preview stands in for that shade.
document.body.style.background = 'var(--aux-ground)';
createRoot(document.getElementById('root')!).render(<Preview />);
