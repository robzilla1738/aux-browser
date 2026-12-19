// The Settings preview: the real shell and pages over a made-up browser and daemon, with a bar to put them
// in each of their states. For looking, not for shipping.
import '../../tokens/tokens.css';
import '../../kit/kit.css';
import '../settings.css';
import './preview.css';
import {useEffect, useMemo, useState} from 'react';
import {createRoot} from 'react-dom/client';
import {loadRichEditor, RichEditorContext} from '../../chat/composer/rich/RichField.tsx';
import {hasExperiments, readExperiments, type Experiments} from '../../platform/experiments.ts';
import type {Host} from '../env.ts';
import {SettingsApp} from '../SettingsApp.tsx';
import {standInEnv} from '../stand-in.ts';
import {STATES} from './states.ts';
import {applyTint, TINTS} from './tint.ts';
import channelsPicture from '../../../../../assets/extension-art/channels.svg?url';
import developersPicture from '../../../../../assets/extension-art/developers.svg?url';
import lassoPicture from '../../../../../assets/extension-art/lasso.svg?url';
import miniPopupPicture from '../../../../../assets/extension-art/mini-popup.svg?url';
import {applyPreviewDirection} from '../../strings/dir.ts';

applyPreviewDirection();

const ICONS = import.meta.glob<string>('../../assets/app-icons/{aurora,lagoon,violet,ember,chrome}-{light,dark}.png', {eager: true, query: '?url', import: 'default'});
const ICON_ORDER = ['aurora', 'lagoon', 'violet', 'ember', 'chrome'].flatMap(light => [`${light}-dark`, `${light}-light`]);
function Preview() {
  // The address chooses where the preview starts, so the index of pages can link to each page and state.
  const asked = new URLSearchParams(location.search);
  const [page, setPage] = useState(asked.get('page') ?? 'general');
  // `?page=shared&query=add%3D…`: the page's own query, as its address carries one (an Add dialog open on a collection).
  const [query, setQuery] = useState(new URLSearchParams(asked.get('query') ?? ''));
  const [stateName, setStateName] = useState(asked.get('state') && asked.get('state')! in STATES ? asked.get('state')! : 'as usual');
  const [isEligible, setEligible] = useState(false);
  const [isEmbedded, setEmbedded] = useState(false);
  const set = (name: 'auxScheme' | 'auxStyle' | 'auxGlass', value: string) => (value ? (document.documentElement.dataset[name] = value) : delete document.documentElement.dataset[name]);
  const env = useMemo(() => {
    let made: ReturnType<typeof standInEnv>;
    const host: Host = {
      appIconUrl: index => Object.entries(ICONS).find(([path]) => path.includes(`/${ICON_ORDER[index]}.png`))?.[1] ?? '',
      // The feature tiles' pictures, as the shipped page has them (main.tsx).
      channelsPictureUrl: channelsPicture,
      cliPictureUrl: developersPicture,
      lassoPictureUrl: lassoPicture,
      miniPopupPictureUrl: miniPopupPicture,
    };
    made = standInEnv({...STATES[stateName], host});
    return made;
  }, [stateName]);
  env.query = query;
  env.navigate = (to, next) => (setPage(to), setQuery(new URLSearchParams(next)));
  env.open = address => env.toaster.show({kind: 'success', title: `Would open ${address}`});
  // The Experiments switches, which offer Experiments and Live folders in the menu, as main.tsx reads them.
  const [experiments, setExperiments] = useState<Experiments>();
  const readSwitches = () => void (hasExperiments(env.prefs) ? readExperiments(env.prefs) : Promise.resolve(undefined)).then(setExperiments);
  useEffect(readSwitches, [env]);
  env.experimentChanged = readSwitches;
  return (
    <div className="preview">
      <header className="preview__bar">
        <select aria-label="State" value={stateName} onChange={event => setStateName(event.target.value)}>
          {Object.keys(STATES).map(name => (
            <option key={name}>{name}</option>
          ))}
        </select>
        <select aria-label="Scheme" defaultValue="" onChange={event => set('auxScheme', event.target.value)}>
          <option value="">System</option>
          <option value="light">Light</option>
          <option value="dark">Dark</option>
        </select>
        <select aria-label="Window style" defaultValue="" onChange={event => set('auxStyle', event.target.value)}>
          <option value="">Standard</option>
          <option value="glass">Glass</option>
          <option value="standard-capsule">Standard + Capsule</option>
          <option value="glass-capsule">Glass + Capsule</option>
        </select>
        <select aria-label="Space tint" defaultValue="" onChange={event => applyTint(document.documentElement, event.target.value)}>
          <option value="">No Space tint</option>
          {Object.keys(TINTS).map(name => (
            <option key={name}>{name}</option>
          ))}
        </select>
        <select aria-label="Window material" defaultValue="" onChange={event => set('auxGlass', event.target.value)}>
          <option value="">Opaque</option>
          <option value="glass">Frosted</option>
          <option value="frosted">Transparent</option>
        </select>
        <label>
          <input type="checkbox" checked={isEligible} onChange={event => setEligible(event.target.checked)} /> Eligible account
        </label>
        <label>
          <input type="checkbox" checked={isEmbedded} onChange={event => setEmbedded(event.target.checked)} /> Embedded
        </label>
        <button type="button" onClick={() => (setPage('appearance'), setQuery(new URLSearchParams({focusField: 'Zoom level'})))}>
          Open ?focusField=Zoom level
        </button>
        <output>{page}</output>
      </header>
      <div className="preview__stage">
        <SettingsApp key={stateName} env={env} page={page} capabilities={{isEligible, hasSiteEngine: typeof env.prefs?.commitCommand === 'function', hasMiniPopup: env.popup !== undefined, ...(experiments ? {experiments} : {})}} isEmbedded={isEmbedded} />
      </div>
    </div>
  );
}

createRoot(document.getElementById('root')!).render(
  <RichEditorContext value={loadRichEditor}>
    <Preview />
  </RichEditorContext>,
);
