// The model for what asks one once (entry-hooks.md B6): Tidy Tabs, download names, a lasso on an account with no fast
// model, and a chat's title.

/** Aux's hosted provider. The factory default model is its placeholder, which nothing can run: Aux offers no hosted AI. */
export const HOSTED_PROVIDER = 'aux';

type Selection = {provider: string; modelId: string; thinkingLevel?: string; fastMode?: boolean};
type Routing = {defaultModel?: Selection | undefined; modelCategories?: {fast?: Selection} | undefined};
/** The account's quick model: the `fast` override where the caller takes one, else the caller's `own` model (a chat's,
 * for its title), else the default model; a local agent CLI's own fast model in place of a CLI's (`quickModel`). A
 * selection still on the hosted placeholder is put through routing upkeep first, so the account's first usable model
 * answers. Undefined when the account has none. */
export async function quickSelection(settings: {get(key: string): unknown}, models: {rewriteRoutingSelectionsToAvailableModels(): Promise<Routing>},
  quickModel?: (selection: Selection) => Selection | undefined, {override = true, own}: {override?: boolean; own?: Selection | undefined} = {}): Promise<Selection | undefined> {
  const from = ({defaultModel, modelCategories}: Routing) => (override ? modelCategories?.fast : undefined) ?? own ?? defaultModel;
  let base = from({defaultModel: settings.get('defaultModel') as Selection | undefined, modelCategories: settings.get('modelCategories') as Routing['modelCategories']});
  if (!base || base.provider === HOSTED_PROVIDER) base = from(await models.rewriteRoutingSelectionsToAvailableModels());
  if (!base || base.provider === HOSTED_PROVIDER) return undefined;
  return quickModel?.(base) ?? base;
}
