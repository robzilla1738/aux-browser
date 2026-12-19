import type {BoardMessage, Channel, Member} from './board.ts';
import {mentionsMember} from './names.ts';

export type WakeReason = 'mention' | 'all' | 'channel' | 'anything';

/** Why `message` wakes `member`, parked in its wake mode after `since`; undefined when it doesn't. */
export function wakeReason(message: BoardMessage, member: Member, channels: Readonly<Record<string, Channel>>, since = member.waitFrom): WakeReason | undefined {
  if (message.seq <= since || message.control || message.agent === member.name || member.state === 'killed') return undefined;
  const parsed = {names: message.mentions, channels: message.channelMentions, all: message.all};
  if (message.all) return 'all';
  if (mentionsMember(parsed, member.name)) return 'mention';
  for (const name of message.channelMentions) {
    if (name === 'main') return 'all';
    const channel = Object.hasOwn(channels, name) ? channels[name] : undefined;
    if (channel && !channel.archived && (channel.subscribers.includes(member.name) || member.channels.includes(name) || member.role !== 'worker')) return 'channel';
  }
  if (member.wakeMode === 'anything') {
    // Anything it can see: a worker's channels, everything for the rest.
    if (member.role !== 'worker' || message.channel === 'main' || member.channels.includes(message.channel)) return 'anything';
  }
  return undefined;
}

/** Whether a stopped member is revived by this post: one that names it. */
export const revives = (message: BoardMessage, member: Member) => member.state === 'stopped' && !message.control && message.agent !== member.name
  && mentionsMember({names: message.mentions, channels: message.channelMentions, all: message.all}, member.name);
