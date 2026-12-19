// A page's favicon from the browser's own store (platform/favicon.ts), else a globe.
import {Globe} from 'lucide-react';
import {useState} from 'react';
import './agent-tabs.css';

export function Favicon({source, size}: {source: string | undefined; size: number}) {
  const [failed, setFailed] = useState<string>();
  if (!source || source === failed) return <Globe className="agent-tab-favicon" data-globe size={size} strokeWidth={1.75} aria-hidden />;
  return <img className="agent-tab-favicon" src={source} alt="" width={size} height={size} onError={() => setFailed(source)} />;
}
