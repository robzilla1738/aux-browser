// `aux_settings`: anything Settings does, from a chat (agent/settings-control.ts). Aux's own engine and every local agent CLI's
// turn have it (provider-cli MCP_TOOLS); the gate (engine/toolset.ts `permit`) refuses a change in Read only and asks before
// one in Auto, as for any action of consequence.
import {Type} from 'typebox';
import {AUX_SETTINGS_TOOL, AUX_SETTINGS_TOOL_NAME} from '../prompts/aux-tools.ts';
import {changesSettings, type SettingsControl} from '../agent/settings-control.ts';
import {text, type Tool} from './common.ts';

export type AuxSettingsInput = {action: 'list' | 'get' | 'set' | 'describe' | 'call'; key?: string; value?: unknown; section?: string; procedure?: string; input?: unknown};
const P = AUX_SETTINGS_TOOL.params;

/** The setting or procedure a call names: what the gate decides on. */
export const settingsTarget = (input: Partial<AuxSettingsInput>) => input.action === 'set' || input.action === 'get' ? input.key : input.procedure;

export function auxSettingsTool(control: () => SettingsControl): Tool<AuxSettingsInput> {
  return {
    name: AUX_SETTINGS_TOOL_NAME, label: 'Settings', description: AUX_SETTINGS_TOOL.description,
    parameters: Type.Object({
      action: Type.Union(['list', 'get', 'set', 'describe', 'call'].map(name => Type.Literal(name)), {description: P.action}),
      key: Type.Optional(Type.String({minLength: 1, maxLength: 200, description: P.key})),
      value: Type.Optional(Type.Unknown({description: P.value})),
      section: Type.Optional(Type.String({maxLength: 64, description: P.section})),
      procedure: Type.Optional(Type.String({minLength: 1, maxLength: 200, description: P.procedure})),
      input: Type.Optional(Type.Unknown({description: P.input})),
    }) as never,
    async execute(_toolCallId, input) {
      const settings = control(), need = (field: 'key' | 'procedure') => {
        const given = input[field]?.trim();
        if (!given) throw new Error(`${input.action} needs \`${field}\`.`);
        return given;
      };
      const answer = input.action === 'list' ? await settings.list(input.section?.trim() || undefined)
        : input.action === 'get' ? {key: need('key'), value: await settings.get(need('key'))}
          : input.action === 'set' ? {key: need('key'), ...await settings.set(need('key'), input.value)}
            : input.action === 'describe' ? await settings.describe(input.procedure ?? need('key'))
              : {procedure: need('procedure'), result: await settings.call(need('procedure'), input.input)};
      // `changes`: whether it changed anything, so the chat says "Updated" for a change and "Read" for a look.
      const target = settingsTarget(input);
      return text(JSON.stringify(answer, null, 2), {action: input.action, ...target ? {target} : {}, changes: changesSettings(input.action, target)});
    },
  };
}
