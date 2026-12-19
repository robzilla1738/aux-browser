import path from 'node:path';
import {TRPCError} from '@trpc/server';
import {z} from 'zod';
import type {createProjectStore} from '../aux-modules.ts';
import {FileJsonStoreBackend} from '../data/json-file.ts';
import type {Daemon} from '../daemon.ts';
import {createLinearTriage, linearConnection, linearConnectInput, linearKeyReference, linearTriageDraft} from '../linear/project-triage.ts';
import {forgetSecretReference, secretReferences} from '../secret-references.ts';
import type {Core} from '../trpc/core.ts';

const project = z.object({projectId: z.string().min(1).max(256)});
const scoped = project.extend({version: z.uuid()});
const issue = scoped.extend({issueId: z.uuid()});
const cursor = z.string().min(1).max(2048).optional();
const storeSchema = z.object({version: z.literal(1), accounts: z.record(z.string(), z.record(z.string(), linearConnection.nullable()))});

export function projectLinearProcedures(core: Core, daemon: Daemon, projects: ReturnType<typeof createProjectStore>) {
  const store = new FileJsonStoreBackend<z.infer<typeof storeSchema>>(path.join(daemon.config.controlHome, 'project-linear-connections.json'),
    {version: 1, accounts: {}}, {write: work => daemon.boundary.sync(work), parse: text => storeSchema.parse(JSON.parse(text))});
  const linear = createLinearTriage({
    project: (accountId, projectId) => { const saved = projects.get(accountId, projectId); return !!saved && !saved.archivedAt; },
    read: (accountId, projectId) => {
      const saved = store.read().accounts[accountId];
      return saved && Object.hasOwn(saved, projectId) ? saved[projectId] ?? null : null;
    },
    save: (accountId, projectId, binding) => store.withLock(saved => ({
      result: undefined, next: {...saved, accounts: {...saved.accounts, [accountId]: {...saved.accounts[accountId], [projectId]: binding}}},
    })),
    key: async (reference, fresh) => (await secretReferences(daemon)).resolveValue(reference, {fresh: fresh === true}),
    forget: reference => forgetSecretReference(daemon, reference),
  });
  const procedure = core.accountProcedure.use(({ctx, next}) => {
    if (ctx.clientKind !== 'agent-manager-extension')
      throw new TRPCError({code: 'FORBIDDEN', message: 'Open Projects in Aux on this Mac to review Linear issues.'});
    return next();
  });
  return {
    linearProject: procedure.input(project).query(({ctx, input}) => linear.connection(ctx.accountId, input.projectId)),
    findLinearTeams: procedure.input(project.extend({reference: linearKeyReference.optional(), after: cursor})).mutation(({ctx, input}) =>
      linear.teams(ctx.accountId, input.projectId, input.reference, input.after)),
    setLinearProject: procedure.input(project.extend({expected: z.uuid().nullable(), connection: linearConnectInput})).mutation(({ctx, input}) =>
      linear.connect(ctx.accountId, input.projectId, input.expected, input.connection)),
    linearIssues: procedure.input(scoped.extend({query: z.string().trim().max(160), showClosed: z.boolean(), after: cursor})).query(({ctx, input}) =>
      linear.issues(ctx.accountId, input.projectId, input.version, input.query, input.showClosed, input.after)),
    linearIssue: procedure.input(issue).query(({ctx, input}) =>
      linear.issue(ctx.accountId, input.projectId, input.version, input.issueId)),
    previewLinearTriage: procedure.input(issue.extend({updatedAt: z.string().min(1).max(100), draft: linearTriageDraft})).mutation(({ctx, input}) =>
      linear.preview(ctx.accountId, input.projectId, input.version, input.issueId, input.updatedAt, input.draft)),
    applyLinearTriage: procedure.input(project.extend({token: z.uuid()})).mutation(({ctx, input}) =>
      linear.apply(ctx.accountId, input.projectId, input.token)),
  };
}
