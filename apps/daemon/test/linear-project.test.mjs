import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createLinearTriage, linearKeyReference, linearTriageDraft} from '../src/linear/project-triage.ts';

const fixtureId = suffix => `0a111111-1111-4111-8111-${String(suffix).padStart(12, '0')}`;
const organization = {id: fixtureId(1), name: 'Northline', urlKey: 'northline'};
const viewer = {id: fixtureId(2), name: 'Casey Reed'};
const team = {id: fixtureId(3), name: 'Platform', key: 'PLAT', archivedAt: null};
const first = {id: fixtureId(4), name: 'Triage', type: 'triage'}, second = {id: fixtureId(5), name: 'In Progress', type: 'started'};
const original = {id: fixtureId(6), identifier: 'PLAT-41', title: 'Checkout form drops the postal code', updatedAt: '2026-11-23T06:00:00Z',
  team: {id: team.id}, priority: 0, state: first, assignee: null, description: 'Checkout returns an empty postal code.'};
const keyReference = 'op://Test/Linear/API key';

test('a Project connection and every triage step verify the exact workspace, viewer and team', async () => {
  const records = new Map(), calls = [];
  let current = original, workspace = organization;
  const triage = createLinearTriage({
    project: (account, project) => [7, 8].includes(account) && ['web', 'ios'].includes(project),
    read: (account, project) => records.get(`${account}:${project}`) ?? null,
    save: (account, project, binding) => records.set(`${account}:${project}`, binding),
    key: async ref => { assert.equal(ref, keyReference); return 'fixture-only-secret'; },
    fetcher: async (url, options) => {
      assert.equal(url, 'https://api.linear.app/graphql');
      assert.equal(options.headers.authorization, 'fixture-only-secret');
      assert.equal(options.redirect, 'error');
      const body = JSON.parse(options.body), operation = /^(?:query|mutation) (\w+)/.exec(body.query)[1];
      calls.push({operation, ...body.variables});
      const org = {organization: workspace, viewer};
      const pageInfo = {hasNextPage: false, endCursor: null};
      switch (operation) {
        case 'AuxLinearTeams': return Response.json({data: {...org, teams: {nodes: [team], pageInfo}}});
        case 'AuxLinearTeam': return Response.json({data: {...org, team}});
        case 'AuxLinearIssues': return Response.json({data: {...org, team: {...team, issues: {nodes: [current], pageInfo}}}});
        case 'AuxLinearIssue': return Response.json({data: {...org, team: {...team, states: {nodes: [first, second]},
          issues: {nodes: body.variables.filter.id.eq === current.id && current.team.id === team.id ? [current] : []}}}});
        case 'AuxLinearTriage': {
          assert.equal(body.variables.id, current.id);
          assert.deepEqual(body.variables.input, {stateId: second.id, priority: 2, assigneeId: viewer.id});
          current = {...current, state: second, priority: 2, assignee: viewer, updatedAt: '2026-11-23T06:00:30Z'};
          return Response.json({data: {issueUpdate: {success: true, issue: current}}});
        }
        default: assert.fail(`Unexpected Linear operation ${operation}`);
      }
    },
  });
  assert.equal(linearKeyReference.safeParse('literal-key-is-not-stored').success, false);
  assert.equal(linearTriageDraft.safeParse({teamId: fixtureId(99)}).success, false);
  assert.equal(triage.connection(7, 'web'), null);
  const teams = await triage.teams(7, 'web', keyReference);
  assert.equal(teams.organization.name, 'Northline');
  const connection = await triage.connect(7, 'web', null, {reference: keyReference, workspaceId: organization.id, viewerId: viewer.id, teamId: team.id});
  assert.equal(connection.team.id, team.id);
  assert.equal('reference' in connection, false);
  assert.equal(triage.connection(8, 'web'), null);
  assert.equal(triage.connection(7, 'ios'), null);
  assert.equal(records.get('7:web').reference, keyReference);
  assert.deepEqual((await triage.teams(7, 'web')).teams, [{id: team.id, name: team.name, key: team.key}]);
  const data = await triage.issues(7, 'web', connection.version, 'plat-41', false);
  assert.deepEqual(calls.at(-1).filter, {or: [{title: {containsIgnoreCase: 'plat-41'}}, {number: {eq: 41}}], state: {type: {nin: ['completed', 'canceled']}}});
  assert.equal(calls.at(-1).team, team.id);
  assert.equal(data.issues[0].url, 'https://linear.app/northline/issue/PLAT-41');
  await assert.rejects(triage.issue(7, 'web', connection.version, fixtureId(37)), {code: 'NOT_FOUND'});
  await assert.rejects(triage.preview(7, 'web', connection.version, original.id, original.updatedAt, {stateId: fixtureId(99)}), {code: 'BAD_REQUEST'});
  const before = await triage.issue(7, 'web', connection.version, original.id);
  assert.equal(before.issue.description, original.description);
  const draft = {stateId: second.id, priority: 2, assignment: 'me'};
  const stale = await triage.preview(7, 'web', connection.version, original.id, original.updatedAt, draft);
  assert.equal(stale.after.assignee.id, viewer.id);
  assert.equal(calls.some(call => call.operation === 'AuxLinearTriage'), false);
  assert.throws(() => triage.apply(8, 'web', stale.token), {code: 'PRECONDITION_FAILED'});
  assert.throws(() => triage.apply(7, 'ios', stale.token), {code: 'PRECONDITION_FAILED'});
  workspace = {...organization, id: fixtureId(55)};
  await assert.rejects(triage.apply(7, 'web', stale.token), {code: 'CONFLICT'});
  workspace = organization;
  assert.equal(calls.some(call => call.operation === 'AuxLinearTriage'), false);
  const moved = await triage.preview(7, 'web', connection.version, original.id, original.updatedAt, draft);
  current = {...original, team: {id: fixtureId(57)}};
  await assert.rejects(triage.apply(7, 'web', moved.token), {code: 'NOT_FOUND'});
  current = original;
  const changed = await triage.preview(7, 'web', connection.version, original.id, original.updatedAt, draft);
  current = {...original, updatedAt: '2026-11-23T06:00:15Z'};
  await assert.rejects(triage.apply(7, 'web', changed.token), {code: 'CONFLICT'});
  current = original;
  const approved = await triage.preview(7, 'web', connection.version, original.id, original.updatedAt, draft);
  const [left, right] = await Promise.all([triage.apply(7, 'web', approved.token), triage.apply(7, 'web', approved.token)]);
  assert.deepEqual(left, right);
  assert.equal(left.issue.state.name, 'In Progress');
  assert.equal(calls.filter(call => call.operation === 'AuxLinearTriage').length, 1);
  const disconnect = await triage.preview(7, 'web', connection.version, original.id, current.updatedAt, {priority: 3});
  assert.equal(await triage.connect(7, 'web', connection.version, null), null);
  await assert.rejects(triage.apply(7, 'web', disconnect.token), {code: 'CONFLICT'});
  assert.equal(calls.filter(call => call.operation === 'AuxLinearTriage').length, 1);
});

test('Linear triage forgets replaced, disconnected, and rejected API key references', async () => {
  const records = new Map(), forgotten = [];
  const refA = 'op://Test/LinearA/key', refB = 'op://Test/LinearB/key', refBad = 'op://Test/LinearBad/key';
  const triage = createLinearTriage({
    project: () => true,
    read: (account, project) => records.get(`${account}:${project}`) ?? null,
    save: (account, project, binding) => records.set(`${account}:${project}`, binding),
    key: async ref => (ref === refBad ? 'bad-key' : 'good-key'),
    forget: ref => { forgotten.push(ref); },
    fetcher: async (_url, options) => {
      if (options.headers.authorization === 'bad-key') return new Response('unauthorized', {status: 401});
      return Response.json({data: {organization, viewer, team}});
    },
  });
  const firstConn = await triage.connect(7, 'web', null, {reference: refA, workspaceId: organization.id, viewerId: viewer.id, teamId: team.id});
  await assert.rejects(
    triage.connect(7, 'web', firstConn.version, {reference: refBad, workspaceId: organization.id, viewerId: viewer.id, teamId: team.id}),
    {code: 'UNAUTHORIZED'},
  );
  assert.deepEqual(forgotten, [refBad], 'rejected new reference is forgotten');
  const secondConn = await triage.connect(7, 'web', firstConn.version, {reference: refB, workspaceId: organization.id, viewerId: viewer.id, teamId: team.id});
  assert.deepEqual(forgotten, [refBad, refA], 'replacing a Linear connection forgets the previous reference');
  await triage.connect(7, 'web', secondConn.version, null);
  assert.deepEqual(forgotten, [refBad, refA, refB], 'disconnecting Linear forgets its reference');
});
