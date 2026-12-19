import {savedAccessFields} from '../chat/composer/access.ts';
import {hasNoModel, noModelPointer} from '../chat/composer/no-model.ts';
import {MOST_ATTACHED_TABS} from '../chat/composer/mentions.ts';
import {profileIdsOf} from '../platform/binding.ts';
import type {CommandContext} from './context.ts';
import type {CommitTools} from './commit.ts';
import type {Item} from './items.ts';

type Reference = {targetId: string; url: string; name?: string; documentCapability: string};
type Receipt = {
  token: string;
  action: string;
  query: string;
  accountId: number;
  profileId: string;
  ownerGeneration: string;
  windowId: number;
  originTargetId: string;
  references: Reference[];
};

const RECEIPT_FIELDS = ['token', 'action', 'query', 'accountId', 'profileId', 'ownerGeneration', 'windowId', 'originTargetId'] as const;
/** As many tabs as a Space attaches (mentions.ts): asking about more is refused whole, as there. */
const MOST_REFERENCES = MOST_ATTACHED_TABS;
const SESSION_ID = /^[A-Za-z0-9_-]{1,128}$/;

/** The receipt in a host reply, in one canonical form, or nothing if any part is missing. */
function receiptOf(reply: Record<string, unknown>): Receipt | undefined {
  const references = reply.references;
  if (!reply.success || !Array.isArray(references) || references.length < 1 || references.length > MOST_REFERENCES) return undefined;
  if (RECEIPT_FIELDS.some(field => reply[field] === undefined || reply[field] === null) || !String(reply.query).trim()) return undefined;
  if (references.some(reference => !reference?.targetId || !reference.url || !reference.documentCapability)) return undefined;
  return {
    ...(Object.fromEntries(RECEIPT_FIELDS.map(field => [field, reply[field]])) as Omit<Receipt, 'references'>),
    references: references.map(({targetId, url, name, documentCapability}: Reference) => ({targetId, url, name, documentCapability})),
  };
}

export async function askWithContext(item: Item & {kind: 'aux-context-action'}, context: CommandContext, tools: CommitTools): Promise<void> {
  const {chrome, text} = tools;
  const send = (request: {kind: string} & Record<string, unknown>) => chrome.auxBrowserPreferences.commitCommand({generation: context.generation, ...request});

  const preparedReply = await send({kind: 'context-ask', action: item.action, text: item.text});
  const prepared = receiptOf(preparedReply);
  if (!prepared) throw new Error(preparedReply.error || text('errorContextNotRetained'));

  const daemon = await tools.loadDaemon();
  const binding = await daemon.binding();
  if (binding.accountId !== prepared.accountId || !profileIdsOf(binding).includes(prepared.profileId)) throw new Error(text('errorOriginalProfileChanged'));

  // Read before the authorization, which nothing may follow but the request. With no provider connected nothing can
  // answer, so nothing is asked, as in every composer; models that cannot be read are the daemon's to refuse.
  const access = await savedAccessFields(chrome.storage.local);
  if (hasNoModel((await daemon.query('models.listAvailable', {accountId: prepared.accountId}).catch(() => undefined)) as unknown[] | undefined)) throw new Error(noModelPointer());
  const authorized = receiptOf(await send({kind: 'context-ask-authorize', token: prepared.token}));
  if (!authorized || JSON.stringify(authorized) !== JSON.stringify(prepared)) throw new Error(text('errorContextChanged'));

  // From the authorization to this request nothing else is awaited: the host's grant is for this moment.
  const now = tools.now();
  const session = (await daemon.mutate('sessions.createAndPrompt', {
    accountId: prepared.accountId,
    trigger: {type: 'user', source: 'remix'},
    ...access,
    activeTabTargetId: prepared.originTargetId,
    browserBinding: {profileId: prepared.profileId, ...(binding.chatSpace && {spaceId: binding.chatSpace.spaceId}), browserMode: 'default', windowId: prepared.windowId, anchorTargetId: prepared.originTargetId},
    message: [
      {
        role: 'user-message-metadata',
        timestamp: now - 1,
        attachments: prepared.references.map(reference => ({id: `tab:${reference.targetId}`, type: 'tab', targetId: reference.targetId, url: reference.url, name: reference.name || reference.url, documentCapability: reference.documentCapability})),
      },
      {role: 'user', content: prepared.query, timestamp: now},
    ],
  })) as {id?: unknown} | null;
  const sessionId = session?.id;
  if (typeof sessionId !== 'string' || !SESSION_ID.test(sessionId)) throw new Error(text('errorSessionUnavailable'));

  const opened = await send({kind: 'context-ask-open', token: prepared.token, sessionId});
  if (!opened.success) throw new Error([text('errorChatCreated'), opened.error].filter(Boolean).join(' '));
}
