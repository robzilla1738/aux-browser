import {randomUUID} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {MCP_SERVER_NAME} from './rpc.mjs';

const RECEIPT_KEY = 'dev.aux/mcp-app-receipt';
const MAX_PENDING = 64;

/** Correlate an installed Codex tool item with a receipt the current Aux MCP turn made itself.
 * Only the nonce goes to Codex. The result and original configured identity stay with Aux. */
export function codexMcpApps() {
  const pending = new Map();
  return {
    publish(tool, input, receipt) {
      if (!tool.mcpAppResource || receipt?.resource !== tool.mcpAppResource || pending.size >= MAX_PENDING) return;
      const nonce = randomUUID();
      pending.set(nonce, {name: tool.name, input, receipt});
      return {[RECEIPT_KEY]: nonce};
    },
    take(item) {
      if (item?.type !== 'mcpToolCall' || item.server !== MCP_SERVER_NAME || item.status !== 'completed' || item.error) return;
      const nonce = item.result?._meta?.[RECEIPT_KEY], candidate = pending.get(nonce);
      const uri = item.mcpAppUi?.resourceUri ?? item.mcpAppResourceUri;
      if (!candidate || candidate.name !== item.tool || candidate.receipt.resource !== uri || !isDeepStrictEqual(candidate.input, item.arguments)) return;
      pending.delete(nonce);
      return candidate.receipt;
    },
  };
}
