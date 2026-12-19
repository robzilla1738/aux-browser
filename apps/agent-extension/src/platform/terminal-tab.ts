/** A dedicated terminal uses the account's login shell. The prefix keeps its
 * session disjoint from every chat and from setup's shared home terminal (~). */
export function terminalTabOf(hash: string) {
  const match = /^#?\/u\/(\d+)\/terminal\/([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})\/?(?:\?.*)?$/.exec(hash);
  if (!match || !Number.isSafeInteger(Number(match[1]))) return undefined;
  return {page: 'terminal' as const, accountId: match[1]!, sessionId: '~' + match[2]};
}

export type TerminalTab = NonNullable<ReturnType<typeof terminalTabOf>>;
