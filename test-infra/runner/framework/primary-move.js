import {
  crashFluxos, execInContainer, listAppContainers, releaseFluxos,
} from './container.js';
import { stopDaemon, startDaemon } from './syncthing-real.js';
import { ownerCommandOn } from './generation-record.js';
import { appOwnerKey } from './keys.js';
import { waitHolding } from './wait.js';

/**
 * Moves an app's primary off node `from` by the only way the fleet's election moves
 * a running primary, and brings `from` back as a holder of the app. Which holder
 * takes the app is the election's to decide: resolves with it, once `primaryOf`
 * names a node other than `from` and `from` is back. A poll of `primaryOf` that
 * asserts ends the move at the first breach.
 *
 * - Under the grant plane (`env.mastership` 'grant'): the owner yields the app on
 *   `from`, the grant is released and the first standby to ask is seated, and the
 *   owner's restart on `from` brings it back as a standby. `from` keeps running
 *   throughout.
 * - Under each node's own election a running primary is replaced only when it dies:
 *   `from`'s machine dies whole - FluxOS, the app's containers and syncthing - a
 *   standby takes the app over, and the machine comes back, its syncthing paused as a
 *   boot starts it. `from` returns inside the node-down grace only if the takeover
 *   leaves it the room production does (coupled-knobs assertGraceOutlivesTakeover).
 *
 * @param {object} env - the test environment
 * @param {{appName: string, from: number, primaryOf: () => Promise<number|null>,
 *   timeout?: number}} opts - `primaryOf` answers the node running the whole app, or
 *   null while none does
 * @returns {Promise<number>} the node running the app after the move
 */
export async function movePrimary(env, {
  appName, from, primaryOf, timeout = 300000,
}) {
  const a = env.clients[from];
  let moved = null;
  const took = async () => {
    const node = await primaryOf();
    if (node === null || node === from) return false;
    moved = node;
    return true;
  };
  const label = `another holder runs the app in place of node ${from}`;
  if (env.mastership === 'grant') {
    await ownerCommandOn(env, [from], `/apps/appyield/${appName}`, appOwnerKey());
    await waitHolding(took, { timeout, interval: 3000, label });
    await ownerCommandOn(env, [from], `/apps/apprestart/${appName}`, appOwnerKey());
    return moved;
  }
  await crashFluxos(a.container, { hold: true });
  const running = (await listAppContainers(a.container)).filter((c) => c.app === appName);
  await Promise.all(running.map((c) => execInContainer(a.container, `docker kill ${c.name}`)));
  await stopDaemon(a);
  await waitHolding(took, { timeout, interval: 3000, label });
  await startDaemon(a, { paused: true });
  await releaseFluxos(a.container);
  return moved;
}
