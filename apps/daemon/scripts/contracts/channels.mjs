import {z} from 'zod';
import {modelSelectionSchema} from './settings.mjs';
import {sessionIdSchema} from './sessions.mjs';

const string = z.string(), text = string.min(1), bool = z.boolean(), int = z.int(), uuid = z.uuid();
const nullable = string.nullable();
const access = z.enum(['pairing', 'everyone', 'disabled']);
const channelPolicySchema = z.object({
  dm: z.object({access}),
  group: z.object({access, requireMention: bool.default(true)}),
  delivery: z.object({
    whileRunning: z.enum(['follow_up', 'steer']), interruptCommands: z.array(string), debounceMs: int.min(0).max(10_000),
  }),
});
const owner = pattern => z.object({senderId: string.regex(pattern), displayName: text.max(80).optional()}).optional();
const applicationId = string.regex(/^\d+$/), publicKey = string.regex(/^[0-9a-fA-F]{64}$/);
const botToken = string.min(20), appToken = string.startsWith('xapp-');
const slack = z.literal('slack'), telegram = z.literal('telegram'), discord = z.literal('discord');
const project = text.nullable(), projectId = project.default(null);
const principal = {connectionId: uuid, senderId: text};

export default {
  approvePairingInputSchema: z.object({requestId: uuid}),
  channelConnectionConfigSchema: z.discriminatedUnion('platform', [
    z.object({platform: slack, projectId}),
    z.object({platform: telegram, projectId}),
    z.object({platform: discord, applicationId, publicKey, projectId}),
  ]),
  channelDeliverySchema: z.object({
    sessionId: sessionIdSchema, channelId: text.max(128), commandId: text.max(256),
    title: string.max(200), text: text.max(200_000), timestamp: z.number(),
    attachments: z.array(z.object({
      id: uuid, type: z.literal('file'), name: text.max(255), mimeType: text.max(255),
      path: string.max(1024).optional(), data: string.max(14_000_000).optional(),
    })).max(240).optional(),
    source: z.enum(['user', 'worker']).optional(), mode: z.enum(['steer', 'queue']).default('queue'),
    model: modelSelectionSchema.optional(),
  }),
  channelPolicySchema,
  connectionPublicSchema: z.object({
    id: uuid, platform: z.enum(['slack', 'telegram', 'discord']), displayName: string, enabled: bool,
    status: z.enum(['disconnected', 'connecting', 'connected', 'backing_off', 'error']),
    botUserId: nullable, botName: nullable, projectId: nullable, applicationId: nullable, publicKey: nullable,
    statusCode: nullable.optional(), statusMessage: nullable.optional(), lastUsedAt: int.nullable(), pendingPairingCount: int,
  }),
  createConnectionInputSchema: z.discriminatedUnion('platform', [
    z.object({platform: slack, projectId: project, botToken: botToken.startsWith('xoxb-'), appToken, owner: owner(/^[UW][A-Z0-9]{2,20}$/)}),
    z.object({platform: telegram, projectId: project, botToken, owner: owner(/^\d{1,20}$/)}),
    z.object({platform: discord, projectId: project, botToken, applicationId, publicKey, owner: owner(/^\d{15,21}$/)}),
  ]),
  principalPublicSchema: z.object({
    connectionId: uuid, senderId: string, displayName: nullable, avatarUrl: nullable, canApprovePairing: bool,
    pairedAt: int.nullable(), lastSeenAt: int.nullable(),
  }),
  removePrincipalInputSchema: z.object(principal),
  updateConnectionInputSchema: z.object({
    connectionId: uuid, enabled: bool.optional(), projectId: project.optional(), botToken: botToken.optional(),
    appToken: appToken.optional(), applicationId: applicationId.optional(), publicKey: publicKey.optional(),
  }),
  updatePolicyInputSchema: z.object({connectionId: uuid, policy: channelPolicySchema}),
  updatePrincipalInputSchema: z.object({...principal, canApprovePairing: bool}),
};
