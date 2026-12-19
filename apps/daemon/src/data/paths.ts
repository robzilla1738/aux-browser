import path from 'node:path';

export interface Homes {
  controlHome: string;
  taskHome: string;
}

export interface Paths extends Homes {
  accountsJson: string;
  pullRequestWatches: string;
  githubRoutineEvents: string;
  projectRepositoryReviews: string;
  pullRequestReviews: string;
  pullRequestLinks: string;
  threadLifecycle: string;
  /** The post-quantum service channel's epoch floor: the newest signer epoch accepted per service address. */
  serviceChannelJson: string;
  /** control/u/<account> */
  accountRoot(accountId: number): string;
  /** task/u/<account> */
  accountTaskRoot(accountId: number): string;
  stateDb(accountId: number): string;
  ledgerDb(accountId: number): string;
  driveDb(accountId: number): string;
  settingsJson(accountId: number): string;
  modelsJson(accountId: number): string;
  credentialsJson(accountId: number): string;
  remoteControlJson(accountId: number): string;
}

function accountFolder(accountId: number) {
  if (!Number.isSafeInteger(accountId) || accountId < 0) throw Error(`Not an account id: ${accountId}`);
  return String(accountId);
}

export function createPaths({controlHome, taskHome}: Homes): Paths {
  const accountRoot = (accountId: number) => path.join(controlHome, 'u', accountFolder(accountId));
  return {
    controlHome, taskHome,
    accountsJson: path.join(controlHome, 'accounts.json'),
    pullRequestWatches: path.join(controlHome, 'pull-request-watches.json'),
    githubRoutineEvents: path.join(controlHome, 'github-routine-events.json'),
    projectRepositoryReviews: path.join(controlHome, 'project-repository-reviews.json'),
    pullRequestReviews: path.join(controlHome, 'pull-request-reviews.json'),
    pullRequestLinks: path.join(controlHome, 'pull-request-links.json'),
    threadLifecycle: path.join(controlHome, 'thread-lifecycle.json'),
    serviceChannelJson: path.join(controlHome, 'service-channel.json'),
    accountRoot,
    accountTaskRoot: accountId => path.join(taskHome, 'u', accountFolder(accountId)),
    stateDb: accountId => path.join(accountRoot(accountId), 'state.db'),
    ledgerDb: accountId => path.join(accountRoot(accountId), 'context-awareness', 'ledger.db'),
    driveDb: accountId => path.join(accountRoot(accountId), 'sync', 'drive.db'),
    settingsJson: accountId => path.join(accountRoot(accountId), 'settings.json'),
    modelsJson: accountId => path.join(accountRoot(accountId), 'models.json'),
    credentialsJson: accountId => path.join(accountRoot(accountId), 'credentials.json'),
    remoteControlJson: accountId => path.join(accountRoot(accountId), 'remote-control.json'),
  };
}

/** `child` resolved under `root`, refusing a path that leaves it. */
export function within(root: string, child: string): string {
  const resolved = path.resolve(root, child), relative = path.relative(root, resolved);
  if (relative.startsWith('..') || path.isAbsolute(relative)) throw Error('The path leaves its folder');
  return resolved;
}
