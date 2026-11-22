const { expect } = require('chai');
const sinon = require('sinon');
const fs = require('fs');
const os = require('os');
const path = require('path');
const serviceHelper = require('../../ZelBack/src/services/serviceHelper');
const appKill = require('../../ZelBack/src/services/appLifecycle/appKill');

describe('appKill tests', () => {
  let root;
  let cgroupRoot;
  let procRoot;
  let killed;
  // unit -> its cgroup, as systemd reports it
  let units;
  // whether systemd answers at all
  let systemdAnswers;

  const id = (n) => String(n).repeat(64).slice(0, 64);
  // systemd runs in a container here, so its tree starts below the filesystem's root
  const SYSTEMD_ROOT = '/init';
  // where systemd puts flux-apps.slice: each '-' in a slice's name is a level
  const APPS = path.join('flux.slice', 'flux-apps.slice');

  function cgroup(rel, pids) {
    const dir = path.join(cgroupRoot, SYSTEMD_ROOT, rel);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'cgroup.procs'), pids.map((pid) => `${pid}\n`).join(''));
    fs.writeFileSync(path.join(dir, 'cgroup.kill'), '');
    const parts = rel.split('/');
    parts.forEach((unit, i) => units.set(unit, path.join(SYSTEMD_ROOT, ...parts.slice(0, i + 1))));
    return dir;
  }
  // An app's slice, as the kernel lays it out: no process of its own, and each
  // container's processes in the container's scope below it.
  function slice(unit, scopes) {
    const dir = cgroup(path.join(APPS, unit), []);
    Object.entries(scopes).forEach(([scope, pids]) => cgroup(path.join(APPS, unit, scope), pids));
    return dir;
  }
  function processWith(pid, { sigPnd = '0000000000000000', shdPnd = '0000000000000000' } = {}) {
    fs.mkdirSync(path.join(procRoot, pid), { recursive: true });
    fs.writeFileSync(path.join(procRoot, pid, 'status'), `Name:\tapp\nSigPnd:\t${sigPnd}\nShdPnd:\t${shdPnd}\n`);
  }

  // what systemd answers about a unit's cgroup, and what sudo does with cgroup.kill
  function asRoot(cmd, { params }) {
    if (cmd === 'systemctl') {
      if (!systemdAnswers) return Promise.resolve({ stdout: '', error: new Error('Failed to connect to bus') });
      return Promise.resolve({ stdout: `${units.get(params[4]) ?? ''}\n`, error: null });
    }
    if (cmd === 'sh') {
      killed.push(path.dirname(params[3]));
      return Promise.resolve({ stdout: '', error: null });
    }
    return Promise.resolve({ stdout: '', error: new Error(`unexpected ${cmd}`) });
  }

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'appkill-'));
    cgroupRoot = path.join(root, 'cgroup');
    procRoot = path.join(root, 'proc');
    appKill.usePaths({ cgroupRoot, procRoot });
    killed = [];
    units = new Map();
    systemdAnswers = true;
    sinon.stub(serviceHelper, 'runCommand').callsFake(asRoot);
  });

  afterEach(() => {
    appKill.reset();
    fs.rmSync(root, { recursive: true, force: true });
    sinon.restore();
  });

  describe('containersOf', () => {
    it('names the id of every container in the app\'s slice, and no other app\'s', async () => {
      slice('flux-apps-my\\x2dapp.slice', { [`docker-${id(1)}.scope`]: ['11'], [`docker-${id(2)}.scope`]: ['12'] });
      slice('flux-apps-my.slice', { [`docker-${id(3)}.scope`]: ['13'] });

      expect(await appKill.containersOf('my-app')).to.have.members([id(1), id(2)]);
    });

    it('names nothing in the slice that is not a container\'s scope', async () => {
      slice('flux-apps-app.slice', { [`docker-${id(1)}.scope`]: ['11'], 'other.scope': ['12'] });

      expect(await appKill.containersOf('app')).to.deep.equal([id(1)]);
    });

    it('names none for an app with no slice', async () => {
      expect(await appKill.containersOf('gone')).to.deep.equal([]);
    });

    it('cannot say when systemd does not answer', async () => {
      slice('flux-apps-app.slice', { [`docker-${id(1)}.scope`]: ['11'] });
      systemdAnswers = false;

      expect(await appKill.containersOf('app')).to.equal(null);
    });
  });

  describe('kill', () => {
    it('kills the app\'s slice, and no other app\'s', async () => {
      const appSliceDir = slice('flux-apps-my\\x2dapp.slice', { [`docker-${id(9)}.scope`]: ['10'] });
      slice('flux-apps-my.slice', { [`docker-${id(8)}.scope`]: ['15'] });

      expect(await appKill.kill('my-app')).to.deep.equal([appSliceDir]);
      expect(killed).to.deep.equal([appSliceDir]);
    });

    it('sends nothing for an app with no slice left', async () => {
      expect(await appKill.kill('gone')).to.deep.equal([]);
      expect(killed).to.deep.equal([]);
    });

    it('sends nothing when systemd does not answer', async () => {
      slice('flux-apps-app.slice', { [`docker-${id(9)}.scope`]: ['10'] });
      systemdAnswers = false;

      expect(await appKill.kill('app')).to.deep.equal([]);
      expect(killed).to.deep.equal([]);
    });
  });

  describe('stillRunnable', () => {
    beforeEach(() => {
      slice('flux-apps-app.slice', { [`docker-${id(1)}.scope`]: ['21', '22'], [`docker-${id(2)}.scope`]: ['23', '24'] });
    });

    it('names each process that is neither gone nor has the kill pending', async () => {
      processWith('21');
      processWith('22', { shdPnd: '0000000000000100' });
      processWith('23', { sigPnd: '0000000000004100' });
      // 24 is gone

      expect(await appKill.stillRunnable('app')).to.deep.equal(['21']);
    });

    it('does not take another pending signal for the kill', async () => {
      ['21', '22', '23', '24'].forEach((pid) => processWith(pid, { shdPnd: '0000000000004000' }));

      expect(await appKill.stillRunnable('app')).to.deep.equal(['21', '22', '23', '24']);
    });

    it('reads the processes in every scope under the slice, the slice itself holding none', async () => {
      ['21', '22', '23', '24'].forEach((pid) => processWith(pid));

      expect(await appKill.stillRunnable('app')).to.have.members(['21', '22', '23', '24']);
    });

    it('names nothing for an app with no slice', async () => {
      expect(await appKill.stillRunnable('other')).to.deep.equal([]);
    });

    it('cannot say the app can no longer run when systemd does not answer', async () => {
      processWith('21');
      systemdAnswers = false;

      expect(await appKill.stillRunnable('app')).to.equal(null);
    });
  });

  describe('appsOnDisk', () => {
    it('names every app with a slice', async () => {
      slice('flux-apps-sliced\\x2dapp.slice', {});
      slice('flux-apps-other.slice', { [`docker-${id(1)}.scope`]: ['11'] });

      expect(await appKill.appsOnDisk()).to.have.members(['sliced-app', 'other']);
    });

    it('names none when systemd does not answer', async () => {
      slice('flux-apps-sliced.slice', {});
      systemdAnswers = false;

      expect(await appKill.appsOnDisk()).to.deep.equal([]);
    });
  });
});
