import {randomUUID} from 'node:crypto';
import {TRPCError} from '@trpc/server';
import {z} from 'zod';
import {referenceIn} from '../secret-references.ts';

const GRAPHQL = 'https://api.linear.app/graphql';
const PAGE = 40, PREVIEW_MS = 5 * 60_000, MAX_PREVIEWS = 250;
const id = z.uuid();
const name = z.string().min(1).max(300);
const actor = z.object({id, name});
const workspace = z.object({id, name, urlKey: z.string().min(1).max(200)});
const team = z.object({id, name, key: name});
const state = z.object({id, name, type: z.string().max(100)});
const pageInfo = z.object({hasNextPage: z.boolean(), endCursor: z.string().max(2048).nullable()});
const identity = z.object({organization: workspace, viewer: actor});
const issue = z.object({
  id, identifier: name, title: z.string().max(2_000), updatedAt: z.string().max(100),
  priority: z.number().int().min(0).max(4), state, assignee: actor.nullable(), team: z.object({id}),
});
const issueDetail = issue.extend({description: z.string().nullable()});
const rootFields = 'organization { id name urlKey } viewer { id name }';
const teamFields = 'id name key';
const issueFields = 'id identifier title updatedAt priority state { id name type } assignee { id name } team { id }';
const teamsDocument = `query AuxLinearTeams($after: String) { ${rootFields} teams(first: 50, after: $after, includeArchived: false) { nodes { ${teamFields} } pageInfo { hasNextPage endCursor } } }`;
const teamDocument = `query AuxLinearTeam($team: String!) { ${rootFields} team(id: $team) { ${teamFields} archivedAt } }`;
const issuesDocument = `query AuxLinearIssues($team: String!, $first: Int!, $after: String, $filter: IssueFilter) {
  ${rootFields} team(id: $team) { id archivedAt issues(first: $first, after: $after, filter: $filter, includeArchived: false, orderBy: updatedAt) {
    nodes { ${issueFields} } pageInfo { hasNextPage endCursor }
  } }
}`;
const detailDocument = `query AuxLinearIssue($team: String!, $filter: IssueFilter) {
  ${rootFields} team(id: $team) { id archivedAt states(first: 100, includeArchived: false) { nodes { id name type } }
    issues(first: 1, filter: $filter, includeArchived: false) { nodes { ${issueFields} description } }
  }
}`;
const updateDocument = `mutation AuxLinearTriage($id: String!, $input: IssueUpdateInput!) {
  issueUpdate(id: $id, input: $input) { success issue { ${issueFields} } }
}`;

export const linearKeyReference = z.string().trim().min(1).max(512).refine(value => referenceIn(value)?.prefix === '',
  'Enter the API key’s 1Password secret reference.');
export const linearTriageDraft = z.strictObject({
  stateId: id.optional(), priority: z.number().int().min(0).max(4).optional(), assignment: z.enum(['me', 'unassigned']).optional(),
}).refine(value => Object.keys(value).length > 0, 'Choose a change to review.');
export const linearConnection = z.object({
  version: id, reference: linearKeyReference, organization: workspace, viewer: actor, team,
});
export type LinearConnection = z.infer<typeof linearConnection>;
const connectionInput = z.strictObject({reference: linearKeyReference.optional(), workspaceId: id, viewerId: id, teamId: id});
export const linearConnectInput = connectionInput.nullable();
type ConnectInput = z.infer<typeof connectionInput>;
type Draft = z.infer<typeof linearTriageDraft>;
type Issue = z.infer<typeof issue>;
type Scope = {accountId: number; projectId: string; connection: LinearConnection};
type Result = {issue: ReturnType<typeof shownIssue>};
type Preview = {
  scope: Scope; before: Issue; input: {stateId?: string; priority?: number; assigneeId?: string | null};
  expires: number; result?: Promise<Result>;
};

const problem = (code: ConstructorParameters<typeof TRPCError>[0]['code'], message: string) => new TRPCError({code, message});
const changed = () => problem('CONFLICT', 'The Linear connection changed. Open the Project’s Linear issues again.');
const shownConnection = ({reference: _reference, ...rest}: LinearConnection) => rest;
const shownIssue = (row: Issue, org: z.infer<typeof workspace>) => ({
  ...row, url: `https://linear.app/${encodeURIComponent(org.urlKey)}/issue/${encodeURIComponent(row.identifier)}`,
});

export function createLinearTriage(options: {
  project(accountId: number, projectId: string): boolean;
  read(accountId: number, projectId: string): LinearConnection | null;
  save(accountId: number, projectId: string, binding: LinearConnection | null): void;
  key(reference: string, fresh?: boolean): Promise<string | undefined>;
  forget?(reference: string): void | Promise<void>;
  fetcher?: typeof fetch;
}) {
  const previews = new Map<string, Preview>();
  const active = (accountId: number, projectId: string) => {
    if (!options.project(accountId, projectId)) throw problem('NOT_FOUND', 'Active Project not found.');
    return options.read(accountId, projectId);
  };
  const use = (accountId: number, projectId: string): Scope => {
    const connection = active(accountId, projectId);
    if (!connection) throw problem('PRECONDITION_FAILED', 'Connect a Linear team in this Project’s Personalize tab.');
    return {accountId, projectId, connection};
  };
  const verify = ({accountId, projectId, connection}: Scope) => {
    if (active(accountId, projectId)?.version !== connection.version) throw changed();
  };

  async function call<T>(key: string, query: string, variables: object, schema: z.ZodType<T>, writes = false): Promise<T> {
    let response: Response;
    try {
      response = await (options.fetcher ?? fetch)(GRAPHQL, {
        method: 'POST', headers: {authorization: key, 'content-type': 'application/json'}, body: JSON.stringify({query, variables}),
        redirect: 'error', signal: AbortSignal.timeout(15_000),
      });
    } catch {
      throw problem('BAD_GATEWAY', writes ? 'Linear’s reply was unavailable. Check the issue before trying again.' : 'Linear didn’t respond. Try again.');
    }
    if (response.status === 401 || response.status === 403)
      throw problem('UNAUTHORIZED', 'Linear didn’t accept this API key or its permissions.');
    if (response.status === 429) throw problem('TOO_MANY_REQUESTS', 'Linear is limiting requests. Try again shortly.');
    const body: unknown = await response.json().catch(() => null);
    const envelope = z.object({data: z.unknown(), errors: z.array(z.unknown()).optional()}).safeParse(body);
    const result = envelope.success && !envelope.data.errors?.length ? schema.safeParse(envelope.data.data) : null;
    if (!response.ok || !result?.success)
      throw problem('BAD_GATEWAY', writes ? 'Linear didn’t confirm this change. Check the issue before trying again.' : 'Linear couldn’t return this data. Check the key’s workspace and team permissions.');
    return result.data;
  }
  const resolve = async (reference: string, fresh = false) => {
    const key = await options.key(reference, fresh);
    if (!key || !/^[\x21-\x7e]{1,512}$/.test(key))
      throw problem('BAD_REQUEST', 'The reference must contain a valid Linear personal API key.');
    return key;
  };
  function sameIdentity(expected: LinearConnection, actual: z.infer<typeof identity>, teamId: string) {
    if (actual.organization.id !== expected.organization.id || actual.viewer.id !== expected.viewer.id || teamId !== expected.team.id)
      throw changed();
  }
  const details = async (scope: Scope, key: string, issueId: string) => {
    const expected = scope.connection;
    const result = await call(key, detailDocument, {team: expected.team.id, filter: {id: {eq: issueId}}},
      identity.extend({team: z.object({id, archivedAt: z.null(), states: z.object({nodes: z.array(state).max(100)}), issues: z.object({nodes: z.array(issueDetail).max(1)})})}));
    sameIdentity(expected, result, result.team.id);
    const row = result.team.issues.nodes[0];
    if (!row || row.id !== issueId || row.team.id !== expected.team.id)
      throw problem('NOT_FOUND', 'This issue is no longer in the connected Linear team.');
    verify(scope);
    return {row, states: result.team.states.nodes, organization: result.organization};
  };
  const cleanPreviews = () => {
    for (const [key, preview] of previews) if (preview.expires <= Date.now()) previews.delete(key);
    while (previews.size >= MAX_PREVIEWS) {
      const key = previews.keys().next().value;
      if (!key) break;
      previews.delete(key);
    }
  };

  return {
    connection: (accountId: number, projectId: string) => {
      const saved = active(accountId, projectId);
      return saved ? shownConnection(saved) : null;
    },
    async teams(accountId: number, projectId: string, reference?: string, after?: string) {
      const saved = active(accountId, projectId);
      const chosen = reference ?? saved?.reference;
      if (!chosen) throw problem('BAD_REQUEST', 'Enter a Linear API key reference.');
      const key = await resolve(chosen, !after);
      let result;
      try {
        result = await call(key, teamsDocument, {after}, identity.extend({teams: z.object({nodes: z.array(team).max(50), pageInfo})}));
      } catch (error) {
        if (reference && reference !== saved?.reference && error instanceof TRPCError && error.code === 'UNAUTHORIZED') await options.forget?.(reference);
        throw error;
      }
      active(accountId, projectId);
      return {organization: result.organization, viewer: result.viewer, teams: result.teams.nodes,
        next: result.teams.pageInfo.hasNextPage ? result.teams.pageInfo.endCursor : null};
    },
    async connect(accountId: number, projectId: string, expected: string | null, chosen: ConnectInput | null) {
      const saved = active(accountId, projectId);
      if ((saved?.version ?? null) !== expected) throw changed();
      if (!chosen) {
        options.save(accountId, projectId, null);
        if (saved?.reference) await options.forget?.(saved.reference);
        return null;
      }
      const reference = chosen.reference ?? saved?.reference;
      if (!reference) throw problem('BAD_REQUEST', 'Enter a Linear API key reference.');
      const key = await resolve(reference, true);
      let result;
      try {
        result = await call(key, teamDocument, {team: chosen.teamId}, identity.extend({team: team.extend({archivedAt: z.null()})}));
      } catch (error) {
        if (reference !== saved?.reference && error instanceof TRPCError && error.code === 'UNAUTHORIZED') await options.forget?.(reference);
        throw error;
      }
      if (result.organization.id !== chosen.workspaceId || result.viewer.id !== chosen.viewerId || result.team.id !== chosen.teamId)
        throw changed();
      if ((active(accountId, projectId)?.version ?? null) !== expected) throw changed();
      const mapping = {...result, team: team.parse(result.team), version: randomUUID(), reference};
      options.save(accountId, projectId, mapping);
      if (saved?.reference && saved.reference !== reference) await options.forget?.(saved.reference);
      return shownConnection(mapping);
    },
    async issues(accountId: number, projectId: string, version: string, query: string, showClosed: boolean, after?: string) {
      const scope = use(accountId, projectId);
      if (scope.connection.version !== version) throw changed();
      const ticket = /^(.*)-(\d+)$/.exec(query);
      const number = ticket?.[1]?.toUpperCase() === scope.connection.team.key.toUpperCase() ? Number(ticket?.[2]) : NaN;
      const filter = {
        ...query ? {or: [{title: {containsIgnoreCase: query}}, ...Number.isSafeInteger(number) ? [{number: {eq: number}}] : []]} : {},
        ...showClosed ? {} : {state: {type: {nin: ['completed', 'canceled']}}},
      };
      const key = await resolve(scope.connection.reference);
      const result = await call(key, issuesDocument, {team: scope.connection.team.id, first: PAGE, after, filter},
        identity.extend({team: z.object({id, archivedAt: z.null(), issues: z.object({nodes: z.array(issue).max(PAGE), pageInfo})})}));
      sameIdentity(scope.connection, result, result.team.id);
      if (result.team.issues.nodes.some(row => row.team.id !== result.team.id)) throw changed();
      verify(scope);
      return {issues: result.team.issues.nodes.map(row => shownIssue(row, result.organization)),
        next: result.team.issues.pageInfo.hasNextPage ? result.team.issues.pageInfo.endCursor : null};
    },
    async issue(accountId: number, projectId: string, version: string, issueId: string) {
      const scope = use(accountId, projectId);
      if (scope.connection.version !== version) throw changed();
      const {row, states, organization} = await details(scope, await resolve(scope.connection.reference), issueId);
      return {issue: {...shownIssue(row, organization), description: row.description?.slice(0, 20_000) ?? ''}, states};
    },
    async preview(accountId: number, projectId: string, version: string, issueId: string, updatedAt: string, draft: Draft) {
      const scope = use(accountId, projectId);
      if (scope.connection.version !== version) throw changed();
      const {row, states, organization} = await details(scope, await resolve(scope.connection.reference), issueId);
      if (row.updatedAt !== updatedAt) throw problem('CONFLICT', 'This Linear issue changed. Reload it before reviewing your changes.');
      const next = draft.stateId ? states.find(each => each.id === draft.stateId) : row.state;
      if (!next) throw problem('BAD_REQUEST', 'Choose a status from this Linear team.');
      const priority = draft.priority ?? row.priority;
      const assignee = draft.assignment === 'me' ? scope.connection.viewer : draft.assignment === 'unassigned' ? null : row.assignee;
      const input = {
        ...next.id !== row.state.id ? {stateId: next.id} : {},
        ...priority !== row.priority ? {priority} : {},
        ...assignee?.id !== row.assignee?.id ? {assigneeId: assignee?.id ?? null} : {},
      };
      if (!Object.keys(input).length) throw problem('BAD_REQUEST', 'Choose a change before reviewing.');
      cleanPreviews();
      const token = randomUUID();
      previews.set(token, {scope, before: row, input, expires: Date.now() + PREVIEW_MS});
      return {token, target: shownConnection(scope.connection), issue: shownIssue(issue.parse(row), organization), after: {state: next, priority, assignee}};
    },
    apply(accountId: number, projectId: string, token: string) {
      const preview = previews.get(token);
      if (!preview || preview.expires < Date.now() || preview.scope.accountId !== accountId || preview.scope.projectId !== projectId)
        throw problem('PRECONDITION_FAILED', 'This Linear preview expired. Review the issue again.');
      preview.result ??= (async () => {
        const {scope, before, input} = preview;
        verify(scope);
        const key = await resolve(scope.connection.reference);
        const {row, organization} = await details(scope, key, before.id);
        if (row.updatedAt !== before.updatedAt || row.state.id !== before.state.id || row.priority !== before.priority ||
          row.assignee?.id !== before.assignee?.id || row.title !== before.title)
          throw problem('CONFLICT', 'This Linear issue changed. Reload it before applying your changes.');
        verify(scope);
        const result = await call(key, updateDocument, {id: before.id, input},
          z.object({issueUpdate: z.object({success: z.literal(true), issue})}), true);
        if (result.issueUpdate.issue.id !== before.id || result.issueUpdate.issue.team.id !== scope.connection.team.id)
          throw problem('BAD_GATEWAY', 'Linear didn’t confirm this change. Check the issue before trying again.');
        return {issue: shownIssue(result.issueUpdate.issue, organization)};
      })();
      return preview.result;
    },
  };
}
