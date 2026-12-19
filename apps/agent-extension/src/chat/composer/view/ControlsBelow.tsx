import type {ReactNode} from 'react';

/** `start`: the mode (the access, a Project); `end`: the agent, the model and what goes with it. Each group's ink lines up
 * with the box's text above it, and the row wraps rather than cut a control (composer.css). */
export function ControlsBelow({start, end}: {start?: ReactNode; end?: ReactNode}) {
  return (
    <div className="composer-below">
      <div className="composer-below__group">{start}</div>
      <div className="composer-below__group">{end}</div>
    </div>
  );
}
