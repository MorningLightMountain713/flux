'use strict';

const { expect } = require('chai');
const sinon = require('sinon');
const proxyquire = require('proxyquire').noCallThru();
// The real registry: these tests assert the 202 contract, and a stub would let
// a broken handle shape through.
const jobRegistry = require('../../ZelBack/src/services/utils/jobRegistry');
const { Privilege, authOf } = require('../../ZelBack/src/services/utils/privileges');
const { writeStatus } = require('../../ZelBack/src/services/messageHelper');
const routeTable = require('../../ZelBack/src/routeTableV1');
// The 202 handler builds an absolute status URL, which asks fluxNetworkHelper
// for this node's socket address - and that asks the BENCHMARK DAEMON over RPC.
// Reached through operationsController rather than directly, so proxyquire on
// the module under test cannot see it; the shared module object is stubbed
// instead. Unstubbed it was 34 real dials to 127.0.0.1:26224 a run, refused
// because nothing listens there, which is an unstubbed dependency that got
// lucky rather than a passing test.
const fluxNetworkHelper = require('../../ZelBack/src/services/fluxNetworkHelper');
const realFs = require('fs');
const http = require('http');
const stream = require('stream');
const os = require('os');
const fs = require('fs');
const nodePath = require('path');
const EventEmitter = require('events');
const pathSecurity = require('../../ZelBack/src/services/utils/pathSecurity');
const archiver = require('archiver');

describe('fileSystemManager tests', () => {
  const MOUNT = '/test/apps/folder/fluxcomp_myapp';
  // A real FluxID, because a session opened by an authenticated caller carries
  // one and the registry refuses a read that does not present it. Left off, the
  // job is registered ownerless and every read here is allowed - which is a
  // world these tests never run in.
  const OWNER = '1CbErtneaX2QVyUfwU7JGB7VzvPgrgc3uC';

  let fileSystemManager;
  let executorStub;
  let serviceHelperStub;
  let volumeSessionStub;
  let messageHelperStub;
  let sessionStub;
  let res;
  let req;

  // A VolumePath is opaque by design, so the stub mirrors the shape the
  // handlers actually use rather than being a bare string.
  const volumePath = (relative) => ({
    relative,
    containerPath: relative === '' ? '/work' : `/work/${relative}`,
    hostPath: relative === '' ? MOUNT : `${MOUNT}/${relative}`,
  });

  beforeEach(() => {
    sessionStub = {
      mount: MOUNT,
      identifier: 'fluxcomp_myapp',
      owner: OWNER,
      availableBytes: 1e9,
      resolve: sinon.stub().callsFake(async (p) => volumePath(p)),
      refuseReadOnlyWrite: sinon.stub().resolves(),
      refuseReadOnlyRemoval: sinon.stub().resolves(),
      refuseLinkAtRoot: sinon.stub().resolves(),
      pair: sinon.stub().callsFake(async (source, destination) => ({
        source: volumePath(source),
        destination: volumePath(destination),
      })),
      pairAll: sinon.stub().callsFake(async (sources, destination) => sources.map((source) => ({
        source: volumePath(source),
        destination: volumePath(destination),
      }))),
      staging: sinon.stub().returns(volumePath('.flux-op-abc')),
      // Names the staging entry after the destination's basename, so the tool
      // writes the exact name flux-op then inspects (zip appends .zip to an
      // extensionless name).
      stagingDir: sinon.stub().callsFake((destination) => ({
        directory: volumePath('.flux-op-abc'),
        entry: volumePath(`.flux-op-abc/${destination.relative.split('/').pop()}`),
      })),
      measure: sinon.stub().resolves(1000),
      requireSpace: sinon.stub(),
      // Defaults to a volume with room, which is what every other test needs.
      // Left off, extract, compress and upload would refuse before doing
      // anything and the assertions below would be made against the error
      // branch.
      requireCapacity: sinon.stub(),
      // Defaults to a directory because that is the common case; the
      // single-file tests below flip it. A stub's default is a coverage
      // decision - left off entirely, compress would throw inside its try and
      // every assertion here would be made against the error branch.
      isDirectory: sinon.stub().resolves(true),
      parent: sinon.stub().callsFake((p) => {
        const at = p.relative.lastIndexOf('/');
        return volumePath(at === -1 ? '' : p.relative.slice(0, at));
      }),
    };

    // proxyquire.noCallThru() replaces a module WHOLE: anything the subject
    // imports and this object omits is undefined at the call, not at load. When
    // that call sits inside a try, nothing fails visibly and the test passes
    // having exercised the error branch. SPACE_HEADROOM is here because leaving
    // it out silently turned a byte ceiling into NaN.
    volumeSessionStub = {
      openVolume: sinon.stub().resolves(sessionStub),
      SPACE_HEADROOM: 1.05,
    };
    executorStub = { run: sinon.stub().resolves(), assertCapacity: sinon.stub() };
    serviceHelperStub = {
      // Never resolves, so an operation's own deadline never wins a race the
      // test did not mean to run. The one test about the deadline resolves it.
      delay: sinon.stub().returns(new Promise(() => {})),
    };

    messageHelperStub = {
      writeStatus,
      createSuccessMessage: sinon.stub().callsFake((message) => ({ status: 'success', data: { message } })),
      // Carries name and code as the real one does. A stub that keeps only the
      // message hides every contract a caller branches on - EEXIST among them.
      createErrorMessage: sinon.stub().callsFake((message, name, code) => ({ status: 'error', data: { code, name, message } })),
      errUnauthorizedMessage: sinon.stub().returns({ status: 'error', data: { message: 'Unauthorized' } }),
    };

    res = {
      json: sinon.stub(),
      write: sinon.stub(),
      end: sinon.stub(),
      headersSent: false,
      statusCode: 200,
      setHeader: sinon.stub(),
      status: sinon.stub().callsFake((code) => { res.statusCode = code; return res; }),
    };
    // As the routes parse them (lib/routeInputs): the four long operations POST
    // a body, the three older endpoints take their operands as inputs.
    req = { inputs: { appname: 'myapp', component: 'comp', body: {} } };

    sinon.stub(fluxNetworkHelper, 'getLocalSocketAddress').resolves('127.0.0.1:16127');
    fileSystemManager = proxyquire('../../ZelBack/src/services/appSystem/fileSystemManager', {
      '../messageHelper': messageHelperStub,
      '../verificationHelper': { verifyPrivilege: sinon.stub().resolves(true) },
      '../serviceHelper': serviceHelperStub,
      // The download handlers resolve their volume by identity now; the rule
      // itself is covered in volumeTarget.test.js.
      './volumeTarget': { resolveVolumeTarget: sinon.stub().resolves({ mount: '/mnt/appvolumes/fluxweb_myapp' }) },
      '../../lib/log': { error: sinon.stub(), info: sinon.stub(), warn: sinon.stub() },
      '../utils/pathSecurity': { sanitizePath: sinon.stub(), verifyRealPath: sinon.stub() },
      './volumeSession': volumeSessionStub,
      './volumeExecutor': executorStub,
      '../utils/jobRegistry': jobRegistry,
      archiver: sinon.stub(),
      stream: { PassThrough: sinon.stub() },
    });
  });

  afterEach(() => {
    sinon.restore();
    jobRegistry.reset();
  });

  /** The body of the 202 a long operation answers with. */
  const acceptedBody = () => res.json.firstCall.args[0].data;

  /** Settle the not-awaited work the handler kicked off. */
  const settle = () => new Promise((resolve) => { setImmediate(resolve); });

  /** argv of the single executor call, with VolumePath operands as container paths. */
  const argv = () => executorStub.run.firstCall.args[1]
    .map((a) => (typeof a === 'string' ? a : a.containerPath));
  const runOptions = () => executorStub.run.firstCall.args[2];

  describe('createAppsFolder', () => {
    it('publishes a new directory under the name the caller asked for', async () => {
      req.inputs.folder = 'uploads/2026';
      await fileSystemManager.createAppsFolder(req, res);

      // No command at all: the folder is staging, and publishing it is the whole
      // operation.
      expect(argv()).to.deep.equal([]);
      expect(runOptions().mkdirStaging).to.equal(true);
      expect(runOptions().publish.destination.containerPath).to.equal('/work/uploads/2026');
      expect(res.json.firstCall.args[0].data.message).to.equal('Folder Created');
    });

    it('refuses an occupied name rather than replacing what is there', async () => {
      // The whole reason this is a publish rather than a mkdir. Without it the
      // rename would exchange the caller's folder for an empty one, and with a
      // look taken beforehand it would answer for a moment that has passed.
      req.inputs.folder = 'uploads';
      await fileSystemManager.createAppsFolder(req, res);

      expect(runOptions().noReplace).to.equal(true);
    });

    // The route parses its inputs (lib/routeInputs): an absent or empty folder
    // never reaches the handler.
    it('is routed with appname, component and folder required, replica optional', () => {
      const route = routeTable.find((entry) => entry.handler === 'appSystem/fileSystemManager#createAppsFolder');
      expect(route.inputs).to.deep.equal({
        appname: 'string', component: 'string', folder: 'string', replica: 'string?',
      });
    });
  });

  describe('renameAppsObject', () => {
    it('keeps the new name beside the old one', async () => {
      // The destination is built from the SOURCE's directory, so a caller
      // cannot relocate through this endpoint.
      req.inputs.oldpath = 'uploads/2026/photo.jpg';
      req.inputs.newname = 'holiday.jpg';
      await fileSystemManager.renameAppsObject(req, res);

      const [source, destination] = sessionStub.pair.firstCall.args;
      expect(source).to.equal('uploads/2026/photo.jpg');
      expect(destination).to.equal('uploads/2026/holiday.jpg');
    });

    it('still refuses a separator in the new name', async () => {
      req.inputs.oldpath = 'a.txt';
      req.inputs.newname = '../escape.txt';
      await fileSystemManager.renameAppsObject(req, res);

      expect(executorStub.run.called).to.equal(false);
      expect(res.json.firstCall.args[0].data.message).to.equal('New name is invalid');
    });

    it('publishes rather than running a command', async () => {
      req.inputs.oldpath = 'a.txt';
      req.inputs.newname = 'b.txt';
      await fileSystemManager.renameAppsObject(req, res);

      expect(argv()).to.deep.equal([]);
      expect(runOptions().publish.destination.containerPath).to.equal('/work/b.txt');
    });

    it('never overwrites, whatever the caller asks for', async () => {
      // Publishing over the destination exchanges the entries and removes what
      // was displaced. That removal is unbounded, and this endpoint answers
      // inline, so there is no flag that turns it on here - moveAppsObject is
      // the general form and runs as a job.
      const route = routeTable.find((entry) => entry.handler === 'appSystem/fileSystemManager#renameAppsObject');
      expect(route.inputs).to.not.have.property('overwrite');
      expect(route.body).to.equal(undefined);

      req.inputs.oldpath = 'a.txt';
      req.inputs.newname = 'b.txt';
      await fileSystemManager.renameAppsObject(req, res);

      expect(runOptions().noReplace).to.equal(true);
    });
  });

  describe('removeAppsObject', () => {
    it('removes the object', async () => {
      req.inputs.object = 'uploads/old.txt';
      await fileSystemManager.removeAppsObject(req, res);

      expect(argv()).to.deep.equal(['rm', '-rf', '/work/uploads/old.txt']);
    });

    it('removes an object that is already gone as a success, idempotently', async () => {
      // rm -rf exits 0 on a missing path, so a delete of something already gone
      // - a client retrying after a timeout above all - answers success rather
      // than "does not exist". Existence is NOT required: resolve here is asked
      // WITHOUT mustExist, so a stub that would refuse a missing path never
      // fires, and the idempotent rm runs.
      req.inputs.object = 'uploads/gone.txt';
      sessionStub.resolve = sinon.stub().callsFake(async (p, opts) => {
        if (opts && opts.mustExist) throw new Error('Source does not exist');
        return volumePath(p);
      });

      await fileSystemManager.removeAppsObject(req, res);

      expect(executorStub.run.called, 'the delete was refused instead of running idempotently').to.equal(true);
      expect(argv()).to.deep.equal(['rm', '-rf', '/work/uploads/gone.txt']);
      expect(res.json.firstCall.args[0].status).to.equal('success');
    });

    it('answers a quick remove inline, as it did before it was a job', async () => {
      // Two dashboards call this and neither polls. A delete of an ordinary
      // folder is sub-second, so what they have always received is what they
      // keep receiving.
      req.inputs.object = 'uploads/old.txt';

      await fileSystemManager.removeAppsObject(req, res);

      expect(res.statusCode).to.equal(200);
      expect(res.json.firstCall.args[0].status).to.equal('success');
    });

    it('reports a remove that failed as a failure, not as a success', async () => {
      // The inline answer is built from the job, and the job is owned by the
      // caller who opened the volume. Read without that owner the registry
      // refuses, the job comes back empty, and the answer falls through to a
      // hardcoded Succeeded - so the dashboard reports a delete that worked
      // while the object is still sitting there.
      req.inputs.object = 'uploads/old.txt';
      executorStub.run.rejects(new Error('File operation failed with exit code 2'));

      await fileSystemManager.removeAppsObject(req, res);

      // The job really did fail, so the assertions below are about how that is
      // reported rather than about the work never having run. The error body
      // carries no jobId, so it is read from the header that always carries it.
      const jobId = res.setHeader.getCalls().find((call) => call.args[0] === 'Operation-Id').args[1];
      expect(jobRegistry.get(jobId, OWNER).status).to.equal('Failed');
      expect(res.json.firstCall.args[0].status).to.equal('error');
      expect(res.json.firstCall.args[0].data.message).to.equal('File operation failed with exit code 2');
    });

    it('hands over a job when the remove outlives its deadline', async () => {
      // rm -rf scales with the tree, and a request held open for an unbounded
      // one is killed by whatever proxy is in the way.
      req.inputs.object = 'uploads/enormous';
      executorStub.run = sinon.stub().returns(new Promise(() => {}));
      serviceHelperStub.delay.resolves();

      await fileSystemManager.removeAppsObject(req, res);

      expect(res.statusCode).to.equal(202);
      expect(res.setHeader.getCalls().map((call) => call.args[0])).to.include('Operation-Id');
    });
  });

  describe('moveAppsObject', () => {
    beforeEach(() => {
      req.inputs.body.source = 'uploads/photo.jpg';
      req.inputs.body.destination = 'archive/photo.jpg';
    });

    it('publishes the source at the destination, with no command and no copy', async () => {
      await fileSystemManager.moveAppsObject(req, res);

      expect(argv()).to.deep.equal([]);
      // `source`, never `staging`: it is the caller's only copy, and the name
      // is what tells the executor it may not be discarded on a failure.
      expect(runOptions().publish.staging).to.equal(undefined);
      expect(runOptions().publish.source.containerPath).to.equal('/work/uploads/photo.jpg');
      expect(runOptions().publish.destination.containerPath).to.equal('/work/archive/photo.jpg');
    });

    it('does not check capacity - a rename within one filesystem moves no bytes', async () => {
      await fileSystemManager.moveAppsObject(req, res);
      expect(sessionStub.requireSpace.called).to.equal(false);
    });

    it('lets the publish replace only when overwrite was explicitly asked for', async () => {
      // The verdict travels to the rename rather than being reached here. What
      // is at the destination is the application's to change while this request
      // is in flight, so the only truthful answer comes from the step that acts.
      await fileSystemManager.moveAppsObject(req, res);
      expect(runOptions().noReplace).to.equal(true);

      // A real JSON boolean, not the string a path segment could only ever be.
      executorStub.run.resetHistory();
      req.inputs.body.overwrite = true;
      await fileSystemManager.moveAppsObject(req, res);
      expect(runOptions().noReplace).to.equal(false);
    });
  });

  describe('copyAppsObject', () => {
    beforeEach(() => {
      req.inputs.body.source = 'uploads';
      req.inputs.body.destination = 'backup';
    });

    it('copies into staging and publishes the result', async () => {
      await fileSystemManager.copyAppsObject(req, res);

      expect(argv()).to.deep.equal(['cp', '-a', '-T', '/work/uploads', '/work/.flux-op-abc']);
      expect(runOptions().publish.destination.containerPath).to.equal('/work/backup');
    });

    it('checks capacity before starting', async () => {
      await fileSystemManager.copyAppsObject(req, res);

      expect(sessionStub.requireSpace.calledWith(1000)).to.equal(true);
      expect(sessionStub.requireSpace.calledBefore(executorStub.run)).to.equal(true);
    });

    it('runs nothing when the source does not fit', async () => {
      sessionStub.requireSpace.throws(new Error('Not enough free space: 2 bytes required, 1 bytes available'));
      await fileSystemManager.copyAppsObject(req, res);

      expect(executorStub.run.called).to.equal(false);
      expect(res.json.firstCall.args[0].data.message).to.match(/Not enough free space/);
    });

    it('carries a ceiling as well, because the measurement can read low', async () => {
      // measure() runs in the FluxOS process, which is an ordinary user off
      // ArcaneOS, and measureTree walks nothing under a directory it cannot
      // open. So the up-front check is an early refusal, not the guarantee -
      // the ceiling is applied by the container, which can read all of it.
      await fileSystemManager.copyAppsObject(req, res);

      expect(runOptions().maxBytes).to.be.closeTo(1e9 / 1.05, 1);
    });

    it('runs the copy without a file length ceiling, so a sparse file that fits is copied', async () => {
      // The source is measured by what it occupies before the copy starts, and
      // a length ceiling would refuse a sparse file longer than the free space.
      await fileSystemManager.copyAppsObject(req, res);

      expect(runOptions()).to.have.property('maxBytes');
      expect(runOptions().maxFileBytes).to.equal(undefined);
    });
  });

  describe('compressAppsObject', () => {
    beforeEach(() => {
      req.inputs.body.source = 'uploads';
    });

    it('writes a zip when the destination says .zip', async () => {
      req.inputs.body.destination = 'backup.zip';
      await fileSystemManager.compressAppsObject(req, res);

      expect(argv()).to.deep.equal(['zip', '-r', '-q', '-y', '-MM', '/work/.flux-op-abc/backup.zip', '--', '.']);
    });

    it('writes a tarball when the destination says .tar.gz', async () => {
      req.inputs.body.destination = 'backup.tar.gz';
      await fileSystemManager.compressAppsObject(req, res);

      expect(argv()).to.deep.equal(['tar', '-czf', '/work/.flux-op-abc/backup.tar.gz', '--', '.']);
    });

    it('stages the archive inside a minted directory, so scratch lands there too', async () => {
      // Info-ZIP builds the archive in a temp file in the OUTPUT's directory.
      // At the volume root that temp - ziXXXXXX, outside the shape the sweep
      // may delete - survived a SIGKILL forever, replicated mid-write, and sat
      // in the owner's listing. Inside the minted directory, the temp, a
      // partial archive and the entry are one reclaim.
      req.inputs.body.destination = 'backup.zip';
      await fileSystemManager.compressAppsObject(req, res);

      expect(runOptions().publish.staging.containerPath).to.equal('/work/.flux-op-abc/backup.zip');
    });

    it('archives a directory from inside itself, so its CONTENTS are at the top', async () => {
      // Absolute operands are what broke this: zip stores the whole path minus
      // its leading slash, so the archive carried a `work/` directory named
      // after an internal mount point, and extracting it did not give back what
      // was compressed.
      req.inputs.body.destination = 'backup.zip';
      await fileSystemManager.compressAppsObject(req, res);

      expect(runOptions().workingDir.containerPath).to.equal('/work/uploads');
      expect(argv()).to.not.include('/work/uploads');
    });

    it('archives a single file from its parent, naming just the file', async () => {
      // tar -C cannot be pointed at a non-directory, so this shape failed
      // outright for .tar.gz while the same request with .zip succeeded.
      sessionStub.isDirectory.resolves(false);
      req.inputs.body.source = 'uploads/notes.txt';
      req.inputs.body.destination = 'backup.tar.gz';
      await fileSystemManager.compressAppsObject(req, res);

      expect(runOptions().workingDir.containerPath).to.equal('/work/uploads');
      expect(argv()).to.deep.equal(['tar', '-czf', '/work/.flux-op-abc/backup.tar.gz', '--', 'notes.txt']);
    });

    it('archives a single file at the volume root from the root', async () => {
      sessionStub.isDirectory.resolves(false);
      req.inputs.body.source = 'notes.txt';
      req.inputs.body.destination = 'backup.zip';
      await fileSystemManager.compressAppsObject(req, res);

      expect(runOptions().workingDir.containerPath).to.equal('/work');
      expect(argv()).to.deep.equal(['zip', '-r', '-q', '-y', '-MM', '/work/.flux-op-abc/backup.zip', '--', 'notes.txt']);
    });

    it('bounds the archive by the byte ceiling, without measuring the source', async () => {
      // Walking the source would be work in the FluxOS process, ahead of any
      // capacity slot, in proportion to a tree the app shapes.
      req.inputs.body.destination = 'backup.zip';
      await fileSystemManager.compressAppsObject(req, res);

      expect(runOptions().maxBytes).to.be.closeTo(1e9 / 1.05, 1);
      expect(runOptions().maxFileBytes, 'the archive is not stopped as it is written').to.be.closeTo(1e9 / 1.05, 1);
      expect(sessionStub.measure.called).to.equal(false);
      expect(sessionStub.requireSpace.called).to.equal(false);
    });

    it('refuses on a full volume rather than running with a ceiling of nothing', async () => {
      sessionStub.requireCapacity.throws(new Error('No free space on the application volume'));
      req.inputs.body.destination = 'backup.zip';
      await fileSystemManager.compressAppsObject(req, res);

      expect(executorStub.run.called).to.equal(false);
      expect(res.json.firstCall.args[0].data.message).to.equal('No free space on the application volume');
    });

    it('names a single file called `-` to zip as ./-', async () => {
      sessionStub.isDirectory.resolves(false);
      req.inputs.body.source = 'uploads/-';
      req.inputs.body.destination = 'backup.zip';
      await fileSystemManager.compressAppsObject(req, res);

      expect(argv()).to.deep.equal(['zip', '-r', '-q', '-y', '-MM', '/work/.flux-op-abc/backup.zip', '--', './-']);
    });

    it('hands a name beginning with a dash over as a name, not an option', async () => {
      // The component rule rejects only the separators and the control
      // characters, so a leading dash is a name someone may legitimately have.
      // Both archivers read one as a flag and refuse the request, so the
      // operand goes after `--`.
      sessionStub.isDirectory.resolves(false);
      req.inputs.body.source = '-dashfile.txt';
      req.inputs.body.destination = 'backup.tar.gz';
      await fileSystemManager.compressAppsObject(req, res);

      const args = argv();
      expect(args).to.deep.equal(['tar', '-czf', '/work/.flux-op-abc/backup.tar.gz', '--', '-dashfile.txt']);
      expect(args.indexOf('--')).to.equal(args.indexOf('-dashfile.txt') - 1);
    });

    it('fails a zip whose named operand is missing, as tar does', async () => {
      // zip skips an operand it cannot find, warns, and exits 0 - so a listed
      // entry the application removed after it was resolved would be missing
      // from an archive reported as a success.
      req.inputs.body.source = ['uploads/a.txt', 'uploads/b.txt'];
      req.inputs.body.destination = 'backup.zip';
      await fileSystemManager.compressAppsObject(req, res);

      expect(argv()).to.include('-MM');
      expect(argv().indexOf('-MM')).to.be.lessThan(argv().indexOf('--'));
    });

    it('stores a symlink as a symlink rather than the file it points at', async () => {
      // Without -y, zip follows the link and copies the target's CONTENTS into
      // the archive - which tar and cp -a never do, and which turns a link the
      // extract side would refuse into ordinary content it accepts.
      req.inputs.body.destination = 'backup.zip';
      await fileSystemManager.compressAppsObject(req, res);

      expect(argv()).to.include('-y');
    });

    it('refuses an extension it cannot produce', async () => {
      req.inputs.body.destination = 'backup.rar';
      await fileSystemManager.compressAppsObject(req, res);

      expect(executorStub.run.called).to.equal(false);
      expect(res.json.firstCall.args[0].data.message).to.match(/must end in/);
    });

    it('accepts an extension in capitals', async () => {
      req.inputs.body.destination = 'BACKUP.ZIP';
      await fileSystemManager.compressAppsObject(req, res);

      expect(argv()[0]).to.equal('zip');
    });

    describe('a list of sources', () => {
      beforeEach(() => {
        req.inputs.body.destination = 'data/selection.zip';
      });

      it('archives each entry by name, from the folder they share', async () => {
        req.inputs.body.source = ['data/saves', 'data/notes.txt'];
        await fileSystemManager.compressAppsObject(req, res);

        expect(runOptions().workingDir.containerPath).to.equal('/work/data');
        expect(argv()).to.deep.equal(['zip', '-r', '-q', '-y', '-MM', '/work/.flux-op-abc/selection.zip', '--', 'saves', 'notes.txt']);
      });

      it('hands tar the same operands', async () => {
        req.inputs.body.source = ['data/saves', 'data/notes.txt'];
        req.inputs.body.destination = 'data/selection.tar.gz';
        await fileSystemManager.compressAppsObject(req, res);

        expect(argv()).to.deep.equal(['tar', '-czf', '/work/.flux-op-abc/selection.tar.gz', '--', 'saves', 'notes.txt']);
      });

      it('archives a directory in a list of one as that directory, not its contents', async () => {
        // isDirectory answers true here, which a single `source` would turn into
        // `.` run from inside the directory. A list names entries, so the
        // directory itself is the operand.
        req.inputs.body.source = ['data/saves'];
        await fileSystemManager.compressAppsObject(req, res);

        expect(runOptions().workingDir.containerPath).to.equal('/work/data');
        expect(argv().slice(-2)).to.deep.equal(['--', 'saves']);
      });

      it('runs from the volume root for entries at the root', async () => {
        req.inputs.body.source = ['saves', 'notes.txt'];
        req.inputs.body.destination = 'selection.zip';
        await fileSystemManager.compressAppsObject(req, res);

        expect(runOptions().workingDir.containerPath).to.equal('/work');
        expect(argv().slice(-3)).to.deep.equal(['--', 'saves', 'notes.txt']);
      });

      it('pairs every entry with the destination, so each gets the pair guards', async () => {
        req.inputs.body.source = ['data/saves', 'data/notes.txt'];
        await fileSystemManager.compressAppsObject(req, res);

        expect(sessionStub.pairAll.args).to.deep.equal([
          [['data/saves', 'data/notes.txt'], 'data/selection.zip'],
        ]);
      });

      it('refuses when any entry fails its pair guard', async () => {
        sessionStub.pairAll.rejects(new Error('data/notes.txt does not exist'));
        req.inputs.body.source = ['data/saves', 'data/notes.txt'];
        await fileSystemManager.compressAppsObject(req, res);

        expect(executorStub.run.called).to.equal(false);
        expect(res.json.firstCall.args[0].data.message).to.equal('data/notes.txt does not exist');
      });

      it('measures none of the entries, and checks capacity once', async () => {
        req.inputs.body.source = ['data/saves', 'data/notes.txt'];
        await fileSystemManager.compressAppsObject(req, res);

        expect(executorStub.run.calledOnce).to.equal(true);
        expect(sessionStub.measure.called).to.equal(false);
        expect(sessionStub.requireCapacity.calledOnce).to.equal(true);
        expect(sessionStub.requireCapacity.calledBefore(executorStub.run)).to.equal(true);
      });

      it('hands names beginning with a dash over after `--`', async () => {
        req.inputs.body.source = ['data/-a.txt', 'data/-b.txt'];
        await fileSystemManager.compressAppsObject(req, res);

        expect(argv().slice(-3)).to.deep.equal(['--', '-a.txt', '-b.txt']);
      });

      it('carries overwrite to the publish', async () => {
        req.inputs.body.source = ['data/saves', 'data/notes.txt'];
        req.inputs.body.overwrite = true;
        await fileSystemManager.compressAppsObject(req, res);

        expect(runOptions().noReplace).to.equal(false);
      });

      it('archives entries from different folders by their paths from the volume root', async () => {
        req.inputs.body.source = ['mods/config.ini', 'readme.txt', 'saves', 'logs/server.log'];
        req.inputs.body.destination = 'selection.tar.gz';
        await fileSystemManager.compressAppsObject(req, res);

        expect(runOptions().workingDir.containerPath).to.equal('/work');
        expect(argv().slice(-5)).to.deep.equal(['--', 'mods/config.ini', 'readme.txt', 'saves', 'logs/server.log']);
      });

      it('runs from the deepest folder holding every entry', async () => {
        req.inputs.body.source = ['data/logs/a.txt', 'data/saves/world/b.dat', 'data/notes.txt'];
        await fileSystemManager.compressAppsObject(req, res);

        expect(runOptions().workingDir.containerPath).to.equal('/work/data');
        expect(argv().slice(-4)).to.deep.equal(['--', 'logs/a.txt', 'saves/world/b.dat', 'notes.txt']);
      });

      it('does not read a sibling that shares a prefix as a folder holding the others', async () => {
        // `data/log` is not inside `data/lo`, so the working directory has to
        // climb to `data` rather than stop at a string prefix.
        req.inputs.body.source = ['data/lo/a.txt', 'data/log/b.txt'];
        await fileSystemManager.compressAppsObject(req, res);

        expect(runOptions().workingDir.containerPath).to.equal('/work/data');
        expect(argv().slice(-3)).to.deep.equal(['--', 'lo/a.txt', 'log/b.txt']);
      });

      it('refuses an entry inside another listed entry', async () => {
        req.inputs.body.source = ['saves', 'readme.txt', 'saves/world/level.dat'];
        await fileSystemManager.compressAppsObject(req, res);

        expect(executorStub.run.called).to.equal(false);
        expect(res.json.firstCall.args[0].data.message).to.equal('saves/world/level.dat is inside saves, which is also listed');
      });

      it('names an entry called `-` to zip as ./- so it is not read as standard input', async () => {
        req.inputs.body.source = ['data/-', 'data/notes.txt'];
        await fileSystemManager.compressAppsObject(req, res);

        expect(argv().slice(-3)).to.deep.equal(['--', './-', 'notes.txt']);
      });

      it('hands tar an entry called `-` unchanged, since tar reads it as a name', async () => {
        req.inputs.body.source = ['data/-', 'data/notes.txt'];
        req.inputs.body.destination = 'data/selection.tar.gz';
        await fileSystemManager.compressAppsObject(req, res);

        expect(argv().slice(-3)).to.deep.equal(['--', '-', 'notes.txt']);
      });

      it('accepts a list of MAX_ARCHIVE_SOURCES entries', async () => {
        req.inputs.body.source = Array.from({ length: 1000 }, (_, i) => `data/f${i}`);
        await fileSystemManager.compressAppsObject(req, res);

        expect(sessionStub.pairAll.firstCall.args[0]).to.have.length(1000);
        expect(executorStub.run.calledOnce).to.equal(true);
      });

      it('refuses a list longer than MAX_ARCHIVE_SOURCES before resolving any of it', async () => {
        req.inputs.body.source = Array.from({ length: 1001 }, (_, i) => `data/f${i}`);
        await fileSystemManager.compressAppsObject(req, res);

        expect(sessionStub.pairAll.called).to.equal(false);
        expect(executorStub.run.called).to.equal(false);
        expect(res.json.firstCall.args[0].data.message).to.match(/at most 1000 entries/);
      });

      it('refuses an entry listed twice', async () => {
        req.inputs.body.source = ['data/saves', 'data/notes.txt', 'data/saves'];
        await fileSystemManager.compressAppsObject(req, res);

        expect(executorStub.run.called).to.equal(false);
        expect(res.json.firstCall.args[0].data.message).to.equal('data/saves is listed more than once');
      });

      for (const [label, source] of [['an empty list', []], ['an entry that is not a path', ['data/saves', 7]], ['an empty entry', ['data/saves', '']]]) {
        it(`refuses ${label}`, async () => {
          req.inputs.body.source = source;
          await fileSystemManager.compressAppsObject(req, res);

          expect(executorStub.run.called).to.equal(false);
          expect(sessionStub.pairAll.called).to.equal(false);
          expect(res.json.firstCall.args[0].data.message).to.equal('source must be a path or a non-empty list of paths');
        });
      }
    });
  });

  describe('extractAppsObject', () => {
    beforeEach(() => {
      req.inputs.body.destination = 'restored';
    });

    it('unpacks a zip', async () => {
      req.inputs.body.source = 'backup.zip';
      await fileSystemManager.extractAppsObject(req, res);

      expect(argv()).to.deep.equal(['unzip', '-q', '/work/backup.zip', '-d', '/work/.flux-op-abc']);
    });

    it('refuses on a full volume rather than running with a ceiling of nothing', async () => {
      // How much an extraction writes cannot be known in advance, so the ceiling
      // is the only bound it has - and the ceiling IS the free space. At zero it
      // is indistinguishable from asking for no ceiling at all, which is what
      // both the executor and the image take it for.
      sessionStub.requireCapacity.throws(new Error('No free space on the application volume'));
      req.inputs.body.source = 'backup.zip';
      await fileSystemManager.extractAppsObject(req, res);

      expect(executorStub.run.called).to.equal(false);
      expect(res.json.firstCall.args[0].status).to.equal('error');
    });

    it('ignores the uids and modes a tarball claims', async () => {
      // Archive content is attacker-supplied: honouring its uids can make the
      // result unreadable to the app, and honouring its modes would let it
      // plant a setuid binary.
      req.inputs.body.source = 'backup.tar.gz';
      await fileSystemManager.extractAppsObject(req, res);

      expect(argv()).to.include('--no-same-owner');
      expect(argv()).to.include('--no-same-permissions');
    });

    it('caps the result at the free space on the volume, not at what the archive claims', async () => {
      // An archive's declared uncompressed size is written by whoever built it,
      // so a bomb understates itself. The ceiling is applied to what actually
      // lands, and it is what the volume can hold.
      req.inputs.body.source = 'backup.zip';
      await fileSystemManager.extractAppsObject(req, res);

      expect(runOptions().maxBytes).to.be.closeTo(1e9 / 1.05, 1);
      expect(runOptions().maxFileBytes, 'a member is not stopped as it is written').to.be.closeTo(1e9 / 1.05, 1);
    });

    it('refuses a result holding anything that is not ordinary data', async () => {
      req.inputs.body.source = 'backup.zip';
      await fileSystemManager.extractAppsObject(req, res);

      expect(runOptions().dataOnly).to.equal(true);
    });

    it('creates the staging directory, which tar -C and unzip -d both need', async () => {
      req.inputs.body.source = 'backup.zip';
      await fileSystemManager.extractAppsObject(req, res);

      expect(runOptions().mkdirStaging).to.equal(true);
    });

    it('refuses an extension it cannot read, rather than sniffing the content', async () => {
      req.inputs.body.source = 'payload.bin';
      await fileSystemManager.extractAppsObject(req, res);

      expect(executorStub.run.called).to.equal(false);
      expect(res.json.firstCall.args[0].data.message).to.match(/must be a \.zip/);
    });

    it('accepts an uploaded archive whose extension is in capitals', async () => {
      // Plenty of software writes BACKUP.ZIP. Refusing it with a message
      // listing the extension it plainly has reads as a broken endpoint.
      req.inputs.body.source = 'BACKUP.ZIP';
      await fileSystemManager.extractAppsObject(req, res);

      expect(argv()[0]).to.equal('unzip');
    });
  });

  describe('how an operation settles', () => {
    const jobIdOf = () => acceptedBody().jobId;
    // Inside the worker there is no response to read yet: copy answers inline
    // when it is quick, so the handler does not write to res until the work has
    // either finished or outlived its deadline. Asking the registry which job is
    // running for this app is the only way to name it from in there - which is
    // what the cancelling caller does too.
    const runningJobId = () => jobRegistry.runningForApp('fluxcomp_myapp').jobId;

    it('is Succeeded when the work finished, even though a cancel was asked for', async () => {
      // Cancellation is cooperative: the flag is raised and the worker stops at
      // its next checkpoint. A cancel that arrives after the command has
      // already published lost the race - the destination HAS been replaced,
      // and for a move the source is already gone. Reporting Canceled there
      // tells the caller nothing happened, about the one operation where
      // something irreversibly did.
      executorStub.run.callsFake(async () => {
        jobRegistry.requestCancel(runningJobId());
      });
      req.inputs.body = { source: 'photos', destination: 'copied' };
      await fileSystemManager.copyAppsObject(req, res);
      await settle();

      expect(jobRegistry.get(jobIdOf(), OWNER).status).to.equal('Succeeded');
    });

    it('is Canceled when the work actually stopped', async () => {
      // flux-op traps the signal and exits 143, so a cancel that took effect
      // reaches here as a throw rather than as a resolved operation.
      executorStub.run.callsFake(async () => {
        jobRegistry.requestCancel(runningJobId());
        throw new Error('File operation failed with exit code 143');
      });
      req.inputs.body = { source: 'photos', destination: 'copied' };
      await fileSystemManager.copyAppsObject(req, res);
      await settle();

      expect(jobRegistry.get(jobIdOf(), OWNER).status).to.equal('Canceled');
    });

    it('is Failed when the work failed on its own', async () => {
      executorStub.run.rejects(new Error('File operation failed with exit code 2'));
      req.inputs.body = { source: 'photos', destination: 'copied' };
      await fileSystemManager.copyAppsObject(req, res);
      await settle();

      expect(jobRegistry.get(jobIdOf(), OWNER).status).to.equal('Failed');
    });
  });

  describe('operand transport', () => {
    it('reads the operands from a JSON body', async () => {
      req.inputs.body = { appname: 'myapp', component: 'comp', source: 'a', destination: 'b' };
      await fileSystemManager.copyAppsObject(req, res);

      const [source, destination] = sessionStub.pair.firstCall.args;
      expect(source).to.equal('a');
      expect(destination).to.equal('b');
    });

    // The routes parse their bodies (lib/routeInputs): an absent operand, or an
    // overwrite that is not a boolean, never reaches move, copy or extract.
    it('declares the operands of move, copy and extract, overwrite an optional boolean', () => {
      ['moveAppsObject', 'copyAppsObject', 'extractAppsObject'].forEach((handler) => {
        const route = routeTable.find((entry) => entry.handler === `appSystem/fileSystemManager#${handler}`);
        expect(route.body).to.deep.equal({
          appname: 'string', component: 'string', replica: 'string?', source: 'string', destination: 'string', overwrite: 'boolean?',
        });
      });
    });

    // compressobject's source is a path or a list, so its route takes the body
    // as an object and the handler reads overwrite itself.
    it('refuses a compress overwrite that is not a boolean, rather than reading it either way', async () => {
      req.inputs.body = { source: 'a', destination: 'b.zip', overwrite: 'yes please' };
      await fileSystemManager.compressAppsObject(req, res);

      expect(executorStub.run.called).to.equal(false);
      expect(res.json.firstCall.args[0].data.message).to.match(/^overwrite /);
    });

    it('accepts the string a form-encoded caller sends as a compress overwrite', async () => {
      req.inputs.body = { source: 'a', destination: 'b.zip', overwrite: 'true' };
      await fileSystemManager.compressAppsObject(req, res);

      expect(runOptions().noReplace).to.equal(false);
    });
  });

  describe('error reporting', () => {
    it('reports an unauthorised caller without touching the volume', async () => {
      const unauthorized = new Error('Unauthorized. Access denied.');
      unauthorized.name = 'Unauthorized';
      unauthorized.code = 401;
      volumeSessionStub.openVolume.rejects(unauthorized);

      req.inputs.body.source = 'a';
      req.inputs.body.destination = 'b';
      await fileSystemManager.copyAppsObject(req, res);

      expect(executorStub.run.called).to.equal(false);
      expect(res.json.firstCall.args[0].data.message).to.match(/Unauthorized/);
    });

    it('records a failure against the job rather than the response', async () => {
      // The response left before the work did, so a failure has nowhere to be
      // reported except the job the caller is polling.
      executorStub.run.rejects(new Error('File operation failed with exit code 2'));

      req.inputs.body.source = 'a';
      req.inputs.body.destination = 'b';
      await fileSystemManager.copyAppsObject(req, res);
      await settle();

      expect(res.statusCode).to.equal(202);
      const view = jobRegistry.get(acceptedBody().jobId, OWNER);
      expect(view.status).to.equal('Failed');
      expect(view.error.detail).to.match(/exit code 2/);
    });

    it('answers 503 with a Retry-After when the node is already busy', async () => {
      // A caller refused before any work starts learns it now, rather than
      // registering an operation and polling to discover it never began.
      const busy = new Error('Another file operation is already running for fluxcomp_myapp');
      busy.kind = 'busy';
      busy.retryAfterMs = 5000;
      executorStub.assertCapacity.throws(busy);

      req.inputs.body.source = 'a';
      req.inputs.body.destination = 'b';
      await fileSystemManager.copyAppsObject(req, res);
      await settle();

      expect(res.statusCode).to.equal(503);
      expect(res.setHeader.calledWith('Retry-After', '5')).to.equal(true);
      // No job was registered: the refusal was decided before one existed, so
      // there is nothing left Running for a client to poll or for the registry
      // to hold forever.
      expect(res.json.firstCall.args[0].data.jobId).to.equal(undefined);
    });

    it('answers 202 with a job to poll', async () => {
      req.inputs.body.source = 'a';
      req.inputs.body.destination = 'b';
      await fileSystemManager.copyAppsObject(req, res);

      expect(res.statusCode).to.equal(202);
      expect(acceptedBody().jobId).to.match(/^op_/);
      // ABSOLUTE, against this node's own DNS name. An operation is node-local,
      // so a poll that lands anywhere else answers 404, and the address the
      // client used may have been the load balancer. This asserted the RELATIVE
      // form, which is the fallback for a node that cannot resolve its own
      // address - true here only because getLocalSocketAddress was unstubbed and
      // its RPC to the benchmark daemon was refused. It pinned the failure path.
      expect(acceptedBody().statusUrl)
        .to.equal(`https://127-0-0-1-16127.node.api.runonflux.io/apps/operations/${acceptedBody().jobId}`);
      expect(acceptedBody().status).to.equal('Running');
      expect(res.setHeader.calledWith('Location', acceptedBody().statusUrl)).to.equal(true);
      expect(res.setHeader.calledWith('Retry-After', '2')).to.equal(true);
    });

    // The fallback the previous expectation was accidentally testing, asserted
    // on purpose: a caller that already reached this node can still follow a
    // relative path, which beats a URL built from an address we could not
    // confirm.
    it('falls back to a relative status path when this node cannot resolve its own address', async () => {
      fluxNetworkHelper.getLocalSocketAddress.rejects(new Error('benchmark unreachable'));
      req.inputs.body.source = 'a';
      req.inputs.body.destination = 'b';
      await fileSystemManager.copyAppsObject(req, res);

      expect(acceptedBody().statusUrl).to.equal(`/apps/operations/${acceptedBody().jobId}`);
    });

    it('marks the job Succeeded once the work finishes', async () => {
      req.inputs.body.source = 'a';
      req.inputs.body.destination = 'b';
      await fileSystemManager.copyAppsObject(req, res);
      await settle();

      expect(jobRegistry.get(acceptedBody().jobId, OWNER).status).to.equal('Succeeded');
    });

    it('answers 202 for a move too, so paste is one shape whichever it was', async () => {
      req.inputs.body.source = 'a';
      req.inputs.body.destination = 'b';
      await fileSystemManager.moveAppsObject(req, res);

      expect(res.statusCode).to.equal(202);
      expect(acceptedBody().jobId).to.match(/^op_/);
    });
  });

  describe('a copy that follows another node', () => {
    // [handler, set-up, paths written (followed to where they point), entries taken away]
    const cases = [
      ['createAppsFolder', () => { req.inputs.folder = 'backup/local'; }, ['backup/local'], []],
      ['renameAppsObject', () => { req.inputs.oldpath = 'backup/a.tar.gz'; req.inputs.newname = 'b.tar.gz'; }, ['backup/b.tar.gz'], ['backup/a.tar.gz']],
      ['removeAppsObject', () => { req.inputs.object = 'backup/local/a.tar.gz'; }, [], ['backup/local/a.tar.gz']],
      ['moveAppsObject', () => { req.inputs.body = { source: 'backup/a', destination: 'backup/b' }; }, ['backup/b'], ['backup/a']],
      ['copyAppsObject', () => { req.inputs.body = { source: 'appdata/world', destination: 'backup/world' }; }, ['backup/world'], []],
      ['compressAppsObject', () => { req.inputs.body = { source: ['appdata/world', 'appdata/config'], destination: 'backup/local/a.tar.gz' }; }, ['backup/local/a.tar.gz'], []],
      ['extractAppsObject', () => { req.inputs.body = { source: 'backup/a.tar.gz', destination: 'backup/out' }; }, ['backup/out'], []],
    ];
    const asked = (stub) => stub.getCalls().flatMap((call) => call.args.map((p) => p.relative));

    cases.forEach(([handler, setUp, written, removed]) => {
      it(`${handler} asks about exactly the paths it writes and takes away`, async () => {
        setUp();
        await fileSystemManager[handler](req, res);
        await settle();

        expect(asked(sessionStub.refuseReadOnlyWrite)).to.deep.equal(written);
        expect(asked(sessionStub.refuseReadOnlyRemoval)).to.deep.equal(removed);
      });

      it(`${handler} starts nothing when the session refuses`, async () => {
        const readOnly = Object.assign(new Error('This node holds a read-only copy of this app\'s data, which follows the node running the app. Make changes on that node.'), { name: 'ReadOnlyCopy', code: 409 });
        sessionStub.refuseReadOnlyWrite.rejects(readOnly);
        sessionStub.refuseReadOnlyRemoval.rejects(readOnly);
        setUp();
        await fileSystemManager[handler](req, res);
        await settle();

        expect(executorStub.run.called).to.equal(false);
        expect(res.json.firstCall.args[0].data.code).to.equal(409);
      });
    });
  });

  // The eight operations above are gated by openVolume's default privilege, which
  // volumeSession.test.js pins in one place. These two ask for themselves, so they
  // are pinned here: taking a customer's files off the node is not their host's to
  // do, and appownerorfluxteam refuses exactly the node
  // operator.
  describe('the node operator is refused a download', () => {
    ['downloadAppsFolder', 'downloadAppsFile'].forEach((handler) => {
      it(`${handler} asks for the privilege that refuses the node operator`, async () => {
        const verifyPrivilege = sinon.stub().resolves(false);
        const subject = proxyquire('../../ZelBack/src/services/appSystem/fileSystemManager', {
          '../messageHelper': messageHelperStub,
          '../verificationHelper': { verifyPrivilege },
          '../serviceHelper': serviceHelperStub,
          // The download handlers resolve their volume by identity now; the rule
          // itself is covered in volumeTarget.test.js.
          './volumeTarget': { resolveVolumeTarget: sinon.stub().resolves({ mount: '/mnt/appvolumes/fluxweb_myapp' }) },
          '../../lib/log': { error: sinon.stub(), info: sinon.stub(), warn: sinon.stub() },
          '../utils/pathSecurity': { sanitizePath: sinon.stub(), verifyRealPath: sinon.stub() },
          './volumeSession': volumeSessionStub,
          './volumeExecutor': executorStub,
          '../utils/jobRegistry': jobRegistry,
          archiver: sinon.stub(),
          stream: { PassThrough: sinon.stub() },
        });

        await subject[handler](req, res);

        sinon.assert.calledOnceWithExactly(verifyPrivilege, Privilege.APP_OWNER_OR_FLUX_TEAM, authOf(req), { appName: 'myapp' });
      });
    });
  });

  describe('a download whose existing parent leads out of the volume is refused', () => {
    const parent = `${MOUNT}/parent`;
    const missing = `${parent}/missing`;

    const subjectWithRealChecks = () => proxyquire('../../ZelBack/src/services/appSystem/fileSystemManager', {
      '../messageHelper': messageHelperStub,
      '../verificationHelper': { verifyPrivilege: sinon.stub().resolves(true) },
      '../serviceHelper': serviceHelperStub,
      './volumeTarget': { resolveVolumeTarget: sinon.stub().resolves({ mount: MOUNT }) },
      '../../lib/log': { error: sinon.stub(), info: sinon.stub(), warn: sinon.stub() },
      '../utils/pathSecurity': pathSecurity,
      './volumeSession': volumeSessionStub,
      './volumeExecutor': executorStub,
      '../utils/jobRegistry': jobRegistry,
      archiver: sinon.stub(),
      stream: { PassThrough: sinon.stub() },
    });

    const linkOutOfVolume = () => {
      const enoent = Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      sinon.stub(realFs.promises, 'lstat').callsFake(async (target) => {
        if (target === missing) throw enoent;
        return { isSymbolicLink: () => target === parent };
      });
      sinon.stub(realFs.promises, 'realpath').callsFake(async (target) => (target === parent ? '/test/apps/folder/fluxcomp_other' : target));
    };

    ['downloadAppsFolder', 'downloadAppsFile'].forEach((handler) => {
      it(`${handler} refuses it`, async () => {
        linkOutOfVolume();
        const subject = subjectWithRealChecks();
        const target = {
          inputs: {
            appname: 'myapp', component: 'comp', folder: 'parent/missing', file: 'parent/missing',
          },
        };

        await subject[handler](target, res);

        // These two answer by writing the body rather than through res.json,
        // so the refusal is observed where it is built.
        expect(messageHelperStub.createErrorMessage.firstCall.args[0])
          .to.match(/outside allowed directory|does not resolve on the host/);
      });
    });
  });

  describe('downloadAppsFolder streams safely', () => {

    let tmpBase;
    afterEach(() => {
      if (tmpBase) fs.rmSync(tmpBase, { recursive: true, force: true });
      tmpBase = undefined;
    });

    // A response that validates a header value the way Node does, so a name the
    // grammar forbids is caught here rather than silently accepted, and records
    // the attachment() call the fix routes the name through.
    const validatingRes = () => {
      const res = new stream.PassThrough();
      res.headersSent = false;
      res.statusCode = 200;
      res.setHeader = (name, value) => { http.validateHeaderValue(name, String(value)); return res; };
      res.writeHead = (code, hdrs) => {
        res.statusCode = code;
        if (hdrs) Object.entries(hdrs).forEach(([k, v]) => http.validateHeaderValue(k, String(v)));
        res.headersSent = true;
        return res;
      };
      res.attachment = sinon.stub();
      res.status = (code) => { res.statusCode = code; return res; };
      res.json = sinon.stub();
      res.destroyedByHandler = false;
      const realDestroy = res.destroy.bind(res);
      res.destroy = (err) => { res.destroyedByHandler = true; return realDestroy(err); };
      return res;
    };

    const subjectWith = (overrides) => proxyquire('../../ZelBack/src/services/appSystem/fileSystemManager', {
      '../messageHelper': messageHelperStub,
      '../verificationHelper': { verifyPrivilege: sinon.stub().resolves(true) },
      '../serviceHelper': serviceHelperStub,
      './volumeTarget': { resolveVolumeTarget: sinon.stub().resolves({ mount: MOUNT }) },
      '../../lib/log': { error: sinon.stub(), info: sinon.stub(), warn: sinon.stub() },
      '../utils/pathSecurity': { sanitizePath: (f, base) => `${base}/${f}`, verifyRealPathOfExistingPath: sinon.stub().callsFake(async (target) => target) },
      './volumeSession': volumeSessionStub,
      './volumeExecutor': executorStub,
      '../utils/jobRegistry': jobRegistry,
      ...overrides,
    });

    it('names a non-ascii folder through attachment, so no raw header is built and nothing throws', async () => {
      // A real directory with a non-ascii name and the real archiver, so the
      // whole stream runs: the header the buggy path builds from this name is
      // exactly the one Node refuses.
      tmpBase = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'flux-dl-'));
      const realDir = nodePath.join(tmpBase, '文書');
      fs.mkdirSync(realDir);
      fs.writeFileSync(nodePath.join(realDir, 'a.txt'), 'hello');

      const subject = subjectWith({
        archiver,
        stream,
        '../utils/pathSecurity': { sanitizePath: () => realDir, verifyRealPathOfExistingPath: sinon.stub().callsFake(async (target) => target) },
      });
      const res = validatingRes();
      const finished = new Promise((resolve) => { res.on('finish', resolve); res.on('close', resolve); });
      const target = { inputs: { appname: 'myapp', component: 'comp', folder: '文書' } };

      await subject.downloadAppsFolder(target, res);
      await finished;

      expect(res.destroyedByHandler).to.equal(false);
      sinon.assert.calledOnceWithExactly(res.attachment, '文書.zip');
    });

    it('handles an archiver error instead of letting it reach the process', async () => {
      const zip = new EventEmitter();
      zip.pipe = sinon.stub();
      zip.directory = sinon.stub();
      zip.destroy = sinon.stub();
      // The error a folder-that-is-a-file produces arrives after the handler has
      // returned, so it is raised on a later tick, off the try/catch.
      zip.finalize = sinon.stub().callsFake(() => {
        setImmediate(() => zip.emit('error', Object.assign(new Error('ENOTDIR'), { code: 'ENOTDIR' })));
      });
      const logStub = { error: sinon.stub(), info: sinon.stub(), warn: sinon.stub() };
      const subject = subjectWith({ archiver: () => zip, stream, '../../lib/log': logStub });
      const res = {
        attachment: sinon.stub(), destroy: sinon.stub(), on: sinon.stub(), json: sinon.stub(), write: sinon.stub(), end: sinon.stub(),
      };
      const target = { inputs: { appname: 'myapp', component: 'comp', folder: 'notadir' } };

      await subject.downloadAppsFolder(target, res);
      // The listener is what keeps the emit below from reaching the process.
      expect(zip.listenerCount('error')).to.equal(1);
      await new Promise((resolve) => setImmediate(resolve));

      sinon.assert.calledOnce(res.destroy);
      sinon.assert.calledWith(logStub.error, sinon.match.instanceOf(Error));
    });

    // A fake archiver that records what directory() was asked to add, so the
    // reserved-name filter can be inspected without unzipping.
    const capturingZip = () => {
      const z = new EventEmitter();
      z.calls = [];
      z.pipe = sinon.stub();
      z.destroy = sinon.stub();
      z.finalize = sinon.stub();
      z.directory = sinon.stub().callsFake((dir, dest, data) => { z.calls.push({ dir, dest, data }); });
      return z;
    };

    // The volume root holds entries that are not the owner's data and that the
    // browse endpoint hides; a root download excludes them too.
    it('excludes reserved root entries from a root download', async () => {
      const zip = capturingZip();
      const subject = subjectWith({
        archiver: () => zip,
        stream,
        '../utils/pathSecurity': { sanitizePath: () => MOUNT, verifyRealPathOfExistingPath: sinon.stub().callsFake(async (target) => target) },
      });

      await subject.downloadAppsFolder({ inputs: { appname: 'myapp', component: 'comp', folder: '.' } }, validatingRes());

      const filter = zip.calls[0].data;
      expect(filter, 'a root download passed no filter').to.be.a('function');
      expect(filter({ name: '.stfolder' })).to.equal(false);
      expect(filter({ name: '.stfolder/config.xml' })).to.equal(false);
      expect(filter({ name: 'keep.txt' })).to.deep.equal({ name: 'keep.txt' });
    });

    // Reserved at the root only: a file with one of these names inside a
    // subfolder is the owner's, so a subfolder download filters nothing.
    it('does not filter a subfolder download', async () => {
      const zip = capturingZip();
      const subject = subjectWith({
        archiver: () => zip,
        stream,
        '../utils/pathSecurity': { sanitizePath: () => `${MOUNT}/photos`, verifyRealPathOfExistingPath: sinon.stub().callsFake(async (target) => target) },
      });

      await subject.downloadAppsFolder({ inputs: { appname: 'myapp', component: 'comp', folder: 'photos' } }, validatingRes());

      expect(zip.calls[0].data, 'a subfolder download must not filter').to.equal(undefined);
    });
  });
});
