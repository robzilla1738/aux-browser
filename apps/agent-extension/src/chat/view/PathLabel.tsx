/* See THIRD_PARTY.md for applicable source credits. */
import {splitPath} from './path-label.ts';

export {shownPath} from './path-label.ts';

/** The folder is drawn right to left so a long one loses its start, not its end; the isolates keep its slashes in order. */
/** `full`: the whole path, for the tooltip, when `path` is shortened. */
export function PathLabel({path, full = path, more = 0}: {path: string; full?: string; more?: number}) {
  const {folder, name} = splitPath(path);
  return (
    <span className="chat-path" title={full}>
      {folder ? <span className="chat-path__folder">{`‪${folder}‬`}</span> : null}
      <span className="chat-path__name">{name}</span>
      {more > 0 ? <span className="chat-path__more">{` +${more}`}</span> : null}
    </span>
  );
}
