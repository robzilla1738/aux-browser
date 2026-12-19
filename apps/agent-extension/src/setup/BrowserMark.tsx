import {FileText} from 'lucide-react';
import arc from './icons/arc.svg?url';
import brave from './icons/brave.png?url';
import atlas from './icons/chatgpt-atlas.png?url';
import chrome from './icons/chrome.svg?url';
import comet from './icons/comet.png?url';
import dia from './icons/dia.png?url';
import edge from './icons/edge.png?url';
import firefox from './icons/firefox.png?url';
import safari from './icons/safari.png?url';
import {BOOKMARKS_FILE} from './import.ts';

/** `isTile`: an app icon on macOS's tile, drawn larger so the tile, not its margin, fills the size. */
const ICONS: [RegExp, string, isTile: boolean][] = [
  [/^arc\b/i, arc, false],
  [/atlas/i, atlas, true],
  [/brave/i, brave, true],
  [/chrome/i, chrome, false],
  [/comet/i, comet, true],
  [/^dia\b/i, dia, true],
  [/edge/i, edge, true],
  [/firefox/i, firefox, true],
  [/safari/i, safari, true],
];

/** `size`: the picture's box; an app icon round it is 1024/824 of that (macOS's margin). */
export function BrowserMark({id, name, icon, size}: {id: string; name: string; icon?: string; size: number}) {
  // The installed app's icon is macOS's, drawn on its tile with the system's margin.
  const [, own, isTile] = ICONS.find(([pattern]) => pattern.test(id) || pattern.test(name)) ?? (icon ? [undefined, icon, true] : []);
  if (own) {
    const drawn = isTile ? Math.round((size * 1024) / 824) : size;
    return <img className="setup-browser-mark" src={own} alt="" width={drawn} height={drawn} style={{margin: (size - drawn) / 2, objectFit: 'contain'}} />;
  }
  return (
    <span className="setup-tile__letter" style={{width: size, height: size}} aria-hidden>
      {id === BOOKMARKS_FILE ? <FileText size={Math.round(size / 2)} strokeWidth={1.75} /> : name.charAt(0)}
    </span>
  );
}
