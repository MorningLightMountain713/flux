// Set NODE_CONFIG_DIR before any requires
process.env.NODE_CONFIG_DIR = `${process.cwd()}/tests/unit/globalconfig`;

const { expect } = require('chai');
const sinon = require('sinon');
const axios = require('axios');
const peerIdentityService = require('../../ZelBack/src/services/peerIdentityService');
const syncthingService = require('../../ZelBack/src/services/syncthingService');
const networkStateService = require('../../ZelBack/src/services/networkStateService');
const nodeDownStore = require('../../ZelBack/src/services/appMessaging/nodeDownStore');
const peerFolderLiveness = require('../../ZelBack/src/services/appMonitoring/peerFolderLiveness');
const globalState = require('../../ZelBack/src/services/utils/globalState');
const {
  PeerComponent, componentStateOnPeers, componentStateOnOtherHolders, peerComponentState, peerUndecided,
} = require('../../ZelBack/src/services/appMonitoring/peerComponent');

describe('peerComponent tests', () => {
  const appId = 'fluxw_a';
  const ctx = {
    appIds: [appId], folderIds: [appId], identifier: 'w_a', appName: 'a', liveness: {}, logPrefix: 'test',
  };

  // Each peer answers /apps/heldcomponents with what it holds; a peer given a
  // status answers with that error status instead - alive, and unreadable.
  const peersAnswer = (answers) => sinon.stub(axios, 'get').callsFake((url) => {
    const ip = Object.keys(answers).find((addr) => url.includes(`//${addr}/`));
    const answer = answers[ip];
    if (answer.status) return Promise.reject(Object.assign(new Error(`status ${answer.status}`), { response: { status: answer.status } }));
    return Promise.resolve({ data: { data: answer.held } });
  });

  // Every peer here predates the identity endpoint, and is read unsigned.
  beforeEach(() => {
    sinon.stub(peerIdentityService, 'askSigned').resolves({
      verdict: peerIdentityService.IdentityVerdict.UNVERIFIABLE, status: 404, data: null, mayReadUnsigned: true,
    });
  });

  afterEach(() => {
    sinon.restore();
  });

  // The question a primary returning paused asks, from the election and from
  // the folder monitor alike: what every other holder is doing with it.
  describe('componentStateOnOtherHolders', () => {
    const SELF = '1.1.1.1:16127';
    const asked = () => axios.get.getCalls().map((call) => call.args[0].split('/')[2]).sort();

    it('asks every other holder its locations name, and not this node', async () => {
      peersAnswer({ '2.2.2.2:16127': { held: [] }, '3.3.3.3:16137': { held: [appId] } });
      const read = sinon.stub().resolves([{ ip: SELF }, { ip: '2.2.2.2:16127' }, { ip: '3.3.3.3:16137' }]);

      expect(await componentStateOnOtherHolders(read, SELF, ctx)).to.equal(PeerComponent.RUNNING);
      sinon.assert.calledOnceWithExactly(read, 'a');
      expect(asked()).to.deep.equal(['2.2.2.2:16127', '3.3.3.3:16137']);
    });

    // FDM names a node by IP alone.
    it('asks a node FDM names that no location shares an IP with, and a listed one once, at its recorded address', async () => {
      peersAnswer({ '2.2.2.2:16137': { held: [] }, '4.4.4.4:16127': { held: [] } });
      const read = sinon.stub().resolves([{ ip: SELF }, { ip: '2.2.2.2:16137' }]);

      expect(await componentStateOnOtherHolders(read, SELF, ctx, { also: ['4.4.4.4', '2.2.2.2', '1.1.1.1'] }))
        .to.equal(PeerComponent.NOT_RUNNING);
      expect(asked()).to.deep.equal(['2.2.2.2:16137', '4.4.4.4:16127']);
    });

    it('answers UNKNOWN, asking no one, when the locations cannot be read', async () => {
      const probe = sinon.stub(axios, 'get').rejects(new Error('no peer should be probed'));
      const read = sinon.stub().rejects(new Error('database unavailable'));

      expect(await componentStateOnOtherHolders(read, SELF, ctx, { also: ['4.4.4.4:16127'] })).to.equal(PeerComponent.UNKNOWN);
      sinon.assert.notCalled(probe);
    });
  });

  describe('componentStateOnPeers', () => {
    it('answers NOT_RUNNING with no one to ask, and asks no one', async () => {
      const probe = sinon.stub(axios, 'get').rejects(new Error('no peer should be probed'));

      expect(await componentStateOnPeers([], ctx)).to.equal(PeerComponent.NOT_RUNNING);
      sinon.assert.notCalled(probe);
    });

    it('answers NOT_RUNNING when every peer holds something else', async () => {
      peersAnswer({ '1.1.1.1:16127': { held: ['fluxother_b'] }, '2.2.2.2:16127': { held: [] } });

      const state = await componentStateOnPeers([
        { ip: '1.1.1.1:16127', label: 'index 0' }, { ip: '2.2.2.2:16127', label: 'index 1' },
      ], ctx);

      expect(state).to.equal(PeerComponent.NOT_RUNNING);
    });

    it('answers RUNNING when one peer holds it, whatever the others answer', async () => {
      peersAnswer({ '1.1.1.1:16127': { status: 500 }, '2.2.2.2:16127': { held: [appId] } });

      const state = await componentStateOnPeers([
        { ip: '1.1.1.1:16127', label: 'index 0' }, { ip: '2.2.2.2:16127', label: 'index 1' },
      ], ctx);

      expect(state).to.equal(PeerComponent.RUNNING);
    });

    it('answers UNKNOWN when one peer cannot be ruled out and none holds it', async () => {
      peersAnswer({ '1.1.1.1:16127': { held: [] }, '2.2.2.2:16127': { status: 500 } });

      const state = await componentStateOnPeers([
        { ip: '1.1.1.1:16127', label: 'index 0' }, { ip: '2.2.2.2:16127', label: 'index 1' },
      ], ctx);

      expect(state).to.equal(PeerComponent.UNKNOWN);
    });
  });

  describe('a peer that signs what it holds', () => {
    const PEER = '2.2.2.2:16127';
    const signed = (answer) => peerIdentityService.askSigned.resolves({
      verdict: peerIdentityService.IdentityVerdict.VERIFIED, answer,
    });

    it('cannot be ruled out while it waits to take the app over', async () => {
      signed({ held: [], decided: [], waiting: [appId] });

      expect(await peerComponentState(PEER, { ...ctx, label: 'index 0' })).to.equal(PeerComponent.UNKNOWN);
    });

    it('does not hold the app while it waits for another app only', async () => {
      signed({ held: [], decided: [], waiting: ['fluxw_other'] });

      expect(await peerComponentState(PEER, { ...ctx, label: 'index 0' })).to.equal(PeerComponent.NOT_RUNNING);
    });

    it('does not hold the app when it answers without saying what it waits for', async () => {
      signed({ held: [], decided: [] });

      expect(await peerComponentState(PEER, { ...ctx, label: 'index 0' })).to.equal(PeerComponent.NOT_RUNNING);
    });
  });

  // An app with more than one activeStandby component is held by the node that holds any of
  // them: its primary runs them together.
  describe('an app with more than one activeStandby component', () => {
    const appIds = ['fluxdb_a', 'fluxweb_a'];
    const appCtx = {
      appIds, folderIds: appIds, identifier: 'db_a', appName: 'a', logPrefix: 'test', label: 'peer',
      liveness: { localConnectivity: () => ({ connected: true }) },
    };
    const PEER = '2.2.2.2:16127';

    it('reads a peer holding only a later activeStandby component as holding the app', async () => {
      peersAnswer({ [PEER]: { held: ['fluxweb_a'] } });

      expect(await peerComponentState(PEER, appCtx)).to.equal(PeerComponent.RUNNING);
    });

    it('reads a peer holding none of them as not holding the app', async () => {
      peersAnswer({ [PEER]: { held: ['fluxweb_b', 'fluxother_a'] } });

      expect(await peerComponentState(PEER, appCtx)).to.equal(PeerComponent.NOT_RUNNING);
    });

    // A whole-name match, as for one component: another app whose component
    // names merely contain these must not read as this app.
    it('does not read a longer container name as one of the app\'s', async () => {
      peersAnswer({ [PEER]: { held: ['fluxweb_a2', 'fluxdb_ab'] } });

      expect(await peerComponentState(PEER, appCtx)).to.equal(PeerComponent.NOT_RUNNING);
    });

    describe('a peer that does not answer', () => {
      // This node's syncthing saw the peer after it started, and holds no live
      // connection to it for whichever folders the test names.
      // `record` is where the peer's node-down record stands: certified down,
      // not certified, or unreadable.
      const evidence = (connectedFolders, record = 'standing') => {
        sinon.stub(axios, 'get').rejects(new Error('connect ECONNREFUSED'));
        sinon.stub(syncthingService, 'getConfigDevices').resolves([{ name: PEER, deviceID: 'PEERDEVICE' }]);
        sinon.stub(syncthingService, 'getDbCompletion').callsFake(async ({ folder }) => ({
          remoteState: connectedFolders.includes(folder) ? 'valid' : 'notSharing',
        }));
        sinon.stub(syncthingService, 'getDeviceConnections').resolves({});
        sinon.stub(syncthingService, 'getDeviceStats').resolves({ PEERDEVICE: { lastSeen: '2026-10-16T10:00:00Z' } });
        sinon.stub(syncthingService, 'getSystemStatus').resolves({ startTime: '2026-10-16T09:00:00Z' });
        sinon.stub(networkStateService, 'networkState').returns([{ ip: PEER, txhash: 'peertx', outidx: 0 }]);
        const read = sinon.stub(nodeDownStore, 'recordStateFor');
        if (record === 'unreadable') read.rejects(new Error('mongo down'));
        else read.withArgs('peertx:0').resolves({ state: record === 'standing' ? nodeDownStore.RECORD_STATE.STANDING : nodeDownStore.RECORD_STATE.NONE, key: null });
      };

      beforeEach(() => {
        globalState.syncthingDevicesIDCache.clear();
      });

      it('frees the app when its connection is gone for every activeStandby folder', async () => {
        evidence([]);

        expect(await peerComponentState(PEER, appCtx)).to.equal(PeerComponent.NOT_RUNNING);
      });

      // Canary for the test above: the same peer with one folder still connected
      // is one that may still be writing it.
      // A pre-v9 app's folder id is not its identifier, and syncthing knows only the
      // folder: asked about the identifier it gives no evidence, and a standby could
      // never take the app from a dead primary.
      it('judges a pre-v9 app by its folders, not by the names its components run under', async () => {
        evidence([]);
        syncthingService.getDbCompletion.withArgs(sinon.match({ folder: 'db_identity' })).rejects(new Error('no such folder'));

        expect(await peerComponentState(PEER, {
          ...appCtx, appIds: ['db_identity', 'fluxdb_a'], folderIds: ['fluxdb_a'],
        })).to.equal(PeerComponent.NOT_RUNNING);
      });

      it('does not free the app while one activeStandby folder is still connected to it', async () => {
        evidence(['fluxweb_a']);

        expect(await peerComponentState(PEER, appCtx)).to.equal(PeerComponent.UNKNOWN);
      });

      it('does not free the app while the anchor\'s folder is still connected to it', async () => {
        evidence(['fluxdb_a']);

        expect(await peerComponentState(PEER, appCtx)).to.equal(PeerComponent.UNKNOWN);
      });

      // A closed connection may be a restart or a reboot until the network
      // certifies the node down.
      // A certificate says the peer's FluxOS stopped, not its machine.
      it('does not free the app of a certified peer still connected, though no folder lists it', async () => {
        evidence([]);
        syncthingService.getDeviceConnections.resolves({ PEERDEVICE: { connected: true } });

        expect(await peerComponentState(PEER, appCtx)).to.equal(PeerComponent.UNKNOWN);
        expect(await peerFolderLiveness.silenceVerdict('fluxweb_a', PEER, {}))
          .to.equal(peerFolderLiveness.SilenceVerdict.CONNECTION_ALIVE);
      });

      it('reads a live connection at the address as connected, whatever the network says of the node', async () => {
        evidence([], 'none');
        syncthingService.getDeviceConnections.resolves({ PEERDEVICE: { connected: true } });

        expect(await peerFolderLiveness.syncthingConnected('fluxweb_a', PEER)).to.equal(true);
      });

      it('reads a connection this node\'s syncthing saw close as not connected', async () => {
        evidence([], 'none');

        expect(await peerFolderLiveness.syncthingConnected('fluxweb_a', PEER)).to.equal(false);
      });

      // Its connection went with it: this node has no connection left to ask about.
      it('frees the app of a certified peer whose device this node no longer holds', async () => {
        evidence([]);
        syncthingService.getConfigDevices.resolves([]);

        expect(await peerComponentState(PEER, appCtx)).to.equal(PeerComponent.NOT_RUNNING);
      });

      it('does not free the app of an uncertified peer whose device this node does not hold', async () => {
        evidence([], 'none');
        syncthingService.getConfigDevices.resolves([]);

        expect(await peerComponentState(PEER, appCtx)).to.equal(PeerComponent.UNKNOWN);
        expect(await peerFolderLiveness.silenceVerdict('fluxweb_a', PEER, {}))
          .to.equal(peerFolderLiveness.SilenceVerdict.NO_EVIDENCE);
      });

      it('does not free the app while the network has not certified the peer down', async () => {
        evidence([], 'none');

        expect(await peerComponentState(PEER, appCtx)).to.equal(PeerComponent.UNKNOWN);
      });

      it('does not free the app when the peer\'s node-down record cannot be read', async () => {
        evidence([], 'unreadable');

        expect(await peerComponentState(PEER, appCtx)).to.equal(PeerComponent.UNKNOWN);
      });

      it('names why it held: not certified, or a record it could not read', async () => {
        const { silenceVerdict, SilenceVerdict } = peerFolderLiveness;
        evidence([], 'none');
        expect(await silenceVerdict('fluxweb_a', PEER, {})).to.equal(SilenceVerdict.NOT_CERTIFIED);
        sinon.restore();
        evidence([], 'unreadable');
        expect(await silenceVerdict('fluxweb_a', PEER, {})).to.equal(SilenceVerdict.NO_EVIDENCE);
      });

      it('does not free the app when no listed node is at the peer\'s address', async () => {
        evidence([]);
        networkStateService.networkState.returns([{ ip: '203.0.113.200:16127', txhash: 'othertx', outidx: 0 }]);

        expect(await peerComponentState(PEER, appCtx)).to.equal(PeerComponent.UNKNOWN);
      });
    });

    describe('peerUndecided', () => {
      const answers = (decided) => {
        peerIdentityService.askSigned.resolves({
          verdict: peerIdentityService.IdentityVerdict.VERIFIED, answer: { held: decided, decided },
        });
      };

      it('reads a peer that has decided any of them as decided', async () => {
        answers(['fluxweb_a']);

        expect(await peerUndecided(PEER, appCtx)).to.equal(false);
      });

      it('reads a peer that has decided none of them as undecided', async () => {
        answers(['fluxweb_b']);

        expect(await peerUndecided(PEER, appCtx)).to.equal(true);
      });
    });
  });
});
