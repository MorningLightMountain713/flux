'use strict';

// Set NODE_CONFIG_DIR before any requires
process.env.NODE_CONFIG_DIR = `${process.cwd()}/tests/unit/globalconfig`;

const chai = require('chai');
const chaiAsPromised = require('chai-as-promised');
const Dockerode = require('dockerode');
const config = require('config');
const sinon = require('sinon');
const fs = require('fs');
const path = require('path');
const { PassThrough } = require('stream');
const dockerService = require('../../ZelBack/src/services/dockerService');
const operationRegistry = require('../../ZelBack/src/services/utils/operationRegistry');
const appVolumeService = require('../../ZelBack/src/services/appLifecycle/appVolumeService');
const fluxNetworkHelper = require('../../ZelBack/src/services/fluxNetworkHelper');
const globalState = require('../../ZelBack/src/services/utils/globalState');
const specLibs = require('../../ZelBack/src/services/utils/specLibs');
const telemetryLogClient = require('../../ZelBack/src/services/telemetryLogClient');
const telemetryDaemon = require('./fixtures/telemetryDaemon');
const hostStorageCapability = require('../../ZelBack/src/services/utils/hostStorageCapability');
const { appsFolder: linkTestRoot } = require('../../ZelBack/src/services/utils/appConstants');

chai.use(chaiAsPromised);
const { expect } = chai;

// Almost everything here reaches docker only to turn a name into a container
// handle - getDockerContainer lists containers and matches on Names[0] - and
// then asserts something we own: which docker call was made, how a lease was
// held, how an error was classified. Those need a container to EXIST, not a
// container to be RUNNING, so the listing is stubbed and the suite no longer
// depends on a fixture container started by the npm script.
//
// The few tests whose subject really is docker's own behaviour say so, and
// stub only as far as the boundary they are testing.
const FIXTURE_ID = '46274c58c9a969e93c1f91a057f0a371c7b952e31a7aec73839afe1433fdee94';
const FIXTURE_NAME = 'website';

/** One entry, shaped as docker lists it, for the container the tests name. */
function fixtureListing(overrides = {}) {
  return [{
    Id: FIXTURE_ID,
    Names: [`/${FIXTURE_NAME}`],
    Image: 'runonflux/website',
    State: 'running',
    ...overrides,
  }];
}

/**
 * Set what docker reports, whether or not the listing is already stubbed - the
 * suite-wide hook below gets there first, and a test wanting its own listing
 * must be able to say so without tripping over it.
 */
/**
 * Network inspects reach docker through the modem directly (see
 * dockerService.inspectDockerNetwork), so this answers that request: `bodyOf`
 * gets the network name and returns the inspect body, or an Error to fail with.
 */
function stubNetworkInspect(bodyOf) {
  return sinon.stub(new Dockerode().modem.constructor.prototype, 'dial').callsFake((opts, callback) => {
    const name = decodeURIComponent(opts.path.slice('/networks/'.length, -1));
    const body = bodyOf(name);
    if (body instanceof Error) callback(body);
    else callback(null, body);
  });
}

function stubListing(entries) {
  const { listContainers } = Dockerode.prototype;
  if (listContainers.restore) return listContainers.resolves(entries);
  return sinon.stub(Dockerode.prototype, 'listContainers').resolves(entries);
}

// A directory under the apps folder holding `appdata` as a link to a sibling,
// handed to `run` and removed after it.
async function withLinkedAppdata(run) {
  fs.mkdirSync(linkTestRoot, { recursive: true });
  const dir = fs.mkdtempSync(`${linkTestRoot}fluxlinktest-`);
  try {
    fs.mkdirSync(path.join(dir, 'real'));
    fs.symlinkSync(path.join(dir, 'real'), path.join(dir, 'appdata'));
    await run(path.join(dir, 'appdata'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe('dockerService tests', () => {
  beforeEach(() => {
    stubListing(fixtureListing());
  });

  // Suite-wide, because several nested suites had no restore of their own and a
  // stub leaking into the next test shows up as "already wrapped" somewhere
  // unrelated. Runs after any nested afterEach, and restoring twice is harmless.
  afterEach(() => {
    sinon.restore();
  });

  describe('getDockerContainerHandle tests', () => {
    it('should return a container with a proper ID', () => {
      const dockerContainer = dockerService.getDockerContainerHandle('46274c58c9a969e93c1f91a057f0a371c7b952e31a7aec73839afe1433fdee94');

      expect(dockerContainer.id).to.be.a('string');
      expect(dockerContainer.defaultOptions).to.exist;
      expect(dockerContainer.modem).to.exist;
    });
  });

  describe('getAppIdentifier tests', () => {
    // It used to return an already-flux-prefixed input untouched, so that one
    // function could serve both a bare identifier and a docker name by sniffing
    // which it had been handed. That made it non-injective, and two distinct
    // components collided on one container name and one volume directory.
    it('is the identifier itself, so a component named flux* and its unprefixed twin stay distinct', async () => {
      expect(dockerService.getAppIdentifier('proxy_myapp')).to.equal('proxy_myapp');
      expect(dockerService.getAppIdentifier('fluxproxy_myapp')).to.equal('fluxproxy_myapp');
      expect(dockerService.getAppIdentifier('fluxproxy_myapp'))
        .to.not.equal(dockerService.getAppIdentifier('proxy_myapp'));
    });

    it('names a flat app\'s container by its identifier alone', async () => {
      expect(dockerService.getAppIdentifier('KadenaChainWebNode')).to.equal('KadenaChainWebNode');
      expect(dockerService.getAppIdentifier('FoldingAtHomeB')).to.equal('FoldingAtHomeB');
    });

    it('should round-trip getAppIdentifier for compose and plain names', async () => {
      ['db_App', 'testing1234', 'KadenaChainWebNode', 'FoldingAtHomeB'].forEach((bare) => {
        expect(dockerService.getBaseAppName(dockerService.getAppIdentifier(bare))).to.equal(bare);
      });
    });

    it('leaves any other identifier as it is', async () => {
      const appName = 'testing1234';
      const expected = 'testing1234';

      const result = dockerService.getAppIdentifier(appName);

      expect(result).to.equal(expected);
    });

    it('should handle empty app name', async () => {
      const appName = '';
      const expected = '';

      const result = dockerService.getAppIdentifier(appName);

      expect(result).to.equal(expected);
    });
  });

  describe('getBaseAppName tests', () => {
    it('should strip the "flux" prefix', async () => {
      expect(dockerService.getBaseAppName('fluxdb_App')).to.equal('db_App');
    });

    it('should strip the legacy "zel" prefix', async () => {
      // isManagedContainer claims zel containers too, so they reach the same
      // consumers and their identifiers must come back out intact
      expect(dockerService.getBaseAppName('zeldb_App')).to.equal('db_App');
    });

    it('strips the legacy prefix a name made before the move carries, and is not for a name made since', async () => {
      // A legacy name is `flux` or `zel` and the bare identifier; the caller
      // states it holds one by calling at all. A name made since the move is the
      // identifier already, and one whose component is genuinely named `flux*`
      // would lose its first four letters here.
      expect(dockerService.getBaseAppName('fluxKadenaChainWebNode')).to.equal('KadenaChainWebNode');
      expect(dockerService.getBaseAppName('zelnode_App')).to.equal('node_App');
      expect(dockerService.getBaseAppName('testing1234')).to.equal('testing1234');
      expect(dockerService.getBaseAppName('fluxproxy_App'), 'a modern name must not come through here').to.equal('proxy_App');
    });
  });

  describe('containerAppName tests', () => {
    const LABEL_KEYS = { APP: 'io.runonflux.app' };

    it('prefers the app label', () => {
      expect(dockerService.containerAppName(
        { labels: { 'io.runonflux.app': 'MyApp' }, name: '/fluxwww_MyApp' }, LABEL_KEYS,
      )).to.equal('MyApp');
    });

    it('reads the name for a pre-label composed container', () => {
      expect(dockerService.containerAppName({ labels: {}, name: '/fluxwww_MyApp' }, LABEL_KEYS)).to.equal('MyApp');
    });

    it('reads the name for a pre-label flat container', () => {
      expect(dockerService.containerAppName({ labels: {}, name: '/fluxMyApp' }, LABEL_KEYS)).to.equal('MyApp');
    });

    it('strips a legacy zel prefix by its own width, not flux width', () => {
      // `/zel` is three characters plus the slash; stripping five (the width of
      // `/flux`) ate the first character of a flat app's name, so the container
      // never matched its installed app and the orphan sweep kept trying to
      // remove something that does not exist - or, if a truncated name happened
      // to exist, the wrong app.
      expect(dockerService.containerAppName({ labels: {}, name: '/zelMyApp' }, LABEL_KEYS)).to.equal('MyApp');
      expect(dockerService.containerAppName({ labels: {}, name: '/zelwww_MyApp' }, LABEL_KEYS)).to.equal('MyApp');
    });

    it('returns null when the container states no name and carries no label', () => {
      expect(dockerService.containerAppName({ labels: {}, name: undefined }, LABEL_KEYS)).to.be.null;
    });
  });

  describe('containerIdentifier tests', () => {
    const schema = {
      LABEL_KEYS: { IDENTIFIER: 'io.runonflux.identifier' },
      readLabel: (labels, key) => (labels ? labels[key] : undefined),
    };

    it('reads the identifier label of a container named by its identifier', () => {
      expect(dockerService.containerIdentifier(
        { labels: { 'io.runonflux.identifier': 'web_bq3identity' }, name: '/web_bq3identity' }, schema,
      )).to.equal('web_bq3identity');
    });

    it('takes the label over the name, so a component named flux* keeps its name', () => {
      expect(dockerService.containerIdentifier(
        { labels: { 'io.runonflux.identifier': 'fluxproxy_bq3identity' }, name: '/fluxproxy_bq3identity' }, schema,
      )).to.equal('fluxproxy_bq3identity');
    });

    it('takes the 8.x prefix off the name of a container that carries no label', () => {
      expect(dockerService.containerIdentifier({ labels: {}, name: '/fluxwww_MyApp' }, schema)).to.equal('www_MyApp');
      expect(dockerService.containerIdentifier({ labels: undefined, name: '/zelwww_MyApp' }, schema)).to.equal('www_MyApp');
    });

    it('returns null when the container carries no label and states no name', () => {
      expect(dockerService.containerIdentifier({ labels: {}, name: undefined }, schema)).to.be.null;
    });
  });

  describe('isFluxOwnedContainer tests', () => {
    let schema;

    before(async () => {
      const { LABEL_KEYS, readLabel } = await specLibs.getSpecBackend();
      schema = { LABEL_KEYS, readLabel };
    });

    it('claims an app container by its identity label', () => {
      expect(dockerService.isFluxOwnedContainer(
        { labels: { 'io.runonflux.identifier': 'www_MyApp' }, name: '/fluxwww_MyApp' }, schema,
      )).to.equal(true);
    });

    it('claims a utility container the node named nothing and labelled by role', () => {
      // The case isManagedContainer cannot answer and the reason this predicate
      // exists apart from it: a file operation runs in a container created with
      // NO name, so docker assigns a random one and there is no component to
      // take an identity label from. Were it not claimed here, the two-hourly
      // non-flux sweep would stop a long copy out from under its caller.
      const fileop = { labels: { 'io.runonflux.role': 'fileop' }, name: '/nostalgic_hopper' };
      expect(dockerService.isFluxOwnedContainer(fileop, schema)).to.equal(true);
      expect(dockerService.isManagedContainer(fileop, schema.LABEL_KEYS)).to.equal(false);
    });

    it('claims a utility container labelled under the legacy role key', () => {
      const fileop = { labels: { 'runonflux.role': 'fileop' }, name: '/nostalgic_hopper' };
      expect(dockerService.isFluxOwnedContainer(fileop, schema)).to.equal(true);
    });

    it('claims a pre-label container by name, both prefixes', () => {
      expect(dockerService.isFluxOwnedContainer({ labels: {}, name: '/fluxMyApp' }, schema)).to.equal(true);
      expect(dockerService.isFluxOwnedContainer({ labels: {}, name: '/zelMyApp' }, schema)).to.equal(true);
    });

    it('disclaims a stranger, which is what the sweep then stops', () => {
      expect(dockerService.isFluxOwnedContainer(
        { labels: {}, name: '/postgres' }, schema,
      )).to.equal(false);
      expect(dockerService.isFluxOwnedContainer(
        { labels: undefined, name: '/postgres' }, schema,
      )).to.equal(false);
    });
  });

  describe('getAppDockerNameIdentifier tests', () => {
    it('keeps a name that already starts with "/"', async () => {
      const appName = '/Testing';
      const expected = '/Testing';

      const result = dockerService.getAppDockerNameIdentifier(appName);

      expect(result).to.equal(expected);
    });

    it('prefixes the slash docker lists a name with', async () => {
      const appName = 'testing1234';
      const expected = '/testing1234';

      const result = dockerService.getAppDockerNameIdentifier(appName);

      expect(result).to.equal(expected);
    });

    it('should handle empty app name', async () => {
      const appName = '';
      const expected = '/';

      const result = dockerService.getAppDockerNameIdentifier(appName);

      expect(result).to.equal(expected);
    });
  });

  const networkProto = Object.getPrototypeOf(new Dockerode().getNetwork('proto'));
  // The container firewall reads docker's networks before it applies the rules.
  const noAppNetworks = () => sinon.stub(Dockerode.prototype, 'listNetworks').resolves([]);

  describe('dockerCreateNetwork tests', () => {
    let egress;

    beforeEach(() => {
      egress = sinon.stub(fluxNetworkHelper, 'applyContainerEgressRules').resolves(true);
      noAppNetworks();
    });

    it('creates the network docker is asked for, then applies the container firewall', async () => {
      const created = new Dockerode().getNetwork('3f2c');
      const create = sinon.stub(Dockerode.prototype, 'createNetwork').resolves(created);

      const network = await dockerService.dockerCreateNetwork({ name: 'Testnetwork' });

      expect(network).to.equal(created);
      sinon.assert.calledOnceWithExactly(create, { name: 'Testnetwork', abortSignal: sinon.match.instanceOf(AbortSignal) });
      sinon.assert.calledOnce(egress);
      expect(egress.calledAfter(create), 'the firewall was applied before the network existed').to.equal(true);
    });
  });

  describe('dockerRemoveNetwork tests', () => {
    let egress;

    beforeEach(() => {
      egress = sinon.stub(fluxNetworkHelper, 'applyContainerEgressRules').resolves(true);
      noAppNetworks();
    });

    it('removes the network and applies the container firewall again', async () => {
      // docker answers a removal with an empty body
      const remove = sinon.stub(networkProto, 'remove').resolves(Buffer.alloc(0));

      const result = await dockerService.dockerRemoveNetwork(new Dockerode().getNetwork('Testnetwork'));

      expect(result).to.be.instanceOf(Buffer);
      expect(result).to.be.empty;
      sinon.assert.calledOnce(remove);
      expect(egress.calledAfter(remove), 'the firewall was applied before the network was gone').to.equal(true);
    });
  });

  describe('dockerNetworkInspect tests', () => {
    it('returns what docker reports of the network', async () => {
      const reported = { Name: 'Testnetwork', Id: '3f2c', EnableIPv6: false };
      const dial = stubNetworkInspect(() => reported);

      expect(await dockerService.dockerNetworkInspect(new Dockerode().getNetwork('Testnetwork'))).to.equal(reported);
      expect(dial.firstCall.args[0].path).to.equal('/networks/Testnetwork?');
    });
  });

  describe('dockerListContainers tests', () => {
    it('returns the listing docker answered with', async () => {
      const listing = fixtureListing();
      stubListing(listing);

      const result = await dockerService.dockerListContainers();

      expect(result).to.equal(listing);
    });

    it('passes every listing option through to docker', async () => {
      // `all` decides whether a stopped app container is visible at all, and a caller
      // told there is none treats the app as gone.
      stubListing([]);

      await dockerService.dockerListContainers(true, 5, true, 'somefilter');

      expect(Dockerode.prototype.listContainers.lastCall.args[0]).to.deep.equal({
        all: true, limit: 5, size: true, filter: 'somefilter',
      });
    });
  });

  describe('dockerListImages tests', () => {
    it('returns the image list docker answered with', async () => {
      const listing = [{ Id: 'sha256:5f1e', RepoTags: ['runonflux/website:latest'] }];
      sinon.stub(Dockerode.prototype, 'listImages').resolves(listing);

      const result = await dockerService.dockerListImages();

      expect(result).to.equal(listing);
    });
  });

  describe('dockerContainerLogs tests', () => {
    it('asks for a finished read of both streams, from the container the name resolves to', async () => {
      // `follow: true` leaves docker holding the connection open for as long as the
      // container lives, and this call has to return to answer the caller.
      const frames = Buffer.from('log');
      const logs = sinon.stub(Dockerode.Container.prototype, 'logs').resolves(frames);

      const result = await dockerService.dockerContainerLogs('website', 2);

      expect(logs.firstCall.args[0]).to.include({
        follow: false, stdout: true, stderr: true, tail: 2,
      });
      expect(logs.thisValues[0].id, 'read logs from a container other than the one named').to.equal(FIXTURE_ID);
      expect(result).to.equal(frames);
    });
  });

  describe('the node\'s log reader', () => {
    // Docker frames each write with an 8-byte header (Tty false).
    function dockerFrames(bodies) {
      return Buffer.concat(bodies.map((body) => {
        const payload = Buffer.from(body, 'utf8');
        const header = Buffer.alloc(8);
        header.writeUInt8(1, 0);
        header.writeUInt32BE(payload.length, 4);
        return Buffer.concat([header, payload]);
      }));
    }

    const stamp = (ms) => new Date(ms).toISOString().replace('Z', '000000Z');
    const LINES = [
      `${stamp(1000)} boot`,
      `${stamp(2000)} serving`,
      `${stamp(2000)} same millisecond`,
      `${stamp(1500)} older stamp, written later`,
    ];

    let daemon = null;

    afterEach(async () => {
      if (daemon) await daemon.close();
      daemon = null;
      telemetryLogClient.useSocket(telemetryLogClient.QUERY_SOCKET);
    });

    function dockerNode() {
      telemetryLogClient.useSocket(path.join(__dirname, 'no-such-dir', 'query.sock'));
    }

    async function daemonNode(respond) {
      daemon = await telemetryDaemon.fakeDaemon(respond);
      telemetryLogClient.useSocket(daemon.socketPath);
    }

    [{ lineCount: 'all' }, { lineCount: 2 }].forEach((options) => {
      it(`answers a poll for ${options.lineCount} lines in the docker reader's shape`, async () => {
        dockerNode();
        const window = options.lineCount === 'all' ? LINES : LINES.slice(-options.lineCount);
        sinon.stub(Dockerode.Container.prototype, 'logs').resolves(dockerFrames(window.map((l) => `${l}\n`)));
        const fromDocker = await dockerService.dockerContainerLogsPolling('website', options);
        sinon.restore();
        stubListing(fixtureListing());

        await daemonNode((request, socket) => telemetryDaemon.answer(socket, window, {
          position: {
            ...fromDocker.position, ino: '12', first_ns: '1000000000', off: 512,
          },
        }));
        const fromDaemon = await dockerService.dockerContainerLogsPolling('website', options);

        const { position: dockerPosition, ...dockerRest } = fromDocker;
        const { position: daemonPosition, ...daemonRest } = fromDaemon;
        expect(daemonRest).to.deep.equal(dockerRest);
        expect(daemonPosition).to.include(dockerPosition);
      });
    });

    it('reads a daemon node\'s log from the daemon, for the container the name resolves to', async () => {
      const logs = sinon.stub(Dockerode.Container.prototype, 'logs');
      await daemonNode((request, socket) => telemetryDaemon.answer(socket, LINES));

      const result = await dockerService.dockerContainerLogsPolling('website', { lineCount: 'all' });

      expect(daemon.requests[0].container).to.equal(FIXTURE_ID);
      expect(result.lines).to.deep.equal(LINES);
      expect(logs.called, 'a daemon node never reads a log through docker').to.be.false;
    });

    it('answers the daemon\'s not_found as the docker reader answers a container it cannot find', async () => {
      await daemonNode((request, socket) => socket.end('{"v":1,"ok":false,"error":"not_found","message":"no such container log"}\n'));

      await expect(dockerService.dockerContainerLogsPolling('website', {}))
        .to.be.rejectedWith('Container website not found');
    });

    ['unreadable', 'busy', 'timeout'].forEach((code) => {
      it(`answers the daemon's ${code} with that error, never a docker read`, async () => {
        const logs = sinon.stub(Dockerode.Container.prototype, 'logs');
        await daemonNode((request, socket) => socket.end(`{"v":1,"ok":false,"error":"${code}","message":"m"}\n`));

        await expect(dockerService.dockerContainerLogsPolling('website', { lineCount: 100 }))
          .to.be.rejectedWith(telemetryLogClient.TelemetryLogError).and.eventually.include({ code });
        await expect(dockerService.dockerContainerLogText('website', 100))
          .to.be.rejectedWith(telemetryLogClient.TelemetryLogError).and.eventually.include({ code });
        expect(logs.called).to.be.false;
      });
    });

    it('gives /apps/applog the same text from either reader, blank entries included', async () => {
      dockerNode();
      sinon.stub(Dockerode.Container.prototype, 'logs').resolves(dockerFrames(['first\n', '\n', '  third\n']));
      const fromDocker = await dockerService.dockerContainerLogText('website', 3);
      sinon.restore();
      stubListing(fixtureListing());

      await daemonNode((request, socket) => telemetryDaemon.answer(socket, [
        `${stamp(1000)} first`, `${stamp(2000)} `, `${stamp(3000)}   third`,
      ]));
      const fromDaemon = await dockerService.dockerContainerLogText('website', 3);

      expect(fromDocker).to.equal('first\n\n  third\n');
      expect(fromDaemon).to.equal(fromDocker);
      expect(daemon.requests[0].tail).to.equal(3);
    });
  });

  describe('getManagedContainer (a container and what its labels say of it)', () => {
    const IDENTITY = 'b7kq2mzr4xw6hvtn3ycd5jfa8slpegu9';
    const IDENTIFIER = `web_${IDENTITY}`;

    // A container as the node creates it: named by its identifier and carrying
    // the identity labels the one create step stamps.
    async function stamped(overrides = {}) {
      const { identityLabels } = await specLibs.getSpecBackend();
      return {
        Id: FIXTURE_ID,
        Names: [`/${IDENTIFIER}`],
        Labels: identityLabels({
          appName: 'myapp', name: 'web', identifier: IDENTIFIER, identity: IDENTITY,
        }),
        ...overrides,
      };
    }

    it('answers the handle, the identifier and the identity stamped on the container of that name, and no owner', async () => {
      stubListing([await stamped()]);

      const found = await dockerService.getManagedContainer(IDENTIFIER);

      expect(found.container.id).to.equal(FIXTURE_ID);
      expect(found.identifier).to.equal(IDENTIFIER);
      expect(found.identity).to.equal(IDENTITY);
      expect(found).to.have.all.keys('container', 'identifier', 'identity');
    });

    it('answers the app\'s name as the identity of a container of an app with none minted', async () => {
      const { identityLabels } = await specLibs.getSpecBackend();
      stubListing([await stamped({
        Names: ['/web_myapp'],
        Labels: identityLabels({
          appName: 'myapp', name: 'web', identifier: 'web_myapp', identity: null,
        }),
      })]);

      const found = await dockerService.getManagedContainer('web_myapp');

      expect(found.identity).to.equal('myapp');
    });

    it('answers null for a name no container has', async () => {
      stubListing([]);
      expect(await dockerService.getManagedContainer(IDENTIFIER)).to.equal(null);
    });

    it('answers null for a container of the exact name that carries no identifier label: it is not one of ours', async () => {
      stubListing([await stamped({ Labels: { 'com.example.app': 'myapp' } })]);
      expect(await dockerService.getManagedContainer(IDENTIFIER)).to.equal(null);
    });

    it('lets the exact name decide, not the filter: a longer name does not answer', async () => {
      stubListing([await stamped({ Names: [`/${IDENTIFIER}extra`] })]);
      expect(await dockerService.getManagedContainer(IDENTIFIER)).to.equal(null);
    });

    it('reads the identity off the label and nothing off the name', async () => {
      // The name carries another app's name in the app's place; the labels are
      // what was stamped at create, and they are what answers.
      stubListing([await stamped({ Names: ['/web_someoneelse'] })]);

      const found = await dockerService.getManagedContainer('web_someoneelse');

      expect(found.identifier).to.equal(IDENTIFIER);
      expect(found.identity).to.equal(IDENTITY);
    });
  });

  describe('dockerContainerInspect tests', () => {
    it('resolves the name to its container and returns what docker reports', async () => {
      // What this owns is the resolution and the hand-back. Asserting the shape
      // of docker's inspect payload would be testing dockerode, not us.
      const payload = { Id: FIXTURE_ID, State: { Status: 'running' }, Config: { Image: 'runonflux/website' } };
      const inspect = sinon.stub(Dockerode.Container.prototype, 'inspect').resolves(payload);

      const result = await dockerService.dockerContainerInspect('website');

      expect(result).to.equal(payload);
      expect(inspect.calledOnce).to.equal(true);
    });

    it('passes the caller\'s inspect options through, under a deadline', async () => {
      const inspect = sinon.stub(Dockerode.Container.prototype, 'inspect').resolves({});

      await dockerService.dockerContainerInspect('website', { identifierType: 'name' });

      const { abortSignal, ...passed } = inspect.firstCall.args[0];
      expect(passed).to.deep.equal({});
      // An unbounded probe is how a wedged daemon stays invisible: every retry
      // count in this tree is counted in answers, and a daemon that gives none
      // never reaches a second attempt.
      expect(abortSignal, 'the probe is bounded').to.be.an.instanceOf(AbortSignal);
    });

    // A sized inspect walks the container's filesystem, as a sized listing does.
    it('leaves a sized inspect unbounded', async () => {
      const inspect = sinon.stub(Dockerode.Container.prototype, 'inspect').resolves({});

      await dockerService.dockerContainerInspect('website', { size: true });

      expect(inspect.firstCall.args[0]).to.deep.equal({ size: true });
    });

    it('should throw error if the container does not exist', async () => {
      const containerName = 'testing1234';

      const result = await dockerService.dockerContainerInspect(containerName);
      expect(result).to.be.null;
    });
  });

  describe('classifyContainerNetworkAttachment / isContainerDetachedFromNetwork tests', () => {
    it('reports attached when the managed network carries an IP', () => {
      const attachment = dockerService.classifyContainerNetworkAttachment({
        HostConfig: { NetworkMode: 'fluxDockerNetwork_appx' },
        State: { Running: true },
        NetworkSettings: { Networks: { fluxDockerNetwork_appx: { IPAddress: '172.23.0.5' } } },
      });

      expect(attachment).to.deep.equal({
        managed: true, running: true, networkMode: 'fluxDockerNetwork_appx', attached: true,
      });
      expect(dockerService.isContainerDetachedFromNetwork(attachment)).to.equal(false);
    });

    it('flags a running managed container with an empty Networks as detached', () => {
      const attachment = dockerService.classifyContainerNetworkAttachment({
        HostConfig: { NetworkMode: 'fluxDockerNetwork_appx' },
        State: { Running: true },
        NetworkSettings: { Networks: {} },
      });

      expect(attachment.managed).to.equal(true);
      expect(attachment.attached).to.equal(false);
      expect(dockerService.isContainerDetachedFromNetwork(attachment)).to.equal(true);
    });

    it('flags detached when the endpoint exists but has no IP (half-programmed)', () => {
      const attachment = dockerService.classifyContainerNetworkAttachment({
        HostConfig: { NetworkMode: 'fluxDockerNetwork_appx' },
        State: { Running: true },
        NetworkSettings: { Networks: { fluxDockerNetwork_appx: { IPAddress: '' } } },
      });

      expect(dockerService.isContainerDetachedFromNetwork(attachment)).to.equal(true);
    });

    it('does not flag a stopped container as detached', () => {
      const attachment = dockerService.classifyContainerNetworkAttachment({
        HostConfig: { NetworkMode: 'fluxDockerNetwork_appx' },
        State: { Running: false },
        NetworkSettings: { Networks: {} },
      });

      expect(attachment.running).to.equal(false);
      expect(dockerService.isContainerDetachedFromNetwork(attachment)).to.equal(false);
    });

    it('never flags a non-managed (host-networked) container as detached', () => {
      const attachment = dockerService.classifyContainerNetworkAttachment({
        HostConfig: { NetworkMode: 'host' },
        State: { Running: true },
        NetworkSettings: { Networks: {} },
      });

      expect(attachment.managed).to.equal(false);
      expect(dockerService.isContainerDetachedFromNetwork(attachment)).to.equal(false);
    });

    it('tolerates a partial/empty inspect object', () => {
      const attachment = dockerService.classifyContainerNetworkAttachment({});
      expect(attachment).to.deep.equal({
        managed: false, running: false, networkMode: null, attached: false,
      });
    });

    it('isContainerDetachedFromNetwork tolerates missing input', () => {
      expect(dockerService.isContainerDetachedFromNetwork(undefined)).to.equal(false);
      expect(dockerService.isContainerDetachedFromNetwork(null)).to.equal(false);
    });
  });

  describe('dockerNetworkState tests', () => {
    afterEach(() => {
      sinon.restore();
    });

    it('reports exists when the network inspects cleanly', async () => {
      stubNetworkInspect(() => ({ Name: 'fluxDockerNetwork_appx' }));

      await expect(dockerService.dockerNetworkState('fluxDockerNetwork_appx')).to.eventually.equal('exists');
    });

    it('reports absent only when docker itself confirms the network is not listed', async () => {
      stubNetworkInspect(() => new Error('no such network'));
      sinon.stub(Dockerode.prototype, 'listNetworks').resolves([{ Name: 'bridge' }, { Name: 'fluxDockerNetwork_other' }]);

      await expect(dockerService.dockerNetworkState('fluxDockerNetwork_appx')).to.eventually.equal('absent');
    });

    it('reports exists when the inspect failed transiently but the network IS listed', async () => {
      stubNetworkInspect(() => new Error('EAI_AGAIN'));
      sinon.stub(Dockerode.prototype, 'listNetworks').resolves([{ Name: 'fluxDockerNetwork_appx' }]);

      await expect(dockerService.dockerNetworkState('fluxDockerNetwork_appx')).to.eventually.equal('exists');
    });

    it('reports unknown (never absent) when docker cannot answer at all', async () => {
      // the caller destroys a container on "absent", so an unreachable daemon must
      // never be read as a missing network
      stubNetworkInspect(() => new Error('connect ENOENT /var/run/docker.sock'));
      sinon.stub(Dockerode.prototype, 'listNetworks').rejects(new Error('connect ENOENT /var/run/docker.sock'));

      await expect(dockerService.dockerNetworkState('fluxDockerNetwork_appx')).to.eventually.equal('unknown');
    });
  });

  describe('getAppNameByContainerIp tests', () => {
    const networks = {
      fluxDockerNetwork_bident: {
        Name: 'fluxDockerNetwork_bident',
        Labels: { 'io.runonflux.app-network': 'myshop' },
        IPAM: { Config: [{ Subnet: '172.23.5.0/24' }] },
      },
      fluxDockerNetwork_legacyapp: {
        Name: 'fluxDockerNetwork_legacyapp',
        IPAM: { Config: [{ Subnet: '172.23.6.0/24' }] },
      },
    };

    beforeEach(() => {
      sinon.stub(Dockerode.prototype, 'listNetworks').resolves(Object.values(networks).map(({ Name }) => ({ Name })));
      stubNetworkInspect((name) => networks[name]);
    });

    it('answers the app name its network is labelled with, not the identity it is named from', async () => {
      expect(await dockerService.getAppNameByContainerIp('172.23.5.7')).to.equal('myshop');
    });

    it('answers a pre-label network by its name', async () => {
      expect(await dockerService.getAppNameByContainerIp('172.23.6.7')).to.equal('legacyapp');
    });

    it('answers null for an address in no app network', async () => {
      expect(await dockerService.getAppNameByContainerIp('10.9.9.9')).to.equal(null);
    });
  });

  describe('getFreeFluxAppNetworkOctet tests', () => {
    const net = (subnet) => ({ Name: 'fluxDockerNetwork_x', IPAM: { Config: [{ Subnet: subnet }] } });

    afterEach(() => {
      sinon.restore();
    });

    it('returns the lowest free octet (1) when only the base network exists', async () => {
      sinon.stub(Dockerode.prototype, 'listNetworks').resolves([net('172.23.0.0/24')]);

      await expect(dockerService.getFreeFluxAppNetworkOctet()).to.eventually.equal(1);
    });

    it('returns the first gap when low octets are already taken', async () => {
      sinon.stub(Dockerode.prototype, 'listNetworks').resolves(
        ['172.23.0.0/24', '172.23.1.0/24', '172.23.2.0/24', '172.23.4.0/24'].map(net),
      );

      await expect(dockerService.getFreeFluxAppNetworkOctet()).to.eventually.equal(3);
    });

    it('ignores subnets outside the 172.23.x.0/24 app range', async () => {
      sinon.stub(Dockerode.prototype, 'listNetworks').resolves(
        ['172.23.1.0/24', '10.0.0.0/24', null].map(net),
      );

      // only octet 1 is a used app subnet, so 2 is the lowest free
      await expect(dockerService.getFreeFluxAppNetworkOctet()).to.eventually.equal(2);
    });

    it('returns null when every 172.23.x.0/24 block is taken', async () => {
      const all = [];
      for (let octet = 0; octet <= 255; octet += 1) all.push(net(`172.23.${octet}.0/24`));
      sinon.stub(Dockerode.prototype, 'listNetworks').resolves(all);

      await expect(dockerService.getFreeFluxAppNetworkOctet()).to.eventually.be.null;
    });

    it('counts NON-flux networks too (docker enforces global subnet uniqueness)', async () => {
      sinon.stub(Dockerode.prototype, 'listNetworks').resolves([
        { Name: 'bridge', IPAM: { Config: [{ Subnet: '172.23.1.0/24' }] } },
        net('172.23.2.0/24'),
      ]);

      // octet 1 (a non-flux network) and 2 (flux) are both used -> 3 is lowest free
      await expect(dockerService.getFreeFluxAppNetworkOctet()).to.eventually.equal(3);
    });

    it('treats excluded octets as used (collision-retry advancement)', async () => {
      sinon.stub(Dockerode.prototype, 'listNetworks').resolves([net('172.23.0.0/24')]);

      await expect(dockerService.getFreeFluxAppNetworkOctet(new Set([1, 2, 3]))).to.eventually.equal(4);
    });

    it('tolerates networks with no IPAM config', async () => {
      sinon.stub(Dockerode.prototype, 'listNetworks').resolves([
        { Name: 'host' },
        { Name: 'none', IPAM: {} },
        net('172.23.1.0/24'),
      ]);

      await expect(dockerService.getFreeFluxAppNetworkOctet()).to.eventually.equal(2);
    });
  });

  describe('dockerContainerStats tests', () => {
    it('asks for a single sample, not a stream, and returns it', async () => {
      // `stream: false` is the part that matters: asking without it hands back
      // an open stream and the caller waits forever.
      const payload = { name: `/${FIXTURE_NAME}`, cpu_stats: {}, memory_stats: {} };
      const stats = sinon.stub(Dockerode.Container.prototype, 'stats').resolves(payload);

      const result = await dockerService.dockerContainerStats('website');

      expect(result).to.equal(payload);
      expect(stats.firstCall.args[0]).to.include({ stream: false });
    });

    it('should throw error if the container does not exist', async () => {
      const containerName = 'test';

      const result = await dockerService.dockerContainerStats(containerName);
      expect(result).to.be.null;
    });
  });

  describe('dockerContainerChanges tests', () => {
    it('returns the filesystem changes docker reports', async () => {
      const payload = [{ Path: '/var/log/nginx', Kind: 0 }];
      sinon.stub(Dockerode.Container.prototype, 'changes').resolves(payload);

      const result = await dockerService.dockerContainerChanges('website');

      expect(result).to.equal(payload);
    });

    it('should throw error if the container does not exist', async () => {
      const containerName = 'test';

      const result = await dockerService.dockerContainerChanges(containerName);
      expect(result).to.be.null;
    });
  });

  describe('dockerContainerLogsStream tests', () => {
    // Docker multiplexes stdout and stderr down one connection, each write
    // prefixed with an 8-byte header: stream id, three zero bytes, then a
    // big-endian length. This is docker's wire format, not a convenience of the
    // test - feeding it is what makes the demux assertion mean anything.
    function dockerFrame(text, streamId = 1) {
      const payload = Buffer.from(text, 'utf8');
      const header = Buffer.alloc(8);
      header.writeUInt8(streamId, 0);
      header.writeUInt32BE(payload.length, 4);
      return Buffer.concat([header, payload]);
    }

    function stubLogs() {
      const raw = new PassThrough();
      const logs = sinon.stub(Dockerode.Container.prototype, 'logs').resolves(raw);
      return { raw, logs };
    }

    function collect(stream) {
      return new Promise((resolve) => {
        let text = '';
        stream.on('data', (chunk) => { text += chunk.toString('utf8'); });
        stream.on('end', () => resolve(text));
      });
    }

    it('follows, and forwards the options it was given', async () => {
      const { logs } = stubLogs();

      const follow = await dockerService.dockerContainerLogsStream('website', { tail: 10, timestamps: true });

      expect(follow.stream).to.exist;
      expect(follow.stop).to.be.a('function');
      expect(logs.firstCall.args[0]).to.include({
        follow: true, stdout: true, stderr: true, tail: 10, timestamps: true,
      });
    });

    it('strips docker frame headers rather than passing them through', async () => {
      const { raw } = stubLogs();
      const follow = await dockerService.dockerContainerLogsStream('website');
      const collected = collect(follow.stream);

      raw.write(dockerFrame('hello from stdout\n'));
      raw.write(dockerFrame('and from stderr\n', 2));
      raw.end();

      const text = await collected;
      expect(text).to.equal('hello from stdout\nand from stderr\n');
    });

    it('ends its stream when docker ends the connection', async () => {
      // A short-lived container's log simply finishing is the normal case, not
      // a failure, so this has to surface as an end rather than an error.
      const { raw } = stubLogs();
      const follow = await dockerService.dockerContainerLogsStream('website');
      const collected = collect(follow.stream);

      raw.write(dockerFrame('done\n'));
      raw.end();

      expect(await collected).to.equal('done\n');
    });

    it('stop ends the stream, after what is already buffered', async () => {
      // stop() ends rather than destroys, so a consumer still receives whatever
      // had arrived - which also means the end only surfaces once something is
      // reading, exactly as any piped stream behaves.
      const { raw } = stubLogs();
      const follow = await dockerService.dockerContainerLogsStream('website');
      const collected = collect(follow.stream);

      raw.write(dockerFrame('last words\n'));
      follow.stop();

      expect(await collected).to.equal('last words\n');
    });

    it('rejects for a container that does not exist', async () => {
      // Unlike dockerContainerLogs, which answers null: there is no stream to
      // hand back, and a caller about to pipe one needs to know now.
      let error = null;
      try {
        await dockerService.dockerContainerLogsStream('testing1234');
      } catch (err) {
        error = err;
      }
      expect(error).to.be.an('error');
      expect(error.message).to.include('not found');
    });
  });

  describe('appDockerStart tests', () => {
    const appName = 'website';
    let dockerStub;
    let inspectStub;
    let getContainerSpy;

    beforeEach(() => {
      dockerStub = sinon.stub(Dockerode.Container.prototype, 'start').returns(Promise.resolve('started'));
      inspectStub = sinon.stub(Dockerode.Container.prototype, 'inspect').resolves({ Mounts: [], Config: { Labels: {} } });
      getContainerSpy = sinon.spy(Dockerode.prototype, 'getContainer');
    });

    // The shutdown waits for every start that holds its lease, so a start reads
    // the flag only once it holds one.
    it('refuses while the node shuts down, reading the flag with its lease held, and gives the lease back', async () => {
      let heldAtRead = null;
      const flag = sinon.stub(globalState, 'shutdownInProgress').get(() => {
        heldAtRead = operationRegistry.anyHeldOfType('actuating');
        return true;
      });
      try {
        await expect(dockerService.appDockerStart(appName)).to.eventually.be.rejectedWith('this node is shutting down');
      } finally {
        flag.restore();
      }

      expect(heldAtRead, 'read the flag without its lease').to.equal(true);
      expect(operationRegistry.anyHeldOfType('actuating'), 'kept the lease').to.equal(false);
      sinon.assert.notCalled(dockerStub);
    });

    it('starts nothing whose bind source under the apps folder has become a link', async () => {
      await withLinkedAppdata(async (linked) => {
        inspectStub.resolves({ Mounts: [{ Type: 'bind', Source: linked, Destination: '/data' }], Config: { Labels: {} } });
        await expect(dockerService.appDockerStart(appName)).to.eventually.be.rejectedWith('is not a plain directory or file');
        sinon.assert.notCalled(dockerStub);
      });
    });

    it('should call a docker start command', async () => {
      const startResult = await dockerService.appDockerStart(appName);

      sinon.assert.calledOnce(dockerStub);
      sinon.assert.calledOnceWithExactly(getContainerSpy, sinon.match.string);
      expect(startResult).to.equal('Flux App website successfully started.');
    });

    it('should throw error if app name is not correct or app does not exist', async () => {
      await expect(dockerService.appDockerStart('testing123')).to.eventually.be.rejectedWith('Container testing123 not found');
    });

    // A container that vanishes between the caller's state read and the start (an
    // out-of-band docker rm mid-pass) is not a crash of the workload: the tag lets
    // the reconciler skip recording a restart attempt (which would advance the
    // crash ladder for a removal the workload didn't cause).
    it('tags a vanished container ENOCONTAINER so callers treat it as gone, not crashed', async () => {
      const err = await dockerService.appDockerStart('testing123').catch((e) => e);
      expect(err.code).to.equal('ENOCONTAINER');
    });

    it('tags docker\'s removal-in-progress rejection ENOCONTAINER (the same rm window, caught by docker itself)', async () => {
      const conflict = new Error('(HTTP code 409) unexpected - removal of container website is already in progress');
      conflict.statusCode = 409;
      dockerStub.rejects(conflict);
      const err = await dockerService.appDockerStart(appName).catch((e) => e);
      expect(err.code).to.equal('ENOCONTAINER');
    });

    it('tags a container docker answers 404 for, gone since the lookup, ENOCONTAINER', async () => {
      dockerStub.rejects(Object.assign(new Error('(HTTP code 404) no such container - No such container: website'), { statusCode: 404 }));
      const err = await dockerService.appDockerStart(appName).catch((e) => e);
      expect(err.code).to.equal('ENOCONTAINER');
    });

    it('does not tag an unrelated start failure (a genuine crash must still walk the ladder)', async () => {
      dockerStub.rejects(new Error('oci runtime error: exec format error'));
      const err = await dockerService.appDockerStart(appName).catch((e) => e);
      expect(err.code).to.be.undefined;
    });

    // Docker answers a networking failure with a 404 worded as if the CONTAINER
    // were missing. It is not - it is right there, and its network is gone. Tagged
    // ENOCONTAINER this defers on a paced retry forever: never recording the
    // failure, never advancing the ladder, never fail-converging, so the app sits
    // down silently. This exact shape wedged an app in production.
    it('does not tag a start that failed to set up networking, however much its 404 reads like a missing container', async () => {
      const netErr = new Error('(HTTP code 404) no such container - failed to set up container networking: network 0177b93c28af not found ');
      netErr.statusCode = 404;
      dockerStub.rejects(netErr);
      const err = await dockerService.appDockerStart(appName).catch((e) => e);
      expect(err.code, 'a missing network is a real start failure, not a vanished container').to.be.undefined;
    });

    // The 'actuating' lease makes a start mutually exclusive with a concurrent
    // teardown's remove: held across the start (a die inside it is a real crash, NOT
    // swallowed) and released own-lease-only when it settles.
    it('holds the actuating lease during the start and releases it on completion', async () => {
      operationRegistry.clear();
      const leaseKey = dockerService.getAppIdentifier(appName);
      let leasedDuringStart = false;
      dockerStub.callsFake(async () => {
        leasedDuringStart = operationRegistry.get(leaseKey)?.type === 'actuating';
        return 'started';
      });

      await dockerService.appDockerStart(appName);

      expect(leasedDuringStart, 'the actuating lease must be held while the start is in flight').to.be.true;
      expect(operationRegistry.isHeld(leaseKey), 'the actuating lease must release when the start settles').to.be.false;
    });

    it('releases the actuating lease when the start throws', async () => {
      operationRegistry.clear();
      dockerStub.rejects(new Error('no such image'));

      await expect(dockerService.appDockerStart(appName)).to.eventually.be.rejected;
      expect(operationRegistry.isHeld(dockerService.getAppIdentifier(appName)), 'the lease must release even when the start throws').to.be.false;
    });

    // Fail-closed: a start must NEVER race a teardown that already holds the component
    // key. It throws a structured ETRANSITIONHELD (keyed on err.code, no string-match)
    // and touches neither docker nor the foreign lease.
    it('defers (throws ETRANSITIONHELD) and does not start when a teardown holds the removing lease', async () => {
      operationRegistry.clear();
      const leaseKey = dockerService.getAppIdentifier(appName);
      operationRegistry.acquire(leaseKey, 'removing', 'appUninstaller', 'test teardown');

      const err = await dockerService.appDockerStart(appName).then(() => null, (e) => e);
      expect(err, 'a start must reject while a removing lease is held').to.be.an('error');
      expect(err.code).to.equal('ETRANSITIONHELD');
      sinon.assert.notCalled(dockerStub);
      expect(operationRegistry.get(leaseKey)?.type, 'the foreign lease must be untouched (own-lease-only)').to.equal('removing');
      operationRegistry.clear();
    });
  });

  describe('appDockerStopById tests', () => {
    const id = 'a'.repeat(64);
    let dockerStopStub;
    let dockerInspectStub;
    let listing;

    beforeEach(() => {
      dockerStopStub = sinon.stub(Dockerode.Container.prototype, 'stop').resolves();
      dockerInspectStub = sinon.stub(Dockerode.Container.prototype, 'inspect').resolves({ State: { Running: true } });
      listing = stubListing([]);
      listing.resetHistory();
    });

    afterEach(() => {
      dockerStopStub.restore();
      dockerInspectStub.restore();
    });

    it('asks docker to stop the container by its id, and asks it nothing else', async () => {
      await dockerService.appDockerStopById(id);

      sinon.assert.calledOnce(dockerStopStub);
      expect(dockerStopStub.firstCall.thisValue.id).to.equal(id);
      expect(dockerStopStub.firstCall.args[0].abortSignal).to.be.an.instanceOf(AbortSignal);
      sinon.assert.notCalled(dockerInspectStub);
      sinon.assert.notCalled(listing);
    });

    it('resolves for a container already stopped', async () => {
      dockerStopStub.rejects(Object.assign(new Error('container already stopped'), { statusCode: 304 }));

      await dockerService.appDockerStopById(id);
    });

    it('rejects for any other refusal', async () => {
      dockerStopStub.rejects(Object.assign(new Error('no such container'), { statusCode: 404 }));

      let error = null;
      await dockerService.appDockerStopById(id).catch((e) => { error = e; });
      expect(error?.statusCode).to.equal(404);
    });
  });

  describe('appDockerStop tests', () => {
    const appName = 'website';
    // AbortSignal.timeout exposes no duration, so the budget is read where it is
    // asked for.
    let timeoutSpy;
    let dockerStopStub;
    let dockerInspectStub;
    let getContainerSpy;

    beforeEach(() => {
      timeoutSpy = sinon.spy(AbortSignal, 'timeout');
      dockerStopStub = sinon.stub(Dockerode.Container.prototype, 'stop').returns(Promise.resolve('stopped'));
      dockerInspectStub = sinon.stub(Dockerode.Container.prototype, 'inspect').returns(Promise.resolve({ State: { Running: true } }));
      getContainerSpy = sinon.spy(Dockerode.prototype, 'getContainer');
    });

    afterEach(() => {
      timeoutSpy.restore();
      dockerStopStub.restore();
      dockerInspectStub.restore();
      getContainerSpy.restore();
    });

    // The budget asked for on the stop itself, not the probe that precedes it.
    const stopBudgetMs = () => timeoutSpy.lastCall.args[0];

    it('should call a docker stop command when container is running', async () => {
      const stopResult = await dockerService.appDockerStop(appName);

      sinon.assert.calledOnce(dockerInspectStub);
      sinon.assert.calledOnce(dockerStopStub);
      sinon.assert.calledOnceWithExactly(getContainerSpy, sinon.match.string);
      expect(stopResult).to.equal('Flux App website successfully stopped.');
    });

    // THE DAEMON ANSWERS NOTHING UNTIL THE CONTAINER EXITS, so a stop's bound is
    // its own SIGKILL deadline plus slack. A bound shorter than the deadline the
    // same call is asking for aborts a healthy stop.
    it('bounds a stop by its own SIGKILL deadline, not by a shared value', async () => {
      await dockerService.appDockerStop(appName, 120);

      const opts = dockerStopStub.firstCall.args[0];
      expect(opts.t, 'the deadline the caller asked docker for').to.equal(120);
      expect(opts.abortSignal).to.be.an.instanceOf(AbortSignal);
      // 120s + 30s slack, so the bound cannot fire before the stop it bounds
      expect(stopBudgetMs()).to.equal(150_000);
    });

    it('bounds a stop given no deadline by docker\'s own default', async () => {
      await dockerService.appDockerStop(appName);

      const opts = dockerStopStub.firstCall.args[0];
      expect(opts.t, 'nothing invented for docker').to.equal(undefined);
      // docker's own default 10s + 30s slack
      expect(stopBudgetMs()).to.equal(40_000);
    });

    it('should not call docker stop when container is already stopped', async () => {
      dockerInspectStub.returns(Promise.resolve({ State: { Running: false } }));

      const stopResult = await dockerService.appDockerStop(appName);

      sinon.assert.calledOnce(dockerInspectStub);
      sinon.assert.notCalled(dockerStopStub);
      sinon.assert.calledOnceWithExactly(getContainerSpy, sinon.match.string);
      expect(stopResult).to.equal('Flux App website is already stopped.');
    });

    it('should not call docker stop when container is in created state', async () => {
      dockerInspectStub.returns(Promise.resolve({ State: { Running: false, Status: 'created' } }));

      const stopResult = await dockerService.appDockerStop(appName);

      sinon.assert.calledOnce(dockerInspectStub);
      sinon.assert.notCalled(dockerStopStub);
      expect(stopResult).to.equal('Flux App website is already stopped.');
    });

    it('should stop container when in paused state (Running: true)', async () => {
      dockerInspectStub.returns(Promise.resolve({ State: { Running: true, Paused: true } }));

      const stopResult = await dockerService.appDockerStop(appName);

      sinon.assert.calledOnce(dockerInspectStub);
      sinon.assert.calledOnce(dockerStopStub);
      expect(stopResult).to.equal('Flux App website successfully stopped.');
    });

    it('should throw error if app name is not correct or app does not exist', async () => {
      await expect(dockerService.appDockerStop('testing123')).to.eventually.be.rejectedWith('Container testing123 not found');
    });

    // The stopping flag's lifetime is the STOP OPERATION's lifetime - held while
    // container.stop() is in flight (legitimately hours under v9 graceful
    // shutdown) and cleared when the operation settles. Clearing must never
    // depend on the docker die event being delivered: a lost event (stream down)
    // would otherwise leak the flag forever and permanently wedge the
    // reconciler's actuation for that component.
    it('holds the stopping lease during the stop and releases it on completion', async () => {
      operationRegistry.clear();
      const leaseKey = dockerService.getAppIdentifier(appName);
      let leasedDuringStop = false;
      dockerStopStub.callsFake(async () => {
        // the component 'stopping' lease is held for the duration of the stop so the
        // die handler swallows it and the reconciler defers
        leasedDuringStop = operationRegistry.get(leaseKey)?.type === 'stopping';
        return 'stopped';
      });

      await dockerService.appDockerStop(appName);

      expect(leasedDuringStop, 'the stopping lease must be held while the stop is in flight').to.be.true;
      expect(operationRegistry.isHeld(leaseKey), 'the stopping lease must release when the operation settles - the die event must not be its only janitor').to.be.false;
    });

    it('releases the stopping lease when the stop operation throws', async () => {
      operationRegistry.clear();
      dockerStopStub.rejects(new Error('socket hang up'));

      await expect(dockerService.appDockerStop(appName)).to.eventually.be.rejected;
      expect(operationRegistry.isHeld(dockerService.getAppIdentifier(appName)), 'the lease must release even when the stop throws').to.be.false;
    });

    // Fail-closed against a concurrent start: a stop must not race an 'actuating'
    // create/start (its old unconditional release used to clobber that lease). It
    // throws ETRANSITIONHELD and leaves docker + the foreign lease untouched.
    it('defers (throws ETRANSITIONHELD) and does not stop when a start holds the actuating lease', async () => {
      operationRegistry.clear();
      const leaseKey = dockerService.getAppIdentifier(appName);
      operationRegistry.acquire(leaseKey, 'actuating', 'appReconciler', 'test start');

      const err = await dockerService.appDockerStop(appName).then(() => null, (e) => e);
      expect(err, 'a stop must reject while an actuating lease is held').to.be.an('error');
      expect(err.code).to.equal('ETRANSITIONHELD');
      sinon.assert.notCalled(dockerStopStub);
      expect(operationRegistry.get(leaseKey)?.type, 'the foreign actuating lease must be untouched').to.equal('actuating');
      operationRegistry.clear();
    });
  });

  describe('appDockerRestart tests', () => {
    const appName = 'website';
    let dockerRestartStub;
    let dockerStartStub;
    let dockerInspectStub;
    let getContainerSpy;

    beforeEach(() => {
      dockerRestartStub = sinon.stub(Dockerode.Container.prototype, 'restart').returns(Promise.resolve('restarted'));
      dockerStartStub = sinon.stub(Dockerode.Container.prototype, 'start').returns(Promise.resolve('started'));
      dockerInspectStub = sinon.stub(Dockerode.Container.prototype, 'inspect').returns(Promise.resolve({ State: { Running: true } }));
      getContainerSpy = sinon.spy(Dockerode.prototype, 'getContainer');
    });

    afterEach(() => {
      dockerRestartStub.restore();
      dockerStartStub.restore();
      dockerInspectStub.restore();
      getContainerSpy.restore();
    });

    [
      { state: 'running', running: true, lease: 'stopping' },
      { state: 'stopped', running: false, lease: 'actuating' },
    ].forEach(({ state, running, lease }) => {
      it(`refuses a ${state} container while the node shuts down, reading the flag with its ${lease} lease held`, async () => {
        dockerInspectStub.returns(Promise.resolve({ State: { Running: running } }));
        let heldAtRead = null;
        const flag = sinon.stub(globalState, 'shutdownInProgress').get(() => {
          heldAtRead = operationRegistry.anyHeldOfType(lease);
          return true;
        });
        try {
          await expect(dockerService.appDockerRestart(appName)).to.eventually.be.rejectedWith('this node is shutting down');
        } finally {
          flag.restore();
        }

        expect(heldAtRead, 'read the flag without its lease').to.equal(true);
        expect(operationRegistry.anyHeldOfType(lease), 'kept the lease').to.equal(false);
        sinon.assert.notCalled(dockerRestartStub);
        sinon.assert.notCalled(dockerStartStub);
      });
    });

    it('should call a docker restart command when container is running', async () => {
      const restartResult = await dockerService.appDockerRestart(appName);

      sinon.assert.calledOnce(dockerInspectStub);
      sinon.assert.calledOnce(dockerRestartStub);
      sinon.assert.notCalled(dockerStartStub);
      sinon.assert.calledOnceWithExactly(getContainerSpy, sinon.match.string);
      expect(restartResult).to.equal('Flux App website successfully restarted.');
    });

    it('should call docker start instead of restart when container is stopped', async () => {
      dockerInspectStub.returns(Promise.resolve({ State: { Running: false } }));

      const restartResult = await dockerService.appDockerRestart(appName);

      sinon.assert.calledOnce(dockerInspectStub);
      sinon.assert.notCalled(dockerRestartStub);
      sinon.assert.calledOnce(dockerStartStub);
      sinon.assert.calledOnceWithExactly(getContainerSpy, sinon.match.string);
      expect(restartResult).to.equal('Flux App website was stopped, successfully started.');
    });

    it('should call start when container is in created state (never started)', async () => {
      dockerInspectStub.returns(Promise.resolve({ State: { Running: false, Status: 'created' } }));

      const restartResult = await dockerService.appDockerRestart(appName);

      sinon.assert.calledOnce(dockerInspectStub);
      sinon.assert.notCalled(dockerRestartStub);
      sinon.assert.calledOnce(dockerStartStub);
      expect(restartResult).to.equal('Flux App website was stopped, successfully started.');
    });

    it('should call start when container is in exited state', async () => {
      dockerInspectStub.returns(Promise.resolve({ State: { Running: false, Status: 'exited', ExitCode: 0 } }));

      const restartResult = await dockerService.appDockerRestart(appName);

      sinon.assert.calledOnce(dockerInspectStub);
      sinon.assert.notCalled(dockerRestartStub);
      sinon.assert.calledOnce(dockerStartStub);
      expect(restartResult).to.equal('Flux App website was stopped, successfully started.');
    });

    it('should restart container when in paused state (Running: true)', async () => {
      dockerInspectStub.returns(Promise.resolve({ State: { Running: true, Paused: true } }));

      const restartResult = await dockerService.appDockerRestart(appName);

      sinon.assert.calledOnce(dockerInspectStub);
      sinon.assert.calledOnce(dockerRestartStub);
      sinon.assert.notCalled(dockerStartStub);
      expect(restartResult).to.equal('Flux App website successfully restarted.');
    });

    it('should throw error if app name is not correct or app does not exist', async () => {
      await expect(dockerService.appDockerRestart('testing123')).to.eventually.be.rejectedWith('Container testing123 not found');
    });
  });

  describe('appDockerKill tests', () => {
    const appName = 'website';
    let dockerStub;
    let getContainerSpy;

    beforeEach(() => {
      dockerStub = sinon.stub(Dockerode.Container.prototype, 'kill').returns(Promise.resolve('kiled'));
      getContainerSpy = sinon.spy(Dockerode.prototype, 'getContainer');
    });

    afterEach(() => {
      dockerStub.restore();
      getContainerSpy.restore();
    });

    it('should call a docker kill command', async () => {
      const killResult = await dockerService.appDockerKill(appName);

      sinon.assert.calledOnce(dockerStub);
      sinon.assert.calledOnceWithExactly(getContainerSpy, sinon.match.string);
      expect(killResult).to.equal('Flux App website successfully killed.');
    });

    it('should throw error if app name is not correct or app does not exist', async () => {
      await expect(dockerService.appDockerKill('testing123')).to.eventually.be.rejectedWith('Container testing123 not found');
    });

    // same flag-lifetime contract as appDockerStop: held during the kill
    // operation, cleared when it settles, never reliant on the die event
    it('holds the stopping lease during the kill and releases it on completion', async () => {
      operationRegistry.clear();
      const leaseKey = dockerService.getAppIdentifier(appName);
      let leasedDuringKill = false;
      dockerStub.callsFake(async () => {
        leasedDuringKill = operationRegistry.get(leaseKey)?.type === 'stopping';
        return 'killed';
      });

      await dockerService.appDockerKill(appName);

      expect(leasedDuringKill, 'the stopping lease must be held while the kill is in flight').to.be.true;
      expect(operationRegistry.isHeld(leaseKey), 'the stopping lease must release when the operation settles').to.be.false;
    });
  });

  // Every short docker request is bounded, so a daemon that never answers for one
  // container fails that call instead of holding its caller forever. A stop's
  // bound is its own SIGKILL deadline plus slack; a sized listing is unbounded.
  describe('docker requests carry their deadline', () => {
    const PROBE = config.get('fluxapps.dockerProbeTimeoutMs');
    const REQUEST = config.get('fluxapps.dockerRequestTimeoutMs');
    const SLACK = config.get('fluxapps.dockerStopSlackMs');
    let timeouts;

    beforeEach(() => {
      timeouts = sinon.spy(AbortSignal, 'timeout');
    });

    function signalOf(stub) {
      return stub.lastCall.args[0].abortSignal;
    }

    function deadlineOf(signal) {
      const call = timeouts.getCalls().find((c) => c.returnValue === signal);
      return call ? call.args[0] : null;
    }

    it('bounds a start and the inspect after it', async () => {
      const start = sinon.stub(Dockerode.Container.prototype, 'start').resolves();
      const inspect = sinon.stub(Dockerode.Container.prototype, 'inspect').resolves({ Config: { Labels: {} }, State: {} });

      await dockerService.appDockerStart(FIXTURE_NAME);

      expect(deadlineOf(signalOf(start))).to.equal(REQUEST);
      expect(deadlineOf(signalOf(inspect))).to.equal(PROBE);
    });

    it('bounds a kill', async () => {
      const kill = sinon.stub(Dockerode.Container.prototype, 'kill').resolves();

      await dockerService.appDockerKill(FIXTURE_NAME);

      expect(deadlineOf(signalOf(kill))).to.equal(REQUEST);
    });

    it('bounds a force remove', async () => {
      const remove = sinon.stub(Dockerode.Container.prototype, 'remove').resolves();

      await dockerService.appDockerForceRemove(FIXTURE_NAME, false);

      expect(deadlineOf(signalOf(remove))).to.equal(REQUEST);
    });

    it('bounds a restart of a running container by its stop deadline, slack, and a start', async () => {
      sinon.stub(Dockerode.Container.prototype, 'inspect').resolves({ State: { Running: true } });
      const restart = sinon.stub(Dockerode.Container.prototype, 'restart').resolves();

      await dockerService.appDockerRestart(FIXTURE_NAME);

      expect(deadlineOf(signalOf(restart))).to.equal(10_000 + SLACK + REQUEST);
    });

    it('bounds the start a restart of a stopped container makes', async () => {
      sinon.stub(Dockerode.Container.prototype, 'inspect').resolves({ State: { Running: false } });
      const start = sinon.stub(Dockerode.Container.prototype, 'start').resolves();

      await dockerService.appDockerRestart(FIXTURE_NAME);

      expect(deadlineOf(signalOf(start))).to.equal(REQUEST);
    });

    it('bounds the inspect a stop makes before its own deadline applies', async () => {
      const inspect = sinon.stub(Dockerode.Container.prototype, 'inspect').resolves({ State: { Running: false } });

      await dockerService.appDockerStop(FIXTURE_NAME);

      expect(deadlineOf(signalOf(inspect))).to.equal(PROBE);
    });

    it('bounds a plain listing as a probe and leaves a sized one unbounded', async () => {
      const list = Dockerode.prototype.listContainers;

      await dockerService.dockerListContainers(true);
      expect(deadlineOf(signalOf(list))).to.equal(PROBE);

      await dockerService.dockerListContainers(true, undefined, true);
      expect(signalOf(list), 'a sized listing walks every writable layer').to.equal(undefined);
    });

    it('inspects a network through the modem with the probe deadline, at dockerode\'s path', async () => {
      const dial = stubNetworkInspect(() => ({ Id: 'abc' }));

      expect(await dockerService.dockerNetworkId('fluxDockerNetwork_appx')).to.equal('abc');

      const opts = dial.lastCall.args[0];
      expect(opts.path).to.equal('/networks/fluxDockerNetwork_appx?');
      expect(opts.method).to.equal('GET');
      expect(deadlineOf(opts.abortSignal)).to.equal(PROBE);
    });

    it('bounds the network listing a failed inspect falls back to', async () => {
      stubNetworkInspect(() => new Error('EAI_AGAIN'));
      const list = sinon.stub(Dockerode.prototype, 'listNetworks').resolves([]);

      await dockerService.dockerNetworkState('fluxDockerNetwork_appx');

      expect(deadlineOf(signalOf(list))).to.equal(PROBE);
    });

    it('bounds a network listing by label', async () => {
      const list = sinon.stub(Dockerode.prototype, 'listNetworks').resolves([]);

      await dockerService.dockerListNetworksByLabel('flux.app=appx');

      expect(deadlineOf(signalOf(list))).to.equal(PROBE);
    });

    it('inspects an image through the modem with the probe deadline, for its presence, size and digest', async () => {
      const dial = sinon.stub(new Dockerode().modem.constructor.prototype, 'dial')
        .callsFake((opts, callback) => callback(null, { Size: 5, RepoDigests: ['repo/web@sha256:abc'] }));

      await dockerService.dockerImageInspect('repo/web:v2');
      expect(await dockerService.appDockerImageSize('repo/web:v2')).to.equal(5);
      expect(await dockerService.appDockerImageDigest('repo/web:v2')).to.equal('sha256:abc');

      expect(dial.callCount).to.equal(3);
      dial.getCalls().forEach((call) => {
        expect(call.args[0].path).to.equal('/images/repo/web:v2/json');
        expect(call.args[0].method).to.equal('GET');
        expect(deadlineOf(call.args[0].abortSignal)).to.equal(PROBE);
      });
    });

    it('bounds a signal sent to a container', async () => {
      const kill = sinon.stub(Dockerode.Container.prototype, 'kill').resolves();

      await dockerService.appDockerSignal(FIXTURE_NAME, 'SIGHUP');

      expect(kill.lastCall.args[0].signal).to.equal('SIGHUP');
      expect(deadlineOf(signalOf(kill))).to.equal(REQUEST);
    });

    it('bounds the inspect and the disconnect of a network disconnect', async () => {
      const inspect = sinon.stub(Dockerode.Container.prototype, 'inspect')
        .resolves({ NetworkSettings: { Networks: { fluxDockerNetwork_appx: {} } } });
      const disconnect = sinon.stub(Dockerode.Network.prototype, 'disconnect').resolves();

      await dockerService.appDockerNetworkDisconnect('web_appx', 'fluxDockerNetwork_appx');

      expect(deadlineOf(signalOf(inspect))).to.equal(PROBE);
      expect(disconnect.lastCall.args[0].Container).to.equal('web_appx');
      expect(deadlineOf(signalOf(disconnect))).to.equal(REQUEST);
    });

    it('bounds a ping', async () => {
      const ping = sinon.stub(Dockerode.prototype, 'ping').resolves('OK');

      expect(await dockerService.pingDocker()).to.equal(true);

      expect(deadlineOf(signalOf(ping))).to.equal(PROBE);
    });
  });

  describe('appDockerForceRemove by container id', () => {
    const containerId = '46274c58c9a969e93c1f91a057f0a371c7b952e31a7aec73839afe1433fdee94';
    let removeStub;

    beforeEach(() => {
      removeStub = sinon.stub(Dockerode.Container.prototype, 'remove').resolves('removed');
      // A listing filtered by id answers the one container, named nothing an
      // app would be called.
      stubListing([{ Id: containerId, Names: ['/quirky_hopper'], State: 'running' }]);
    });

    it('resolves the container by its id when told the identifier is one', async () => {
      const result = await dockerService.appDockerForceRemove(containerId, false, { identifierType: 'id' });

      sinon.assert.calledOnce(removeStub);
      sinon.assert.calledWith(removeStub, sinon.match({ force: true, v: false, abortSignal: sinon.match.instanceOf(AbortSignal) }));
      const { filters } = Dockerode.prototype.listContainers.lastCall.args[0];
      expect(JSON.parse(filters), 'the listing is filtered by id, not by name').to.deep.equal({ id: [containerId] });
      expect(result).to.equal(`Flux App ${containerId} successfully force removed.`);
    });
  });

  describe('appDockerRemove tests', () => {
    const appName = 'website';
    let dockerStub;
    let getContainerSpy;

    beforeEach(() => {
      dockerStub = sinon.stub(Dockerode.Container.prototype, 'remove').returns(Promise.resolve('removed'));
      getContainerSpy = sinon.spy(Dockerode.prototype, 'getContainer');
    });

    afterEach(() => {
      dockerStub.restore();
      getContainerSpy.restore();
    });

    it('should call a docker remove command', async () => {
      const removeResult = await dockerService.appDockerRemove(appName);

      sinon.assert.calledOnce(dockerStub);
      sinon.assert.calledOnceWithExactly(getContainerSpy, sinon.match.string);
      expect(removeResult).to.equal('Flux App website successfully removed.');
    });

    it('should throw error if app name is not correct or app does not exist', async () => {
      await expect(dockerService.appDockerRemove('testing123')).to.eventually.be.rejectedWith('Container testing123 not found');
    });

    // Lease-free: the teardown owns the component 'removing' lease across the whole
    // stop->remove->cleanup, so appDockerRemove must NOT touch the registry — neither
    // acquire (that would conflict with the teardown's own hold) nor release (its old
    // unconditional release dropped it, re-opening the race).
    it('does not touch the component lease (the teardown owns removing)', async () => {
      operationRegistry.clear();
      const leaseKey = dockerService.getAppIdentifier(appName);
      const token = operationRegistry.acquire(leaseKey, 'removing', 'appUninstaller', 'test teardown');

      await dockerService.appDockerRemove(appName);

      sinon.assert.calledOnce(dockerStub);
      expect(operationRegistry.get(leaseKey)?.type, 'the removing lease the teardown holds must survive the remove').to.equal('removing');
      operationRegistry.release(leaseKey, token);
    });
  });

  // pause and unpause are RETIRED, not missing. Docker reports a paused
  // container as running, so the reconciler and the load balancer both keep
  // routing to it while nothing in FluxOS can see it is frozen. The guard is
  // here rather than nowhere because the routes outlived the primitives once
  // already: appController went on calling these two after dockerService
  // dropped them, so every request threw and the global path answered SUCCESS
  // after broadcasting the command to every node hosting the app.
  describe('pause and unpause are retired primitives', () => {
    it('does not offer a pause or unpause primitive', () => {
      expect(dockerService.appDockerPause).to.equal(undefined);
      expect(dockerService.appDockerUnpause).to.equal(undefined);
    });
  });

  describe('appDockerImageRemove tests', () => {
    const appName = 'website';
    let dockerStub;
    let getImageSpy;

    beforeEach(() => {
      dockerStub = sinon.stub(Dockerode.Image.prototype, 'remove').returns(Promise.resolve('removed'));
      getImageSpy = sinon.spy(Dockerode.prototype, 'getImage');
    });

    afterEach(() => {
      dockerStub.restore();
      getImageSpy.restore();
    });

    it('should call a docker image remove command', async () => {
      const removeResult = await dockerService.appDockerImageRemove(appName);

      sinon.assert.calledOnce(dockerStub);
      sinon.assert.calledOnceWithExactly(getImageSpy, appName);
      expect(removeResult).to.equal('Flux App website image successfully removed.');
    });
  });

  describe('appDockerTop tests', () => {
    const appName = 'website';

    it('returns the process table docker reports', async () => {
      const payload = { Titles: ['PID', 'CMD'], Processes: [['1', 'nginx']] };
      sinon.stub(Dockerode.Container.prototype, 'top').resolves(payload);

      const dockerTopResult = await dockerService.appDockerTop(appName);

      expect(dockerTopResult).to.equal(payload);
    });

    it('should throw error if app name is not correct or app does not exist', async () => {
      const result = await dockerService.appDockerTop('testing123');
      expect(result).to.be.null;
    });
  });

  // Both flux networks are made the same way: asked for by name, created with
  // their own range only when docker does not know them.
  [
    {
      title: 'createFluxDockerNetwork tests',
      create: () => dockerService.createFluxDockerNetwork(),
      options: { Name: 'fluxDockerNetwork', IPAM: { Config: [{ Subnet: '172.23.0.0/24', Gateway: '172.23.0.1' }] } },
      exists: 'Flux Network already exists.',
    },
    {
      title: 'createFluxAppDockerNetwork tests',
      create: () => dockerService.createFluxAppDockerNetwork('MyAppName', 52),
      // the ownership stamp management decisions key on (never name matching)
      options: {
        Name: 'fluxDockerNetwork_MyAppName',
        Labels: { 'io.runonflux.app-network': 'MyAppName' },
        IPAM: { Config: [{ Subnet: '172.23.52.0/24', Gateway: '172.23.52.1' }] },
      },
      exists: 'Flux App Network of MyAppName already exists.',
    },
  ].forEach(({ title, create, options, exists }) => {
    describe(title, () => {
      let inspected;
      let created;

      beforeEach(() => {
        sinon.stub(fluxNetworkHelper, 'applyContainerEgressRules').resolves(true);
        noAppNetworks();
        inspected = sinon.stub();
        stubNetworkInspect(() => inspected());
        created = sinon.stub(Dockerode.prototype, 'createNetwork').callsFake(async () => new Dockerode().getNetwork(options.Name));
      });

      it('creates the network with its own range when docker does not know it', async () => {
        inspected.returns(Object.assign(new Error('network not found'), { statusCode: 404 }));

        const response = await create();

        sinon.assert.calledOnceWithMatch(created, options);
        expect(response.id).to.equal(options.Name);
      });

      it('leaves a network docker already knows', async () => {
        inspected.returns({ Name: options.Name, Id: '3f2c' });

        expect(await create()).to.equal(exists);
        sinon.assert.notCalled(created);
      });
    });
  });

  describe('isFluxAppNetwork', () => {
    it('is true for a labelled app network, false for docker defaults and missing networks', async () => {
      stubNetworkInspect((name) => ({
        fluxDockerNetwork_MyAppName: { Name: name, Labels: { 'io.runonflux.app-network': 'MyAppName' } },
        bridge: { Name: name, Labels: {} },
      }[name] ?? Object.assign(new Error('network not found'), { statusCode: 404 })));

      expect(await dockerService.isFluxAppNetwork('fluxDockerNetwork_MyAppName')).to.equal(true);
      expect(await dockerService.isFluxAppNetwork('bridge')).to.equal(false);
      expect(await dockerService.isFluxAppNetwork('no_such_network_xyz')).to.equal(false);
    });
  });

  describe('appDockerNetworkConnect tests', () => {
    afterEach(() => {
      sinon.restore();
    });

    function stubInspectWithNetworks(networks, labels = undefined) {
      const inspectStub = sinon.stub().resolves({
        NetworkSettings: { Networks: networks },
        ...(labels !== undefined && { Config: { Labels: labels } }),
      });
      sinon.stub(Dockerode.prototype, 'getContainer').returns({ inspect: inspectStub });
      return inspectStub;
    }

    // Aliases are per-endpoint and are not remembered across a disconnect, so every
    // attach must restate them or the container loses the names other apps reach it by.
    // They come off the container's own identity labels: convergence sweeps reconnect
    // holding a container name and nothing else.
    // Mirrors identityLabels(): the app label is the LEASE, and the identity reaches
    // the container only through the identifier. A fixture without the identifier is
    // an app whose identity equals its name, which is the one shape that cannot expose
    // a name-vs-identity confusion.
    const identityLabelsFor = (app, component, replica = null, identity = null) => ({
      'io.runonflux.app': app,
      'io.runonflux.component': component,
      'io.runonflux.identifier': [component, identity ?? app, ...(replica ? [replica] : [])].join('_'),
      'io.runonflux.identity': identity ?? app,
      ...(replica ? { 'io.runonflux.replica': replica } : {}),
    });

    it('reads the identity off its own label, and off the identifier only where the label is missing', async () => {
      // A flat v1-3 container: its identifier is the identity itself. Stamped before the
      // identity label shipped, the library's inverse still names it; a hand split
      // taking the second segment would find nothing and send the aliases elsewhere.
      stubInspectWithNetworks({ bridge: {} }, {
        'io.runonflux.app': 'oldapp',
        'io.runonflux.component': 'oldapp',
        'io.runonflux.identifier': 'a1b2c3d4e5f6',
      });
      const connectStub = sinon.stub().resolves();
      sinon.stub(Dockerode.prototype, 'getNetwork').returns({ connect: connectStub });

      await dockerService.appDockerNetworkConnect('a1b2c3d4e5f6', 'fluxDockerNetwork_a1b2c3d4e5f6');

      const { EndpointConfig } = connectStub.firstCall.args[0];
      expect(EndpointConfig.Aliases).to.include('oldapp');
    });

    it('attaching to its OWN app network claims the short names too', async () => {
      stubInspectWithNetworks({ bridge: {} }, identityLabelsFor('myapp', 'web', 's1'));
      const connectStub = sinon.stub().resolves();
      sinon.stub(Dockerode.prototype, 'getNetwork').returns({ connect: connectStub });

      await dockerService.appDockerNetworkConnect('web_myapp_s1', 'fluxDockerNetwork_myapp');

      const { EndpointConfig } = connectStub.firstCall.args[0];
      expect(EndpointConfig.Aliases).to.deep.equal([
        'web', 's1.web', 'web.myapp', 's1.web.myapp',
      ]);
    });

    it('attaching to ANOTHER app network claims only the qualified names', async () => {
      stubInspectWithNetworks({ bridge: {} }, identityLabelsFor('myapp', 'web', 's1'));
      const connectStub = sinon.stub().resolves();
      sinon.stub(Dockerode.prototype, 'getNetwork').returns({ connect: connectStub });

      await dockerService.appDockerNetworkConnect('web_myapp_s1', 'fluxDockerNetwork_theirapp');

      const { EndpointConfig } = connectStub.firstCall.args[0];
      // NOT `web`: the host app has its own, and a stranger must not shadow it
      expect(EndpointConfig.Aliases).to.deep.equal(['web.myapp', 's1.web.myapp']);
    });

    it('claims the short names on its own network when the identity is not the name', async () => {
      // The own-network test must resolve the network's IDENTITY spelling. Comparing
      // against the app LABEL sends a container its qualified-only aliases on its own
      // network, so it stops answering to `web` for its own siblings.
      stubInspectWithNetworks(
        { bridge: {} }, identityLabelsFor('myapp', 'web', 's1', 'a1b2c3d4e5f6'),
      );
      const connectStub = sinon.stub().resolves();
      sinon.stub(Dockerode.prototype, 'getNetwork').returns({ connect: connectStub });

      await dockerService.appDockerNetworkConnect('web_a1b2c3d4e5f6_s1', 'fluxDockerNetwork_a1b2c3d4e5f6');

      const { EndpointConfig } = connectStub.firstCall.args[0];
      expect(EndpointConfig.Aliases).to.deep.equal([
        'web', 's1.web', 'web.myapp', 's1.web.myapp',
      ]);
    });

    it('claims nothing for a container created before the identity labels', async () => {
      stubInspectWithNetworks({ bridge: {} }, {});
      const connectStub = sinon.stub().resolves();
      sinon.stub(Dockerode.prototype, 'getNetwork').returns({ connect: connectStub });

      await dockerService.appDockerNetworkConnect('web_myapp', 'fluxDockerNetwork_myapp');

      // reachable by its docker name, exactly as before
      expect(connectStub.firstCall.args[0]).to.not.have.property('EndpointConfig');
    });

    function stubInspectThrows(error) {
      const inspectStub = sinon.stub().rejects(error);
      sinon.stub(Dockerode.prototype, 'getContainer').returns({ inspect: inspectStub });
      return inspectStub;
    }

    it('connects the container when not already attached', async () => {
      stubInspectWithNetworks({ bridge: {} });
      const connectStub = sinon.stub().resolves();
      const getNetworkStub = sinon.stub(Dockerode.prototype, 'getNetwork').returns({ connect: connectStub });

      await dockerService.appDockerNetworkConnect('web_myapp', 'fluxDockerNetwork_dep');

      sinon.assert.calledOnceWithExactly(getNetworkStub, 'fluxDockerNetwork_dep');
      sinon.assert.calledOnceWithExactly(connectStub, { Container: 'web_myapp', abortSignal: sinon.match.instanceOf(AbortSignal) });
    });

    it('skips the connect call when the container is already attached', async () => {
      stubInspectWithNetworks({ fluxDockerNetwork_dep: {} });
      const connectStub = sinon.stub().resolves();
      sinon.stub(Dockerode.prototype, 'getNetwork').returns({ connect: connectStub });

      await dockerService.appDockerNetworkConnect('web_myapp', 'fluxDockerNetwork_dep');

      sinon.assert.notCalled(connectStub);
    });

    it('still attempts to connect when inspect fails', async () => {
      stubInspectThrows(new Error('inspect transient'));
      const connectStub = sinon.stub().resolves();
      sinon.stub(Dockerode.prototype, 'getNetwork').returns({ connect: connectStub });

      await dockerService.appDockerNetworkConnect('web_myapp', 'fluxDockerNetwork_dep');

      sinon.assert.calledOnceWithExactly(connectStub, { Container: 'web_myapp', abortSignal: sinon.match.instanceOf(AbortSignal) });
    });

    it('swallows the race-window already-exists error from connect', async () => {
      stubInspectWithNetworks({ bridge: {} });
      const error = new Error('endpoint with name fluxweb_myapp already exists in network fluxDockerNetwork_dep');
      error.statusCode = 403;
      const connectStub = sinon.stub().rejects(error);
      sinon.stub(Dockerode.prototype, 'getNetwork').returns({ connect: connectStub });

      await expect(dockerService.appDockerNetworkConnect('web_myapp', 'fluxDockerNetwork_dep')).to.not.be.rejected;
    });

    it('rethrows generic connect errors (no message match)', async () => {
      stubInspectWithNetworks({ bridge: {} });
      const error = new Error('network fluxDockerNetwork_dep not found');
      error.statusCode = 404;
      const connectStub = sinon.stub().rejects(error);
      sinon.stub(Dockerode.prototype, 'getNetwork').returns({ connect: connectStub });

      await expect(dockerService.appDockerNetworkConnect('web_myapp', 'fluxDockerNetwork_dep')).to.be.rejectedWith('not found');
    });

    it('rethrows a generic 403 that is not already-exists', async () => {
      stubInspectWithNetworks({ bridge: {} });
      const error = new Error('operation not permitted on swarm-scoped network');
      error.statusCode = 403;
      const connectStub = sinon.stub().rejects(error);
      sinon.stub(Dockerode.prototype, 'getNetwork').returns({ connect: connectStub });

      await expect(dockerService.appDockerNetworkConnect('web_myapp', 'fluxDockerNetwork_dep')).to.be.rejectedWith('swarm-scoped');
    });

    it('asks docker by the identifier, which is the docker name', async () => {
      const inspectStub = sinon.stub().resolves({ NetworkSettings: { Networks: { bridge: {} } } });
      const getContainerStub = sinon.stub(Dockerode.prototype, 'getContainer').returns({ inspect: inspectStub });
      const connectStub = sinon.stub().resolves();
      sinon.stub(Dockerode.prototype, 'getNetwork').returns({ connect: connectStub });

      await dockerService.appDockerNetworkConnect('web_myapp', 'fluxDockerNetwork_dep');

      sinon.assert.calledOnceWithExactly(getContainerStub, 'web_myapp');
      sinon.assert.calledOnceWithExactly(connectStub, { Container: 'web_myapp', abortSignal: sinon.match.instanceOf(AbortSignal) });
    });
  });

  describe('appDockerNetworkDisconnect tests', () => {
    afterEach(() => {
      sinon.restore();
    });

    function stubInspect(networksOrError) {
      const inspectStub = networksOrError instanceof Error
        ? sinon.stub().rejects(networksOrError)
        : sinon.stub().resolves({ NetworkSettings: { Networks: networksOrError } });
      sinon.stub(Dockerode.prototype, 'getContainer').returns({ inspect: inspectStub });
      return inspectStub;
    }

    it('disconnects an attached container by its identifier', async () => {
      stubInspect({ fluxDockerNetwork_dep: {} });
      const disconnectStub = sinon.stub().resolves();
      const getNetworkStub = sinon.stub(Dockerode.prototype, 'getNetwork').returns({ disconnect: disconnectStub });

      await dockerService.appDockerNetworkDisconnect('web_myapp', 'fluxDockerNetwork_dep');

      sinon.assert.calledOnceWithExactly(getNetworkStub, 'fluxDockerNetwork_dep');
      sinon.assert.calledOnceWithExactly(disconnectStub, { Container: 'web_myapp', abortSignal: sinon.match.instanceOf(AbortSignal) });
    });

    it('skips the disconnect call when the container is not attached', async () => {
      stubInspect({ bridge: {} });
      const disconnectStub = sinon.stub().resolves();
      sinon.stub(Dockerode.prototype, 'getNetwork').returns({ disconnect: disconnectStub });

      await dockerService.appDockerNetworkDisconnect('web_myapp', 'fluxDockerNetwork_dep');

      sinon.assert.notCalled(disconnectStub);
    });

    it('resolves without a disconnect call when the container is gone (404)', async () => {
      const gone = new Error('no such container');
      gone.statusCode = 404;
      stubInspect(gone);
      const disconnectStub = sinon.stub().resolves();
      sinon.stub(Dockerode.prototype, 'getNetwork').returns({ disconnect: disconnectStub });

      await dockerService.appDockerNetworkDisconnect('web_myapp', 'fluxDockerNetwork_dep');

      sinon.assert.notCalled(disconnectStub);
    });

    it('still attempts the disconnect when inspect fails transiently', async () => {
      stubInspect(new Error('inspect transient'));
      const disconnectStub = sinon.stub().resolves();
      sinon.stub(Dockerode.prototype, 'getNetwork').returns({ disconnect: disconnectStub });

      await dockerService.appDockerNetworkDisconnect('web_myapp', 'fluxDockerNetwork_dep');

      sinon.assert.calledOnceWithExactly(disconnectStub, { Container: 'web_myapp', abortSignal: sinon.match.instanceOf(AbortSignal) });
    });

    it('swallows the race-window not-connected error from disconnect', async () => {
      stubInspect({ fluxDockerNetwork_dep: {} });
      const error = new Error('container fluxweb_myapp is not connected to network fluxDockerNetwork_dep');
      error.statusCode = 500;
      sinon.stub(Dockerode.prototype, 'getNetwork').returns({ disconnect: sinon.stub().rejects(error) });

      await expect(dockerService.appDockerNetworkDisconnect('web_myapp', 'fluxDockerNetwork_dep')).to.not.be.rejected;
    });

    it('swallows a 404 from disconnect (network vanished in the race window)', async () => {
      stubInspect({ fluxDockerNetwork_dep: {} });
      const error = new Error('network fluxDockerNetwork_dep not found');
      error.statusCode = 404;
      sinon.stub(Dockerode.prototype, 'getNetwork').returns({ disconnect: sinon.stub().rejects(error) });

      await expect(dockerService.appDockerNetworkDisconnect('web_myapp', 'fluxDockerNetwork_dep')).to.not.be.rejected;
    });

    it('rethrows a genuine disconnect failure', async () => {
      stubInspect({ fluxDockerNetwork_dep: {} });
      const error = new Error('driver failure');
      error.statusCode = 500;
      sinon.stub(Dockerode.prototype, 'getNetwork').returns({ disconnect: sinon.stub().rejects(error) });

      await expect(dockerService.appDockerNetworkDisconnect('web_myapp', 'fluxDockerNetwork_dep')).to.be.rejectedWith('driver failure');
    });
  });

  describe('getAppContainerNames tests', () => {
    afterEach(() => {
      sinon.restore();
    });

    it('returns pre-label containers by their legacy names, composed and flat, and nothing unprefixed', async () => {
      stubListing([
        { Names: ['/fluxweb_myapp'] },
        { Names: ['/fluxapi_myapp'] },
        { Names: ['/fluxother_differentapp'] },
        { Names: ['/fluxmyapp'] },
        { Names: ['/someoneelse_myapp'] }, // no legacy prefix and no label: not a pre-label container of ours
      ]);

      const names = await dockerService.getAppContainerNames('myapp');

      expect(names).to.have.members(['fluxweb_myapp', 'fluxapi_myapp', 'fluxmyapp']);
      expect(names).to.not.include('fluxother_differentapp');
      expect(names).to.not.include('someoneelse_myapp');
    });

    it('escapes regex metacharacters in the app name', async () => {
      stubListing([
        { Names: ['/fluxweb_my-app'] },
      ]);

      const names = await dockerService.getAppContainerNames('my-app');

      expect(names).to.eql(['fluxweb_my-app']);
    });
  });

  describe('appDockerCreate tests', () => {
    let dockerStub;
    // Use the same path that dockerService will compute at runtime
    let volumeStub;
    const fluxDirPath = process.env.FLUXOS_PATH || path.join(process.env.HOME, 'zelflux');
    const appsFolder = `${fluxDirPath}/ZelApps/`;

    function makeDeployComp(overrides = {}) {
      return {
        name: 'website',
        appName: 'fluxwebsite',
        identifier: 'website_fluxwebsite',
        image: 'runonflux/website',
        cpu: 0.8,
        memory: 1800,
        cmd: ['--chain', 'kusama'],
        mounts: [
          { Source: `${appsFolder}website_fluxwebsite/appdata`, Target: '/chaindata', Type: 'bind' },
        ],
        toDockerPortBindings: () => ({ '30333/tcp': [{ HostPort: '31113' }], '9933/tcp': [{ HostPort: '31112' }] }),
        toDockerExposedPorts: () => ({ '30333/tcp': {}, '9933/tcp': {} }),
        toDockerEnv: () => [],
        toDockerNanoCpus: () => 800_000_000,
        toDockerMemoryBytes: () => 1_887_436_800,
        toDockerMemorySwapBytes: () => 1_887_436_800 + (2 * 1024 * 1024 * 1024),
        platformEnv: () => ({ FLUX_APP_NAME: 'fluxwebsite' }),
        ...overrides,
      };
    }

    beforeEach(() => {
      dockerStub = sinon.stub(Dockerode.prototype, 'createContainer').returns(Promise.resolve('created'));
      // Docker as an empty node answers: the app's network has its range and no
      // container on it yet, and the host runs systemd cgroups on ext4.
      stubNetworkInspect(() => ({ IPAM: { Config: [{ Subnet: '172.23.50.0/24', Gateway: '172.23.50.1' }] }, Containers: {} }));
      stubListing([]);
      sinon.stub(Dockerode.prototype, 'info').resolves({ CgroupDriver: 'systemd', DriverStatus: [['Backing Filesystem', 'extfs']] });
      volumeStub = sinon.stub(appVolumeService, 'ensureMountSourcesExist').resolves();
      // appDockerCreate resolves this node's address for the platform env, and
      // unstubbed that is a real RPC to the benchmark daemon. Unknown by
      // default; the test that asserts FLUX_NODE_HOST_IP sets its own value.
      sinon.stub(fluxNetworkHelper, 'getLocalSocketAddress').resolves(null);
    });

    afterEach(() => {
      dockerStub.restore();
      volumeStub.restore();
      // Restores any per-test stubs (e.g. the node-address stub) too.
      sinon.restore();
    });

    describe('the slice a container runs in', () => {
      [true, false].forEach((managed) => {
        it(`runs an app's container in its own slice inside flux-apps.slice${managed ? '' : ' without managed storage too'}`, async () => {
          sinon.stub(hostStorageCapability, 'supportsManagedStorage').resolves(managed);

          await dockerService.appDockerCreate(makeDeployComp());

          expect(dockerStub.firstCall.args[0].HostConfig.CgroupParent).to.equal('flux-apps-fluxwebsite.slice');
        });
      });

      it('runs a container in the slice its caller names on a managed-storage host, and in none without', async () => {
        sinon.stub(hostStorageCapability, 'supportsManagedStorage').resolves(true);
        await dockerService.appDockerCreate(makeDeployComp(), { cgroupSlice: 'flux-playground.slice' });
        expect(dockerStub.firstCall.args[0].HostConfig.CgroupParent).to.equal('flux-playground.slice');

        hostStorageCapability.supportsManagedStorage.resolves(false);
        await dockerService.appDockerCreate(makeDeployComp(), { cgroupSlice: 'flux-playground.slice' });
        expect(dockerStub.secondCall.args[0].HostConfig).to.not.have.property('CgroupParent');
      });
    });

    it('bounds the create by the request deadline', async () => {
      const timeouts = sinon.spy(AbortSignal, 'timeout');

      await dockerService.appDockerCreate(makeDeployComp());

      const { abortSignal } = dockerStub.firstCall.args[0];
      const made = timeouts.getCalls().find((call) => call.returnValue === abortSignal);
      expect(made?.args[0]).to.equal(config.get('fluxapps.dockerRequestTimeoutMs'));
    });

    // Docker starts no Flux container itself: the reconciler starts each once its
    // volume is mounted.
    it('creates nothing whose bind source under the apps folder is a link', async () => {
      await withLinkedAppdata(async (linked) => {
        const deployComp = makeDeployComp({ mounts: [{ Source: linked, Target: '/chaindata', Type: 'bind' }] });
        await expect(dockerService.appDockerCreate(deployComp)).to.eventually.be.rejectedWith('is not a plain directory or file');
        sinon.assert.notCalled(dockerStub);
      });
    });

    it('creates every container with restart policy no, whatever the caller asks', async () => {
      await dockerService.appDockerCreate(makeDeployComp(), { restartPolicy: 'always' });
      expect(dockerStub.firstCall.args[0].HostConfig.RestartPolicy).to.deep.equal({ Name: 'no' });
    });

    it('should create a container with correct image and resource limits', async () => {
      const deployComp = makeDeployComp();

      await dockerService.appDockerCreate(deployComp);

      sinon.assert.calledOnce(dockerStub);
      const actualConfig = dockerStub.firstCall.args[0];

      expect(actualConfig.Image).to.equal('runonflux/website');
      expect(actualConfig.name).to.equal('website_fluxwebsite');
      expect(actualConfig.Hostname).to.equal('website');
      expect(actualConfig.HostConfig.NanoCPUs).to.equal(800_000_000);
      expect(actualConfig.HostConfig.Memory).to.equal(1_887_436_800);
    });

    // A label is fixed for the container's life, so the labels say which app
    // and component the container is and never who owns the app.
    it('stamps the labels the library makes for the component and its uuid, and none that names an owner', async () => {
      const { identityLabels } = await specLibs.getSpecBackend();
      const uuid = 'ab'.repeat(32);
      const owner = '1KPKzyp9VyB9ouAA4spZ48x8g32sxLVK6W';
      const deployComp = makeDeployComp({ identity: 'b7kq2mzr4xw6hvtn3ycd5jfa8slpegu9' });

      await dockerService.appDockerCreate(deployComp, { uuid, owner });

      const { Labels } = dockerStub.firstCall.args[0];
      expect(Labels).to.include(identityLabels(deployComp, { uuid }));
      expect(Labels['io.runonflux.uuid']).to.equal(uuid);
      expect(Object.values(Labels)).to.not.include(owner);
    });

    // The log a read is sized against and the log the daemon is told to keep are
    // one fact, and this is the only place that says so. They had drifted: the
    // read used the constants while the create wrote 1x20m, and docker discards
    // a FULL file - so a rotation took the whole history instead of a quarter.
    it('configures the log the reader is sized for, not a second opinion', async () => {
      const deployComp = makeDeployComp();

      await dockerService.appDockerCreate(deployComp);

      const { LogConfig } = dockerStub.firstCall.args[0].HostConfig;
      expect(LogConfig.Type).to.equal('json-file');
      expect(LogConfig.Config['max-file'], 'more than one file, or a rotation takes everything')
        .to.equal(String(dockerService.LOG_MAX_FILES));
      expect(LogConfig.Config['max-size'])
        .to.equal(`${dockerService.LOG_MAX_FILE_MB}m`);
      expect(Number(LogConfig.Config['max-file']), 'one file means no history survives a rotation')
        .to.be.above(1);
    });

    it('should set up mounts from DeploymentComponent', async () => {
      const deployComp = makeDeployComp();

      await dockerService.appDockerCreate(deployComp);

      const actualConfig = dockerStub.firstCall.args[0];
      expect(actualConfig.HostConfig.Mounts).to.have.lengthOf(1);
      expect(actualConfig.HostConfig.Mounts[0].Source).to.include('website_fluxwebsite/appdata');
      expect(actualConfig.HostConfig.Mounts[0].Target).to.equal('/chaindata');
    });

    it('overrides the image ENTRYPOINT when the component sets entrypoint', async () => {
      const deployComp = makeDeployComp({ entrypoint: ['/custom-entry', '--flag'] });

      await dockerService.appDockerCreate(deployComp);

      const actualConfig = dockerStub.firstCall.args[0];
      expect(actualConfig.Entrypoint).to.deep.equal(['/custom-entry', '--flag']);
    });

    it('leaves Entrypoint unset for an empty entrypoint so the image default is kept', async () => {
      const deployComp = makeDeployComp({ entrypoint: [] });

      await dockerService.appDockerCreate(deployComp);

      const actualConfig = dockerStub.firstCall.args[0];
      expect(actualConfig).to.not.have.property('Entrypoint');
    });

    it('runs the container under an init (tini) when init is true', async () => {
      const deployComp = makeDeployComp({ init: true });

      await dockerService.appDockerCreate(deployComp);

      const actualConfig = dockerStub.firstCall.args[0];
      expect(actualConfig.HostConfig.Init).to.equal(true);
    });

    it('does not run an init when init is false', async () => {
      const deployComp = makeDeployComp({ init: false });

      await dockerService.appDockerCreate(deployComp);

      const actualConfig = dockerStub.firstCall.args[0];
      expect(actualConfig.HostConfig.Init).to.equal(false);
    });

    // A container resolves a bare component name against every network it is
    // attached to, and docker walks them in network-name order. The network name is
    // derived from the minted identity, so for two linked apps that both declare a
    // `web` the winner is whichever identity sorts first — settled at registration
    // and re-rolled on re-registration. Searching the app's own name first makes the
    // short name resolve to the app's OWN component wherever it is attached.
    it('searches the app own name first, so a short name is never won by a linked app', async () => {
      const deployComp = makeDeployComp();

      await dockerService.appDockerCreate(deployComp);

      const actualConfig = dockerStub.firstCall.args[0];
      expect(actualConfig.HostConfig.DnsSearch).to.deep.equal(['fluxwebsite']);
      // Docker defaults to ndots:0, which tries a single-label name verbatim before
      // the search list — the ordering-dependent lookup this exists to avoid.
      expect(actualConfig.HostConfig.DnsOptions).to.deep.equal(['ndots:1']);
    });

    it('keeps the search domain when the caller states its own resolvers', async () => {
      const deployComp = makeDeployComp();

      // A mesh component is created with the mesh resolvers; its own component names
      // must still win, so the two settings are independent.
      await dockerService.appDockerCreate(deployComp, { dns: ['10.127.0.53'] });

      const actualConfig = dockerStub.firstCall.args[0];
      expect(actualConfig.HostConfig.Dns).to.deep.equal(['10.127.0.53']);
      expect(actualConfig.HostConfig.DnsSearch).to.deep.equal(['fluxwebsite']);
    });

    it('creates a mesh component on its app\'s mesh network too, with the options that plug it in', async () => {
      const deployComp = makeDeployComp();
      const meshNetwork = {
        name: 'fluxMeshNetwork_abc123',
        driverOpts: { 'flux-mesh.instance': 'abc123', 'flux-mesh.address': '10.127.3.7' },
      };

      await dockerService.appDockerCreate(deployComp, { meshNetwork });

      const actualConfig = dockerStub.firstCall.args[0];
      const endpoints = actualConfig.NetworkingConfig.EndpointsConfig;
      expect(endpoints.fluxMeshNetwork_abc123).to.deep.equal({ DriverOpts: meshNetwork.driverOpts });
      expect(endpoints).to.have.property(actualConfig.HostConfig.NetworkMode);
    });

    it('creates a component that is not a mesh member on no mesh network', async () => {
      const deployComp = makeDeployComp();

      await dockerService.appDockerCreate(deployComp);

      const endpoints = dockerStub.firstCall.args[0].NetworkingConfig?.EndpointsConfig ?? {};
      expect(Object.keys(endpoints).filter((name) => name.startsWith('fluxMeshNetwork_'))).to.deep.equal([]);
    });

    it('wires a v9 livenessProbe into a docker Healthcheck, seconds to nanoseconds', async () => {
      const deployComp = makeDeployComp({
        livenessProbe: {
          cmd: ['pg_isready', '-U', 'app'],
          interval: 30,
          timeout: 5,
          retries: 3,
          startPeriod: 10,
        },
      });

      await dockerService.appDockerCreate(deployComp);

      const actualConfig = dockerStub.firstCall.args[0];
      expect(actualConfig.Healthcheck).to.deep.equal({
        Test: ['CMD', 'pg_isready', '-U', 'app'],
        Interval: 30_000_000_000,
        Timeout: 5_000_000_000,
        Retries: 3,
        StartPeriod: 10_000_000_000,
      });
    });

    it('sets no Healthcheck when the component has no livenessProbe', async () => {
      const deployComp = makeDeployComp();

      await dockerService.appDockerCreate(deployComp);

      const actualConfig = dockerStub.firstCall.args[0];
      expect(actualConfig).to.not.have.property('Healthcheck');
    });

    it('should set up port bindings from DeploymentComponent', async () => {
      const deployComp = makeDeployComp();

      await dockerService.appDockerCreate(deployComp);

      const actualConfig = dockerStub.firstCall.args[0];
      expect(actualConfig.HostConfig.PortBindings).to.deep.equal({
        '30333/tcp': [{ HostPort: '31113' }],
        '9933/tcp': [{ HostPort: '31112' }],
      });
      expect(actualConfig.ExposedPorts).to.deep.equal({
        '30333/tcp': {},
        '9933/tcp': {},
      });
    });

    it('should throw error if deployComp is malformed', async () => {
      const badComp = { testing: 'testing' };

      await expect(dockerService.appDockerCreate(badComp)).to.eventually.be.rejected;
    });

    it('appends the platform env after user env (platform values authoritative)', async () => {
      const deployComp = makeDeployComp({
        toDockerEnv: () => ['MY_SETTING=user'],
        platformEnv: () => ({ FLUX_APP_NAME: 'fluxwebsite', FLUX_REPLICA: 's2', FLUX_PORT_game: '35001' }),
      });

      await dockerService.appDockerCreate(deployComp);

      const { Env } = dockerStub.firstCall.args[0];
      expect(Env.indexOf('MY_SETTING=user')).to.be.below(Env.indexOf('FLUX_APP_NAME=fluxwebsite'));
      expect(Env).to.include('FLUX_REPLICA=s2');
      expect(Env).to.include('FLUX_PORT_game=35001');
    });

    it('a LOG=SEND / LOG=COLLECT env is inert — every container gets json-file logging', async () => {
      // The GELF log-shipping rig is gone from v9: log shipping is the otlp
      // telemetry block's job. The old env DSL must mean nothing — no driver
      // swap, no collector resolution, just an ordinary user env var.
      const deployComp = makeDeployComp({
        toDockerEnv: () => ['LOG=SEND', 'LOG=COLLECT'],
      });

      await dockerService.appDockerCreate(deployComp);

      const { Env, HostConfig } = dockerStub.firstCall.args[0];
      expect(HostConfig.LogConfig.Type).to.equal('json-file');
      expect(Env).to.include('LOG=SEND');
    });

    it('resolves ${FLUX_*} references in user env against the platform map', async () => {
      const deployComp = makeDeployComp({
        toDockerEnv: () => [
          'ADVERTISE=${FLUX_PORT_game}',
          'WHOAMI=${FLUX_REPLICA}',
          'SHELLISH=${HOME}/data',
          'GHOST=${FLUX_PORT_ghost}',
        ],
        platformEnv: () => ({ FLUX_APP_NAME: 'fluxwebsite', FLUX_REPLICA: 's2', FLUX_PORT_game: '35001' }),
      });

      await dockerService.appDockerCreate(deployComp);

      const { Env } = dockerStub.firstCall.args[0];
      expect(Env).to.include('ADVERTISE=35001');
      expect(Env).to.include('WHOAMI=s2');
      // Not our namespace — untouched.
      expect(Env).to.include('SHELLISH=${HOME}/data');
      // Unresolvable stays verbatim (fail-visible), never silently emptied.
      expect(Env).to.include('GHOST=${FLUX_PORT_ghost}');
    });

    it('adds FLUX_NODE_HOST_IP when the node address is known', async () => {
      fluxNetworkHelper.getLocalSocketAddress.resolves('44.55.66.77:16127');
      const deployComp = makeDeployComp();

      await dockerService.appDockerCreate(deployComp);

      const { Env } = dockerStub.firstCall.args[0];
      expect(Env).to.include('FLUX_NODE_HOST_IP=44.55.66.77');
    });
  });

  describe('getFluxDockerNetworkSubnets', () => {
    afterEach(() => sinon.restore());

    it('skips a network without an address range instead of throwing', async () => {
      sinon.stub(Dockerode.prototype, 'listNetworks').resolves([
        { Name: 'fluxDockerNetwork_a', IPAM: { Config: [{ Subnet: '172.23.1.0/24' }] } },
        { Name: 'fluxDockerNetwork_b', IPAM: { Config: [] } },
        { Name: 'fluxDockerNetwork_c', IPAM: null },
        { Name: 'fluxDockerNetwork_d' },
      ]);
      expect(await dockerService.getFluxDockerNetworkSubnets()).to.deep.equal(['172.23.1.0/24']);
    });
  });

  describe('dockerPullStream (abortable pull + error propagation)', () => {
    // The module's docker.modem is an instance of docker-modem's Modem; reach its prototype
    // through a Dockerode instance so the stubs cover the module's docker without a direct
    // (extraneous) docker-modem dependency.
    const modemProto = Object.getPrototypeOf(new Dockerode().modem);

    it('starts no pull whose caller\'s signal has already aborted', () => {
      const pullStub = sinon.stub(Dockerode.prototype, 'pull');
      const cb = sinon.stub();
      const controller = new AbortController();
      const reason = new Error('stopped for its removal');
      controller.abort(reason);
      try {
        dockerService.dockerPullStream({ repoTag: 'nginx:latest', abortSignal: controller.signal }, null, cb);

        sinon.assert.calledOnceWithExactly(cb, reason, undefined);
        sinon.assert.notCalled(pullStub);
      } finally {
        pullStub.restore();
      }
    });

    it('propagates a followProgress error to the callback (a failed pull is NOT reported as success)', (done) => {
      const pullStub = sinon.stub(Dockerode.prototype, 'pull').callsFake((repoTag, opts, cb) => cb(null, 'STREAM'));
      const followStub = sinon.stub(modemProto, 'followProgress').callsFake((stream, onFinished) => onFinished(new Error('layer download failed')));
      dockerService.dockerPullStream({ repoTag: 'nginx:latest' }, null, (err) => {
        try {
          expect(err, 'the stream error reaches the callback, not a null success').to.be.an('error');
          expect(err.message).to.include('layer download failed');
          done();
        } catch (assertErr) {
          done(assertErr);
        } finally {
          pullStub.restore();
          followStub.restore();
        }
      });
    });

    it('fails the pull on an in-band {error} event in a cleanly-ended stream', (done) => {
      // docker reports a registry/blob failure (e.g. a CDN EOF mid-blob) as an
      // in-band error event and ends the stream cleanly - followProgress calls
      // onFinished with no error and the event in the output.
      const output = [
        { status: 'Downloading', id: 'layer1' },
        { errorDetail: { message: 'unexpected EOF' }, error: 'unexpected EOF' },
      ];
      const pullStub = sinon.stub(Dockerode.prototype, 'pull').callsFake((repoTag, opts, cb) => cb(null, 'STREAM'));
      const followStub = sinon.stub(modemProto, 'followProgress').callsFake((stream, onFinished) => onFinished(null, output));
      dockerService.dockerPullStream({ repoTag: 'nginx:latest' }, null, (err) => {
        try {
          expect(err, 'an in-band docker error is a failed pull, never success onto a missing image').to.be.an('error');
          expect(err.message).to.include('unexpected EOF');
          done();
        } catch (assertErr) {
          done(assertErr);
        } finally {
          pullStub.restore();
          followStub.restore();
        }
      });
    });

    it('chains the caller abortSignal into the signal docker.pull sees (abortable pull)', () => {
      const pullStub = sinon.stub(Dockerode.prototype, 'pull').callsFake((repoTag, opts, cb) => cb(null, 'STREAM'));
      // the transfer is still running when the caller cancels
      const followStub = sinon.stub(modemProto, 'followProgress');
      try {
        const ac = new AbortController();
        dockerService.dockerPullStream({ repoTag: 'nginx:latest', abortSignal: ac.signal }, null, sinon.stub());
        expect(pullStub.calledOnce).to.be.true;
        const seenSignal = pullStub.firstCall.args[1].abortSignal;
        expect(seenSignal, 'docker.pull always gets a signal (the stall controller)').to.be.instanceOf(AbortSignal);
        expect(seenSignal.aborted).to.be.false;
        ac.abort();
        expect(seenSignal.aborted, 'a caller cancel aborts the transfer docker sees').to.be.true;
      } finally {
        pullStub.restore();
        followStub.restore();
      }
    });

    describe('stall watchdog', () => {
      let clock;
      let pullStub;
      let followStub;
      let onFinished;
      let onProgress;

      beforeEach(() => {
        clock = sinon.useFakeTimers();
        pullStub = sinon.stub(Dockerode.prototype, 'pull').callsFake((repoTag, opts, cb) => cb(null, 'STREAM'));
        // capture the handlers so the test drives the stream by hand
        followStub = sinon.stub(modemProto, 'followProgress').callsFake((stream, finished, progress) => {
          onFinished = finished;
          onProgress = progress;
        });
      });

      afterEach(() => {
        pullStub.restore();
        followStub.restore();
        clock.restore();
      });

      it('a silent stream stalls out: transient-tagged error, transfer aborted', () => {
        const cb = sinon.stub();
        dockerService.dockerPullStream({ repoTag: 'nginx:latest', stallMs: 50 }, null, cb);
        clock.tick(49);
        expect(cb.called).to.be.false;
        clock.tick(1);
        expect(cb.calledOnce).to.be.true;
        const err = cb.firstCall.args[0];
        expect(err).to.be.an('error');
        expect(err.message).to.include('stalled: no progress for');
        expect(err.registryErrorClass).to.equal('transient');
        expect(pullStub.firstCall.args[1].abortSignal.aborted, 'the dead transfer is aborted').to.be.true;
        // a late modem error after the stall settled must not double-fire the callback
        onFinished(new Error('aborted'));
        expect(cb.calledOnce).to.be.true;
      });

      it('progress events keep resetting the window - a slow pull outlives many windows', () => {
        const cb = sinon.stub();
        dockerService.dockerPullStream({ repoTag: 'nginx:latest', stallMs: 50 }, null, cb);
        for (let i = 0; i < 5; i += 1) {
          clock.tick(40);
          onProgress({ status: 'Downloading', id: 'layer1', progressDetail: { current: (i + 1) * 1000 } });
        }
        clock.tick(40); // 240ms total elapsed, never 50ms silent
        expect(cb.called, 'no stall while progress flows').to.be.false;
        onFinished(null, 'done');
        expect(cb.calledOnceWith(null, 'done')).to.be.true;
      });

      it('a caller cancel ends the pull with the signal\'s reason (never stall-tagged)', () => {
        const cb = sinon.stub();
        const ac = new AbortController();
        dockerService.dockerPullStream({ repoTag: 'nginx:latest', stallMs: 50, abortSignal: ac.signal }, null, cb);
        clock.tick(20);
        const reason = new Error('stopped for its removal');
        ac.abort(reason);
        onFinished(Object.assign(new Error('aborted'), { code: 'ERR_CANCELED' }));
        sinon.assert.calledOnceWithExactly(cb, reason, undefined);
        expect(reason.registryErrorClass, 'a cancel is not a registry verdict').to.equal(undefined);
      });
    });
  });

  describe('tagIfRegistryUnreachable tests', () => {
    it('tags daemon-reported connectivity failures transient', () => {
      const shapes = [
        Object.assign(new Error('Get "https://registry-1.docker.io/v2/": dial tcp: connection refused'), {}),
        Object.assign(new Error('net/http: TLS handshake timeout'), {}),
        Object.assign(new Error('toomanyrequests: You have reached your pull rate limit'), {}),
        Object.assign(new Error('request canceled while waiting for connection (Client.Timeout exceeded)'), {}),
        Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }),
        Object.assign(new Error('registry 500'), { statusCode: 503 }),
      ];
      shapes.forEach((err) => {
        expect(dockerService.tagIfRegistryUnreachable(err).registryErrorClass, err.message).to.equal('transient');
      });
    });

    it('leaves image verdicts and cancels untagged (they read permanent downstream)', () => {
      const shapes = [
        new Error('manifest unknown: manifest unknown'),
        new Error('pull access denied for foo/bar, repository does not exist'),
        Object.assign(new Error('aborted'), { code: 'ERR_CANCELED' }),
        Object.assign(new Error('not found'), { statusCode: 404 }),
      ];
      shapes.forEach((err) => {
        expect(dockerService.tagIfRegistryUnreachable(err).registryErrorClass, err.message).to.equal(undefined);
      });
    });
  });
});
