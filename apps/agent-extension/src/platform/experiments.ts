
export const EXPERIMENTS = ['ghostTabs', 'liveFolders', 'sinceLastVisit', 'popOutSmartCopy'] as const;
export type Experiment = (typeof EXPERIMENTS)[number];
export type Experiments = Record<Experiment, boolean>;

/** Each switch's getter and setter on chrome.auxBrowserPreferences. */
export const EXPERIMENT_CALLS: Readonly<Record<Experiment, {get: string; set: string}>> = {
  ghostTabs: {get: 'getExperimentGhostTabs', set: 'setExperimentGhostTabs'},
  liveFolders: {get: 'getExperimentLiveFolders', set: 'setExperimentLiveFolders'},
  sinceLastVisit: {get: 'getExperimentSinceLastVisit', set: 'setExperimentSinceLastVisit'},
  popOutSmartCopy: {get: 'getExperimentPopOutSmartCopy', set: 'setExperimentPopOutSmartCopy'},
};

export const ALL_ON: Experiments = {ghostTabs: true, liveFolders: true, sinceLastVisit: true, popOutSmartCopy: true};

/** What an extension page or the worker sends when a switch changed, so every other part reads them again. */
export const EXPERIMENTS_CHANGED = 'experiments:changed';

/** The browser's commands that belong to an experiment (aux_feature_commands.h, chrome_command_ids.h): New live folder;
 * Smart copy (⇧⌘C) and Pop out element. */
const EXPERIMENT_COMMANDS: ReadonlyMap<number, Experiment> = new Map([[34151, 'liveFolders'], [34166, 'popOutSmartCopy'], [34170, 'popOutSmartCopy']]);

/** Whether the browser offers a command here: one of a switched-off experiment's is left out of every list. */
export const offersCommand = (commandId: number, experiments: Experiments): boolean => {
  const experiment = EXPERIMENT_COMMANDS.get(commandId);
  return !experiment || experiments[experiment];
};

type Calls = object | undefined;
const callOf = (prefs: Calls, name: string) => {
  const found = (prefs as Record<string, unknown> | undefined)?.[name];
  return typeof found === 'function' ? (found as () => unknown).bind(prefs) : undefined;
};

/** Whether the browser has this experiment's switch: both its calls. */
export const hasSwitch = (prefs: Calls, experiment: Experiment): boolean => callOf(prefs, EXPERIMENT_CALLS[experiment].get) !== undefined && callOf(prefs, EXPERIMENT_CALLS[experiment].set) !== undefined;

/** Whether the browser has any of the switches: Settings › Experiments shows only where it does. */
export const hasExperiments = (prefs: Calls): boolean => EXPERIMENTS.some(experiment => hasSwitch(prefs, experiment));

/** The switches as the browser holds them. One the browser lacks, or a read that fails, is on: a feature is never taken away
 * by a browser that cannot say. */
export async function readExperiments(prefs: Calls): Promise<Experiments> {
  const values = await Promise.all(
    EXPERIMENTS.map(async experiment => {
      const get = callOf(prefs, EXPERIMENT_CALLS[experiment].get);
      return [experiment, get ? await Promise.resolve().then(get).then(value => value !== false, () => true) : true] as const;
    }),
  );
  return Object.fromEntries(values) as Experiments;
}
