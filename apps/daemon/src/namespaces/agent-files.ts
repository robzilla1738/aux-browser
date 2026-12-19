import {z} from 'zod';
import type {Bindings} from '../bindings.ts';
import type {Daemon} from '../daemon.ts';
import {createProjectStore} from '../aux-modules.ts';
import {DEFINITION_WALK, deleteOwnDefinition, listDefinitions, projectDefinitionDirs, saveOwnDefinition, type DefinitionModel, type OffNames} from '../skills/definitions.ts';
import {sshRuntime} from '../ssh/index.ts';
import {hostAgentFiles} from '../ssh/remote-tooling.ts';
import type {Core} from '../trpc/core.ts';
import type {ProcedureRecord} from '../trpc/placeholders.ts';

type Selection = {provider: string; modelId: string};
const NAME = z.string().trim().min(1).max(64), kind = z.enum(['agent', 'command']);

export function agentFileProcedures(accountProcedure: Core['accountProcedure'], daemon: Daemon, bindings: Bindings): ProcedureRecord {
  const projects: {get(accountId: number, projectId: string): {id: string; workspacePath?: string} | undefined} = createProjectStore(bindings);
  /** A Project's folder and, for an SSH Project, its definition files read on its host (ssh/remote-tooling.ts); none of them
   * when the host can't be reached. */
  const projectPlaces = async (accountId: number, projectId: string | null) => {
    const project = projectId ? projects.get(accountId, projectId) : undefined, remote = project && sshRuntime(daemon).workspaceFor(accountId, project);
    if (!remote) return {projectFolder: project?.workspacePath};
    const dirs = projectDefinitionDirs(remote.folder);
    return {projectFolder: remote.folder, projectFiles: (await hostAgentFiles(remote.access, remote.folder, dirs, DEFINITION_WALK).catch(() => undefined))?.definitions ?? new Map()};
  };
  const taskRoot = (accountId: number) => daemon.data.paths.accountTaskRoot(accountId);
  const off = (accountId: number) => (bindings.settings(accountId).get('customAgents') ?? {}) as OffNames;
  /** The model a file names as the composer can choose it: a category's model, or the exact one. */
  const selectionOf = (accountId: number, model: DefinitionModel | undefined): Selection | undefined => !model ? undefined : 'provider' in model ? model
    : (bindings.settings(accountId).get('modelCategories') as Record<string, Selection> | undefined)?.[model.category];
  const write = <R>(work: () => R) => daemon.boundary.sync(work);
  return {
    listAgentFiles: accountProcedure.input(z.object({projectId: z.string().min(1).nullable()})).query(async ({ctx, input}) => {
      const {agents, commands, problems} = listDefinitions({taskRoot: taskRoot(ctx.accountId), userHome: daemon.config.userHome, ...await projectPlaces(ctx.accountId, input.projectId)}, off(ctx.accountId));
      const withSelection = <T extends {model?: DefinitionModel}>(each: T) => (selection => selection ? {...each, selection} : each)(selectionOf(ctx.accountId, each.model));
      return {agents: agents.map(withSelection), commands: commands.map(withSelection), problems};
    }),
    setAgentFileEnabled: accountProcedure.input(z.object({kind, name: NAME, enabled: z.boolean()})).mutation(async ({ctx, input}) => {
      const key = input.kind === 'agent' ? 'agentsOff' : 'commandsOff';
      await bindings.settings(ctx.accountId).setAsync('customAgents', (value: unknown) => {
        const current = (value ?? {}) as OffNames, names = new Set(current[key]);
        if (input.enabled) names.delete(input.name);
        else names.add(input.name);
        return {...current, [key]: [...names].sort()};
      });
      return {ok: true};
    }),
    saveAgentFile: accountProcedure.input(z.object({kind, previousName: NAME.optional(), name: NAME, description: z.string().trim().max(1000), body: z.string().max(100_000),
      mode: z.enum(['primary', 'subagent', 'all']).optional(), model: z.string().trim().max(200).optional(), tools: z.array(z.string().trim().min(1).max(64)).max(64).optional(),
      argumentHint: z.string().trim().max(200).optional(), agent: NAME.optional(), subagent: z.boolean().optional()}))
      .mutation(({ctx, input}) => {
        const fields = input.kind === 'agent'
          ? {name: input.name, description: input.description, mode: input.mode ?? 'all', model: input.model || undefined, tools: input.tools, prompt: input.body}
          : {name: input.name, description: input.description, argumentHint: input.argumentHint || undefined, agent: input.agent, model: input.model || undefined, subagent: input.subagent === true, template: input.body};
        return {path: saveOwnDefinition(taskRoot(ctx.accountId), input.kind, fields, input.previousName, write)};
      }),
    deleteAgentFile: accountProcedure.input(z.object({kind, name: NAME})).mutation(({ctx, input}) => {
      deleteOwnDefinition(taskRoot(ctx.accountId), input.kind, input.name, write);
      return {ok: true};
    }),
  };
}
