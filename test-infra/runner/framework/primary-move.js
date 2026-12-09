import {
  crashFluxos, execInContainer, listAppContainers, releaseFluxos,
} from './container.js';
import { stopDaemon, startDaemon } from './syncthing-real.js';
import { ownerCommandOn } from './generation-record.js';
import { appOwnerKey } from './keys.js';
import { waitHolding } from './wait.js';

/**
 * Makes node `to` an app's primary in place of node `from`, and brings `from` back as
 * a holder of the app, by the only way the fleet's election moves a running primary.
 * Resolves once `moved` has answered true and `from` is back; a poll of `moved` that
 * asserts ends the move at the first breach.
 *
 * - Under the grant plane (`env.mastership` 'grant'): the owner yields the app on
 *   `from`, the grant is released and a standby is seated, and the owner's restart on
 *   `from` brings it back as a standby. `from` keeps running throughout.
 * - Under each node's own election a running primary is replaced only when it dies:
 *   `from`'s machine dies whole - FluxOS, the app's containers and syncthing - a
 *   standby takes the app over, and the machine comes back, its syncthing paused as a
 *   boot starts it. `from` returns inside the node-down grace only if the takeover
 *   leaves it the room production does (coupled-knobs assertGraceOutlivesTakeover).
 *
 * @param {object} env - the test environment
 * @param {{appName: string, from: number, to: number,
 *   moved: () => Promise<boolean>, timeout?: number}} opts - `moved` answers whether
 *   `to` runs the app and `from` does not
 * @returns {Promise<void>}
 */
export async function movePrimary(env, {
  appName, from, to, moved, timeout = 300000,
}) {
  const a = env.clients[from];
  const label = `node ${to} runs the app in place of node ${from}`;
  if (env.mastership === 'grant') {
    await ownerCommandOn(env, [from], `/apps/appyield/${appName}`, appOwnerKey());
    await waitHolding(moved, { timeout, interval: 3000, label });
    await ownerCommandOn(env, [from], `/apps/apprestart/${appName}`, appOwnerKey());
    return;
  }
  await crashFluxos(a.container, { hold: true });
  const running = (await listAppContainers(a.container)).filter((c) => c.app === appName);
  await Promise.all(running.map((c) => execInContainer(a.container, `docker kill ${c.name}`)));
  await stopDaemon(a);
  await waitHolding(moved, { timeout, interval: 3000, label });
  await startDaemon(a, { paused: true });
  await releaseFluxos(a.container);
}
