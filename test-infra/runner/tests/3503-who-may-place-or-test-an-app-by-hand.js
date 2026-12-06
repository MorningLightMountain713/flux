// fleet: 3
import {
  describe, it, before,
} from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { buildAppSpec, registerApp } from '../framework/app-helper.js';
import {
  appOwnerKey, fluxTeamKey, nodeKey, userKey,
} from '../framework/keys.js';
import { authenticate } from '../auth.js';
import { waitFor, waitForBootSettled, assertNoEvent } from '../framework/wait.js';
import { bootAndPeer } from '../framework/reconciler-suite.js';
import { dbClient } from '../framework/db-client.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';

// An app registered and not yet paid for exists only as a temporary message.
// installapplocally places registered apps, for the flux team, and never one of
// these. testappinstall installs nothing for anyone: it answers every caller with
// a notice saying so, because the frontend shows the payment step only when that
// call succeeds.

const REAL_NODES = 3;
const NODE = 0;

describe('who may place or test an app by hand', function () {
  let env;
  dumpLogsOnFailure(() => env);
  let appName;
  let messageHash;
  const client = () => env.clients[NODE];
  const authAs = async (key) => (await authenticate(client().url, key)).zelidauth;

  const marks = () => env.clients.map((c) => c.getLastEventId());
  // installapplocally placed nothing: no record of taking the app was written,
  // and the app is not installed.
  async function assertNotPlaced(afterIds) {
    await assertNoEvent(client(), 'app:placementRecorded', (d) => d.name === appName, 0, { afterId: afterIds[NODE] });
    expect(await dbClient(NODE + 1).localApp(appName), 'the app is installed on the node').to.equal(null);
  }

  before(async function () {
    this.timeout(420000);
    // Registration wants peers both ways; a fleet this small holds one each way.
    env = await createTestEnv({
      hookCtx: this,
      nodes: REAL_NODES,
      tickerAutostart: false,
      configOverrides: { fluxapps: { minOutgoing: 1, minIncoming: 1 } },
    });
    await bootAndPeer(env, { minOutbound: 1, minInbound: 1 });
    await Promise.all(env.clients.map((c) => waitForBootSettled(c, 240000)));
    await waitFor(async () => {
      const [outgoing, incoming] = await Promise.all([client().getPeers(), client().getIncomingPeers()]);
      return (outgoing.data?.length ?? 0) >= 1 && (incoming.data?.length ?? 0) >= 1;
    }, { timeout: 120000, interval: 2000, label: 'the registering node has a peer each way' });

    appName = `e2ehandplaced${Date.now()}`;
    const spec = buildAppSpec({ name: appName });
    const result = await registerApp(client().url, nodeKey(1), spec);
    expect(result.status, `fixture: the registration was refused: ${JSON.stringify(result)}`).to.equal('success');
    messageHash = result.data;
    await waitFor(async () => (await client().getTempMessages(messageHash)).data?.length > 0, {
      timeout: 60000, interval: 2000, label: 'the node holds the temporary message',
    });
  });

  afterTeardown(async function () {
    await env?.teardown();
  });

  it('refuses its owner placing it with installapplocally', async function () {
    this.timeout(120000);
    const afterIds = marks();
    const body = await client().installAppLocally(messageHash, await authAs(appOwnerKey()));

    expect(body, 'the owner was not refused').to.match(/Unauthorized/);
    await assertNotPlaced(afterIds);
  });

  it('does not place it for the flux team either', async function () {
    this.timeout(120000);
    const afterIds = marks();
    const body = await client().installAppLocally(messageHash, await authAs(fluxTeamKey()));

    expect(body, 'installapplocally read the temporary message').to.match(new RegExp(`Application Specifications of ${messageHash} not found`));
    await assertNotPlaced(afterIds);
  });

  for (const [who, key] of [['another user', userKey], ['its owner', appOwnerKey], ['the flux team', fluxTeamKey]]) {
    it(`answers ${who} testing it that nothing was installed, and installs nothing`, async function () {
      this.timeout(120000);
      const afterIds = marks();
      const body = await client().testAppInstall(messageHash, await authAs(key()));

      expect(body, 'the notice').to.include('Nothing was installed here.');
      expect(body, 'the notice').to.not.match(/Flux App .* successfully installed/);
      await assertNotPlaced(afterIds);
    });
  }
});
