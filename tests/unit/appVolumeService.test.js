'use strict';

const { expect } = require('chai');
const sinon = require('sinon');
const proxyquire = require('proxyquire').noCallThru();
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const serviceHelper = require('../../ZelBack/src/services/serviceHelper');
const appVolumeService = require('../../ZelBack/src/services/appLifecycle/appVolumeService');
const { asConfig } = require('./fixtures/config');
const { loadSpecLibrary } = require('./fixtures/fluxSpec');
const { ignoreLinesFor } = require('../../ZelBack/src/services/appSystem/syncthingIgnorePolicy');
const globalState = require('../../ZelBack/src/services/utils/globalState');

describe('appVolumeService.writeStignore', () => {
  let tmp;
  // The platform's entries lead every ignore file, as the spec library lists them.
  let platform;

  before(async () => {
    const { PLATFORM_VOLUME_ENTRIES } = await loadSpecLibrary();
    // Less the names syncthing never indexes, which a line would state nothing about.
    platform = PLATFORM_VOLUME_ENTRIES.filter((name) => !['.stfolder', '.stignore'].includes(name))
      .map((name) => `/${name}`).join('\n');
    expect(platform).to.include('/backup');
    expect(platform).to.include('/io.runonflux');
  });

  beforeEach(async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'stignore-'));
  });

  afterEach(async () => {
    await fs.rm(tmp, { recursive: true, force: true });
    sinon.restore();
  });

  it('writes the reserved entries first, then the owner excludes, with injected paths relativized', async () => {
    const deployComp = {
      dir: tmp,
      sync: { exclude: ['/var/data', 'cache'] },
      injectedSyncExcludes: () => [`${tmp}/seed`, `${tmp}/io.runonflux/conf`],
    };

    await appVolumeService.writeStignore(deployComp);

    const content = await fs.readFile(path.join(tmp, '.stignore'), 'utf8');
    // reserved (the platform's entries + injected) precede owner excludes so
    // first-match-wins makes them non-overridable; the atomic slot is excluded
    // by its managed dir.
    expect(content).to.equal(`${platform}\n/.flux-op-*\n/seed\n/io.runonflux/conf\n/var/data\ncache\n`);
    // One derivation: the file seeds exactly what the monitor converges through the API.
    expect(content).to.equal(`${(await ignoreLinesFor(deployComp)).join('\n')}\n`);
  });

  it('writes no .stignore when the component has no syncthing folder', async () => {
    await appVolumeService.writeStignore({ dir: tmp, sync: null, injectedSyncExcludes: () => [] });

    let missing = false;
    try {
      await fs.access(path.join(tmp, '.stignore'));
    } catch {
      missing = true;
    }
    expect(missing).to.equal(true);
  });

  it('removes lingering .stignore/.stfolder when sync was dropped on a kept volume', async () => {
    await fs.writeFile(path.join(tmp, '.stignore'), '/backup\n');
    await fs.mkdir(path.join(tmp, '.stfolder'));

    await appVolumeService.writeStignore({ dir: tmp, sync: null, injectedSyncExcludes: () => [] });

    const survivors = await fs.readdir(tmp);
    expect(survivors).to.not.include('.stignore');
    expect(survivors).to.not.include('.stfolder');
  });

  it('reports a change to an existing ignore set so the caller can request a scan', async () => {
    await fs.writeFile(path.join(tmp, '.stignore'), '/backup\n/old\n');

    const changed = await appVolumeService.writeStignore({
      dir: tmp,
      sync: { exclude: ['/new'] },
      injectedSyncExcludes: () => [],
    });

    const content = await fs.readFile(path.join(tmp, '.stignore'), 'utf8');
    expect(content).to.equal(`${platform}\n/.flux-op-*\n/new\n`);
    expect(changed).to.equal(true);
  });

  it('reports no change on a first write or when the ignore set is unchanged', async () => {
    const deployComp = {
      dir: tmp,
      sync: { exclude: [] },
      injectedSyncExcludes: () => [],
    };

    // first write: the folder is not registered with syncthing yet
    expect(await appVolumeService.writeStignore(deployComp)).to.equal(false);
    // unchanged content: nothing to enforce
    expect(await appVolumeService.writeStignore(deployComp)).to.equal(false);
  });

  it('dedups against the reserved entries and drops empty patterns', async () => {
    const deployComp = {
      dir: tmp,
      sync: { exclude: ['/backup', ''] },
      injectedSyncExcludes: () => [`${tmp}/seed`],
    };

    await appVolumeService.writeStignore(deployComp);

    const content = await fs.readFile(path.join(tmp, '.stignore'), 'utf8');
    expect(content).to.equal(`${platform}\n/.flux-op-*\n/seed\n`);
  });
});

describe('appVolumeService.removeOrphanedInjectedContent', () => {
  afterEach(() => sinon.restore());

  it('removes injected files dropped from the new spec, keeping the surviving ones', async () => {
    const run = sinon.stub(serviceHelper, 'runCommand').resolves();
    const oldComp = {
      injectedContentFiles: () => ['/c/seed', '/c/io.runonflux/conf/a.conf', '/c/io.runonflux/conf/b.conf'],
    };
    // b.conf survives inside a still-mounted shared atomic dir; a.conf + seed are dropped.
    const newComp = { injectedContentFiles: () => ['/c/io.runonflux/conf/b.conf'] };

    await appVolumeService.removeOrphanedInjectedContent(oldComp, newComp);

    const removed = run.getCalls().map((c) => c.args[1].params[1]);
    expect(removed).to.have.members(['/c/seed', '/c/io.runonflux/conf/a.conf']);
    expect(removed).to.not.include('/c/io.runonflux/conf/b.conf');
    run.getCalls().forEach((c) => {
      expect(c.args[0]).to.equal('rm');
      expect(c.args[1].runAsRoot).to.equal(true);
    });
  });

  it('removes nothing when the injected set is unchanged', async () => {
    const run = sinon.stub(serviceHelper, 'runCommand').resolves();
    const comp = { injectedContentFiles: () => ['/c/seed'] };

    await appVolumeService.removeOrphanedInjectedContent(comp, comp);

    expect(run.called).to.equal(false);
  });
});

describe('appVolumeService.createAppVolume (disk selection + in-lock recheck)', () => {
  // The component's key, deliberately unlike its name: the resources are keyed by it.
  const COMPONENT_KEY = `c${'k'.repeat(52)}`;
  // Shared under a folder id that is not its identifier, as an app registered before v9 is.
  const deployComp = {
    identifier: 'web_testapp',
    name: 'web',
    componentKey: COMPONENT_KEY,
    appName: 'testapp',
    replica: null,
    storage: 10,
    mounts: [],
    syncFolderId: 'fluxweb_testapp',
    hasSyncthing: () => true,
  };
  // placementVolumesInGib's rows: whole GiB, emptiest first.
  const disk = (mount, available) => ({
    filesystem: `/dev/${mount.replace(/\//g, '') || 'root'}`, mount, size: 1000, used: 1000 - available, available,
  });

  function load({
    disks, condemned = false, teardownOwed = false, recordFails = false, fsStub = null, restoreUnfinished = false,
  } = {}) {
    const runCommand = sinon.stub().resolves({ error: null });
    const setComponent = recordFails
      ? sinon.stub().rejects(new Error('record write failed')) : sinon.stub().resolves();
    const setRestoreUnfinished = sinon.stub().resolves();
    const svc = proxyquire('../../ZelBack/src/services/appLifecycle/appVolumeService', {
      config: asConfig({ lockedSystemResources: { extrahdd: 5 } }),
      '../serviceHelper': { runCommand },
      '../dockerService': { getAppIdentifier: (id) => `flux${id}` },
      '../utils/volumeService': { placementVolumesInGib: sinon.stub().resolves(disks) },
      '../appDatabase/appRecords': { instanceResources: () => ({ setComponent }) },
      '../utils/hostMutationLock': { withHostMutationLock: (fn) => fn() },
      '../appManagement/appsRuntimeState': {
        isCondemned: sinon.stub().resolves(condemned),
        isRestoreUnfinished: sinon.stub().resolves(restoreUnfinished),
        setRestoreUnfinished,
      },
      './owedRemovals': { removalOwedFor: sinon.stub().resolves(teardownOwed) },
      '../messageHelper': { createSuccessMessage: (m) => ({ status: 'success', data: m }) },
      '../../lib/log': { info: sinon.stub(), warn: sinon.stub(), error: sinon.stub() },
      ...(fsStub ? { 'node:fs/promises': fsStub } : {}),
    });
    return {
      svc, runCommand, setComponent, setRestoreUnfinished,
    };
  }

  // [{ cmd, params }] for every runCommand call
  const cmdCalls = (runCommand) => runCommand.getCalls().map((c) => ({ cmd: c.args[0], params: (c.args[1] || {}).params || [] }));

  it('places the FLUXFSVOL on the emptiest usable disk and builds it (fallocate/mke2fs/mount)', async () => {
    const { svc, runCommand } = load({ disks: [disk('/dat', 500), disk('/mnt/root', 40)] });
    await svc.createAppVolume(deployComp, null, false);
    const calls = cmdCalls(runCommand);
    expect(calls.some((c) => c.cmd === 'fallocate' && c.params.some((p) => String(p).includes('/dat/'))), 'allocated the volume file on /dat').to.be.true;
    expect(calls.some((c) => c.cmd === 'mke2fs'), 'made the filesystem').to.be.true;
    expect(calls.some((c) => c.cmd === 'mount' && c.params.includes('loop')), 'mounted it').to.be.true;
    // the bare mountpoint is set immutable BEFORE the mount shadows it, so a write
    // while the volume is unmounted fails EPERM instead of landing on the host fs
    const chattrIdx = calls.findIndex((c) => c.cmd === 'chattr' && c.params[0] === '+i');
    const mountIdx = calls.findIndex((c) => c.cmd === 'mount' && c.params.includes('loop'));
    expect(chattrIdx, 'set the mountpoint immutable').to.be.greaterThan(-1);
    expect(chattrIdx, 'immutable flag set before the mount shadows the bare dir').to.be.lessThan(mountIdx);
  });

  // A mount made in FluxOS's own namespace is invisible to the container engine.
  it('mounts the volume in the host\'s mount namespace, and fails when the mount does', async () => {
    const { svc, runCommand } = load({ disks: [disk('/dat', 500)] });
    await svc.createAppVolume(deployComp, null, false);
    const mount = runCommand.getCalls().find((c) => c.args[0] === 'mount');
    expect(mount.args[1].hostMountNamespace).to.equal(true);

    const failing = load({ disks: [disk('/dat', 500)] });
    failing.runCommand.withArgs('mount').resolves({ error: new Error('mount: wrong fs type') });
    const failure = await failing.svc.createAppVolume(deployComp, null, false).then(() => null, (error) => error);
    expect(failure, 'the create was told the mount failed').to.not.equal(null);
  });

  // An unfinished restore describes the data on the volume this one replaces.
  it('releases the component from an unfinished restore once its new filesystem is made', async () => {
    const { svc, runCommand, setRestoreUnfinished } = load({ disks: [disk('/dat', 500)], restoreUnfinished: true });
    await svc.createAppVolume(deployComp, null, false);
    sinon.assert.calledOnceWithExactly(setRestoreUnfinished, deployComp.identifier, false);
    expect(setRestoreUnfinished.firstCall.calledAfter(runCommand.getCalls().find((c) => c.args[0] === 'mke2fs'))).to.equal(true);
  });

  // The file, its disk and its mount directory are the node's choices, in the
  // resources before the file exists; the UUID is the node's stamp, in the resources
  // once the filesystem carries it.
  it('names the volume in the resources before allocating the file, and its stamp once the filesystem is made', async () => {
    const { svc, runCommand, setComponent } = load({ disks: [disk('/dat', 500)] });
    await svc.createAppVolume(deployComp, null, false);
    const calls = runCommand.getCalls();
    const fallocate = calls.find((c) => c.args[0] === 'fallocate');
    const mke2fs = calls.find((c) => c.args[0] === 'mke2fs');
    const uuid = mke2fs.args[1].params[mke2fs.args[1].params.indexOf('-U') + 1];
    expect(uuid).to.match(/^[0-9a-f-]{36}$/);

    sinon.assert.calledTwice(setComponent);
    const [placed, stamped] = setComponent.getCalls();
    expect(placed.args.slice(0, 4)).to.deep.equal(['testapp', null, COMPONENT_KEY, 'volume']);
    expect(placed.args[4]).to.deep.include({ file: '/dat/fluxweb_testappFLUXFSVOL', disk: '/dat', fsUuid: null });
    expect(placed.args[4].mountDir).to.match(/\/fluxweb_testapp$/);
    expect(placed.calledBefore(fallocate), 'named before the file exists').to.equal(true);
    expect(stamped.args.slice(0, 4)).to.deep.equal(['testapp', null, COMPONENT_KEY, 'volume']);
    expect(stamped.args[4]).to.deep.equal({ ...placed.args[4], fsUuid: uuid });
    expect(stamped.calledAfter(mke2fs), 'stamped once the filesystem carries it').to.equal(true);
  });

  it('fails the install when the image cannot be recorded', async () => {
    const { svc } = load({ disks: [disk('/dat', 500)], recordFails: true });
    let threw = null;
    try { await svc.createAppVolume(deployComp, null, false); } catch (e) { threw = e; }
    expect(threw, 'aborted').to.be.an('error');
    expect(threw.message).to.include('record write failed');
  });

  [['directory', 'mkdir'], ['file', 'touch']].forEach(([sourceType, cmd]) => {
    it(`fails the volume when a ${sourceType} mount source cannot be made`, async () => {
      const { svc, runCommand } = load({ disks: [disk('/dat', 500)] });
      runCommand.withArgs(cmd).resolves({ error: new Error(`${cmd} failed`) });
      const withSource = {
        ...deployComp,
        dir: '/apps/fluxweb_testapp',
        mounts: [{ Source: '/apps/fluxweb_testapp/source', sourceType, perms: null }],
      };

      let threw = null;
      try { await svc.createAppVolume(withSource, null, false); } catch (e) { threw = e; }

      expect(threw, 'a volume without its mount source was handed on').to.be.an('error');
      expect(threw.message).to.include(`${cmd} failed`);
    });
  });

  // The volume is created before syncthing is told about the folder, so the ignore
  // set it is created with is the one the folder is first scanned under.
  it('seeds the ignore set when it creates a replicated volume', async () => {
    const fsStub = { writeFile: sinon.stub().resolves(), readFile: sinon.stub().rejects(new Error('ENOENT')), rm: sinon.stub().resolves() };
    const { svc } = load({ disks: [disk('/dat', 500)], fsStub });
    const synced = {
      ...deployComp,
      dir: '/apps/fluxweb_testapp',
      sync: { mode: 'syncFirst', exclude: [] },
      injectedSyncExcludes: () => [],
    };

    await svc.createAppVolume(synced, null, false);

    expect(fsStub.writeFile.calledWith('/apps/fluxweb_testapp/.stignore'), 'the volume was created with no ignore set').to.equal(true);
  });

  it('aborts inside the lock without allocating when the app is condemned', async () => {
    const { svc, runCommand } = load({ disks: [disk('/dat', 500)], condemned: true });
    let threw = null;
    try { await svc.createAppVolume(deployComp, null, false); } catch (e) { threw = e; }
    expect(threw, 'aborted').to.be.an('error');
    expect(threw.message).to.include('arrived before volume creation');
    expect(cmdCalls(runCommand).some((c) => c.cmd === 'fallocate'), 'never allocated for a condemned app').to.be.false;
  });

  // Peers rank a seed on what each node says it holds, so a claim about the volume
  // being replaced describes data that is about to be gone.
  describe('what this node says about the folder', () => {
    const claim = { bytes: 5_000_000, newestModified: 1000 };
    const mark = { stage: 'intent', bytes: 5_000_000, newestModified: 1000 };
    beforeEach(() => {
      globalState.folderStates.set('fluxweb_testapp', { state: 'measured', ...claim });
      globalState.folderStates.set('fluxother_app', { state: 'measured', ...claim });
      globalState.seedMarks.set('fluxweb_testapp', mark);
      globalState.seedMarks.set('fluxother_app', mark);
    });
    afterEach(() => {
      globalState.folderStates.clear();
      globalState.seedMarks.clear();
    });

    it('is withdrawn under the folder id before its volume is allocated', async () => {
      const { svc, runCommand } = load({ disks: [disk('/dat', 500)] });
      let atAllocation;
      runCommand.withArgs('fallocate').callsFake(async () => {
        atAllocation = {
          state: globalState.folderStates.get('fluxweb_testapp'),
          marked: globalState.seedMarks.has('fluxweb_testapp'),
        };
        return { error: null };
      });
      await svc.createAppVolume(deployComp, null, false);
      expect(atAllocation.state, 'not looked at once the volume is replaced').to.deep.equal({ state: 'notLookedAt' });
      expect(atAllocation.marked, 'the seed mark withdrawn before the allocation').to.equal(false);
      expect(globalState.folderStates.get('fluxother_app'), 'another folder keeps its claim').to.deep.equal({ state: 'measured', ...claim });
      expect(globalState.seedMarks.get('fluxother_app'), 'another folder keeps its mark').to.equal(mark);
    });

    it('stands when creation aborts before anything is allocated', async () => {
      const { svc } = load({ disks: [disk('/dat', 500)], condemned: true });
      await svc.createAppVolume(deployComp, null, false).catch(() => {});
      expect(globalState.folderStates.get('fluxweb_testapp'), 'the volume and its data are untouched').to.deep.equal({ state: 'measured', ...claim });
      expect(globalState.seedMarks.get('fluxweb_testapp')).to.equal(mark);
    });
  });

  it('takes the first disk with room for the volume and the reserve, in the order given', async () => {
    // 10 GiB volume + 5 GiB reserve: the first has 14, the second 16.
    const { svc, runCommand } = load({ disks: [disk('/dat', 14), disk('/mnt/data2', 16), disk('/mnt/data3', 900)] });
    await svc.createAppVolume(deployComp, null, false);
    const fallocate = cmdCalls(runCommand).find((c) => c.cmd === 'fallocate');
    expect(fallocate.params).to.deep.equal(['-l', '10G', '/mnt/data2/fluxweb_testappFLUXFSVOL']);
  });

  it('puts the image in the appvolumes directory when the chosen disk is the root', async () => {
    const { svc, runCommand } = load({ disks: [disk('/', 500)] });
    await svc.createAppVolume(deployComp, null, false);
    const fallocate = cmdCalls(runCommand).find((c) => c.cmd === 'fallocate');
    expect(fallocate.params[2]).to.match(/appvolumes\/fluxweb_testappFLUXFSVOL$/);
  });

  it('throws when no usable disk has room for the volume', async () => {
    const { svc, runCommand } = load({ disks: [disk('/dat', 14), disk('/mnt/root', 3)] });
    let threw = null;
    try { await svc.createAppVolume(deployComp, null, false); } catch (e) { threw = e; }
    expect(threw, 'aborted').to.be.an('error');
    expect(threw.message).to.include('Insufficient space');
    expect(cmdCalls(runCommand).some((c) => c.cmd === 'fallocate'), 'nothing allocated').to.be.false;
  });
});
