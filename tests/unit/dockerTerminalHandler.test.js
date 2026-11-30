'use strict';

const chai = require('chai');
const sinon = require('sinon');

const { Privilege } = require('../../ZelBack/src/services/utils/privileges');
const proxyquire = require('proxyquire').noCallThru();
const { loadSpecLibrary } = require('./fixtures/fluxSpec');

const { expect } = chai;

describe('dockerTerminalHandler tests', () => {
  let flux;
  let trackTerminalSession;
  let verifyPrivilege;
  let getDockerContainer;
  let getManagedContainer;
  let dockerTerminalHandler;
  // The sessions open on the app: what the handler recorded, the way each is
  // closed when its caller stops passing the owner check, and how it is forgotten.
  let track;
  let untrack;
  let revoke;
  let revokes;

  // A caller names a container by its docker name, which is its identifier; the
  // labels stamped on it when it was created say which app it belongs to.
  const IDENTITY = 'b7kq2mzr4xw6hvtn3ycd5jfa8slpegu9';

  before(async function loadLibrary() {
    this.timeout(30_000);
    flux = await loadSpecLibrary();
  });

  // What dockerService answers for a container the node made under a name: the
  // handle, and the identifier and identity read off the labels the library
  // stamps.
  const managed = (container, identifier) => {
    const labels = flux.identityLabels({
      appName: 'myapp', name: 'comp', identifier, identity: IDENTITY,
    });
    return { container, identifier: labels[flux.LABEL_KEYS.IDENTIFIER], identity: labels[flux.LABEL_KEYS.IDENTITY] };
  };

  // How often a caller was checked for a signed session, the check every setup
  // begins with.
  const sessionChecks = () => verifyPrivilege.getCalls().filter((call) => call.args[0] === Privilege.USER).length;

  // Minimal stand-in for a socket.io socket. `fire` returns the listener's own
  // promise so a test can hold the handler mid-flight and interleave a
  // disconnect, which is the race being covered here.
  const makeSocket = () => {
    const listeners = {};
    return {
      handshake: { headers: {}, address: '10.0.0.7' },
      request: { socket: { remoteAddress: '10.0.0.7' } },
      connected: true,
      emit: sinon.stub(),
      on(event, fn) {
        listeners[event] = listeners[event] || [];
        listeners[event].push(fn);
      },
      fire(event, ...args) {
        return Promise.all((listeners[event] || []).map((fn) => fn(...args)));
      },
      listenerCount(event) {
        return (listeners[event] || []).length;
      },
    };
  };

  const sessionsOfType = (type) => trackTerminalSession.getCalls().filter((call) => call.args[2] === type);

  beforeEach(() => {
    trackTerminalSession = sinon.stub();
    verifyPrivilege = sinon.stub().resolves(true);
    getDockerContainer = sinon.stub().resolves({ exec: sinon.stub() });
    // The container docker holds under the name asked for, as the node made it.
    getManagedContainer = sinon.stub().callsFake(async (name) => {
      const container = await getDockerContainer(name);
      return container ? managed(container, name) : null;
    });
    untrack = sinon.stub();
    revoke = null;
    revokes = [];
    track = sinon.stub().callsFake((identity, zelidauth, close) => {
      revoke = close;
      revokes.push(close);
      return untrack;
    });
    dockerTerminalHandler = proxyquire('../../ZelBack/src/lib/socketIoHandlers/dockerTerminalHandler', {
      '../../services/analyticsService': { trackTerminalSession },
      '../../services/verificationHelper': { verifyPrivilege },
      '../../services/dockerService': { getManagedContainer },
      './ownerSessions': { track },
    });
  });

  afterEach(() => {
    sinon.restore();
  });

  it('does not record a session that never opened when the client leaves mid-setup', async () => {
    const socket = makeSocket();
    let releaseAuth;
    verifyPrivilege.returns(new Promise((resolve) => { releaseAuth = resolve; }));

    dockerTerminalHandler(socket);
    const exec = socket.fire('exec', 'zelidauth', `comp_${IDENTITY}`, 'sh', '', 'root');

    // The client closes the tab while authorisation is still in flight. socket.io
    // emits 'disconnect' exactly once, so by the time the awaits below finish
    // there is nothing left that could ever close a session opened after this.
    socket.connected = false;
    await socket.fire('disconnect');

    releaseAuth(true);
    await exec;

    // An 'open' here would be permanent: no matching 'close' can follow it, and
    // the analytics side reads that as a terminal session still in progress.
    expect(sessionsOfType('open')).to.have.lengthOf(0);
    expect(sessionsOfType('close')).to.have.lengthOf(0);
  });

  it('pairs open with close for a session that did open', async () => {
    const stream = { on: sinon.stub(), destroy: sinon.stub(), write: sinon.stub() };
    const execInstance = { start: (options, cb) => cb(null, stream), resize: sinon.stub() };
    getDockerContainer.resolves({ exec: (cmd, cb) => cb(null, execInstance) });

    const socket = makeSocket();
    dockerTerminalHandler(socket);
    await socket.fire('exec', 'zelidauth', `comp_${IDENTITY}`, 'sh', '', 'root');

    // The container's identifier is the analytics target, replica segment and
    // all: two co-located siblings' sessions are two targets.
    expect(sessionsOfType('open')).to.have.lengthOf(1);
    expect(sessionsOfType('open')[0].args[1]).to.equal(`comp_${IDENTITY}`);
    expect(sessionsOfType('close')).to.have.lengthOf(0);

    socket.connected = false;
    await socket.fire('disconnect');

    expect(sessionsOfType('close')).to.have.lengthOf(1);
    expect(sessionsOfType('close')[0].args[1]).to.equal(`comp_${IDENTITY}`);
    expect(stream.destroy.calledOnce).to.be.true;
  });

  // The terminal is the one app-scoped entry point that does not go through
  // verifyPrivilege, so it carries no privilege string and a sweep for one does
  // not reach it. This is the only assertion that says a shell inside a
  // customer's container is not the node operator's, and it names the check by
  // function rather than by argument for the same reason.
  it('authorises a session with the check that refuses the node operator', async () => {
    const socket = makeSocket();
    dockerTerminalHandler(socket);
    await socket.fire('exec', 'zelidauth', `comp_${IDENTITY}`, 'sh', '', 'root');

    // Through verifyPrivilege, carrying the privilege it needs, so a search for
    // who may open a shell in a customer's container finds this one too. The
    // app is given by the identity stamped on the container, not by a name.
    sinon.assert.calledWithExactly(
      verifyPrivilege.secondCall,
      Privilege.APP_OWNER_OR_FLUX_TEAM,
      'zelidauth',
      { identity: IDENTITY },
    );
    expect(verifyPrivilege.callCount).to.equal(2);
  });

  it('asks for a signed session before docker is asked anything, and asks docker nothing for a caller without one', async () => {
    verifyPrivilege.withArgs(Privilege.USER).resolves(false);
    const socket = makeSocket();
    dockerTerminalHandler(socket);
    await socket.fire('exec', 'zelidauth', `comp_${IDENTITY}`, 'sh', '', 'root');

    sinon.assert.calledOnceWithExactly(verifyPrivilege, Privilege.USER, 'zelidauth');
    sinon.assert.notCalled(getManagedContainer);
    expect(socket.emit.calledWith('error', 'Not authorized.')).to.equal(true);
    expect(sessionsOfType('open')).to.have.lengthOf(0);
  });

  it('finds the container by the name the caller gave, as docker holds it', async () => {
    const socket = makeSocket();
    dockerTerminalHandler(socket);
    await socket.fire('exec', 'zelidauth', `comp_${IDENTITY}`, 'sh', '', 'root');

    sinon.assert.calledOnceWithExactly(getManagedContainer, `comp_${IDENTITY}`);
  });

  it('refuses a signed-in caller who does not own the app the container belongs to, and opens nothing', async () => {
    verifyPrivilege.withArgs(Privilege.APP_OWNER_OR_FLUX_TEAM).resolves(false);
    const exec = sinon.stub();
    getDockerContainer.resolves({ exec });
    const socket = makeSocket();
    dockerTerminalHandler(socket);
    await socket.fire('exec', 'zelidauth', `comp_${IDENTITY}`, 'sh', '', 'root');

    expect(socket.emit.calledWith('error', 'Not authorized.')).to.equal(true);
    sinon.assert.notCalled(exec);
    expect(sessionsOfType('open')).to.have.lengthOf(0);
  });

  it('records the session against the identifier the container is labelled with, not the name it was asked for by', async () => {
    const stream = { on: sinon.stub(), destroy: sinon.stub(), write: sinon.stub() };
    const execInstance = { start: (options, cb) => cb(null, stream), resize: sinon.stub() };
    getManagedContainer.resolves(managed({ exec: (cmd, cb) => cb(null, execInstance) }, `comp_${IDENTITY}_replica2`));
    const socket = makeSocket();
    dockerTerminalHandler(socket);
    await socket.fire('exec', 'zelidauth', 'whatever-the-caller-typed', 'sh', '', 'root');

    expect(sessionsOfType('open')[0].args[1]).to.equal(`comp_${IDENTITY}_replica2`);
  });

  // A sale restarts nothing, so a terminal its seller holds open is still there
  // when the app is the buyer's. The owner check a session passed is put to it
  // again when the app's owner changes.
  describe('a terminal open when the app\'s owner changes', () => {
    const workingShell = () => {
      const stream = { on: sinon.stub(), destroy: sinon.stub(), write: sinon.stub() };
      const execInstance = { start: sinon.stub().callsFake((options, cb) => cb(null, stream)), resize: sinon.stub() };
      getDockerContainer.resolves({ exec: (cmd, cb) => cb(null, execInstance) });
      return { stream, execInstance };
    };

    it('is held among the sessions open on the app, by the identity on the container and its caller, once the caller passed the owner check', async () => {
      workingShell();
      const socket = makeSocket();
      dockerTerminalHandler(socket);
      await socket.fire('exec', 'zelidauth', `comp_${IDENTITY}`, 'sh', '', 'root');

      sinon.assert.calledOnceWithExactly(track, IDENTITY, 'zelidauth', sinon.match.func);
      expect(verifyPrivilege.secondCall.calledBefore(track.firstCall), 'held only once the owner check has answered').to.equal(true);
    });

    it('is not held for a caller the owner check refused', async () => {
      verifyPrivilege.withArgs(Privilege.APP_OWNER_OR_FLUX_TEAM).resolves(false);
      const socket = makeSocket();
      dockerTerminalHandler(socket);
      await socket.fire('exec', 'zelidauth', `comp_${IDENTITY}`, 'sh', '', 'root');

      sinon.assert.notCalled(track);
    });

    it('is closed, its client told, and the connection free to ask again, when its caller no longer passes', async () => {
      const { stream } = workingShell();
      const socket = makeSocket();
      dockerTerminalHandler(socket);
      await socket.fire('exec', 'zelidauth', `comp_${IDENTITY}`, 'sh', '', 'root');
      socket.emit.resetHistory();

      revoke();

      sinon.assert.calledOnce(stream.destroy);
      sinon.assert.calledOnceWithExactly(socket.emit, 'error', 'Not authorized.');
      expect(sessionsOfType('close')).to.have.lengthOf(1);
      sinon.assert.calledOnce(untrack);
      // A keystroke after the close reaches no shell.
      await socket.fire('cmd', 'x');
      sinon.assert.notCalled(stream.write);
      // The connection holds no terminal, so a new ask is answered on its merits.
      socket.emit.resetHistory();
      await socket.fire('exec', 'zelidauth', `comp_${IDENTITY}`, 'sh', '', 'root');
      expect(socket.emit.calledWith('error', 'This connection already has a terminal.')).to.equal(false);
    });

    it('is forgotten when its client leaves, and closing it afterwards does nothing', async () => {
      const { stream } = workingShell();
      const socket = makeSocket();
      dockerTerminalHandler(socket);
      await socket.fire('exec', 'zelidauth', `comp_${IDENTITY}`, 'sh', '', 'root');

      socket.connected = false;
      await socket.fire('disconnect');
      sinon.assert.calledOnce(untrack);

      socket.emit.resetHistory();
      revoke();
      sinon.assert.calledOnce(stream.destroy);
    });

    it('closes nothing for a setup that already ended, whose connection has since opened another terminal', async () => {
      // The first setup fails once it is held; the second, on the same
      // connection, opens. A close still on its way to the first finds it over.
      getDockerContainer.resolves({ exec: (cmd, cb) => cb(new Error('container is not running'), null) });
      const socket = makeSocket();
      dockerTerminalHandler(socket);
      await socket.fire('exec', 'zelidauth', `comp_${IDENTITY}`, 'sh', '', 'root');
      const { stream } = workingShell();
      await socket.fire('exec', 'zelidauth', `comp_${IDENTITY}`, 'sh', '', 'root');
      expect(revokes).to.have.lengthOf(2);
      socket.emit.resetHistory();

      revokes[0]();

      sinon.assert.notCalled(stream.destroy);
      sinon.assert.notCalled(socket.emit);
      await socket.fire('cmd', 'x');
      sinon.assert.calledOnceWithExactly(stream.write, 'x');
    });

    it('starts no exec for a setup withdrawn while docker was creating it', async () => {
      const execInstance = { start: sinon.stub(), resize: sinon.stub() };
      let created;
      getDockerContainer.resolves({ exec: (cmd, cb) => { created = cb; } });
      const socket = makeSocket();
      dockerTerminalHandler(socket);
      await socket.fire('exec', 'zelidauth', `comp_${IDENTITY}`, 'sh', '', 'root');

      revoke();
      created(null, execInstance);

      sinon.assert.notCalled(execInstance.start);
    });

    it('attaches no stream for a setup withdrawn while docker was starting the exec, and destroys the one it is handed', async () => {
      const stream = { on: sinon.stub(), destroy: sinon.stub(), write: sinon.stub() };
      let started;
      const execInstance = { start: (options, cb) => { started = cb; }, resize: sinon.stub() };
      getDockerContainer.resolves({ exec: (cmd, cb) => cb(null, execInstance) });
      const socket = makeSocket();
      dockerTerminalHandler(socket);
      await socket.fire('exec', 'zelidauth', `comp_${IDENTITY}`, 'sh', '', 'root');

      revoke();
      started(null, stream);

      sinon.assert.calledOnce(stream.destroy);
      sinon.assert.notCalled(stream.on);
      await socket.fire('cmd', 'x');
      sinon.assert.notCalled(stream.write);
    });
  });

  // Every argument arrives as whatever the client serialised: this is a socket
  // event, and nothing upstream turns it into a string the way node's http
  // parser does for a header. The namespace takes no middleware, so an
  // unauthenticated caller chooses all five.
  //
  // nameOrId is split to name the app BEFORE the try begins, so a caller that
  // omitted it threw where nothing catches - and a rejection in an async
  // socket.io listener is one nobody handles: node raises it to apiServer's
  // uncaughtException handler, which exits the process. Emitting exec with no
  // arguments was an unauthenticated restart of the node.
  // The session belongs to the connection, not to the message that opened it.
  // Everything below used to live inside the 'exec' listener, so a second 'exec'
  // brought a second shell and a second set of listeners on the one socket - and
  // a keystroke was then written into both shells.
  describe('the session the connection owns', () => {
    const workingShell = () => {
      const stream = { on: sinon.stub(), destroy: sinon.stub(), write: sinon.stub() };
      const execInstance = { start: (options, cb) => cb(null, stream), resize: sinon.stub() };
      getDockerContainer.resolves({ exec: (cmd, cb) => cb(null, execInstance) });
      return { stream, execInstance };
    };

    it('registers its listeners for the connection, before any message', async () => {
      const socket = makeSocket();

      await dockerTerminalHandler(socket);

      ['exec', 'cmd', 'resize', 'disconnect'].forEach((event) => {
        expect(socket.listenerCount(event), `${event} is not registered at connection`).to.equal(1);
      });
    });

    it('leaves those listeners alone however many times exec is sent', async () => {
      workingShell();
      const socket = makeSocket();
      dockerTerminalHandler(socket);

      await socket.fire('exec', 'zelidauth', `comp_${IDENTITY}`, 'sh', '', 'root');
      await socket.fire('exec', 'zelidauth', `comp_${IDENTITY}`, 'sh', '', 'root');

      ['cmd', 'resize', 'disconnect'].forEach((event) => {
        expect(socket.listenerCount(event), `${event} accumulated on the socket`).to.equal(1);
      });
    });

    it('refuses a second terminal rather than opening one beside the first', async () => {
      workingShell();
      const socket = makeSocket();
      dockerTerminalHandler(socket);
      await socket.fire('exec', 'zelidauth', `comp_${IDENTITY}`, 'sh', '', 'root');
      socket.emit.resetHistory();

      await socket.fire('exec', 'zelidauth', `comp_${IDENTITY}`, 'sh', '', 'root');

      sinon.assert.calledOnceWithExactly(socket.emit, 'error', 'This connection already has a terminal.');
      expect(sessionChecks(), 'the refused message still reached docker').to.equal(1);
      expect(sessionsOfType('open')).to.have.lengthOf(1);
    });

    // The claim says a terminal exists or is being set up, not that one was ever
    // attempted. A setup that failed left neither, and telling the next attempt
    // it already has a terminal would simply be untrue.
    it('lets the caller try again when the setup failed', async () => {
      getDockerContainer.resolves(null);
      const socket = makeSocket();
      dockerTerminalHandler(socket);
      await socket.fire('exec', 'zelidauth', `comp_${IDENTITY}`, 'sh', '', 'root');
      sinon.assert.calledOnceWithExactly(socket.emit, 'error', 'Container not found.');

      workingShell();
      socket.emit.resetHistory();
      await socket.fire('exec', 'zelidauth', `comp_${IDENTITY}`, 'sh', '', 'root');

      sinon.assert.notCalled(socket.emit);
      expect(sessionChecks(), 'the retry was refused a terminal it did not have').to.equal(2);
      expect(sessionsOfType('open')).to.have.lengthOf(1);
    });

    // The open is recorded before the exec is created, so a setup that fails
    // after it has to pair it. It used to hang unpaired until the socket closed.
    it('pairs the session it recorded when the shell then fails to start', async () => {
      getDockerContainer.resolves({ exec: (cmd, cb) => cb(new Error('container is not running'), null) });
      const socket = makeSocket();
      dockerTerminalHandler(socket);

      await socket.fire('exec', 'zelidauth', `comp_${IDENTITY}`, 'sh', '', 'root');

      sinon.assert.calledOnceWithExactly(socket.emit, 'error', 'Error opening a terminal. Is the container running?');
      expect(sessionsOfType('open')).to.have.lengthOf(1);
      expect(sessionsOfType('close'), 'the open it recorded was left hanging').to.have.lengthOf(1);
    });

    it('ignores a keystroke and a resize sent before the shell exists', async () => {
      const socket = makeSocket();
      dockerTerminalHandler(socket);

      await socket.fire('cmd', 'ls\n');
      await socket.fire('resize', { rows: 10, cols: 20 });

      sinon.assert.notCalled(socket.emit);
    });

    // The control for the two above: a handler that routed nothing anywhere
    // would pass both of them.
    it('routes a keystroke and a resize to the shell once it exists', async () => {
      const { stream, execInstance } = workingShell();
      const socket = makeSocket();
      dockerTerminalHandler(socket);
      await socket.fire('exec', 'zelidauth', `comp_${IDENTITY}`, 'sh', '', 'root');

      await socket.fire('cmd', 'ls\n');
      await socket.fire('resize', { rows: 10, cols: 20 });

      sinon.assert.calledOnceWithExactly(stream.write, 'ls\n');
      sinon.assert.calledOnce(execInstance.resize);
      expect(execInstance.resize.firstCall.args[0]).to.deep.equal({ h: 10, w: 20 });
    });
  });

  // Both halves of the setup race, which is what the listeners being registered
  // at connection buys. socket.io emits 'disconnect' exactly once, so a client
  // that leaves mid-setup has already had it delivered: nothing registered
  // afterwards can ever run, and whatever the setup goes on to create is left
  // with nobody to destroy it.
  describe('a client that leaves while the shell is being set up', () => {
    it('records no session when it leaves before the shell was opened', async () => {
      const socket = makeSocket();
      let releaseAuth;
      verifyPrivilege.returns(new Promise((resolve) => { releaseAuth = resolve; }));

      dockerTerminalHandler(socket);
      const exec = socket.fire('exec', 'zelidauth', `comp_${IDENTITY}`, 'sh', '', 'root');
      socket.connected = false;
      await socket.fire('disconnect');
      releaseAuth(true);
      await exec;

      expect(sessionsOfType('open')).to.have.lengthOf(0);
      expect(sessionsOfType('close')).to.have.lengthOf(0);
    });

    it('destroys the stream and pairs the session when it leaves after the shell was opened', async () => {
      const stream = { on: sinon.stub(), destroy: sinon.stub(), write: sinon.stub() };
      let releaseStart;
      const execInstance = {
        start: (options, cb) => { releaseStart = () => cb(null, stream); },
        resize: sinon.stub(),
      };
      getDockerContainer.resolves({ exec: (cmd, cb) => cb(null, execInstance) });

      const socket = makeSocket();
      dockerTerminalHandler(socket);
      // Runs as far as exec.start and stops there, which is where the stream
      // this test is about does not exist yet.
      await socket.fire('exec', 'zelidauth', `comp_${IDENTITY}`, 'sh', '', 'root');

      socket.connected = false;
      await socket.fire('disconnect');
      releaseStart();

      expect(stream.destroy.calledOnce, 'a stream nobody is attached to was left open').to.equal(true);
      expect(sessionsOfType('open')).to.have.lengthOf(1);
      expect(sessionsOfType('close'), 'the open it recorded was never paired').to.have.lengthOf(1);
    });
  });

  describe('arguments the client chose', () => {
    const malformed = [
      { what: 'no container at all', args: ['zelidauth'], answer: 'No container specified.' },
      { what: 'a container that is a number', args: ['zelidauth', 12_345], answer: 'No container specified.' },
      { what: 'a container that is an object', args: ['zelidauth', { name: 'x' }], answer: 'No container specified.' },
      { what: 'an auth that is an object', args: [{ zelidauth: 'x' }, `comp_${IDENTITY}`], answer: 'Not authorized.' },
    ];

    malformed.forEach(({ what, args, answer }) => {
      it(`answers ${what} instead of taking the node down`, async () => {
        const socket = makeSocket();
        dockerTerminalHandler(socket);

        await socket.fire('exec', ...args);

        sinon.assert.calledOnceWithExactly(socket.emit, 'error', answer);
        expect(verifyPrivilege.called, 'a malformed call reached the privilege check').to.equal(false);
      });
    });

    // The control: the same path with every argument the shape it should be
    // still opens a session, so the refusals above are not a handler that has
    // stopped working.
    it('opens a session when they are the shape they should be', async () => {
      const socket = makeSocket();
      dockerTerminalHandler(socket);

      await socket.fire('exec', 'zelidauth', `comp_${IDENTITY}`, 'sh', '', 'root');

      expect(sessionChecks()).to.equal(1);
    });
  });
});
