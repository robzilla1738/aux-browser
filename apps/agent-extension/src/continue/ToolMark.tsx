// A tool's mark as the model picker draws it.
import {AppWindow} from 'lucide-react';
import {MarkTile, ProviderLogo} from '../kit/ProviderLogo.tsx';
import {isTool, TOOLS, type ToolId} from './tools.ts';

/** A tool Aux doesn't know yet (a newer daemon's) is drawn as an app's window. */
export function ToolMark({tool, size}: {tool: string; size: number}) {
  const provider = isTool(tool) ? TOOLS[tool].provider : undefined;
  return provider ? <ProviderLogo provider={provider} size={size} /> : <MarkTile size={size} icon={AppWindow} />;
}

/** The marks of the tools that used a folder, overlapping, most used first. */
export function ToolMarks({tools, size = 16}: {tools: readonly ToolId[]; size?: number}) {
  return (
    <span className="continue-marks" aria-hidden>
      {tools.slice(0, 3).map(tool => (
        <ToolMark key={tool} tool={tool} size={size} />
      ))}
    </span>
  );
}
