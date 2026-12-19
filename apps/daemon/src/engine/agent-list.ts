/** A chat as the peer list names it: its id, and its title in double quotes (quotes made single, line breaks spaces). */
export const agentLabel = (peer: {id: string; title?: string | null}) => `${peer.id} "${(peer.title ?? '').replaceAll('"', '\'').replace(/\r?\n/g, ' ')}"`;
const STATUS_WORDS: Readonly<Record<string, string>> = {running: 'working', suspended: 'waiting on its user'};
export function formatAgentList(peers: {id: string; title?: string | null; status: string; activity?: string; step?: string}[]): string {
  const working = peers.filter(peer => peer.status === 'running' || peer.status === 'suspended'), idle = peers.filter(peer => !working.includes(peer));
  const lines = working.length ? working.map(peer => `- ${agentLabel(peer)} (${STATUS_WORDS[peer.status] ?? peer.status})${peer.activity ? `: ${peer.activity}` : ''}${peer.step ? ` · now: ${peer.step}` : ''}`)
    : ['No other agents are working now.'];
  if (idle.length) lines.push('Available to message, with no task running. Mention these agents only if the user asks:', ...idle.map(peer => `- ${agentLabel(peer)}`));
  return lines.join('\n');
}
