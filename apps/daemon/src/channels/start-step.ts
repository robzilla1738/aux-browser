import type {Daemon} from '../daemon.ts';
import {accountBootstrap} from '../startup/accounts.ts';
import type {Channels} from './runtime.ts';

const WORK = `SELECT 1 FROM channel_connections WHERE enabled = 1
  UNION ALL SELECT 1 FROM channel_outbox WHERE state IN ('retry_wait', 'posting') OR (state IN ('sent', 'failed') AND updated_at < unixepoch() - 30 * 86400)
  LIMIT 1`;

export function registerChannelAccountStep(daemon: Daemon, channels: () => Promise<Pick<Channels, 'initialize'>>) {
  accountBootstrap(daemon).step('channels', ({id}) => {
    if (!daemon.data.stateSqlite(id).prepare(WORK).get()) return;
    daemon.background('channels', () => channels().then(made => made.initialize(id)).catch(error => daemon.logger.warn('[Channels] failed to initialize', {accountId: id, error})));
  });
}
