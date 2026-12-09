import {
  blockPeerAccess, unblockPeerAccess, blockTraffic, unblockTraffic,
} from './container.js';
import { dropConnections } from './syncthing-real.js';
import { electMaster } from './fdm-control.js';
import { ownerCommandOn } from './generation-record.js';
import { appOwnerKey } from './keys.js';
import { waitHolding } from './wait.js';

const API_PORT = 16127;
const SYNCTHING_PORT = API_PORT + 2;

/**
 * Makes node `to` an app's primary in place of node `from`, which keeps running
 * throughout, the way the fleet's election moves a running primary. Resolves once
 * `to` runs every one of `components` and `from` none.
 *
 * - Under the grant plane (`env.mastership` 'grant'): the owner yields the app on
 *   `from`, the grant is released and a standby is seated, and the owner's restart on
 *   `from` brings it back as a standby.
 * - Under each node's own election: `to` loses sight of `from` - `from`'s API refuses
 *   it and syncthing between them is cut - while FDM names `to`. `from`, which still
 *   reaches `to`, stands down once `to` holds the app, and the cut is healed.
 *
 * @param {object} env - the test environment
 * @param {{appName: string, from: number, to: number, components: string[],
 *   runs: () => Promise<Object<number, string[]>>, timeout?: number}} opts - `runs`
 *   answers what each holder runs (g-components.js `oneHolderAtMost`)
 * @returns {Promise<void>}
 */
export async function movePrimary(env, {
  appName, from, to, components, runs, timeout = 300000,
}) {
  const a = env.clients[from];
  const b = env.clients[to];
  const moved = async () => {
    const running = await runs();
    return running[to].length === components.length && running[from].length === 0;
  };
  const label = `node ${to} runs the app in place of node ${from}`;
  if (env.mastership === 'grant') {
    await ownerCommandOn(env, [from], `/apps/appyield/${appName}`, appOwnerKey());
    await waitHolding(moved, { timeout, interval: 3000, label });
    await ownerCommandOn(env, [from], `/apps/apprestart/${appName}`, appOwnerKey());
    return;
  }
  await blockPeerAccess(a.container, [b.ip], API_PORT);
  await blockTraffic(a.container, [b.ip], SYNCTHING_PORT);
  try {
    await dropConnections(a, [b]);
    await electMaster(appName, b.ip);
    await waitHolding(moved, { timeout, interval: 3000, label });
  } finally {
    await unblockTraffic(a.container, [b.ip], SYNCTHING_PORT);
    await unblockPeerAccess(a.container, [b.ip], API_PORT);
  }
}
