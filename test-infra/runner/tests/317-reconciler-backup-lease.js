// fleet: 10
import { describe, it, before } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { appDataRoot, execInContainer, getAppContainerStatus, restartDockerd } from '../framework/container.js';
import {
  setSynced, resetSyncState, resetFolderWrites, getPauseWrites,
} from '../framework/syncthing-control.js';
import { getSubnetConfig } from '../framework/subnet-config.js';
import { authenticate } from '../auth.js';
import { appOwnerKey } from '../framework/keys.js';
import { bootAndPeer, seedSyncthingApp } from '../framework/reconciler-suite.js';
import { waitForUp, assertNoEvent, waitFor } from '../framework/wait.js';
import { afterTeardown } from '../framework/teardown-hook.js';

// B1 end-to-end: backup holds a lease on the WHOLE app under its bare main
// name. While the lease is held, no reconcile of any component may actuate -
// including the reconnect sweep fired by a dockerd restart mid-backup (the
// exact key-format seam the unit tests cannot see: the producer writes the
// bare name, the consumer derives it from the component identifier). After the
// backup releases, the app must be running again (the backup's own restart
// tail or the next reconcile both satisfy the level-based contract).

async function isUp(client, appName) {
  const status = await getAppContainerStatus(client.container, appName);
  return !!(status && status.status.startsWith('Up'));
}

const subnet = getSubnetConfig();
const BEFORE_ARCHIVE = 'backup:beforeArchive';

describe('backup leases the whole app against the reconciler', function () {
  let env;
  const appName = `e2eblease${Date.now()}`;
  let app;

  before(async function () {
    this.timeout(420000);
    env = await createTestEnv({ hookCtx: this, nodes: 10, tickerAutostart: false });
    await bootAndPeer(env);
    await resetSyncState();
    // an r: app on its leader path: it starts immediately and uses syncthing,
    // so the backup flow takes the stop -> tar -> restart shape (the lease
    // window the reconciler must respect). hdd 2GB: the backup archive lands on
    // the SAME per-component volume as the appdata it tars, and the 512MB
    // urandom bulk below doesn't compress - bulk + archive must fit or the
    // backup dies ENOSPC mid-window (observed: the failed backup then never
    // resumed the app and the final is-up assert timed out).
    app = await seedSyncthingApp(env, {
      name: appName, syncMode: 'syncFirst', index: 0, hdd: 2,
    });
    await setSynced({ ip: subnet.nodeIp(1), folder: app.folder });
    await waitForUp(env.clients[0], appName, 'app running before backup');
    // bulk up appdata so the tar phase gives a real lease window - sized so the
    // backup's own resume-restart cannot land inside the post-sweep assert
    // window even on a fast host
    // (FLUX_APPS_FOLDER relocates the apps dir in the harness image)
    const bulk = await execInContainer(
      env.clients[0].container,
      `sh -c "d=${await appDataRoot(env.clients[0].container, appName)} && dd if=/dev/urandom of=\\$d/appdata/bulk.bin bs=1M count=512 && ls -l \\$d/appdata/bulk.bin"`,
    );
    if (bulk.exitCode !== 0) {
      throw new Error(`appdata bulk-up failed (lease window would be too small): ${bulk.stderr || bulk.output}`);
    }
  });

  afterTeardown(async function () {
    await resetSyncState().catch(() => {});
    await env?.teardown();
  });

  it('reconnect sweep mid-backup does not actuate the leased app; app runs again after release', async function () {
    this.timeout(300000);
    const client = env.clients[0];
    const auth = await authenticate(client.url, appOwnerKey());

    const heldBefore = await client.getDecisionCount('reconciler:held', app.identifier, 'operationHold');
    const afterId = client.getLastEventId();
    // the window: the backup has stopped the app and waits here before archiving
    await client.holdCheckpoint(BEFORE_ARCHIVE, appName);
    // not awaited: the unresolved promise IS the lease window
    const backupDone = client.appendBackupTask(appName, [appName], auth.zelidauth);
    const held = await client.waitForEvent('checkpoint:held', (d) => d.name === BEFORE_ARCHIVE && d.key === appName, 120000, { afterId });

    try {
      // fire the reconnect sweep inside the window
      await restartDockerd(client.container);
      // canary: with docker back, the sweep met the leased component and kept it down
      await waitFor(async () => await client.getDecisionCount('reconciler:held', app.identifier, 'operationHold') > heldBefore, {
        timeout: 120000, interval: 2000, label: 'the reconnect sweep kept the leased component down',
      });
      // while leased, the reconciler must not start/stop/recreate any component
      await assertNoEvent(client, 'reconciler:actuated', (d) => d.identifier === app.identifier && ['firstStart', 'restart', 'stopped', 'recreated'].includes(d.action), 10000, { afterId: held.id });
    } finally {
      await client.releaseCheckpoint(BEFORE_ARCHIVE, appName);
    }

    const body = await backupDone;
    // the success path ends with 'Finalizing...' - anything else (ENOSPC on the
    // archive, an early throw) means the lease window this test measures never
    // completed, and must fail HERE rather than masquerade as a lease violation
    expect(body).to.match(/Finalizing/, `backup did not complete: ${body.slice(-300)}`);

    // lease released: the level-based contract converges the app back to running
    await waitFor(async () => isUp(client, appName), { timeout: 120000, interval: 3000, label: 'app running again after backup released the lease' });
  });

  it('a monitor pass during the backup does not un-pause the folder it is holding', async function () {
    this.timeout(300000);
    const client = env.clients[0];
    const auth = await authenticate(client.url, appOwnerKey());
    // node numbers are 1-based in subnet-config (clients[0] is nodeIp(1)) - the
    // suite's own setSynced above uses the same offset. nodeIp(0) is .9, an
    // address nothing occupies, and its write log reads empty forever.
    const nodeIp = subnet.nodeIp(1);

    // the stub's write log is cumulative and the test above backed up this same
    // app on this same node, leaving a paused:true/paused:false pair in it. Read
    // unreset, that pair satisfies the hold-wait below before this test's backup
    // has taken any hold (making it vacuous) and then fails the assertion with
    // the PREVIOUS backup's legitimate resume. Suites 87 and 88 reset for the
    // same reason - the window has to be this test's own.
    await resetFolderWrites();

    // the unresolved promise is the lease window; the backup pauses the folder
    // inside it, and the app is held in backupInProgress for the whole run
    const backupDone = client.appendBackupTask(appName, [appName], auth.zelidauth);

    // the backup takes its hold - proves the window is real before we assert on it
    await waitFor(async () => (await getPauseWrites(nodeIp)).some((w) => w.id === app.folder && w.paused === true), {
      timeout: 120000, interval: 1000, label: 'backup paused the folder',
    });

    // taken AFTER the hold is observed, so the pass awaited below is one that
    // completed inside the window. Taken before the backup started, the wait
    // would be satisfied by a pass that finished before the folder was ever
    // paused - which proves a pass ran, not that one ran while it was held.
    const afterId = client.getLastEventId();

    // a real monitor pass runs inside the window: the pass reports the folder
    // it held, so a pass that completed after the backup released cannot
    // satisfy this and the writes read below are the window's own. Its write
    // set must not carry the held folder - un-pausing it mid-backup is the
    // propagated-deletion incident this whole change exists to prevent
    const pass = await client.waitForEvent(
      'syncthing:passComplete', (d) => d.heldForBusy?.includes(app.folder), 120000, { afterId },
    );
    expect(pass.data.wrote, 'the monitor pass must not write the folder a backup is holding')
      .to.not.include(app.folder);

    // and nothing un-paused it: the only pause writes for this folder in the
    // window are the backup's own, and no paused:false lands before the backup
    // itself resumes on release
    const pausesDuringHold = (await getPauseWrites(nodeIp)).filter((w) => w.id === app.folder);
    expect(pausesDuringHold.every((w) => w.paused === true), 'no un-pause of the held folder before release').to.equal(true);

    const body = await backupDone;
    expect(body).to.not.match(/Unauthorized/i);
    await waitFor(async () => isUp(client, appName), { timeout: 120000, interval: 3000, label: 'app running again after the hold released' });
  });
});
