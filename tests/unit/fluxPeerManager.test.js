'use strict';

const chai = require('chai');
const sinon = require('sinon');
const config = require('config');
const EventEmitter = require('events');
const WebSocket = require('ws');

const { expect } = chai;

const {
  FluxPeerSocket, CLOSE_CODES, PEER_SOURCE, DIRECTION,
} = require('../../ZelBack/src/services/utils/FluxPeerSocket');
const { FluxPeerManager, peerManager } = require('../../ZelBack/src/services/utils/FluxPeerManager');
const peerCodec = require('../../ZelBack/src/services/utils/peerCodec');
const fluxEventBus = require('../../ZelBack/src/services/utils/fluxEventBus');
const log = require('../../ZelBack/src/lib/log');
const { appSyncEvents, EVENTS } = require('../../ZelBack/src/services/utils/appSyncEvents');
const capabilities = require('../../ZelBack/src/services/utils/capabilities');
const rateLimit = require('../../ZelBack/src/services/utils/rateLimit');
// Loaded for its side effect: the route table the socket reads is declared as the
// transport loads, as it is on a running node before any connection opens.
require('../../ZelBack/src/services/fluxCommunication');
const { NetworkHealthMonitor } = require('../../ZelBack/src/services/utils/NetworkHealthMonitor');
const cacheManager = require('../../ZelBack/src/services/utils/cacheManager').default;

// Loaded for its side effect: the transport declares the routing table as it loads, and the
// ordered-route tests below read it. Declared here rather than relied on - without it this
// file passes only when another spec file in the same run happened to load it first.
require('../../ZelBack/src/services/fluxCommunication');

/**
 * Creates a mock WebSocket object suitable for FluxPeerSocket tests.
 * Extends EventEmitter so on/removeListener/emit work natively.
 *
 * `recording: false` gives the socket methods that record nothing, for a test
 * that makes a thousand sockets and reads none of them: a recording stub costs
 * about a fifth of a millisecond to create, and a socket has four.
 */
function createMockWs(ip = '192.168.1.1', { recording = true } = {}) {
  const ws = new EventEmitter();
  ws.readyState = WebSocket.OPEN;
  const method = () => (recording ? sinon.stub() : () => {});
  ws.ping = method();
  ws.send = method();
  ws.close = method();
  ws.terminate = method();
  ws.onclose = null;
  ws.onerror = null;
  ws.onmessage = null;
  ws._socket = { remoteAddress: ip, _peername: { address: ip } };
  return ws;
}

/**
 * Creates a mock HTTP upgrade request object for validateAndAddInbound tests.
 */
function createMockReq(ip = '192.168.1.1', headers = {}) {
  return {
    socket: { remoteAddress: ip },
    headers,
  };
}

describe('FluxPeerSocket tests', () => {
  let manager;

  beforeEach(() => {
    manager = new FluxPeerManager();
    manager.messageDispatcher = sinon.stub().resolves();
    manager.syncResponseDispatcher = sinon.stub().resolves();
  });

  afterEach(() => {
    sinon.restore();
    manager.reset();
  });

  describe('constructor', () => {
    it('should set all properties correctly', () => {
      const ws = createMockWs('10.0.0.1', '16127');
      const peer = new FluxPeerSocket(ws, '10.0.0.1', '16127', manager);
      peer.source = PEER_SOURCE.RANDOM;

      expect(peer.ws).to.equal(ws);
      expect(peer.direction).to.equal('outbound');
      expect(peer.ip).to.equal('10.0.0.1');
      expect(peer.port).to.equal('16127');
      expect(peer.key).to.equal('10.0.0.1:16127');
      expect(peer.manager).to.equal(manager);
      expect(peer.latency).to.equal(null);
      expect(peer.lastPingTime).to.equal(null);
      expect(peer.lastPongTime).to.equal(null);
      expect(peer.missedPongs).to.equal(0);
      expect(peer.connectedAt).to.be.a('number');
      expect(peer.nakCount).to.equal(0);
      expect(peer.nakWindowStart).to.be.a('number');
      expect(peer.msgMap).to.be.instanceOf(Map);
      expect(peer.msgMap.get('requestHash')).to.equal(0);
      expect(peer.msgMap.get('newHash')).to.equal(0);
    });

    it('should convert port to string', () => {
      const ws = createMockWs('10.0.0.1', 16_127);
      const peer = new FluxPeerSocket(ws, '10.0.0.1', 16_127, manager);
      peer.source = PEER_SOURCE.RANDOM;
      expect(peer.port).to.equal('16127');
    });

  });

  describe('closeCodes', () => {
    it('should return inbound close codes for inbound direction', () => {
      const ws = createMockWs();
      const peer = new FluxPeerSocket(ws, '10.0.0.1', '16127', manager);
      expect(peer.closeCodes.invalidMsg).to.equal(CLOSE_CODES.INVALID_MSG_INBOUND);
      expect(peer.closeCodes.blocked).to.equal(CLOSE_CODES.BLOCKED_INBOUND);
      expect(peer.closeCodes.badOrigin).to.equal(CLOSE_CODES.BAD_ORIGIN_INBOUND);
      expect(peer.closeCodes.blockedOrigin).to.equal(CLOSE_CODES.BLOCKED_ORIGIN_INBOUND);
    });

    it('should return outbound close codes for outbound direction', () => {
      const ws = createMockWs();
      const peer = new FluxPeerSocket(ws, '10.0.0.1', '16127', manager);
      peer.source = PEER_SOURCE.RANDOM;
      expect(peer.closeCodes.invalidMsg).to.equal(CLOSE_CODES.INVALID_MSG_OUTBOUND);
      expect(peer.closeCodes.blocked).to.equal(CLOSE_CODES.BLOCKED_OUTBOUND);
      expect(peer.closeCodes.badOrigin).to.equal(CLOSE_CODES.BAD_ORIGIN_OUTBOUND);
      expect(peer.closeCodes.blockedOrigin).to.equal(CLOSE_CODES.BLOCKED_ORIGIN_OUTBOUND);
    });
  });

  describe('isAlive', () => {
    it('should return true when missedPongs < 3 and ws.readyState === OPEN', () => {
      const ws = createMockWs();
      ws.readyState = WebSocket.OPEN;
      const peer = new FluxPeerSocket(ws, '10.0.0.1', '16127', manager);
      peer.source = PEER_SOURCE.RANDOM;
      peer.missedPongs = 0;
      expect(peer.isAlive).to.equal(true);

      peer.missedPongs = 2;
      expect(peer.isAlive).to.equal(true);
    });

    it('should return false when missedPongs >= 3', () => {
      const ws = createMockWs();
      ws.readyState = WebSocket.OPEN;
      const peer = new FluxPeerSocket(ws, '10.0.0.1', '16127', manager);
      peer.source = PEER_SOURCE.RANDOM;
      peer.missedPongs = 3;
      expect(peer.isAlive).to.equal(false);

      peer.missedPongs = 5;
      expect(peer.isAlive).to.equal(false);
    });

    it('should return false when ws.readyState !== OPEN', () => {
      const ws = createMockWs();
      ws.readyState = WebSocket.CLOSED;
      const peer = new FluxPeerSocket(ws, '10.0.0.1', '16127', manager);
      peer.source = PEER_SOURCE.RANDOM;
      peer.missedPongs = 0;
      expect(peer.isAlive).to.equal(false);
    });
  });

  describe('onPingSent', () => {
    // A ping in flight is not a missed pong. This used to count at SEND, so a
    // peer answering every ping perfectly still read as having missed one for
    // the whole round trip - and everything that asks "has this peer missed a
    // pong" believed it. getEligibleSyncPeers did, and since pingAll() pings the
    // whole fleet in one loop, the pool of peers to sync from went EMPTY once
    // per ping interval however healthy the fleet was.
    it('does not count a ping that is still in flight', () => {
      const ws = createMockWs();
      const peer = new FluxPeerSocket(ws, '10.0.0.1', '16127', manager);
      peer.source = PEER_SOURCE.RANDOM;
      expect(peer.missedPongs).to.equal(0);
      expect(peer.lastPingTime).to.equal(null);

      peer.onPingSent();

      expect(peer.missedPongs, 'a ping in flight was counted as missed').to.equal(0);
      expect(peer.lastPingTime).to.be.a('number');
      expect(peer.lastPingTime).to.be.closeTo(Date.now(), 50);
    });

    it('counts the previous ping as missed once the next one goes out unanswered', () => {
      const ws = createMockWs();
      const peer = new FluxPeerSocket(ws, '10.0.0.1', '16127', manager);
      peer.source = PEER_SOURCE.RANDOM;

      peer.onPingSent();
      expect(peer.missedPongs).to.equal(0);
      peer.onPingSent();
      expect(peer.missedPongs).to.equal(1);
      peer.onPingSent();
      expect(peer.missedPongs).to.equal(2);
    });

    it('never accrues a miss against a peer that answers every ping', () => {
      const ws = createMockWs();
      const peer = new FluxPeerSocket(ws, '10.0.0.1', '16127', manager);
      peer.source = PEER_SOURCE.RANDOM;

      for (let round = 0; round < 5; round += 1) {
        peer.onPingSent();
        peer.onPongReceived();
      }

      expect(peer.missedPongs, 'a peer answering every ping accrued a miss').to.equal(0);
    });

    // The drop takes maxMissedPongs whole intervals, which is the ~45s that
    // peerResponsiveness documents - not one interval early.
    it('takes maxMissedPongs unanswered intervals to give up on a silent peer', () => {
      const ws = createMockWs();
      const peer = new FluxPeerSocket(ws, '10.0.0.1', '16127', manager);
      peer.source = PEER_SOURCE.RANDOM;

      for (let round = 0; round < peer.maxMissedPongs; round += 1) {
        expect(peer.missedPongs).to.be.below(peer.maxMissedPongs);
        peer.onPingSent();
      }

      expect(peer.missedPongs).to.equal(peer.maxMissedPongs - 1);
      peer.onPingSent();
      expect(peer.missedPongs).to.equal(peer.maxMissedPongs);
    });
  });

  describe('onPongReceived', () => {
    it('should reset missedPongs, set lastPongTime, and compute latency', () => {
      const ws = createMockWs();
      const peer = new FluxPeerSocket(ws, '10.0.0.1', '16127', manager);
      peer.source = PEER_SOURCE.RANDOM;

      // Two pings with nothing back: the first is overdue, the second in flight.
      peer.onPingSent();
      peer.onPingSent();
      expect(peer.missedPongs).to.equal(1);

      const pingTime = peer.lastPingTime;
      peer.onPongReceived();

      expect(peer.missedPongs).to.equal(0);
      expect(peer.lastPongTime).to.be.a('number');
      expect(peer.lastPongTime).to.be.at.least(pingTime);
      expect(peer.latency).to.be.a('number');
      expect(peer.latency).to.be.at.least(0);
    });

    it('should not compute latency if lastPingTime is null', () => {
      const ws = createMockWs();
      const peer = new FluxPeerSocket(ws, '10.0.0.1', '16127', manager);
      peer.source = PEER_SOURCE.RANDOM;
      peer.onPongReceived();
      expect(peer.latency).to.equal(null);
      expect(peer.missedPongs).to.equal(0);
    });
  });

  describe('send', () => {
    it('should return true on success when OPEN', () => {
      const ws = createMockWs();
      ws.readyState = WebSocket.OPEN;
      const peer = new FluxPeerSocket(ws, '10.0.0.1', '16127', manager);
      peer.source = PEER_SOURCE.RANDOM;

      const result = peer.send('hello');
      expect(result).to.equal(true);
      sinon.assert.calledOnce(ws.send);
      sinon.assert.calledWith(ws.send, 'hello');
    });

    it('should return false when ws is not OPEN', () => {
      const ws = createMockWs();
      ws.readyState = WebSocket.CLOSED;
      const peer = new FluxPeerSocket(ws, '10.0.0.1', '16127', manager);
      peer.source = PEER_SOURCE.RANDOM;

      const result = peer.send('hello');
      expect(result).to.equal(false);
      sinon.assert.notCalled(ws.send);
    });

    it('should return false when ws.send throws', () => {
      const ws = createMockWs();
      ws.readyState = WebSocket.OPEN;
      ws.send.throws(new Error('send error'));
      const peer = new FluxPeerSocket(ws, '10.0.0.1', '16127', manager);
      peer.source = PEER_SOURCE.RANDOM;

      const result = peer.send('hello');
      expect(result).to.equal(false);
    });
  });

  describe('sendAsync', () => {
    it('should resolve true when ws.send callback succeeds', async () => {
      const ws = createMockWs();
      ws.readyState = WebSocket.OPEN;
      ws.send = sinon.stub().callsFake((data, cb) => cb());
      const peer = new FluxPeerSocket(ws, '10.0.0.1', '16127', manager);
      peer.source = PEER_SOURCE.RANDOM;

      const result = await peer.sendAsync('hello');
      expect(result).to.equal(true);
      sinon.assert.calledOnce(ws.send);
    });

    it('should resolve false when ws is not OPEN', async () => {
      const ws = createMockWs();
      ws.readyState = WebSocket.CLOSED;
      const peer = new FluxPeerSocket(ws, '10.0.0.1', '16127', manager);
      peer.source = PEER_SOURCE.RANDOM;

      const result = await peer.sendAsync('hello');
      expect(result).to.equal(false);
      sinon.assert.notCalled(ws.send);
    });

    it('should resolve false when ws.send callback has error', async () => {
      const ws = createMockWs();
      ws.readyState = WebSocket.OPEN;
      ws.send = sinon.stub().callsFake((data, cb) => cb(new Error('write failed')));
      const peer = new FluxPeerSocket(ws, '10.0.0.1', '16127', manager);
      peer.source = PEER_SOURCE.RANDOM;

      const result = await peer.sendAsync('hello');
      expect(result).to.equal(false);
    });

    it('should resolve false when ws.send throws synchronously', async () => {
      const ws = createMockWs();
      ws.readyState = WebSocket.OPEN;
      ws.send = sinon.stub().throws(new Error('CONNECTING'));
      const peer = new FluxPeerSocket(ws, '10.0.0.1', '16127', manager);
      peer.source = PEER_SOURCE.RANDOM;

      const result = await peer.sendAsync('hello');
      expect(result).to.equal(false);
    });

    it('should track messagesSent and bytesSent on success', async () => {
      const ws = createMockWs();
      ws.readyState = WebSocket.OPEN;
      ws.send = sinon.stub().callsFake((data, cb) => cb());
      const peer = new FluxPeerSocket(ws, '10.0.0.1', '16127', manager);
      peer.source = PEER_SOURCE.RANDOM;

      await peer.sendAsync('hello');
      expect(peer.messagesSent).to.equal(1);
      expect(peer.bytesSent).to.be.greaterThan(0);
    });
  });

  describe('ping', () => {
    it('should call ws.ping and onPingSent when OPEN', () => {
      const ws = createMockWs();
      ws.readyState = WebSocket.OPEN;
      const peer = new FluxPeerSocket(ws, '10.0.0.1', '16127', manager);
      peer.source = PEER_SOURCE.RANDOM;
      sinon.spy(peer, 'onPingSent');

      peer.ping();

      sinon.assert.calledOnce(ws.ping);
      sinon.assert.calledOnce(peer.onPingSent);
      expect(peer.pingOutstanding, 'the ping was not tracked as awaiting a pong').to.equal(true);
      expect(peer.missedPongs, 'a ping in flight was counted as a missed pong').to.equal(0);
    });

    it('should not call ws.ping when not OPEN', () => {
      const ws = createMockWs();
      ws.readyState = WebSocket.CLOSED;
      const peer = new FluxPeerSocket(ws, '10.0.0.1', '16127', manager);
      peer.source = PEER_SOURCE.RANDOM;

      peer.ping();

      sinon.assert.notCalled(ws.ping);
      expect(peer.missedPongs).to.equal(0);
    });
  });

  describe('close', () => {
    it('should call ws.close with code and reason', () => {
      const ws = createMockWs();
      const peer = new FluxPeerSocket(ws, '10.0.0.1', '16127', manager);
      peer.source = PEER_SOURCE.RANDOM;

      peer.close(4011, 'dead connection');

      sinon.assert.calledOnce(ws.close);
      sinon.assert.calledWith(ws.close, 4011, 'dead connection');
    });

    it('should call ws.close without args when none provided', () => {
      const ws = createMockWs();
      const peer = new FluxPeerSocket(ws, '10.0.0.1', '16127', manager);
      peer.source = PEER_SOURCE.RANDOM;

      peer.close();

      sinon.assert.calledOnce(ws.close);
    });
  });

  describe('sendNak', () => {


    it('should send JSON NAK message to legacy peer with reason name', () => {
      const ws = createMockWs();
      ws.readyState = WebSocket.OPEN;
      const peer = new FluxPeerSocket(ws, '10.0.0.1', '16127', manager);
      peer.source = PEER_SOURCE.RANDOM;

      peer.sendNak('abc123', peerCodec.NAK_REASON.STALE);

      sinon.assert.calledOnce(ws.send);
      const sentData = JSON.parse(ws.send.firstCall.args[0]);
      expect(sentData.type).to.equal('nak');
      expect(sentData.hash).to.equal('abc123');
      expect(sentData.reason).to.equal('stale');
    });

    it('should send binary NAK to peer with binaryMessages capability', () => {
      const ws = createMockWs();
      ws.readyState = WebSocket.OPEN;
      const peer = new FluxPeerSocket(ws, '10.0.0.1', '16127', manager);
      peer.source = PEER_SOURCE.RANDOM;
      peer.remoteCapabilities.add('binaryMessages');

      peer.sendNak('abcdef0123456789abcdef0123456789abcdef01', peerCodec.NAK_REASON.STALE);

      sinon.assert.calledOnce(ws.send);
      const sent = ws.send.firstCall.args[0];
      expect(Buffer.isBuffer(sent)).to.be.true;
      expect(sent[0]).to.equal(peerCodec.MSG_TYPE.NAK);
      const decoded = peerCodec.decodeNak(sent);
      expect(decoded.hash).to.equal('abcdef0123456789abcdef0123456789abcdef01');
      expect(decoded.reason).to.equal(peerCodec.NAK_REASON.STALE);
    });
  });

  describe('toPeerInfo', () => {
    it('should return correct shape for outbound (with latency and lastPingTime)', () => {
      const ws = createMockWs();
      const peer = new FluxPeerSocket(ws, '10.0.0.1', '16127', manager);
      peer.source = PEER_SOURCE.RANDOM;
      peer.latency = 42;
      peer.lastPingTime = 1_700_000_000_000;

      const info = peer.toPeerInfo();
      expect(info).to.deep.equal({
        ip: '10.0.0.1',
        port: '16127',
        latency: 42,
        lastPingTime: 1_700_000_000_000,
      });
    });

    it('should return correct shape for inbound (ip and port only)', () => {
      const ws = createMockWs();
      const peer = new FluxPeerSocket(ws, '10.0.0.1', '16127', manager);
      peer.latency = 42;
      peer.lastPingTime = 1_700_000_000_000;

      const info = peer.toPeerInfo();
      expect(info).to.deep.equal({
        ip: '10.0.0.1',
        port: '16127',
      });
    });
  });

  describe('_bindHandlers', () => {
    it('should bind pong handler that calls onPongReceived', () => {
      const ws = createMockWs();
      const peer = new FluxPeerSocket(ws, '10.0.0.1', '16127', manager);
      peer.source = PEER_SOURCE.RANDOM;
      sinon.spy(peer, 'onPongReceived');

      // Emit pong event — handler was bound via ws.on('pong', ...) in _bindHandlers
      ws.emit('pong');

      sinon.assert.calledOnce(peer.onPongReceived);
    });

    it('the first frame from the far end announces the peer once, on a pong or a message, never on the handshake', () => {
      const ws = createMockWs();
      const answered = [];
      manager.on('peer:answered', (p) => answered.push(p));
      const peer = new FluxPeerSocket(ws, '10.0.0.1', '16127', manager);
      peer.source = PEER_SOURCE.RANDOM;
      expect(peer.answered).to.equal(false);
      expect(answered.length, 'the handshake says nothing').to.equal(0);

      ws.emit('pong');
      expect(peer.answered).to.equal(true);
      expect(answered).to.deep.equal([{ ip: '10.0.0.1', port: '16127', direction: peer.direction }]);

      ws.emit('pong');
      ws.onmessage({ data: '{"type":"noise"}' });
      expect(answered.length, 'said once').to.equal(1);
    });

    it('should set onclose that calls manager.remove', () => {
      const ws = createMockWs();
      sinon.spy(manager, 'remove');
      // Add via manager so peer is in the map
      manager.add(ws, '10.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });

      expect(ws.onclose).to.be.a('function');
      ws.onclose({ code: 1000 });

      sinon.assert.calledOnce(manager.remove);
      sinon.assert.calledWith(manager.remove, '10.0.0.1:16127');
    });

    it('should set onmessage that calls manager.messageDispatcher via setImmediate', async () => {
      const ws = createMockWs();
      sinon.stub(rateLimit, 'lruRateLimit').returns(true);

      const peer = new FluxPeerSocket(ws, '10.0.0.1', '16127', manager);
      peer.source = PEER_SOURCE.RANDOM;

      expect(ws.onmessage).to.be.a('function');

      const msgData = JSON.stringify({ type: 'test', data: 'hello' });
      ws.onmessage({ data: msgData });
      // messageDispatcher is deferred via setImmediate
      sinon.assert.notCalled(manager.messageDispatcher);
      await new Promise(setImmediate);
      sinon.assert.calledOnce(manager.messageDispatcher);
    });

    it('keeps the far end\'s stop statement for its close and dispatches it nowhere', async () => {
      const ws = createMockWs();
      sinon.stub(rateLimit, 'lruRateLimit').returns(true);
      const peer = new FluxPeerSocket(ws, '10.0.0.1', '16127', manager);
      peer.source = PEER_SOURCE.RANDOM;
      const statement = {
        version: 1, pubKey: 'pk', timestamp: 1, signature: 's', data: { type: 'fluxprocessstop', processId: 'p' },
      };

      ws.onmessage({ data: `T${Date.now()}|${JSON.stringify(statement)}` });
      await new Promise(setImmediate);

      expect(peer.stopStatement).to.deep.equal(statement);
      sinon.assert.notCalled(manager.messageDispatcher);
    });

    // A frame is whatever the peer sent: whatever it holds, it is dropped, not left to end the process
    for (const frame of ['null', '[]', '5', '"text"', '{"type":"peerExchange","outbound":5}', '{"type":"peerUpdate","addOutbound":5,"rm":{"length":2}}']) {
      it(`should not throw for the frame ${frame}`, async () => {
        const ws = createMockWs();
        sinon.stub(rateLimit, 'lruRateLimit').returns(true);
        const peer = new FluxPeerSocket(ws, '10.0.0.1', '16127', manager);
        peer.source = PEER_SOURCE.RANDOM;
        peer.remoteCapabilities.add('peerExchange');

        expect(() => ws.onmessage({ data: frame })).to.not.throw();
        await new Promise(setImmediate);
      });
    }

    for (const frame of ['null', '[]', '5', '"text"', 'not json']) {
      it(`closes a peer that sends ${frame}, which is not a message`, async () => {
        const ws = createMockWs();
        sinon.stub(rateLimit, 'lruRateLimit').returns(true);
        const peer = new FluxPeerSocket(ws, '10.0.0.1', '16127', manager);

        ws.onmessage({ data: frame });
        await new Promise(setImmediate);

        sinon.assert.calledOnceWithExactly(ws.close, peer.closeCodes.invalidMsg, 'frame is not a message');
      });
    }

    it('should log and drop a frame whose handling throws', async () => {
      const ws = createMockWs();
      sinon.stub(rateLimit, 'lruRateLimit').returns(true);
      manager.handlePeerExchange = sinon.stub().throws(new Error('boom'));
      const peer = new FluxPeerSocket(ws, '10.0.0.1', '16127', manager);
      peer.remoteCapabilities.add('peerExchange');

      expect(() => ws.onmessage({ data: JSON.stringify({ type: 'peerExchange' }) })).to.not.throw();
    });

    it('should route sync responses to syncResponseDispatcher', async () => {
      const ws = createMockWs();
      sinon.stub(rateLimit, 'lruRateLimit').returns(true);

      const peer = new FluxPeerSocket(ws, '10.0.0.1', '16127', manager);
      peer.source = PEER_SOURCE.RANDOM;

      const syncMsg = JSON.stringify({
        pubKey: 'abc', timestamp: Date.now(), signature: 'sig', version: 1,
        data: { type: 'fluxapprunningsync', messages: [], done: true },
      });
      ws.onmessage({ data: syncMsg });
      await new Promise(setImmediate);

      sinon.assert.calledOnce(manager.syncResponseDispatcher);
      sinon.assert.notCalled(manager.messageDispatcher);
    });

    // Whether an ordered response was wanted depends on its type - a state-sync chunk
    // needs a sync in progress with this peer, a reconcile answer its service's round -
    // so the socket routes every one and the sync dispatcher decides.
    it('should route an ordered response no sync asked for to syncResponseDispatcher, which decides', async () => {
      const ws = createMockWs();
      sinon.stub(rateLimit, 'lruRateLimit').returns(true);
      sinon.stub(manager, 'isSyncResponseWanted').returns(false);

      const peer = new FluxPeerSocket(ws, '10.0.0.1', '16127', manager);
      peer.source = PEER_SOURCE.RANDOM;

      const syncMsg = JSON.stringify({
        pubKey: 'abc', timestamp: Date.now(), signature: 'sig', version: 1,
        data: { type: 'fluxappinstallingsync', messages: [], done: true },
      });
      ws.onmessage({ data: syncMsg });
      await new Promise(setImmediate);

      sinon.assert.calledOnce(manager.syncResponseDispatcher);
      sinon.assert.notCalled(manager.messageDispatcher);
    });

    it('should route every ordered type to syncResponseDispatcher', async () => {
      const ws = createMockWs();
      sinon.stub(rateLimit, 'lruRateLimit').returns(true);

      const peer = new FluxPeerSocket(ws, '10.0.0.1', '16127', manager);
      peer.source = PEER_SOURCE.RANDOM;

      const types = [
        'fluxapptempsync', 'fluxapprunningsync', 'fluxappinstallingsync', 'fluxappinstallingerrorssync',
        'fluxappcontentmanifestindex', 'fluxappcontentmanifestsync', 'fluxappingressindex', 'fluxappingresssync',
      ];
      for (const type of types) {
        manager.syncResponseDispatcher.resetHistory();
        manager.messageDispatcher.resetHistory();
        const msg = JSON.stringify({
          pubKey: 'abc', timestamp: Date.now(), signature: 'sig', version: 1,
          data: { type, messages: [], done: true },
        });
        ws.onmessage({ data: msg });
        // eslint-disable-next-line no-await-in-loop
        await new Promise(setImmediate);
        sinon.assert.calledOnce(manager.syncResponseDispatcher);
        sinon.assert.notCalled(manager.messageDispatcher);
      }
    });

    it('should handle NAK messages via onNakReceived', async () => {
      const ws = createMockWs();

      sinon.stub(rateLimit, 'lruRateLimit').returns(true);


      const peer = new FluxPeerSocket(ws, '10.0.0.1', '16127', manager);

      peer.source = PEER_SOURCE.RANDOM;
      sinon.spy(peer, 'onNakReceived');

      const nakMsg = JSON.stringify({ type: 'nak', hash: 'abc', reason: 'stale' });
      await ws.onmessage({ data: nakMsg });

      sinon.assert.calledOnce(peer.onNakReceived);
      sinon.assert.calledWithExactly(peer.onNakReceived, 'abc', peerCodec.NAK_REASON.STALE);
      sinon.assert.notCalled(manager.messageDispatcher);
    });

    it('should not dispatch when rate limited', async () => {
      const ws = createMockWs();

      sinon.stub(rateLimit, 'lruRateLimit').returns(false);

      const peer = new FluxPeerSocket(ws, '10.0.0.1', '16127', manager);

      peer.source = PEER_SOURCE.RANDOM;

      await ws.onmessage({ data: '{"type":"test"}' });

      sinon.assert.notCalled(manager.messageDispatcher);
    });

    it('should return early when evt is falsy', async () => {
      const ws = createMockWs();
      const peer = new FluxPeerSocket(ws, '10.0.0.1', '16127', manager);
      peer.source = PEER_SOURCE.RANDOM;

      // Should not throw
      await ws.onmessage(null);
      await ws.onmessage(undefined);

      sinon.assert.notCalled(manager.messageDispatcher);
    });
  });

  describe('liveness credited from any traffic', () => {
    // A pong is an ordinary frame and queues behind everything else that peer sent, so the busier
    // a peer is talking to us the later its pong is read. Crediting only pongs therefore fires the
    // heartbeat first on the connections we have the most evidence are alive. Measured in the peer
    // simulator at 3,000 nodes: 245,936 messages read in one minute, of which 13 were pings, and
    // 45s later every node terminated every peer — then rebuilt and did it again, indefinitely.

    it('should not terminate a peer that missed pongs but sent other traffic', () => {
      const ws = createMockWs();
      const peer = new FluxPeerSocket(ws, '10.0.0.1', '16127', manager);
      peer.source = PEER_SOURCE.RANDOM;
      const terminate = sinon.stub(peer, 'terminate');

      peer.ws.onmessage({ data: 'anything' });
      // One ping more than the threshold: the first is in flight, and each ping
      // after it is what makes the one before it overdue.
      for (let i = 0; i <= peer.maxMissedPongs; i += 1) peer.onPingSent();

      expect(peer.missedPongs).to.be.at.least(peer.maxMissedPongs);
      sinon.assert.notCalled(terminate);
      expect(peer.isAlive).to.equal(true);
    });

    it('should still terminate a peer that has sent nothing at all', () => {
      const ws = createMockWs();
      const peer = new FluxPeerSocket(ws, '10.0.0.1', '16127', manager);
      peer.source = PEER_SOURCE.RANDOM;
      const terminate = sinon.stub(peer, 'terminate');

      expect(peer.lastMessageMono).to.equal(null);
      expect(peer.heardFromRecently).to.equal(false);
      // One ping more than the threshold: the first is in flight, and each ping
      // after it is what makes the one before it overdue.
      for (let i = 0; i <= peer.maxMissedPongs; i += 1) peer.onPingSent();
      sinon.assert.called(terminate);
    });

    it('should stop crediting traffic older than the window the pong count allows', () => {
      const ws = createMockWs();
      const peer = new FluxPeerSocket(ws, '10.0.0.1', '16127', manager);
      peer.source = PEER_SOURCE.RANDOM;

      peer.ws.onmessage({ data: 'anything' });
      expect(peer.heardFromRecently).to.equal(true);

      // Older than pingInterval * maxMissedPongs — the same window a silent peer already gets.
      peer.lastMessageMono -= peer.livenessWindowMs + 1;
      expect(peer.heardFromRecently).to.equal(false);
    });

    it('should measure the window on a clock the system cannot move', () => {
      const ws = createMockWs();
      const peer = new FluxPeerSocket(ws, '10.0.0.1', '16127', manager);
      peer.source = PEER_SOURCE.RANDOM;
      peer.ws.onmessage({ data: 'anything' });

      // A wall clock jumping forward — NTP correction, a manual set — must not age a peer out.
      const realNow = Date.now;
      Date.now = () => realNow() + 3_600_000;
      try {
        expect(peer.heardFromRecently).to.equal(true);
      } finally {
        Date.now = realNow;
      }
    });
  });

  describe('onNakReceived', () => {


    it('should increment nakCount with hash and reason', () => {
      const ws = createMockWs();
      const peer = new FluxPeerSocket(ws, '10.0.0.1', '16127', manager);
      peer.source = PEER_SOURCE.RANDOM;
      expect(peer.nakCount).to.equal(0);

      peer.onNakReceived('abc123', peerCodec.NAK_REASON.STALE);
      expect(peer.nakCount).to.equal(1);

      peer.onNakReceived('def456', peerCodec.NAK_REASON.STALE);
      expect(peer.nakCount).to.equal(2);
    });

    it('should reset nakCount when window expires', () => {
      const ws = createMockWs();
      const peer = new FluxPeerSocket(ws, '10.0.0.1', '16127', manager);
      peer.source = PEER_SOURCE.RANDOM;

      peer.nakCount = 5;
      // Set window start to 6 minutes ago (beyond 5 min window)
      peer.nakWindowStart = Date.now() - (6 * 60 * 1000);

      peer.onNakReceived('abc123', peerCodec.NAK_REASON.STALE);
      expect(peer.nakCount).to.equal(1);
    });
  });
});

describe('FluxPeerManager tests', () => {
  let manager;

  beforeEach(() => {
    manager = new FluxPeerManager();
    manager.messageDispatcher = sinon.stub().resolves();
    manager.syncResponseDispatcher = sinon.stub().resolves();
    manager.allowConnections();
  });

  afterEach(() => {
    sinon.restore();
    manager.reset();
  });

  describe('peer re-establishment (mechanism B trigger)', () => {
    it('a returned peer carries the old link\'s last proof of life, not the detection time', () => {
      // Removal happens when the ping timeout DETECTS the death - the link
      // may have stalled minutes earlier, and broadcasts sent into the
      // stalled socket are exactly the ones lost. The last pong is the last
      // moment the link provably worked.
      const events = [];
      manager.on('peerReestablished', (info) => events.push(info));
      const peer = manager.add(createMockWs('10.0.0.9', '16127'), '10.0.0.9', '16127', { source: PEER_SOURCE.RANDOM });
      peer.lastPongTime = Date.now() - 45_000;
      manager.remove('10.0.0.9:16127', 1006);
      manager.add(createMockWs('10.0.0.9', '16127'), '10.0.0.9', '16127', { source: PEER_SOURCE.RANDOM });

      expect(events).to.have.lengthOf(1);
      expect(events[0].key).to.equal('10.0.0.9:16127');
      expect(events[0].lostAtMs, 'the last pong bounds the stall').to.equal(peer.lastPongTime);
    });

    it('a link that never ponged falls back to its connect time', () => {
      const events = [];
      manager.on('peerReestablished', (info) => events.push(info));
      const peer = manager.add(createMockWs('10.0.0.9', '16127'), '10.0.0.9', '16127', { source: PEER_SOURCE.RANDOM });
      manager.remove('10.0.0.9:16127', 1006);
      manager.add(createMockWs('10.0.0.9', '16127'), '10.0.0.9', '16127', { source: PEER_SOURCE.RANDOM });

      expect(events).to.have.lengthOf(1);
      expect(events[0].lostAtMs, 'an unproven link contributes nothing after connect').to.equal(peer.connectedAt);
    });

    it('a replaced peer is a reconnection of the pair, stamped the same way', () => {
      // The gate red: a stalled-but-registered peer replaced by the other
      // side\'s redial went through the replace branch, which never stamped
      // a loss - the pull that repairs missed broadcasts silently never fired.
      const events = [];
      manager.on('peerReestablished', (info) => events.push(info));
      const first = manager.add(createMockWs('10.0.0.9', '16127'), '10.0.0.9', '16127', { source: PEER_SOURCE.RANDOM });
      first.lastPongTime = Date.now() - 45_000;

      manager.add(createMockWs('10.0.0.9', '16127'), '10.0.0.9', '16127', { source: PEER_SOURCE.INBOUND });

      expect(events).to.have.lengthOf(1);
      expect(events[0].key).to.equal('10.0.0.9:16127');
      expect(events[0].lostAtMs, 'the last pong bounds the stall').to.equal(first.lastPongTime);
    });

    it('a first-ever add emits nothing; each loss arms exactly one re-establishment', () => {
      const events = [];
      manager.on('peerReestablished', (info) => events.push(info));
      manager.add(createMockWs('10.0.0.9', '16127'), '10.0.0.9', '16127', { source: PEER_SOURCE.RANDOM });
      expect(events, 'first add is not a re-establishment').to.have.lengthOf(0);

      manager.remove('10.0.0.9:16127', 1006);
      manager.add(createMockWs('10.0.0.9', '16127'), '10.0.0.9', '16127', { source: PEER_SOURCE.RANDOM });
      manager.remove('10.0.0.9:16127', 1006);
      manager.add(createMockWs('10.0.0.9', '16127'), '10.0.0.9', '16127', { source: PEER_SOURCE.RANDOM });
      expect(events, 'one event per loss-and-return cycle').to.have.lengthOf(2);
    });
  });

  describe('add', () => {
    it('should create FluxPeerSocket, insert into map and correct direction set', () => {
      const ws = createMockWs('10.0.0.1', '16127');
      const peer = manager.add(ws, '10.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });

      expect(peer).to.be.instanceOf(FluxPeerSocket);
      expect(manager.has('10.0.0.1:16127')).to.equal(true);
      expect(manager.get('10.0.0.1:16127')).to.equal(peer);
      expect(manager.outboundCount).to.equal(1);
      expect(manager.inboundCount).to.equal(0);
    });

    it('should add inbound peer to inbound set', () => {
      const ws = createMockWs('10.0.0.2', '16127');
      const peer = manager.add(ws, '10.0.0.2', '16127', { source: PEER_SOURCE.INBOUND });

      expect(peer).to.be.instanceOf(FluxPeerSocket);
      expect(manager.inboundCount).to.equal(1);
      expect(manager.outboundCount).to.equal(0);
    });

    it('should return the created FluxPeerSocket', () => {
      const ws = createMockWs('10.0.0.1', '16127');
      const peer = manager.add(ws, '10.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });

      expect(peer).to.be.instanceOf(FluxPeerSocket);
      expect(peer.ip).to.equal('10.0.0.1');
      expect(peer.port).to.equal('16127');
      expect(peer.direction).to.equal('outbound');
    });

    it('should convert port to string', () => {
      const ws = createMockWs('10.0.0.1', '16127');
      const peer = manager.add(ws, '10.0.0.1', 16_127, { source: PEER_SOURCE.RANDOM });
      expect(peer.port).to.equal('16127');
      expect(peer.key).to.equal('10.0.0.1:16127');
    });

    // ORDER IS PART OF THE CONTRACT. A listener that starts per-connection work on
    // peerConnected and reads its result on peerThresholdReached needs the connection
    // handled first: with the edge emitted first, the peer that crossed the threshold
    // has not been handled at the moment the set is declared full.
    it('announces the connection before it announces that the set is full', () => {
      const order = [];
      manager.on('peerConnected', () => order.push('connected'));
      manager.on('peerThresholdReached', () => order.push('threshold'));

      for (let i = 1; i <= 12; i += 1) {
        manager.add(createMockWs(`10.0.0.${i}`), `10.0.0.${i}`, '16127', { source: PEER_SOURCE.RANDOM });
      }

      expect(order.slice(-2), 'the crossing peer is announced, then the crossing')
        .to.deep.equal(['connected', 'threshold']);
    });

    // `peerThresholdReached` is a latched edge, cleared only below the DEGRADED
    // level, so after it has fired it says nothing about a pool that has since
    // lost a member. A listener that has to top such a pool back up hears about
    // every join or it hears about none of the ones that matter.
    it('announces every connection, not only the one that crosses the threshold', () => {
      const joined = [];
      const crossings = [];
      manager.on('peerConnected', (key) => joined.push(key));
      manager.on('peerThresholdReached', (count) => crossings.push(count));

      // appSyncPeerThreshold is 12, so the edge fires on the twelfth and the
      // three after it are the ones a latched edge cannot report.
      const total = 15;
      for (let i = 1; i <= total; i += 1) {
        manager.add(createMockWs(`10.0.0.${i}`, '16127'), `10.0.0.${i}`, '16127', { source: PEER_SOURCE.RANDOM });
      }

      expect(joined.length, 'a connection went unannounced').to.equal(total);
      expect(crossings, 'the threshold is an edge and fires once').to.deep.equal([12]);
      expect(joined.slice(12), 'the connections after the edge were not announced').to.deep.equal([
        '10.0.0.13:16127', '10.0.0.14:16127', '10.0.0.15:16127',
      ]);
    });

    // threshold exactly as an outage does. A listener counting peer-set
    // collapses to decide whether this node is fit to serve must be able to
    // tell them apart, and it cannot infer it from acceptingConnections, which
    // is also false before the node has ever been confirmed.
    it('says whether a fall below the threshold was this node tearing its own set down', () => {
      const falls = [];
      manager.on('peersBelowThreshold', (count, info) => falls.push(info));
      for (let i = 1; i <= 12; i += 1) {
        manager.add(createMockWs(`10.0.0.${i}`, '16127'), `10.0.0.${i}`, '16127', { source: PEER_SOURCE.RANDOM });
      }

      // Peers going one at a time until the count crosses below four.
      for (let i = 12; i >= 4; i -= 1) manager.remove(`10.0.0.${i}:16127`, 1006);

      expect(falls.length, 'the fall edge did not fire').to.equal(1);
      expect(falls[0].deliberate, 'peers lost to the network were reported as our own teardown').to.equal(false);

      // And the other way: a full teardown from confirmation loss.
      manager.allowConnections();
      for (let i = 1; i <= 12; i += 1) {
        manager.add(createMockWs(`10.1.0.${i}`, '16127'), `10.1.0.${i}`, '16127', { source: PEER_SOURCE.RANDOM });
      }
      manager.disconnectAll();

      expect(falls.length).to.equal(2);
      expect(falls[1].deliberate, 'our own teardown was reported as a network failure').to.equal(true);
    });

    // The flag is held for the WHOLE teardown loop, not around one eviction:
    // the edge fires from inside it, on whichever removal takes the count under
    // the threshold, and nothing outside the loop knows which one that is.
    it('clears the teardown mark once disconnectAll has finished', () => {
      const falls = [];
      for (let i = 1; i <= 12; i += 1) {
        manager.add(createMockWs(`10.0.0.${i}`, '16127'), `10.0.0.${i}`, '16127', { source: PEER_SOURCE.RANDOM });
      }
      manager.disconnectAll();
      manager.allowConnections();
      manager.on('peersBelowThreshold', (count, info) => falls.push(info));

      for (let i = 1; i <= 12; i += 1) {
        manager.add(createMockWs(`10.2.0.${i}`, '16127'), `10.2.0.${i}`, '16127', { source: PEER_SOURCE.RANDOM });
      }
      for (let i = 12; i >= 4; i -= 1) manager.remove(`10.2.0.${i}:16127`, 1006);

      expect(falls.length).to.equal(1);
      expect(falls[0].deliberate, 'the mark outlived the teardown that set it').to.equal(false);
    });

    // THE BAND BETWEEN THE TWO THRESHOLDS IS LOAD-BEARING, and nothing said so.
    // The orchestrator's block fallback now only advances while the peer set is
    // up and is zeroed when it is lost, and it learns both from these two edges
    // alone. If a fall from 12 to 5 emitted peersBelowThreshold, a node
    // oscillating inside the band would reset its budget continuously and could
    // never reach readiness at all - which is the failure the hysteresis exists
    // to prevent and which no test here would have caught.
    it('holds peersAboveFloor up across the hysteresis band, and down only below it', () => {
      capabilities.resetForTests();
      for (let i = 1; i <= 12; i += 1) {
        manager.add(createMockWs(`10.0.0.${i}`, '16127'), `10.0.0.${i}`, '16127', { source: PEER_SOURCE.RANDOM });
      }
      expect(capabilities.isUp('peersAboveFloor')).to.equal(true);
      for (let i = 12; i >= 5; i -= 1) {
        manager.remove(`10.0.0.${i}:16127`, 1006);
      }
      expect(capabilities.isUp('peersAboveFloor'), 'four peers is inside the band').to.equal(true);
      manager.remove('10.0.0.4:16127', 1006);
      expect(capabilities.isUp('peersAboveFloor')).to.equal(false);
      capabilities.resetForTests();
    });

    it('holds peersAboveFloor up from the start when the threshold asks for no peers', () => {
      capabilities.resetForTests();
      const { get } = config;
      sinon.stub(config, 'get').callsFake((key) => ({
        'fluxapps.appSyncPeerThreshold': 0, 'fluxapps.appSyncDegradedThreshold': 0,
      }[key] ?? get.call(config, key)));
      try {
        const peerless = new FluxPeerManager();
        expect(peerless.isAboveThreshold()).to.equal(true);
        expect(capabilities.isUp('peersAboveFloor')).to.equal(true);
      } finally {
        config.get.restore();
        capabilities.resetForTests();
      }
    });

    it('emits neither edge while the count moves inside the hysteresis band', () => {
      const up = [];
      const down = [];
      manager.on('peerThresholdReached', (count) => up.push(count));
      manager.on('peersBelowThreshold', (count) => down.push(count));

      // appSyncPeerThreshold 12 up, appSyncDegradedThreshold 4 down.
      for (let i = 1; i <= 12; i += 1) {
        manager.add(createMockWs(`10.0.0.${i}`, '16127'), `10.0.0.${i}`, '16127', { source: PEER_SOURCE.RANDOM });
      }
      expect(up, 'the rise fires at the threshold').to.deep.equal([12]);

      // 12 -> 5: seven peers gone, every count in the band, no edge either way.
      for (let i = 12; i >= 6; i -= 1) {
        manager.remove(`10.0.0.${i}:16127`, 1006);
      }
      expect(manager.getNumberOfPeers()).to.equal(5);
      expect(down, 'a fall to 5 is inside the band and must announce nothing').to.deep.equal([]);

      // 5 -> 11 and back to 5: still no edge, because 11 is short of the rise.
      for (let i = 6; i <= 11; i += 1) {
        manager.add(createMockWs(`10.0.0.${i}`, '16127'), `10.0.0.${i}`, '16127', { source: PEER_SOURCE.RANDOM });
      }
      expect(manager.getNumberOfPeers()).to.equal(11);
      for (let i = 11; i >= 6; i -= 1) {
        manager.remove(`10.0.0.${i}:16127`, 1006);
      }
      expect(up, 'eleven peers is not the rise').to.deep.equal([12]);
      expect(down, 'churn inside the band announced a loss').to.deep.equal([]);

      // 5 -> 3 crosses the fall, and only then.
      manager.remove('10.0.0.5:16127', 1006);
      expect(down, 'four peers is the threshold, not below it').to.deep.equal([]);
      manager.remove('10.0.0.4:16127', 1006);
      expect(down, 'the fall fires below the degraded threshold').to.deep.equal([3]);
    });

    // The counterpart of peerConnected, and the reason a sync waiting on this
    // peer does not have to wait out a deadline to learn the answer is not
    // coming.
    it('announces the connection that ended when a peer goes', () => {
      const seen = [];
      const first = manager.add(createMockWs('10.0.0.1', '16127'), '10.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });
      manager.add(createMockWs('10.0.0.2', '16127'), '10.0.0.2', '16127', { source: PEER_SOURCE.RANDOM });
      manager.on('peerDisconnected', (key, connectionId) => seen.push({ key, connectionId }));

      manager.remove('10.0.0.1:16127', 1006);

      expect(seen).to.deep.equal([{ key: '10.0.0.1:16127', connectionId: first.connectionId }]);
    });

    it('announces a replaced connection that was not a crossing as no crossing', () => {
      const seen = [];
      const first = manager.add(createMockWs('10.0.0.1', '16127'), '10.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });
      manager.on('peerDisconnected', (key, connectionId, how) => seen.push({ key, connectionId, how }));

      manager.add(createMockWs('10.0.0.1', '16127'), '10.0.0.1', '16127', { source: PEER_SOURCE.RECONNECT });

      expect(seen).to.deep.equal([{ key: '10.0.0.1:16127', connectionId: first.connectionId, how: { crossing: false } }]);
    });

    it('announces nothing when the peer was not there', () => {
      const seen = [];
      manager.on('peerDisconnected', (key) => seen.push(key));

      manager.remove('203.0.113.9:16127', 1006);

      expect(seen).to.deep.equal([]);
    });
  });

  describe('remove', () => {
    it('a policy close on an outbound peer backs the target off like a failed dial; a reconnect-worthy close does not', () => {
      // An open-then-refuse recorded no failure, and a pass runs on every
      // removal, so a refusing node was dialed once a second for minutes.
      // MAX_CONNECTIONS stays retryable by shouldReconnect's own rule and is not backed off here
      for (const code of [CLOSE_CODES.DUPLICATE_PEER, CLOSE_CODES.LOCKED_OUT]) {
        const ws = createMockWs('10.0.0.9');
        manager.add(ws, '10.0.0.9', '16127', { source: PEER_SOURCE.RANDOM });
        manager.remove('10.0.0.9:16127', code);
        expect(manager.shouldAttemptConnection('10.0.0.9', '16127'), `after ${code}`).to.equal(false);
        manager.reset();
      }
      const ws = createMockWs('10.0.0.8');
      manager.add(ws, '10.0.0.8', '16127', { source: PEER_SOURCE.RANDOM });
      manager.remove('10.0.0.8:16127', CLOSE_CODES.RESTARTING);
      expect(manager.shouldAttemptConnection('10.0.0.8', '16127'), 'a coded stop is dialed again as normal').to.equal(true);
      // NODE_UNCONFIRMED moved to this side: it says the remote has not opened
      // its application gate yet, which is a statement about when rather than
      // about us, and it is the one refusal certain to stop applying - on the
      // fleet the same node dialled back 150ms later. Backing off on it held a
      // booting peer out for the whole ladder.
      manager.reset();
      const wsBooting = createMockWs('10.0.0.6');
      manager.add(wsBooting, '10.0.0.6', '16127', { source: PEER_SOURCE.RANDOM });
      manager.remove('10.0.0.6:16127', CLOSE_CODES.NODE_UNCONFIRMED);
      expect(manager.shouldAttemptConnection('10.0.0.6', '16127'), 'a peer that is still booting is dialed again').to.equal(true);
      manager.reset();
      const ws2 = createMockWs('10.0.0.7');
      manager.add(ws2, '10.0.0.7', '16127', { source: PEER_SOURCE.INBOUND });
      manager.remove('10.0.0.7:16127', CLOSE_CODES.DUPLICATE_PEER);
      expect(manager.shouldAttemptConnection('10.0.0.7', '16127'), 'an inbound refusal is not our dial').to.equal(true);
    });

    it('should delete from map and correct direction set, return removed peer', () => {
      const ws = createMockWs('10.0.0.1', '16127');
      const peer = manager.add(ws, '10.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });

      const removed = manager.remove('10.0.0.1:16127');

      expect(removed).to.equal(peer);
      expect(manager.has('10.0.0.1:16127')).to.equal(false);
      expect(manager.outboundCount).to.equal(0);
    });

    it('should return null for non-existent key', () => {
      const removed = manager.remove('1.2.3.4:16127');
      expect(removed).to.equal(null);
    });

    it('should not affect wrong direction set (no-op on other set)', () => {
      const ws1 = createMockWs('10.0.0.1', '16127');
      const ws2 = createMockWs('10.0.0.2', '16127');
      manager.add(ws1, '10.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });
      manager.add(ws2, '10.0.0.2', '16127', { source: PEER_SOURCE.INBOUND });

      manager.remove('10.0.0.1:16127');

      expect(manager.outboundCount).to.equal(0);
      expect(manager.inboundCount).to.equal(1);
    });

    it('should call trackDisconnect', () => {
      const ws = createMockWs('10.0.0.1', '16127');
      manager.add(ws, '10.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });
      sinon.spy(manager, 'trackDisconnect');

      manager.remove('10.0.0.1:16127');

      sinon.assert.calledOnce(manager.trackDisconnect);
      sinon.assert.calledWith(manager.trackDisconnect, '10.0.0.1', '16127');
    });
  });

  describe('sync peer loss announcements', () => {
    it('announces the connection that ended, naming it', () => {
      const ws = createMockWs('10.0.0.1', '16127');
      manager.add(ws, '10.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });
      const peer = manager.get('10.0.0.1:16127');
      const lost = [];
      manager.on('peerDisconnected', (key, connectionId) => lost.push({ key, connectionId }));

      manager.remove('10.0.0.1:16127');

      // The loss names the connection too, so a requester can tell a loss of the
      // socket it is waiting on from one it has already replaced.
      expect(lost).to.deep.equal([{ key: '10.0.0.1:16127', connectionId: peer.connectionId }]);
    });

    it('a reconnect is a different connection', () => {
      const first = createMockWs('10.0.0.1', '16127');
      manager.add(first, '10.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });
      const firstConnection = manager.get('10.0.0.1:16127').connectionId;
      manager.remove('10.0.0.1:16127');

      // Same address, new socket.
      const second = createMockWs('10.0.0.1', '16127');
      manager.add(second, '10.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });
      const secondConnection = manager.get('10.0.0.1:16127').connectionId;

      expect(secondConnection).to.not.equal(firstConnection);
    });

    // The announcement says a connection ended. It does NOT say whether anyone
    // was waiting on it, because this manager is not the one that knows: the
    // requester holds that record, and a manager that answered from its own
    // copy of it stayed silent exactly when the two disagreed - which is every
    // duplicate-peer replacement, where remove() never runs at all.
    it('announces a loss whether or not a sync was riding on the connection', () => {
      const ws = createMockWs('10.0.0.1', '16127');
      manager.add(ws, '10.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });
      const peer = manager.get('10.0.0.1:16127');
      const lost = [];
      manager.on('peerDisconnected', (key, connectionId) => lost.push({ key, connectionId }));

      manager.remove('10.0.0.1:16127');

      expect(lost, 'nothing was asked of it, and its loss still happened')
        .to.deep.equal([{ key: '10.0.0.1:16127', connectionId: peer.connectionId }]);
    });

    it('a connection replaced by a fresh dial is announced as lost', () => {
      const first = createMockWs('10.0.0.3', '16127');
      manager.add(first, '10.0.0.3', '16127', { source: PEER_SOURCE.RANDOM });
      const firstConnection = manager.get('10.0.0.3:16127').connectionId;
      const lost = [];
      manager.on('peerDisconnected', (key, connectionId) => lost.push({ key, connectionId }));

      // Same address dials again. remove() never runs, the key never leaves the
      // map and the count does not move - and the request written into the old
      // socket is as dead as one whose peer went away.
      const second = createMockWs('10.0.0.3', '16127');
      manager.add(second, '10.0.0.3', '16127', { source: PEER_SOURCE.RANDOM });

      expect(lost, 'a replaced connection died in silence')
        .to.deep.equal([{ key: '10.0.0.3:16127', connectionId: firstConnection }]);
    });
  });

  describe('dropAllConnections', () => {
    function addPeers(mgr, prefix, n = 12) {
      const peers = [];
      for (let i = 0; i < n; i += 1) {
        const ip = `${prefix}.${i}.0.1`;
        peers.push(mgr.add(createMockWs(ip), ip, '16127', { source: PEER_SOURCE.RANDOM }));
      }
      return peers;
    }

    beforeEach(() => {
      manager.allowConnections();
    });

    it('closes every connection as dead and keeps accepting new ones', () => {
      const peers = addPeers(manager, '10');

      expect(manager.dropAllConnections()).to.equal(12);

      expect(manager.getNumberOfPeers()).to.equal(0);
      expect(manager.acceptingConnections).to.equal(true);
      peers.forEach((peer) => {
        sinon.assert.calledOnceWithExactly(peer.ws.close, CLOSE_CODES.DEAD_CONNECTION, 'address moved');
      });
    });

    it('reports the fall as this node\'s own teardown', () => {
      const falls = [];
      manager.on('peersBelowThreshold', (count, info) => falls.push(info));
      addPeers(manager, '10');

      manager.dropAllConnections();

      expect(falls).to.have.lengthOf(1);
      expect(falls[0].deliberate).to.equal(true);
    });

    it('re-arms the threshold, so it fires again once the set is rebuilt', () => {
      const crossings = [];
      manager.on('peerThresholdReached', (count) => crossings.push(count));
      addPeers(manager, '10');

      manager.dropAllConnections();
      addPeers(manager, '11');

      expect(crossings).to.deep.equal([12, 12]);
    });
  });

  // A node that syncs from itself learns nothing it does not already hold, and
  // this asks for a fixed small number of peers - so drawing self spends one of
  // very few attempts on a guaranteed non-answer. On a small fleet that is the
  // difference between the spawner starting and never starting: observed, a
  // node asked its own address, timed out at zero completions, and never
  // published SPAWNER_READY.
  describe('getEligibleSyncPeers', () => {
    // A current build: it can refuse, so it is asked whatever its uptime.
    const eligible = (m, ip) => {
      const ws = createMockWs(ip, '16127');
      const peer = m.add(ws, ip, '16127', { source: PEER_SOURCE.RANDOM });
      peer.remoteCapabilities.add('appStateSync');
      peer.remoteCapabilities.add('appStateSyncRefusal');
      return peer;
    };

    // A build that answers a request it cannot serve with an empty batch, which
    // reads as a completed survey of an empty network.
    const legacy = (m, ip, uptimeSeconds) => {
      const ws = createMockWs(ip, '16127');
      const peer = m.add(ws, ip, '16127', { source: PEER_SOURCE.RANDOM });
      peer.remoteCapabilities.add('appStateSync');
      peer.remoteFluxUptime = uptimeSeconds;
      return peer;
    };

    it('never offers this node its own address', () => {
      eligible(manager, '10.0.0.1');
      eligible(manager, '10.0.0.2');
      manager.setOwnSocketAddress('10.0.0.1:16127');

      const keys = manager.getEligibleSyncPeers().map((p) => p.key);

      expect(keys, 'a node was offered itself to sync from').to.not.include('10.0.0.1:16127');
      expect(keys).to.include('10.0.0.2:16127');
    });

    it('offers every peer when this node does not know its own address yet', () => {
      eligible(manager, '10.0.0.1');
      eligible(manager, '10.0.0.2');

      expect(manager.getEligibleSyncPeers()).to.have.lengthOf(2);
    });

    // There is no uptime bar any more. It was 7500 seconds - the same 125
    // minutes as the block fallback - so it only ever admitted peers that had
    // already become authoritative the slow way, and it was read from a header
    // the peer sets itself. A node that has just started is now asked like any
    // other, and answers for itself: it refuses if it has not caught up.
    it('offers a peer that has only just started but can refuse', () => {
      const peer = eligible(manager, '10.0.0.1');
      peer.remoteFluxUptime = 1;

      expect(manager.getEligibleSyncPeers().map((p) => p.key)).to.deep.equal(['10.0.0.1:16127']);
    });

    it('offers a peer that can refuse and never said how long it had been up', () => {
      const peer = eligible(manager, '10.0.0.1');
      peer.remoteFluxUptime = null;

      expect(manager.getEligibleSyncPeers().map((p) => p.key)).to.deep.equal(['10.0.0.1:16127']);
    });

    // THE MIXED FLEET. An older build cannot say it has nothing worth
    // surveying: it answers with an empty batch, and the asker counts that as
    // one of the three peers it needs. Asking young ones would put the original
    // defect back during exactly the window that makes it likely - a rolling
    // upgrade, when a great many nodes are young at once.
    it('does not offer a young peer that cannot refuse', () => {
      legacy(manager, '10.0.0.1', 60);

      expect(manager.getEligibleSyncPeers()).to.have.lengthOf(0);
    });

    it('offers an old peer that cannot refuse, because it has caught up by the slow road', () => {
      legacy(manager, '10.0.0.1', 8000);

      expect(manager.getEligibleSyncPeers().map((p) => p.key)).to.deep.equal(['10.0.0.1:16127']);
    });

    it('does not offer a peer that cannot refuse and never said how long it had been up', () => {
      legacy(manager, '10.0.0.1', null);

      expect(manager.getEligibleSyncPeers()).to.have.lengthOf(0);
    });

    // Which peers have been asked, and how they answered, belongs to whoever
    // issued the requests and holds their deadlines. The manager offers every
    // connected peer that could serve one and asks that owner whether an
    // arriving answer is still wanted.
    // THE WINDOW AFTER EVERY PING. pingAll() pings the whole fleet in one loop,
    // so when a ping in flight counted as a missed pong, EVERY peer failed this
    // bar at the same moment and the pool went empty once per ping interval
    // however healthy the fleet was. A sync reconcile landing in that window was
    // told there was nobody to ask, and left its slot empty with nothing to
    // re-examine it - which stranded a state sync outright (suite 83, test 9).
    it('still offers every peer immediately after pinging all of them', () => {
      eligible(manager, '10.0.0.1');
      eligible(manager, '10.0.0.2');

      manager.pingAll();

      const keys = manager.getEligibleSyncPeers().map((p) => p.key).sort();
      expect(keys, 'pinging the fleet emptied the pool of peers to sync from').to.deep.equal(['10.0.0.1:16127', '10.0.0.2:16127']);
    });

    // And the bar still bites when a pong is genuinely missed: the second ping
    // goes out with the first still unanswered, which is one real miss.
    it('does not offer a peer that left a ping unanswered for a whole interval', () => {
      const silent = eligible(manager, '10.0.0.1');
      const answering = eligible(manager, '10.0.0.2');

      manager.pingAll();
      answering.onPongReceived();
      manager.pingAll();

      expect(silent.missedPongs, 'a genuinely missed pong was not counted').to.equal(1);
      expect(manager.getEligibleSyncPeers().map((p) => p.key)).to.deep.equal(['10.0.0.2:16127']);
    });

    it('offers every capable peer, leaving who has been asked to the asker', () => {
      eligible(manager, '10.0.0.1');
      eligible(manager, '10.0.0.2');

      const keys = manager.getEligibleSyncPeers().map((p) => p.key).sort();
      expect(keys).to.deep.equal(['10.0.0.1:16127', '10.0.0.2:16127']);
    });
  });

  describe('getPolicyCapablePeers', () => {
    const withCapabilities = (m, ip, capabilities) => {
      const ws = createMockWs(ip, '16127');
      const peer = m.add(ws, ip, '16127', { source: PEER_SOURCE.RANDOM });
      capabilities.forEach((capability) => peer.remoteCapabilities.add(capability));
      return peer;
    };

    it('offers only the peers that speak the protocol', () => {
      // A peer without it has no handler for the ask, so including it buys a deadline's
      // wait for a reply that cannot come.
      withCapabilities(manager, '10.0.0.1', ['policyBundle']);
      withCapabilities(manager, '10.0.0.2', ['appStateSync']);
      withCapabilities(manager, '10.0.0.3', []);

      expect(manager.getPolicyCapablePeers().map((p) => p.key)).to.deep.equal(['10.0.0.1:16127']);
    });

    it('never offers this node its own address', () => {
      withCapabilities(manager, '10.0.0.1', ['policyBundle']);
      withCapabilities(manager, '10.0.0.2', ['policyBundle']);
      manager.setOwnSocketAddress('10.0.0.1:16127');

      expect(manager.getPolicyCapablePeers().map((p) => p.key)).to.deep.equal(['10.0.0.2:16127']);
    });

    it('answers empty rather than everything when nobody speaks it', () => {
      // The first node of a rollout. Empty means "nobody to ask", which the store treats
      // differently from "everybody was asked and had nothing".
      withCapabilities(manager, '10.0.0.1', ['appStateSync']);
      expect(manager.getPolicyCapablePeers()).to.deep.equal([]);
    });
  });

  describe('has / get', () => {
    it('should return true/peer for existing key', () => {
      const ws = createMockWs('10.0.0.1', '16127');
      const peer = manager.add(ws, '10.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });

      expect(manager.has('10.0.0.1:16127')).to.equal(true);
      expect(manager.get('10.0.0.1:16127')).to.equal(peer);
    });

    it('should return false/undefined for non-existent key', () => {
      expect(manager.has('1.2.3.4:16127')).to.equal(false);
      expect(manager.get('1.2.3.4:16127')).to.equal(undefined);
    });
  });

  describe('iteration', () => {
    beforeEach(() => {
      manager.add(createMockWs('10.0.0.1', '16127'), '10.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });
      manager.add(createMockWs('10.0.0.2', '16127'), '10.0.0.2', '16127', { source: PEER_SOURCE.RANDOM });
      manager.add(createMockWs('10.0.0.3', '16127'), '10.0.0.3', '16127', { source: PEER_SOURCE.INBOUND });
    });

    it('outboundValues should yield only outbound peers', () => {
      const outbound = [...manager.outboundValues()];
      expect(outbound).to.have.lengthOf(2);
      outbound.forEach((p) => expect(p.direction).to.equal('outbound'));
    });

    it('inboundValues should yield only inbound peers', () => {
      const inbound = [...manager.inboundValues()];
      expect(inbound).to.have.lengthOf(1);
      inbound.forEach((p) => expect(p.direction).to.equal('inbound'));
    });

    it('allValues should yield all peers', () => {
      const all = [...manager.allValues()];
      expect(all).to.have.lengthOf(3);
    });
  });

  describe('counts', () => {
    it('should return correct outboundCount, inboundCount, getNumberOfPeers', () => {
      expect(manager.outboundCount).to.equal(0);
      expect(manager.inboundCount).to.equal(0);
      expect(manager.getNumberOfPeers()).to.equal(0);

      manager.add(createMockWs('10.0.0.1', '16127'), '10.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });
      manager.add(createMockWs('10.0.0.2', '16127'), '10.0.0.2', '16127', { source: PEER_SOURCE.INBOUND });
      manager.add(createMockWs('10.0.0.3', '16127'), '10.0.0.3', '16127', { source: PEER_SOURCE.RANDOM });

      expect(manager.outboundCount).to.equal(2);
      expect(manager.inboundCount).to.equal(1);
      expect(manager.getNumberOfPeers()).to.equal(3);
    });
  });

  describe('pingAll', () => {
    it('should call ping() on each peer', () => {
      const ws1 = createMockWs('10.0.0.1', '16127');
      const ws2 = createMockWs('10.0.0.2', '16127');
      ws1.readyState = WebSocket.OPEN;
      ws2.readyState = WebSocket.OPEN;

      manager.add(ws1, '10.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });
      manager.add(ws2, '10.0.0.2', '16127', { source: PEER_SOURCE.INBOUND });

      manager.pingAll();

      sinon.assert.calledOnce(ws1.ping);
      sinon.assert.calledOnce(ws2.ping);
    });
  });

  describe('onPingSent auto-close', () => {
    it('should close the connection when missedPongs reaches 3', () => {
      const ws = createMockWs('10.0.0.1', '16127');
      const peer = manager.add(ws, '10.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });

      peer.onPingSent(); // in flight, missedPongs = 0
      peer.onPingSent(); // missedPongs = 1
      peer.onPingSent(); // missedPongs = 2
      sinon.assert.notCalled(ws.close);

      peer.onPingSent(); // missedPongs = 3 — should terminate
      sinon.assert.calledOnce(ws.terminate);
    });

    it('should not close if pongs are received', () => {
      const ws = createMockWs('10.0.0.1', '16127');
      const peer = manager.add(ws, '10.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });

      peer.onPingSent(); // missedPongs = 1
      peer.onPingSent(); // missedPongs = 2
      peer.onPongReceived(); // missedPongs = 0
      peer.onPingSent(); // missedPongs = 1
      peer.onPingSent(); // missedPongs = 2
      sinon.assert.notCalled(ws.close);
    });
  });

  describe('trackDisconnect / isUnstable', () => {
    it('should mark node unstable after threshold disconnects', () => {
      for (let i = 0; i < 5; i += 1) {
        manager.trackDisconnect('10.0.0.1', '16127');
      }

      expect(manager.isUnstable('10.0.0.1', '16127')).to.equal(true);
    });

    it('should not be unstable below threshold', () => {
      for (let i = 0; i < 4; i += 1) {
        manager.trackDisconnect('10.0.0.1', '16127');
      }

      expect(manager.isUnstable('10.0.0.1', '16127')).to.equal(false);
    });

    it('should return false when no tracking data exists', () => {
      expect(manager.isUnstable('10.0.0.1', '16127')).to.equal(false);
    });

    it('should return false when window expired', () => {
      // Manually set entry with expired window
      manager.setUnstableEntry('10.0.0.1:16127', {
        disconnects: 10,
        firstDisconnect: Date.now() - (3 * 60 * 60 * 1000), // 3 hours ago (beyond 2h window)
      });

      expect(manager.isUnstable('10.0.0.1', '16127')).to.equal(false);
      // Should also clean up expired entry
      expect(manager.hasUnstableEntry('10.0.0.1:16127')).to.equal(false);
    });

    it('trackDisconnect should reset when window expires', () => {
      manager.setUnstableEntry('10.0.0.1:16127', {
        disconnects: 10,
        firstDisconnect: Date.now() - (3 * 60 * 60 * 1000),
      });

      manager.trackDisconnect('10.0.0.1', '16127');

      const entry = manager.getUnstableEntry('10.0.0.1:16127');
      expect(entry.disconnects).to.equal(1);
    });
  });

  describe('waitForPeers', () => {
    it('answers at once while a peer is held', async () => {
      manager.add(createMockWs('10.0.0.1', '16127'), '10.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });

      expect(await manager.waitForPeers(1000)).to.equal(true);
    });

    it('answers when the first peer arrives', async () => {
      const waiting = manager.waitForPeers(60_000);
      manager.add(createMockWs('10.0.0.1', '16127'), '10.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });

      expect(await waiting).to.equal(true);
    });

    it('answers false once the bound passes with nobody held', async () => {
      const clock = sinon.useFakeTimers();
      const waiting = manager.waitForPeers(5000);
      await clock.tickAsync(5000);
      clock.restore();

      expect(await waiting).to.equal(false);
    });
  });

  describe('numberOfFluxNodes', () => {
    it('reads the fleet size from its source once one is set', () => {
      manager.numberOfFluxNodes = 3;
      manager.setFleetSizeSource(() => 42);

      expect(manager.numberOfFluxNodes).to.equal(42);
    });
  });

  describe('getRandomPeer', () => {
    it('returns a held peer whichever direction its label carries', () => {
      // Direction-free on purpose: the outbound label is a dial-race
      // outcome, and a node holding only inbound-labelled pairs is fully
      // peered — it must still be able to pick a peer to ask.
      manager.add(createMockWs('10.0.0.3', '16127'), '10.0.0.3', '16127', { source: PEER_SOURCE.INBOUND });
      const peer = manager.getRandomPeer();
      expect(peer).to.be.instanceOf(FluxPeerSocket);
      expect(peer.key).to.equal('10.0.0.3:16127');
    });

    it('never returns an ephemeral connection', () => {
      manager.addEphemeral(createMockWs('50.0.0.1', '16127'), '50.0.0.1', '16127');
      expect(manager.getRandomPeer()).to.equal(null);
    });

    it('should return null when no peers at all', () => {
      expect(manager.getRandomPeer()).to.equal(null);
    });
  });

  describe('findByIp', () => {
    beforeEach(() => {
      manager.add(createMockWs('10.0.0.1', '16127'), '10.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });
      manager.add(createMockWs('10.0.0.1', '16128'), '10.0.0.1', '16128', { source: PEER_SOURCE.INBOUND });
      manager.add(createMockWs('10.0.0.2', '16127'), '10.0.0.2', '16127', { source: PEER_SOURCE.RANDOM });
    });

    it('should find all peers matching IP when no direction filter', () => {
      const results = manager.findByIp('10.0.0.1');
      expect(results).to.have.lengthOf(2);
      results.forEach((p) => expect(p.ip).to.equal('10.0.0.1'));
    });

    it('should filter by direction when specified', () => {
      const outbound = manager.findByIp('10.0.0.1', 'outbound');
      expect(outbound).to.have.lengthOf(1);
      expect(outbound[0].direction).to.equal('outbound');

      const inbound = manager.findByIp('10.0.0.1', 'inbound');
      expect(inbound).to.have.lengthOf(1);
      expect(inbound[0].direction).to.equal('inbound');
    });

    it('should return empty array when no match', () => {
      const results = manager.findByIp('99.99.99.99');
      expect(results).to.deep.equal([]);
    });
  });

  describe('allPeersDown', () => {
    it('should return true when empty', () => {
      expect(manager.allPeersDown()).to.equal(true);
    });

    it('should return false when peers exist', () => {
      manager.add(createMockWs('10.0.0.1', '16127'), '10.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });
      expect(manager.allPeersDown()).to.equal(false);
    });
  });

  describe('getStats', () => {
    it('should return correct diagnostics', () => {
      const ws1 = createMockWs('10.0.0.1', '16127');
      const ws2 = createMockWs('10.0.0.2', '16127');
      const ws3 = createMockWs('10.0.0.3', '16127');

      manager.add(ws1, '10.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });
      const peer2 = manager.add(ws2, '10.0.0.2', '16127', { source: PEER_SOURCE.INBOUND });
      manager.add(ws3, '10.0.0.3', '16127', { source: PEER_SOURCE.RANDOM });

      // Make one peer dead
      peer2.missedPongs = 5;

      // Add an unstable entry
      manager.trackDisconnect('10.0.0.5', '16127');

      const stats = manager.getStats();
      expect(stats).to.deep.equal({
        inbound: 1,
        outbound: 2,
        total: 3,
        dead: 1,
        unstable: 1,
        ephemeralRefusals: 0,
        peerTopology: 0,
      });
    });

    it('should return zeroes when empty', () => {
      const stats = manager.getStats();
      expect(stats).to.deep.equal({
        inbound: 0,
        outbound: 0,
        total: 0,
        dead: 0,
        unstable: 0,
        ephemeralRefusals: 0,
        peerTopology: 0,
      });
    });
  });

  describe('reset', () => {
    it('should empty everything', () => {
      manager.add(createMockWs('10.0.0.1', '16127'), '10.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });
      manager.add(createMockWs('10.0.0.2', '16127'), '10.0.0.2', '16127', { source: PEER_SOURCE.INBOUND });
      manager.trackDisconnect('10.0.0.4', '16127');

      manager.reset();

      expect(manager.getNumberOfPeers()).to.equal(0);
      expect(manager.outboundCount).to.equal(0);
      expect(manager.inboundCount).to.equal(0);
      expect(manager.unstableCount).to.equal(0);
    });
  });

  describe('broadcast', () => {
    it('does not send to a peer that links while the sends are under way', async () => {
      const out = createMockWs('10.0.0.1', '16127');
      out.readyState = 1;
      manager.add(out, '10.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });

      const sending = manager.broadcast('hello', { delayMs: 1 });
      const late = createMockWs('10.0.0.2', '16127');
      late.readyState = 1;
      manager.add(late, '10.0.0.2', '16127', { source: PEER_SOURCE.INBOUND });
      await sending;

      sinon.assert.calledOnce(out.send);
      sinon.assert.notCalled(late.send);
    });

    it('should send data to all peers when no direction specified', async () => {
      const ws1 = createMockWs('10.0.0.1', '16127');
      const ws2 = createMockWs('10.0.0.2', '16127');
      const ws3 = createMockWs('10.0.0.3', '16127');
      ws1.readyState = 1; // WebSocket.OPEN
      ws2.readyState = 1;
      ws3.readyState = 1;
      manager.add(ws1, '10.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });
      manager.add(ws2, '10.0.0.2', '16127', { source: PEER_SOURCE.INBOUND });
      manager.add(ws3, '10.0.0.3', '16127', { source: PEER_SOURCE.RANDOM });

      await manager.broadcast('hello');

      sinon.assert.calledOnce(ws1.send);
      sinon.assert.calledOnce(ws2.send);
      sinon.assert.calledOnce(ws3.send);
    });

    it('should send only to outbound when direction is outbound', async () => {
      const ws1 = createMockWs('10.0.0.1', '16127');
      const ws2 = createMockWs('10.0.0.2', '16127');
      ws1.readyState = 1;
      ws2.readyState = 1;
      manager.add(ws1, '10.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });
      manager.add(ws2, '10.0.0.2', '16127', { source: PEER_SOURCE.INBOUND });

      await manager.broadcast('hello', { direction: 'outbound' });

      sinon.assert.calledOnce(ws1.send);
      sinon.assert.notCalled(ws2.send);
    });

    it('should send only to inbound when direction is inbound', async () => {
      const ws1 = createMockWs('10.0.0.1', '16127');
      const ws2 = createMockWs('10.0.0.2', '16127');
      ws1.readyState = 1;
      ws2.readyState = 1;
      manager.add(ws1, '10.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });
      manager.add(ws2, '10.0.0.2', '16127', { source: PEER_SOURCE.INBOUND });

      await manager.broadcast('hello', { direction: 'inbound' });

      sinon.assert.notCalled(ws1.send);
      sinon.assert.calledOnce(ws2.send);
    });

    it('should skip excluded peer', async () => {
      const ws1 = createMockWs('10.0.0.1', '16127');
      const ws2 = createMockWs('10.0.0.2', '16127');
      ws1.readyState = 1;
      ws2.readyState = 1;
      manager.add(ws1, '10.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });
      manager.add(ws2, '10.0.0.2', '16127', { source: PEER_SOURCE.RANDOM });

      await manager.broadcast('hello', { exclude: '10.0.0.1:16127' });

      sinon.assert.notCalled(ws1.send);
      sinon.assert.calledOnce(ws2.send);
    });

    it('should close peer with correct code on send failure', async () => {
      const ws1 = createMockWs('10.0.0.1', '16127');
      const ws2 = createMockWs('10.0.0.2', '16127');
      ws1.readyState = WebSocket.CLOSED; // will fail to send
      ws2.readyState = 1;
      manager.add(ws1, '10.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });
      manager.add(ws2, '10.0.0.2', '16127', { source: PEER_SOURCE.INBOUND });

      await manager.broadcast('hello');

      // outbound peer closed with 4009
      sinon.assert.calledOnce(ws1.close);
      sinon.assert.calledWith(ws1.close, 4009, 'send failure');
      // inbound peer sent successfully
      sinon.assert.calledOnce(ws2.send);
    });

    it('should close inbound peer with 4010 on send failure', async () => {
      const ws1 = createMockWs('10.0.0.1', '16127');
      ws1.readyState = WebSocket.CLOSED;
      manager.add(ws1, '10.0.0.1', '16127', { source: PEER_SOURCE.INBOUND });

      await manager.broadcast('hello');

      sinon.assert.calledOnce(ws1.close);
      sinon.assert.calledWith(ws1.close, 4010, 'send failure');
    });

    it('should send only to peers advertising the required capability', async () => {
      const ws1 = createMockWs('10.0.0.1', '16127');
      const ws2 = createMockWs('10.0.0.2', '16127');
      const ws3 = createMockWs('10.0.0.3', '16127');
      ws1.readyState = 1;
      ws2.readyState = 1;
      ws3.readyState = 1;
      manager.add(ws1, '10.0.0.1', '16127', { source: PEER_SOURCE.RANDOM, remoteCapabilities: ['appInstallingClaims'] });
      manager.add(ws2, '10.0.0.2', '16127', { source: PEER_SOURCE.INBOUND });
      manager.add(ws3, '10.0.0.3', '16127', { source: PEER_SOURCE.INBOUND, remoteCapabilities: ['appInstallingClaims', 'binaryMessages'] });

      await manager.broadcast('hello', { requireCapability: 'appInstallingClaims' });

      sinon.assert.calledOnce(ws1.send);
      sinon.assert.notCalled(ws2.send);
      sinon.assert.calledOnce(ws3.send);
    });

    // The complement of the gate above, and the two together are what let a
    // message and its capability-gated replacement reach disjoint sets: the
    // spawner sends the v1 installing announce with excludeCapability and the v2
    // claim with requireCapability, so no peer receives both for one install.
    it('should skip peers advertising the excluded capability', async () => {
      const ws1 = createMockWs('10.0.0.1', '16127');
      const ws2 = createMockWs('10.0.0.2', '16127');
      const ws3 = createMockWs('10.0.0.3', '16127');
      ws1.readyState = 1;
      ws2.readyState = 1;
      ws3.readyState = 1;
      manager.add(ws1, '10.0.0.1', '16127', { source: PEER_SOURCE.RANDOM, remoteCapabilities: ['appInstallingClaims'] });
      manager.add(ws2, '10.0.0.2', '16127', { source: PEER_SOURCE.INBOUND });
      manager.add(ws3, '10.0.0.3', '16127', { source: PEER_SOURCE.INBOUND, remoteCapabilities: ['binaryMessages'] });

      await manager.broadcast('hello', { excludeCapability: 'appInstallingClaims' });

      sinon.assert.notCalled(ws1.send);
      sinon.assert.calledOnce(ws2.send);
      // Another capability is not this one.
      sinon.assert.calledOnce(ws3.send);
    });
  });

  describe('getIpGroup', () => {
    it('should return first two octets', () => {
      expect(FluxPeerManager.getIpGroup('192.168.1.1')).to.equal('192.168');
      expect(FluxPeerManager.getIpGroup('10.0.0.1')).to.equal('10.0');
      expect(FluxPeerManager.getIpGroup('172.16.5.200')).to.equal('172.16');
    });

    it('should return ip as-is for non-standard formats', () => {
      expect(FluxPeerManager.getIpGroup('localhost')).to.equal('localhost');
    });
  });

  describe('IP group tracking', () => {
    it('should track IP groups on add and remove', () => {
      const ws1 = createMockWs('192.168.1.1', '16127');
      const ws2 = createMockWs('192.168.1.2', '16128');
      manager.add(ws1, '192.168.1.1', '16127', { source: PEER_SOURCE.RANDOM });
      manager.add(ws2, '192.168.1.2', '16128', { source: PEER_SOURCE.RANDOM });

      expect(manager.isIpGroupConnected('192.168', 'outbound')).to.equal(true);
      expect(manager.isIpGroupConnected('192.168', 'inbound')).to.equal(false);
      expect(manager.getUniqueIpCount('outbound')).to.equal(2);

      manager.remove('192.168.1.1:16127');

      expect(manager.isIpGroupConnected('192.168', 'outbound')).to.equal(true); // still have .1.2
      expect(manager.getUniqueIpCount('outbound')).to.equal(1);

      manager.remove('192.168.1.2:16128');

      expect(manager.isIpGroupConnected('192.168', 'outbound')).to.equal(false);
      expect(manager.getUniqueIpCount('outbound')).to.equal(0);
    });

    it('should track different directions independently', () => {
      manager.add(createMockWs('10.0.0.1', '16127'), '10.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });
      manager.add(createMockWs('10.0.0.2', '16127'), '10.0.0.2', '16127', { source: PEER_SOURCE.INBOUND });

      expect(manager.isIpGroupConnected('10.0', 'outbound')).to.equal(true);
      expect(manager.isIpGroupConnected('10.0', 'inbound')).to.equal(true);
      expect(manager.getUniqueIpCount('outbound')).to.equal(1);
      expect(manager.getUniqueIpCount('inbound')).to.equal(1);
    });

    it('getConnectedIpGroups should return set of groups', () => {
      manager.add(createMockWs('10.0.0.1', '16127'), '10.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });
      manager.add(createMockWs('172.16.0.1', '16127'), '172.16.0.1', '16127', { source: PEER_SOURCE.RANDOM });
      manager.add(createMockWs('192.168.1.1', '16127'), '192.168.1.1', '16127', { source: PEER_SOURCE.INBOUND });

      const outGroups = manager.getConnectedIpGroups('outbound');
      expect(outGroups).to.deep.equal(new Set(['10.0', '172.16']));

      const inGroups = manager.getConnectedIpGroups('inbound');
      expect(inGroups).to.deep.equal(new Set(['192.168']));
    });
  });

  describe('needsMorePeers', () => {
    it('should return true when below max count', () => {
      expect(manager.needsMorePeers('outbound')).to.equal(true);
    });

    it('should return true when at max count but below unique IP threshold', () => {
      // Add 14 outbound peers all from same IP (different ports)
      for (let i = 0; i < 14; i += 1) {
        const port = String(16_127 + i);
        manager.add(createMockWs('10.0.0.1', port), '10.0.0.1', port, { source: PEER_SOURCE.RANDOM });
      }
      expect(manager.outboundCount).to.equal(14);
      expect(manager.getUniqueIpCount('outbound')).to.equal(1);
      // Still needs more because uniqueIps (1) < minUniqueIps (9)
      expect(manager.needsMorePeers('outbound')).to.equal(true);
    });

    it('should return false when both thresholds met', () => {
      // Add 14 outbound peers with 9+ unique IPs
      for (let i = 0; i < 14; i += 1) {
        const ip = `10.${i}.0.1`;
        const port = '16127';
        manager.add(createMockWs(ip, port), ip, port, { source: PEER_SOURCE.RANDOM });
      }
      expect(manager.outboundCount).to.equal(14);
      expect(manager.getUniqueIpCount('outbound')).to.equal(14);
      expect(manager.needsMorePeers('outbound')).to.equal(false);
    });

    it('should use custom thresholds', () => {
      manager.add(createMockWs('10.0.0.1', '16127'), '10.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });
      manager.add(createMockWs('10.1.0.1', '16127'), '10.1.0.1', '16127', { source: PEER_SOURCE.RANDOM });

      expect(manager.needsMorePeers('outbound', { maxCount: 2, minUniqueIps: 2 })).to.equal(false);
      expect(manager.needsMorePeers('outbound', { maxCount: 3, minUniqueIps: 2 })).to.equal(true);
    });
  });

  describe('canAcceptPeer', () => {
    it('should reject already connected peer', () => {
      manager.add(createMockWs('10.0.0.1', '16127'), '10.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });
      expect(manager.canAcceptPeer('10.0.0.1', '16127', 'outbound', '192.168')).to.equal(false);
    });

    it('should reject peer in same IP group as self', () => {
      expect(manager.canAcceptPeer('192.168.1.5', '16127', 'outbound', '192.168')).to.equal(false);
    });

    it('should reject peer whose IP group already has a connection in that direction', () => {
      manager.add(createMockWs('10.0.0.1', '16127'), '10.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });
      // Same /16 group (10.0), different IP
      expect(manager.canAcceptPeer('10.0.0.2', '16127', 'outbound', '192.168')).to.equal(false);
    });

    it('should accept peer in different IP group with no conflicts', () => {
      manager.add(createMockWs('10.0.0.1', '16127'), '10.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });
      expect(manager.canAcceptPeer('172.16.0.1', '16127', 'outbound', '192.168')).to.equal(true);
    });

    it('should allow same IP group in different direction', () => {
      manager.add(createMockWs('10.0.0.1', '16127'), '10.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });
      // Same group but inbound direction — allowed
      expect(manager.canAcceptPeer('10.0.0.2', '16127', 'inbound', '192.168')).to.equal(true);
    });
  });


  describe('validateAndAddInbound', () => {
    it('should add valid inbound peer', () => {
      manager.numberOfFluxNodes = 10_000;
      const ws = createMockWs('8.8.8.8', '16127');
      ws.close = sinon.stub();

      manager.validateAndAddInbound(ws, '16127', createMockReq('8.8.8.8'));

      expect(manager.inboundCount).to.equal(1);
      expect(manager.has('8.8.8.8:16127')).to.equal(true);
    });

    it('keys the peer by the port the dialling node named', () => {
      manager.numberOfFluxNodes = 10_000;
      const ws = createMockWs('8.8.8.8', '16137');

      manager.validateAndAddInbound(ws, '16137', createMockReq('8.8.8.8'));

      expect(manager.has('8.8.8.8:16137')).to.equal(true);
    });

    it('should reject when max connections reached', () => {
      manager.numberOfFluxNodes = 0; // maxCon = max(4*minIncoming, 0) = 4*minIncoming
      // Fill up inbound to exceed max
      for (let i = 0; i < 200; i += 1) {
        const ip = `${100 + Math.floor(i / 256)}.${i % 256}.0.1`;
        manager.add(createMockWs(ip, '16127'), ip, '16127', { source: PEER_SOURCE.INBOUND });
      }

      const clock = sinon.useFakeTimers();
      const ws = createMockWs('8.8.8.8', '16127');
      ws.close = sinon.stub();

      manager.validateAndAddInbound(ws, '16127', createMockReq('8.8.8.8'));

      // The refusal closes the socket after a one-second pause.
      clock.tick(1000);
      sinon.assert.calledOnce(ws.close);
      sinon.assert.calledWith(ws.close, 4000, sinon.match(/Max number/));
      clock.restore();
    });

    it('should reject private IPs', () => {
      manager.numberOfFluxNodes = 10_000;
      const clock = sinon.useFakeTimers();
      const ws = createMockWs('10.0.0.1', '16127');
      ws.close = sinon.stub();

      manager.validateAndAddInbound(ws, '16127', createMockReq('10.0.0.1'));

      clock.tick(1000);
      sinon.assert.calledOnce(ws.close);
      sinon.assert.calledWith(ws.close, 4002, sinon.match(/internal IP/));
      expect(manager.inboundCount).to.equal(0);
      clock.restore();
    });

    it('should reject duplicate peers', () => {
      manager.numberOfFluxNodes = 10_000;
      const ws1 = createMockWs('8.8.8.8', '16127');
      manager.add(ws1, '8.8.8.8', '16127', { source: PEER_SOURCE.INBOUND });

      const clock = sinon.useFakeTimers();
      const ws2 = createMockWs('8.8.8.8', '16127');
      ws2.close = sinon.stub();

      manager.validateAndAddInbound(ws2, '16127', createMockReq('8.8.8.8'));

      clock.tick(1000);
      sinon.assert.calledOnce(ws2.close);
      sinon.assert.calledWith(ws2.close, CLOSE_CODES.DUPLICATE_PEER, sinon.match(/already connected/));
      expect(manager.inboundCount).to.equal(1);
      clock.restore();
    });

    it('should extract IPv4 from IPv6-mapped address', () => {
      manager.numberOfFluxNodes = 10_000;
      const ws = createMockWs('8.8.8.8', '16127');

      manager.validateAndAddInbound(ws, '16127', createMockReq('::ffff:8.8.8.8'));

      expect(manager.has('8.8.8.8:16127')).to.equal(true);
    });

    // Both ends dialed at once: this node holds its own outbound dial to the peer
    // when the peer's dial arrives. The pair keeps the one the lower address dialed.
    describe('an inbound dial crossing a held outbound one', () => {
      let held;
      let crossing;

      beforeEach(() => {
        manager.numberOfFluxNodes = 10_000;
        held = createMockWs('8.8.8.8', '16127');
        manager.add(held, '8.8.8.8', '16127', { source: PEER_SOURCE.DETERMINISTIC });
        expect(manager.get('8.8.8.8:16127').direction, 'the held connection is this node\'s dial').to.equal(DIRECTION.OUTBOUND);
        crossing = createMockWs('8.8.8.8', '16127');
      });

      it('replaces the held outbound when the peer has the lower address', () => {
        manager.setOwnSocketAddress('9.9.9.9:16127');
        const resolve = sinon.spy(manager, 'resolveCrossing');
        const heldId = manager.get('8.8.8.8:16127').connectionId;
        const lost = [];
        manager.on('peerDisconnected', (key, connectionId, how) => lost.push({ key, connectionId, how }));

        manager.validateAndAddInbound(crossing, '16127', createMockReq('8.8.8.8'));

        sinon.assert.calledOnceWithExactly(resolve, sinon.match({ key: '8.8.8.8:16127' }), DIRECTION.INBOUND);
        expect(lost, 'the closed half of a crossing is announced as one').to.deep.equal([
          { key: '8.8.8.8:16127', connectionId: heldId, how: { crossing: true } },
        ]);

        expect(manager.get('8.8.8.8:16127').direction).to.equal(DIRECTION.INBOUND);
        expect(manager.outboundCount).to.equal(0);
        expect(manager.inboundCount).to.equal(1);
        sinon.assert.calledWith(held.close, CLOSE_CODES.DUPLICATE_PEER);
        sinon.assert.notCalled(crossing.close);
      });

      it('announces no re-establishment for a crossing: the pair lost no link', () => {
        manager.setOwnSocketAddress('9.9.9.9:16127');
        manager.get('8.8.8.8:16127').lastPongTime = Date.now() - 45_000;
        const reestablished = [];
        manager.on('peerReestablished', (info) => reestablished.push(info));

        manager.validateAndAddInbound(crossing, '16127', createMockReq('8.8.8.8'));

        expect(reestablished, 'a crossing is not a reconnection of the pair').to.deep.equal([]);
        manager.remove('8.8.8.8:16127', 1006);
        manager.add(createMockWs('8.8.8.8'), '8.8.8.8', '16127', { source: PEER_SOURCE.DETERMINISTIC });
        expect(reestablished, 'a later loss and return is one').to.have.lengthOf(1);
      });

      it('refuses the inbound when this node has the lower address', (done) => {
        manager.setOwnSocketAddress('1.1.1.1:16127');
        const resolve = sinon.spy(manager, 'resolveCrossing');

        manager.validateAndAddInbound(crossing, '16127', createMockReq('8.8.8.8'));

        sinon.assert.calledOnceWithExactly(resolve, sinon.match({ key: '8.8.8.8:16127' }), DIRECTION.INBOUND);

        setTimeout(() => {
          sinon.assert.calledWith(crossing.close, CLOSE_CODES.DUPLICATE_PEER, sinon.match(/already connected/));
          sinon.assert.notCalled(held.close);
          expect(manager.get('8.8.8.8:16127').direction).to.equal(DIRECTION.OUTBOUND);
          done();
        }, 1100);
      });

      it('keeps the held outbound while this node does not know its own address', (done) => {
        manager.setOwnSocketAddress(null);

        manager.validateAndAddInbound(crossing, '16127', createMockReq('8.8.8.8'));

        setTimeout(() => {
          sinon.assert.calledWith(crossing.close, CLOSE_CODES.DUPLICATE_PEER, sinon.match(/already connected/));
          sinon.assert.notCalled(held.close);
          expect(manager.get('8.8.8.8:16127').direction).to.equal(DIRECTION.OUTBOUND);
          done();
        }, 1100);
      });
    });

    // Between Arcane nodes a connection is held from its open, while its link
    // handshake settles: a dial crossing it is resolved by the same rule, so the
    // two ends never each close the half the other keeps.
    describe('an inbound dial crossing an outbound one still in its link handshake', () => {
      let held;
      let crossing;
      let settle;

      beforeEach(() => {
        manager.numberOfFluxNodes = 10_000;
        const settles = [];
        settle = () => settles.forEach((resolve) => resolve());
        manager.linkHandshake = () => new Promise((resolve) => { settles.push(resolve); });
        held = createMockWs('8.8.8.8', '16127');
        manager.add(held, '8.8.8.8', '16127', { source: PEER_SOURCE.DETERMINISTIC });
        expect(manager.has('8.8.8.8:16127'), 'fixture: the held dial has not joined').to.equal(false);
        expect(manager.connectionTo('8.8.8.8:16127').direction, 'fixture: the held connection is this node\'s dial').to.equal(DIRECTION.OUTBOUND);
        crossing = createMockWs('8.8.8.8', '16127');
      });

      afterEach(() => {
        settle();
        manager.linkHandshake = null;
      });

      it('refuses the inbound when this node has the lower address, and keeps its own dial', (done) => {
        manager.setOwnSocketAddress('1.1.1.1:16127');

        manager.validateAndAddInbound(crossing, '16127', createMockReq('8.8.8.8'));

        setTimeout(() => {
          sinon.assert.calledWith(crossing.close, CLOSE_CODES.DUPLICATE_PEER, sinon.match(/already connected/));
          sinon.assert.notCalled(held.close);
          expect(manager.connectionTo('8.8.8.8:16127').direction).to.equal(DIRECTION.OUTBOUND);
          done();
        }, 1100);
      });

      it('takes the inbound in place of its own dial when the peer has the lower address', () => {
        manager.setOwnSocketAddress('9.9.9.9:16127');

        manager.validateAndAddInbound(crossing, '16127', createMockReq('8.8.8.8'));

        sinon.assert.calledWith(held.close, CLOSE_CODES.DUPLICATE_PEER);
        sinon.assert.notCalled(crossing.close);
        expect(manager.connectionTo('8.8.8.8:16127').direction).to.equal(DIRECTION.INBOUND);
      });
    });
  });

  // A door refusing this node under a lockout writes the certificates behind it
  // and closes before the link handshake settles.
  describe('a connection closed by a lockout door while its link handshake runs', () => {
    const certificate = JSON.stringify({ version: 1, data: { type: 'fluxnodedown', certificate: { subject: 'me:0' } } });
    const other = JSON.stringify({ version: 1, data: { type: 'fluxapprunning' } });
    let ws;

    beforeEach(() => {
      manager.linkHandshake = () => new Promise(() => {});
      ws = createMockWs('8.8.8.8');
      manager.add(ws, '8.8.8.8', '16127', { source: PEER_SOURCE.DETERMINISTIC });
      ws.onmessage({ data: certificate });
      ws.onmessage({ data: other });
    });

    afterEach(() => {
      manager.linkHandshake = null;
    });

    it('handles the certificates it was handed, and nothing else', async () => {
      ws.onclose({ code: CLOSE_CODES.LOCKED_OUT });
      await new Promise((resolve) => { setImmediate(resolve); });

      expect(manager.messageDispatcher.args.map(([msg]) => msg.data.type)).to.deep.equal(['fluxnodedown']);
      expect(manager.connectionTo('8.8.8.8:16127'), 'the connection is gone').to.equal(undefined);
    });

    it('handles nothing it held when another close ends it', async () => {
      ws.onclose({ code: CLOSE_CODES.DUPLICATE_PEER });
      await new Promise((resolve) => { setImmediate(resolve); });

      sinon.assert.notCalled(manager.messageDispatcher);
    });
  });

  describe('the crossing tie-break', () => {
    const peer = (direction, alive = true) => ({ key: '8.8.8.8:16127', direction, isAlive: alive });

    it('keeps the connection this node dialed when this node has the lower address', () => {
      manager.setOwnSocketAddress('1.1.1.1:16127');
      expect(manager.crossingSurvivor('8.8.8.8:16127')).to.equal(DIRECTION.OUTBOUND);
    });

    it('keeps the connection the peer dialed when the peer has the lower address', () => {
      manager.setOwnSocketAddress('9.9.9.9:16127');
      expect(manager.crossingSurvivor('8.8.8.8:16127')).to.equal(DIRECTION.INBOUND);
    });

    it('orders two nodes on one IP by port', () => {
      manager.setOwnSocketAddress('8.8.8.8:16137');
      expect(manager.crossingSurvivor('8.8.8.8:16127')).to.equal(DIRECTION.INBOUND);
    });

    it('names no survivor while this node does not know its own address', () => {
      manager.setOwnSocketAddress(null);
      expect(manager.crossingSurvivor('8.8.8.8:16127')).to.equal(null);
    });

    it('lets a newcomer replace a held connection that is no longer alive', () => {
      manager.setOwnSocketAddress(null);
      expect(manager.newcomerReplaces(peer(DIRECTION.INBOUND, false), DIRECTION.INBOUND)).to.equal(true);
      expect(manager.newcomerReplaces(peer(DIRECTION.OUTBOUND, false), DIRECTION.INBOUND)).to.equal(true);
    });

    it('never lets a newcomer replace a live held connection in the same direction', () => {
      manager.setOwnSocketAddress('1.1.1.1:16127');
      expect(manager.newcomerReplaces(peer(DIRECTION.OUTBOUND), DIRECTION.OUTBOUND)).to.equal(false);
      expect(manager.newcomerReplaces(peer(DIRECTION.INBOUND), DIRECTION.INBOUND)).to.equal(false);
    });

    it('settles a crossing on the same connection at both ends', () => {
      // This node at 1.1.1.1 and the peer at 8.8.8.8 each hold one of the two
      // connections when the other arrives, in either order: both keep 1.1.1.1's dial.
      manager.setOwnSocketAddress('1.1.1.1:16127');
      expect(manager.newcomerReplaces(peer(DIRECTION.INBOUND), DIRECTION.OUTBOUND), 'here, own dial beats the held inbound').to.equal(true);
      expect(manager.newcomerReplaces(peer(DIRECTION.OUTBOUND), DIRECTION.INBOUND), 'here, the held own dial stays').to.equal(false);
      const far = new FluxPeerManager();
      far.setOwnSocketAddress('8.8.8.8:16127');
      const nearPeer = (direction) => ({ key: '1.1.1.1:16127', direction, isAlive: true });
      expect(far.newcomerReplaces(nearPeer(DIRECTION.OUTBOUND), DIRECTION.INBOUND), 'there, 1.1.1.1\'s dial beats the held own dial').to.equal(true);
      expect(far.newcomerReplaces(nearPeer(DIRECTION.INBOUND), DIRECTION.OUTBOUND), 'there, the held 1.1.1.1 dial stays').to.equal(false);
    });

    it('keeps the owner\'s connection when the pair owner rule names one, the lower address\'s when it names none', () => {
      manager.setOwnSocketAddress('1.1.1.1:16127');
      const owners = new Map([['8.8.8.8:16127', 'peer'], ['9.9.9.9:16127', 'self']]);
      manager.setPairOwner((peerKey) => owners.get(peerKey) ?? null);
      expect(manager.crossingSurvivor('8.8.8.8:16127'), 'the peer owns it, though this node has the lower address').to.equal(DIRECTION.INBOUND);
      expect(manager.crossingSurvivor('9.9.9.9:16127')).to.equal(DIRECTION.OUTBOUND);
      expect(manager.crossingSurvivor('7.7.7.7:16127'), 'no owner: the lower address').to.equal(DIRECTION.OUTBOUND);
      manager.setPairOwner(null);
      expect(manager.crossingSurvivor('8.8.8.8:16127')).to.equal(DIRECTION.OUTBOUND);
    });

    it('settles an owned pair on the owner\'s connection at both ends, whichever end has the lower address', () => {
      // 8.8.8.8 owns the pair: here it is the peer, there it is the node itself.
      manager.setOwnSocketAddress('1.1.1.1:16127');
      manager.setPairOwner(() => 'peer');
      expect(manager.newcomerReplaces(peer(DIRECTION.OUTBOUND), DIRECTION.INBOUND), 'here, the owner\'s dial replaces the held own dial').to.equal(true);
      expect(manager.newcomerReplaces(peer(DIRECTION.INBOUND), DIRECTION.OUTBOUND), 'here, the held owner\'s dial stays').to.equal(false);
      const far = new FluxPeerManager();
      far.setOwnSocketAddress('8.8.8.8:16127');
      far.setPairOwner(() => 'self');
      const nearPeer = (direction) => ({ key: '1.1.1.1:16127', direction, isAlive: true });
      expect(far.newcomerReplaces(nearPeer(DIRECTION.INBOUND), DIRECTION.OUTBOUND), 'there, its own dial replaces the held one').to.equal(true);
      expect(far.newcomerReplaces(nearPeer(DIRECTION.OUTBOUND), DIRECTION.INBOUND), 'there, its own held dial stays').to.equal(false);
    });
  });

  describe('resolveCrossing: one report per crossing', () => {
    const held = (direction, alive = true) => ({ key: '8.8.8.8:16127', direction, isAlive: alive });

    afterEach(() => {
      sinon.restore();
    });

    // Every way a crossing settles: which path decides it, and which side of the
    // peer this node's address falls on.
    const outcomes = [
      { own: '1.1.1.1:16127', newcomer: DIRECTION.OUTBOUND, held: DIRECTION.INBOUND, replaces: true, kept: DIRECTION.OUTBOUND },
      { own: '1.1.1.1:16127', newcomer: DIRECTION.INBOUND, held: DIRECTION.OUTBOUND, replaces: false, kept: DIRECTION.OUTBOUND },
      { own: '9.9.9.9:16127', newcomer: DIRECTION.INBOUND, held: DIRECTION.OUTBOUND, replaces: true, kept: DIRECTION.INBOUND },
      { own: '9.9.9.9:16127', newcomer: DIRECTION.OUTBOUND, held: DIRECTION.INBOUND, replaces: false, kept: DIRECTION.INBOUND },
    ];
    outcomes.forEach((o) => {
      it(`reports once when the ${o.newcomer} path keeps the ${o.kept} connection`, () => {
        manager.setOwnSocketAddress(o.own);
        const info = sinon.stub(log, 'info');
        const count = sinon.stub(fluxEventBus, 'count');

        expect(manager.resolveCrossing(held(o.held), o.newcomer)).to.equal(o.replaces);

        sinon.assert.calledOnceWithExactly(info, `Crossing connections with 8.8.8.8:16127: keeping the ${o.kept} one, dialed by the lower address`);
        sinon.assert.calledOnceWithExactly(count, 'peers:crossing', o.kept);
      });
    });

    it('says why the held connection stays while this node does not know its own address', () => {
      manager.setOwnSocketAddress(null);
      const info = sinon.stub(log, 'info');
      const count = sinon.stub(fluxEventBus, 'count');

      expect(manager.resolveCrossing(held(DIRECTION.INBOUND), DIRECTION.OUTBOUND)).to.equal(false);

      sinon.assert.calledOnceWithExactly(info, 'Crossing connections with 8.8.8.8:16127: keeping the inbound one, held, as this node does not know its own address');
      sinon.assert.calledOnceWithExactly(count, 'peers:crossing', DIRECTION.INBOUND);
    });

    it('reports nothing when the two are not a crossing', () => {
      manager.setOwnSocketAddress('1.1.1.1:16127');
      const info = sinon.stub(log, 'info');
      const count = sinon.stub(fluxEventBus, 'count');

      expect(manager.resolveCrossing(held(DIRECTION.INBOUND, false), DIRECTION.OUTBOUND), 'a dead held connection is replaced').to.equal(true);
      expect(manager.resolveCrossing(held(DIRECTION.INBOUND), DIRECTION.INBOUND), 'a live one in the same direction stays').to.equal(false);

      sinon.assert.notCalled(info);
      sinon.assert.notCalled(count);
    });
  });

  describe('validateAndAddInbound peering gate', () => {
    // The node-down plane installs the gate when it starts. A peering inbound
    // from a subject the gate holds out is refused before it registers; an
    // ephemeral never meets the gate, because a locked-out juror's verdict
    // must still reach the pile (the lockout never feeds the jury math).
    const settle = () => new Promise((resolve) => { setImmediate(() => setImmediate(resolve)); });

    it('refuses a peering inbound the gate holds out, and registers nothing', async () => {
      manager.numberOfFluxNodes = 10_000;
      const gate = sinon.stub().resolves({ admitted: false, reason: 'locked_out', subject: 'x:0' });
      manager.setInboundGate(gate);
      const ws = createMockWs('8.8.8.8');
      manager.validateAndAddInbound(ws, '16127', createMockReq('8.8.8.8'));
      await settle();

      expect(gate.args).to.deep.equal([['8.8.8.8:16127']]);
      expect(ws.close.args).to.have.length(1);
      expect(ws.close.args[0][0]).to.equal(CLOSE_CODES.LOCKED_OUT);
      expect(manager.has('8.8.8.8:16127')).to.equal(false);
      expect(manager.inboundCount).to.equal(0);
    });

    it('what the gate tells is written before the close, in order, each flushed; nothing registers', async () => {
      manager.numberOfFluxNodes = 10_000;
      manager.setInboundGate(sinon.stub().resolves({
        admitted: false, reason: 'locked_out', subject: 'x:0', tell: ['row-1', 'row-2'],
      }));
      const ws = createMockWs('8.8.8.8');
      const order = [];
      ws.send = (data, cb) => { order.push(`send:${data}`); cb(); };
      ws.close = (code) => { order.push(`close:${code}`); };
      manager.validateAndAddInbound(ws, '16127', createMockReq('8.8.8.8'));
      await settle();
      expect(order).to.deep.equal(['send:row-1', 'send:row-2', `close:${CLOSE_CODES.LOCKED_OUT}`]);
      expect(manager.has('8.8.8.8:16127')).to.equal(false);
      expect(manager.inboundCount).to.equal(0);
    });

    it('says once per subject what the door handed over, and re-arms once the subject is admitted', async () => {
      const info = sinon.stub(log, 'info');
      try {
        manager.numberOfFluxNodes = 10_000;
        const gate = sinon.stub().resolves({
          admitted: false, reason: 'locked_out', subject: 'x:0', tell: ['row-1', 'row-2'],
        });
        manager.setInboundGate(gate);
        const knock = () => {
          const ws = createMockWs('8.8.8.8');
          ws.send = (data, cb) => cb();
          manager.validateAndAddInbound(ws, '16127', createMockReq('8.8.8.8'));
          return settle();
        };
        await knock();
        await knock();
        const said = info.args.map((call) => call[0]).filter((line) => /handed over 2 of 2 frame/.test(line));
        expect(said, 'one line for two knocks').to.have.length(1);
        gate.resolves({ admitted: true, reason: 'not_locked_out', subject: 'x:0' });
        await knock();
        await knock();
        gate.resolves({ admitted: false, reason: 'locked_out', subject: 'x:0', tell: ['row-1'] });
        await knock();
        expect(info.args.map((call) => call[0]).filter((line) => /Admitted 8\.8\.8\.8:16127 again/.test(line))).to.have.length(1);
        expect(info.args.map((call) => call[0]).filter((line) => /handed over/.test(line)), 're-armed by the admission').to.have.length(2);
      } finally {
        sinon.restore();
      }
    });

    it('admits what the gate admits', async () => {
      manager.numberOfFluxNodes = 10_000;
      manager.setInboundGate(sinon.stub().resolves({ admitted: true, reason: 'not_locked_out' }));
      const ws = createMockWs('8.8.8.8');
      manager.validateAndAddInbound(ws, '16127', createMockReq('8.8.8.8'));
      await settle();
      expect(manager.has('8.8.8.8:16127')).to.equal(true);
      expect(manager.inboundCount).to.equal(1);
    });

    it('a gate that fails admits: an unknown answer must not starve the node of its inbound', async () => {
      manager.numberOfFluxNodes = 10_000;
      manager.setInboundGate(sinon.stub().rejects(new Error('store down')));
      const ws = createMockWs('8.8.8.8');
      manager.validateAndAddInbound(ws, '16127', createMockReq('8.8.8.8'));
      await settle();
      expect(manager.has('8.8.8.8:16127')).to.equal(true);
    });

    it('an ephemeral inbound never meets the gate', async () => {
      manager.numberOfFluxNodes = 10_000;
      const gate = sinon.stub().resolves({ admitted: false, reason: 'locked_out', subject: 'x:0' });
      manager.setInboundGate(gate);
      const ws = createMockWs('8.8.8.8');
      manager.validateAndAddInbound(ws, '16127', createMockReq('8.8.8.8', { 'x-flux-ephemeral': '1' }));
      await settle();
      expect(gate.callCount).to.equal(0);
      expect(ws.onmessage).to.be.a('function');
    });

    it('clearing the gate restores the ungated path', () => {
      manager.numberOfFluxNodes = 10_000;
      manager.setInboundGate(sinon.stub().resolves({ admitted: false, reason: 'locked_out', subject: 'x:0' }));
      manager.setInboundGate(null);
      manager.validateAndAddInbound(createMockWs('8.8.8.8'), '16127', createMockReq('8.8.8.8'));
      expect(manager.has('8.8.8.8:16127')).to.equal(true);
    });

    // A juror held off by the cap cannot watch: this node's own jurors are its
    // guaranteed inbound. The unit config's minIncoming is 4 and a fleet of 100
    // derives under it, so the cap is 16: a seventeenth inbound is over it.
    describe('at the inbound cap', () => {
      const CAP = 16;
      beforeEach(() => {
        manager.numberOfFluxNodes = 100;
        for (let i = 1; i <= CAP + 1; i += 1) {
          manager.add(createMockWs(`10.1.0.${i}`), `10.1.0.${i}`, '16127', { source: PEER_SOURCE.INBOUND });
        }
        expect(manager.inboundCount).to.equal(CAP + 1);
      });

      it('admits one of this node\'s own jurors', async () => {
        manager.setInboundGate(sinon.stub().resolves({ admitted: true, reason: 'not_locked_out', juror: true }));
        const ws = createMockWs('8.8.8.8');
        manager.validateAndAddInbound(ws, '16127', createMockReq('8.8.8.8'));
        await settle();
        expect(manager.has('8.8.8.8:16127')).to.equal(true);
        sinon.assert.notCalled(ws.close);
      });

      it('refuses anyone else', async () => {
        const clock = sinon.useFakeTimers({ toFake: ['setTimeout'] });
        try {
          manager.setInboundGate(sinon.stub().resolves({ admitted: true, reason: 'not_locked_out', juror: false }));
          const ws = createMockWs('8.8.8.8');
          manager.validateAndAddInbound(ws, '16127', createMockReq('8.8.8.8'));
          await clock.tickAsync(1000);
          expect(manager.has('8.8.8.8:16127')).to.equal(false);
          sinon.assert.calledWith(ws.close, CLOSE_CODES.MAX_CONNECTIONS);
        } finally {
          clock.restore();
        }
      });

      it('refuses an ungated dialer, the gate not yet installed', async () => {
        const clock = sinon.useFakeTimers({ toFake: ['setTimeout'] });
        try {
          manager.setInboundGate(null);
          const ws = createMockWs('8.8.8.8');
          manager.validateAndAddInbound(ws, '16127', createMockReq('8.8.8.8'));
          await clock.tickAsync(1000);
          sinon.assert.calledWith(ws.close, CLOSE_CODES.MAX_CONNECTIONS);
        } finally {
          clock.restore();
        }
      });
    });

    it('a lockout close backs the target off, where an ordinary remote close does not', () => {
      manager.add(createMockWs('8.8.8.8'), '8.8.8.8', '16127', { source: PEER_SOURCE.DETERMINISTIC });
      manager.remove('8.8.8.8:16127', CLOSE_CODES.LOCKED_OUT);
      expect(manager.shouldAttemptConnection('8.8.8.8', '16127')).to.equal(false);

      manager.add(createMockWs('9.9.9.9'), '9.9.9.9', '16127', { source: PEER_SOURCE.DETERMINISTIC });
      manager.remove('9.9.9.9:16127', 1006);
      expect(manager.shouldAttemptConnection('9.9.9.9', '16127')).to.equal(true);
    });

    it('a capacity close backs the target off the same way: a full peer refuses every accept within a second', () => {
      manager.add(createMockWs('8.8.8.8'), '8.8.8.8', '16127', { source: PEER_SOURCE.DETERMINISTIC });
      manager.remove('8.8.8.8:16127', CLOSE_CODES.MAX_CONNECTIONS);
      expect(manager.shouldAttemptConnection('8.8.8.8', '16127')).to.equal(false);
    });
  });

  describe('a dial closed as a duplicate while the peer\'s own connection is at the gate', () => {
    // The far end keeps the pair's other connection and closes this node's dial;
    // that connection is open here and waiting on the gate. Four peers sit on the
    // floor's lower edge (appSyncDegradedThreshold), so one lost peer lowers it.
    const settle = () => new Promise((resolve) => { setImmediate(() => setImmediate(resolve)); });
    let held;
    let answer;
    let removed;

    beforeEach(() => {
      capabilities.resetForTests();
      manager.numberOfFluxNodes = 10_000;
      for (let i = 1; i <= 11; i += 1) {
        manager.add(createMockWs(`10.0.0.${i}`), `10.0.0.${i}`, '16127', { source: PEER_SOURCE.RANDOM });
      }
      held = createMockWs('8.8.8.8');
      manager.add(held, '8.8.8.8', '16127', { source: PEER_SOURCE.DETERMINISTIC });
      for (let i = 11; i >= 4; i -= 1) manager.remove(`10.0.0.${i}:16127`, 1006);
      expect(manager.getNumberOfPeers()).to.equal(4);
      expect(capabilities.isUp('peersAboveFloor')).to.equal(true);
      manager.setInboundGate(() => new Promise((resolve) => { answer = resolve; }));
      removed = [];
      manager.on('peer:removed', (info) => removed.push(info));
    });

    afterEach(() => capabilities.resetForTests());

    const farEndCloses = () => {
      held.readyState = WebSocket.CLOSED;
      manager.remove('8.8.8.8:16127', CLOSE_CODES.DUPLICATE_PEER);
    };

    it('is no loss: the peer stays counted and the admitted inbound takes its place', async () => {
      const inbound = createMockWs('8.8.8.8');
      manager.validateAndAddInbound(inbound, '16127', createMockReq('8.8.8.8'));
      farEndCloses();

      expect(manager.getNumberOfPeers(), 'counted through the gate').to.equal(4);
      expect(capabilities.isUp('peersAboveFloor')).to.equal(true);
      expect(removed).to.deep.equal([]);

      answer({ admitted: true, reason: 'not_locked_out' });
      await settle();
      expect(manager.get('8.8.8.8:16127').direction).to.equal(DIRECTION.INBOUND);
      expect(manager.get('8.8.8.8:16127').ws).to.equal(inbound);
      expect(manager.getNumberOfPeers()).to.equal(4);
      expect(capabilities.isUp('peersAboveFloor')).to.equal(true);
      expect(removed).to.deep.equal([]);
    });

    it('is a loss once the gate refuses the inbound', async () => {
      manager.validateAndAddInbound(createMockWs('8.8.8.8'), '16127', createMockReq('8.8.8.8'));
      farEndCloses();
      expect(manager.getNumberOfPeers()).to.equal(4);

      answer({ admitted: false, reason: 'locked_out', subject: 'x:0' });
      await settle();
      expect(manager.has('8.8.8.8:16127')).to.equal(false);
      expect(manager.getNumberOfPeers()).to.equal(3);
      expect(capabilities.isUp('peersAboveFloor')).to.equal(false);
      expect(removed.map((r) => r.closeCode)).to.deep.equal([CLOSE_CODES.DUPLICATE_PEER]);
    });

    it('is a loss at once when no connection from the peer is at the gate', () => {
      farEndCloses();
      expect(manager.has('8.8.8.8:16127')).to.equal(false);
      expect(capabilities.isUp('peersAboveFloor')).to.equal(false);
      expect(removed).to.have.lengthOf(1);
    });

    it('holds for that peer only: a duplicate close from another peer is a loss at once', () => {
      manager.validateAndAddInbound(createMockWs('8.8.8.8'), '16127', createMockReq('8.8.8.8'));
      manager.remove('10.0.0.1:16127', CLOSE_CODES.DUPLICATE_PEER);
      expect(manager.has('10.0.0.1:16127')).to.equal(false);
      expect(removed.map((r) => r.ip)).to.deep.equal(['10.0.0.1']);
    });

    it('holds this node\'s dial only: an inbound closed as a duplicate is a loss at once', () => {
      manager.setInboundGate(null);
      manager.validateAndAddInbound(createMockWs('7.7.7.7'), '16127', createMockReq('7.7.7.7'));
      manager.setInboundGate(() => new Promise(() => {}));
      manager.validateAndAddInbound(createMockWs('7.7.7.7'), '16127', createMockReq('7.7.7.7'));
      manager.remove('7.7.7.7:16127', CLOSE_CODES.DUPLICATE_PEER);
      expect(manager.has('7.7.7.7:16127')).to.equal(false);
      expect(removed.map((r) => r.ip)).to.deep.equal(['7.7.7.7']);
    });
  });

  describe('validateAndAddInbound ephemeral acceptance', () => {
    // The receiving half of openEphemeralConnection: a dialer that declared
    // itself transient must get a reader even when the pair is already held.
    // Without this path, a verdict pushed between two watchers - who hold
    // each other by construction - is closed as a duplicate with the frame
    // never read, and nothing is logged at either end.
    it('accepts an ephemeral-flagged inbound while the pair is held, with a reader attached', () => {
      manager.numberOfFluxNodes = 10_000;
      manager.add(createMockWs('8.8.8.8'), '8.8.8.8', '16127', { source: PEER_SOURCE.INBOUND });

      const clock = sinon.useFakeTimers();
      const ws = createMockWs('8.8.8.8');
      manager.validateAndAddInbound(ws, '16127', createMockReq('8.8.8.8', { 'x-flux-ephemeral': '1' }));

      expect(ws.onmessage).to.be.a('function');
      clock.tick(1100);
      sinon.assert.notCalled(ws.close);
      expect(manager.inboundCount).to.equal(1);
      expect(manager.getNumberOfPeers()).to.equal(1);
      clock.restore();
    });

    it('an ephemeral inbound never registers as a peer, even when the pair is not held', () => {
      manager.numberOfFluxNodes = 10_000;
      const ws = createMockWs('8.8.8.8');
      manager.validateAndAddInbound(ws, '16127', createMockReq('8.8.8.8', { 'x-flux-ephemeral': '1' }));

      expect(ws.onmessage).to.be.a('function');
      expect(manager.has('8.8.8.8:16127')).to.equal(false);
      expect(manager.inboundCount).to.equal(0);
      expect(manager.getNumberOfPeers()).to.equal(0);
    });

    it('caps concurrent inbound ephemerals from one ip', () => {
      manager.numberOfFluxNodes = 10_000;
      for (let i = 0; i < 4; i += 1) {
        manager.validateAndAddInbound(createMockWs('8.8.8.8'), '16127', createMockReq('8.8.8.8', { 'x-flux-ephemeral': '1' }));
      }
      const fifth = createMockWs('8.8.8.8');
      manager.validateAndAddInbound(fifth, '16127', createMockReq('8.8.8.8', { 'x-flux-ephemeral': '1' }));

      sinon.assert.calledWith(fifth.close, CLOSE_CODES.MAX_CONNECTIONS, sinon.match(/ephemeral capacity/));
      expect(fifth.onmessage).to.equal(null);
    });

    it('counts every refusal at the caps, so production can say whether they are tight', () => {
      manager.numberOfFluxNodes = 10_000;
      expect(manager.getStats().ephemeralRefusals).to.equal(0);
      for (let i = 0; i < 4; i += 1) {
        manager.validateAndAddInbound(createMockWs('8.8.8.8'), '16127', createMockReq('8.8.8.8', { 'x-flux-ephemeral': '1' }));
      }
      manager.validateAndAddInbound(createMockWs('8.8.8.8'), '16127', createMockReq('8.8.8.8', { 'x-flux-ephemeral': '1' }));
      manager.validateAndAddInbound(createMockWs('8.8.8.8'), '16127', createMockReq('8.8.8.8', { 'x-flux-ephemeral': '1' }));
      expect(manager.getStats().ephemeralRefusals).to.equal(2);
    });

    it('caps total concurrent ephemerals', () => {
      manager.numberOfFluxNodes = 10_000;
      for (let i = 0; i < 32; i += 1) {
        const ip = `9.9.${Math.floor(i / 4)}.${(i % 4) + 1}`;
        manager.validateAndAddInbound(createMockWs(ip), '16127', createMockReq(ip, { 'x-flux-ephemeral': '1' }));
      }
      const extra = createMockWs('9.9.99.1');
      manager.validateAndAddInbound(extra, '16127', createMockReq('9.9.99.1', { 'x-flux-ephemeral': '1' }));

      sinon.assert.calledWith(extra.close, CLOSE_CODES.MAX_CONNECTIONS, sinon.match(/ephemeral capacity/));
    });

    it('an inbound ephemeral that outlives its lifetime is closed', () => {
      const clock = sinon.useFakeTimers();
      manager.numberOfFluxNodes = 10_000;
      const ws = createMockWs('8.8.8.8');
      manager.validateAndAddInbound(ws, '16127', createMockReq('8.8.8.8', { 'x-flux-ephemeral': '1' }));

      clock.tick(120_000);
      sinon.assert.calledWith(ws.close, CLOSE_CODES.EPHEMERAL_DONE, sinon.match(/lifetime/));
      clock.restore();
    });

    it('crossing ephemerals on one pair keep separate book entries', () => {
      // Both ends of a reciprocal pair push to each other at once - the
      // common case in a verdict storm - so two live ephemerals share an
      // ip:port and must not clobber each other's bookkeeping.
      const dialer = manager.addEphemeral(createMockWs('8.8.8.8'), '8.8.8.8', '16127');
      const inbound = manager.addInboundEphemeral(createMockWs('8.8.8.8'), '8.8.8.8', '16127');

      expect(dialer.ephemeralKey).to.not.equal(inbound.ephemeralKey);
      expect(manager.removeEphemeral(dialer.ephemeralKey)).to.equal(dialer);
      expect(manager.removeEphemeral('8.8.8.8:16127')).to.equal(inbound);
    });
  });

  describe('failed connection tracking', () => {
    // The ladder measures a target as seen from a connected node: one peer held.
    beforeEach(() => {
      manager.add(createMockWs('10.0.0.200'), '10.0.0.200', '16127', { source: PEER_SOURCE.RANDOM });
    });

    it('should allow first connection attempt', () => {
      expect(manager.shouldAttemptConnection('10.0.0.1', '16127')).to.equal(true);
    });

    it('a node holding no peer is the dark one: a silent target records nothing and is dialled again; a refusal is recorded whoever heard it', () => {
      const dark = new FluxPeerManager();
      dark.recordFailedConnection('10.0.0.1', '16127');
      dark.recordFailedConnection('10.0.0.1', '16127');
      expect(dark.getFailedConnection('10.0.0.1:16127')).to.equal(undefined);
      expect(dark.shouldAttemptConnection('10.0.0.1', '16127')).to.equal(true);
      dark.recordFailedConnection('10.0.0.2', '16127', { answered: true });
      expect(dark.shouldAttemptConnection('10.0.0.2', '16127')).to.equal(false);
    });

    it('should block attempt during backoff window', () => {
      manager.recordFailedConnection('10.0.0.1', '16127');
      expect(manager.shouldAttemptConnection('10.0.0.1', '16127')).to.equal(false);
    });

    it('should allow attempt after backoff expires', () => {
      manager.recordFailedConnection('10.0.0.1', '16127');
      // Manually set lastAttempt to 3 minutes ago (beyond 2min first backoff)
      manager.getFailedConnection('10.0.0.1:16127').lastAttempt = Date.now() - (3 * 60_000);
      expect(manager.shouldAttemptConnection('10.0.0.1', '16127')).to.equal(true);
    });

    it('should increase backoff on subsequent failures', () => {
      manager.recordFailedConnection('10.0.0.1', '16127');
      manager.recordFailedConnection('10.0.0.1', '16127');
      // Second failure: 5min backoff. 3 minutes ago should still be blocked.
      manager.getFailedConnection('10.0.0.1:16127').lastAttempt = Date.now() - (3 * 60_000);
      expect(manager.shouldAttemptConnection('10.0.0.1', '16127')).to.equal(false);
      // 6 minutes ago should be allowed
      manager.getFailedConnection('10.0.0.1:16127').lastAttempt = Date.now() - (6 * 60_000);
      expect(manager.shouldAttemptConnection('10.0.0.1', '16127')).to.equal(true);
    });

    it('should cap backoff at 15 minutes', () => {
      for (let i = 0; i < 10; i += 1) {
        manager.recordFailedConnection('10.0.0.1', '16127');
      }
      // 14 minutes ago — should still be blocked (cap is 15min)
      manager.getFailedConnection('10.0.0.1:16127').lastAttempt = Date.now() - (14 * 60_000);
      expect(manager.shouldAttemptConnection('10.0.0.1', '16127')).to.equal(false);
      // 16 minutes ago — should be allowed
      manager.getFailedConnection('10.0.0.1:16127').lastAttempt = Date.now() - (16 * 60_000);
      expect(manager.shouldAttemptConnection('10.0.0.1', '16127')).to.equal(true);
    });

    it('should return false for already connected peers', () => {
      manager.add(createMockWs('10.0.0.1', '16127'), '10.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });
      expect(manager.shouldAttemptConnection('10.0.0.1', '16127')).to.equal(false);
    });

    it('should clear failed connection on successful add', () => {
      manager.recordFailedConnection('10.0.0.1', '16127');
      expect(manager.hasFailedConnection('10.0.0.1:16127')).to.equal(true);

      manager.add(createMockWs('10.0.0.1', '16127'), '10.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });
      expect(manager.hasFailedConnection('10.0.0.1:16127')).to.equal(false);
    });
  });

  describe('shouldReconnect (static)', () => {
    it('should return true for no close code (unexpected disconnect)', () => {
      expect(FluxPeerManager.shouldReconnect(undefined)).to.equal(true);
      expect(FluxPeerManager.shouldReconnect(null)).to.equal(true);
      expect(FluxPeerManager.shouldReconnect(0)).to.equal(true);
    });

    it('should return true for standard WebSocket close codes', () => {
      expect(FluxPeerManager.shouldReconnect(1000)).to.equal(true); // normal
      expect(FluxPeerManager.shouldReconnect(1001)).to.equal(true); // going away
      expect(FluxPeerManager.shouldReconnect(1006)).to.equal(true); // abnormal
    });

    it('should return true for DEAD_CONNECTION', () => {
      expect(FluxPeerManager.shouldReconnect(CLOSE_CODES.DEAD_CONNECTION)).to.equal(true);
    });

    it('should return true for MAX_CONNECTIONS', () => {
      expect(FluxPeerManager.shouldReconnect(CLOSE_CODES.MAX_CONNECTIONS)).to.equal(true);
    });

    it('should return false for DUPLICATE_PEER', () => {
      expect(FluxPeerManager.shouldReconnect(CLOSE_CODES.DUPLICATE_PEER)).to.equal(false);
    });

    it('should return false for policy violations', () => {
      expect(FluxPeerManager.shouldReconnect(CLOSE_CODES.BLOCKED_INBOUND)).to.equal(false);
      expect(FluxPeerManager.shouldReconnect(CLOSE_CODES.BLOCKED_OUTBOUND)).to.equal(false);
      expect(FluxPeerManager.shouldReconnect(CLOSE_CODES.BAD_ORIGIN_INBOUND)).to.equal(false);
    });

    it('should return false for purposeful closes', () => {
      expect(FluxPeerManager.shouldReconnect(CLOSE_CODES.CLOSED_OUTBOUND)).to.equal(false);
      expect(FluxPeerManager.shouldReconnect(CLOSE_CODES.CLOSED_INBOUND)).to.equal(false);
    });

    it('should return false for auth failures', () => {
      expect(FluxPeerManager.shouldReconnect(CLOSE_CODES.AUTH_FAILURE_1)).to.equal(false);
      expect(FluxPeerManager.shouldReconnect(CLOSE_CODES.AUTH_FAILURE_4)).to.equal(false);
    });

    it('should return false for invalid messages', () => {
      expect(FluxPeerManager.shouldReconnect(CLOSE_CODES.INVALID_MSG_INBOUND)).to.equal(false);
      expect(FluxPeerManager.shouldReconnect(CLOSE_CODES.INVALID_MSG_OUTBOUND)).to.equal(false);
    });
  });

  describe('pending connections', () => {
    it('should track pending state', () => {
      expect(manager.isPending('10.0.0.1:16127')).to.equal(false);
      manager.markPending('10.0.0.1:16127');
      expect(manager.isPending('10.0.0.1:16127')).to.equal(true);
      manager.clearPending('10.0.0.1:16127');
      expect(manager.isPending('10.0.0.1:16127')).to.equal(false);
    });

    it('an ephemeral in flight leaves a standing dial free, and the reverse', () => {
      manager.markPendingEphemeral('10.0.0.1:16127');
      expect(manager.isPendingEphemeral('10.0.0.1:16127')).to.equal(true);
      expect(manager.isPending('10.0.0.1:16127')).to.equal(false);
      manager.markPending('10.0.0.1:16127');
      manager.clearPendingEphemeral('10.0.0.1:16127');
      expect(manager.isPendingEphemeral('10.0.0.1:16127')).to.equal(false);
      expect(manager.isPending('10.0.0.1:16127')).to.equal(true);
    });

    it('should clear pending on successful add', () => {
      manager.markPending('10.0.0.1:16127');
      manager.add(createMockWs('10.0.0.1', '16127'), '10.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });
      expect(manager.isPending('10.0.0.1:16127')).to.equal(false);
    });

    it('should be cleared by reset', () => {
      manager.markPending('10.0.0.1:16127');
      manager.reset();
      expect(manager.isPending('10.0.0.1:16127')).to.equal(false);
    });
  });

  describe('add with existing peer', () => {
    it('should replace existing peer and close old socket', () => {
      const ws1 = createMockWs('10.0.0.1', '16127');
      const ws2 = createMockWs('10.0.0.1', '16127');
      manager.add(ws1, '10.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });

      const newPeer = manager.add(ws2, '10.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });

      expect(newPeer.ws).to.equal(ws2);
      expect(manager.getNumberOfPeers()).to.equal(1);
      sinon.assert.calledOnce(ws1.close);
    });

    it('should detach old handlers to prevent interference', () => {
      const ws1 = createMockWs('10.0.0.1', '16127');
      manager.add(ws1, '10.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });

      const ws2 = createMockWs('10.0.0.1', '16127');
      manager.add(ws2, '10.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });

      // Old socket's handlers should be nulled
      expect(ws1.onclose).to.equal(null);
      expect(ws1.onerror).to.equal(null);
      expect(ws1.onmessage).to.equal(null);
    });
  });

  describe('validateAndAddInbound stale replacement', () => {
    it('should replace stale connection instead of rejecting', () => {
      manager.numberOfFluxNodes = 10_000;
      const ws1 = createMockWs('8.8.8.8', '16127');
      const peer1 = manager.add(ws1, '8.8.8.8', '16127', { source: PEER_SOURCE.INBOUND });
      // Make stale
      peer1.missedPongs = 5;
      ws1.readyState = 3; // CLOSED

      const ws2 = createMockWs('8.8.8.8', '16127');
      manager.validateAndAddInbound(ws2, '16127', createMockReq('8.8.8.8'));

      expect(manager.has('8.8.8.8:16127')).to.equal(true);
      const current = manager.get('8.8.8.8:16127');
      expect(current.ws).to.equal(ws2);
    });
  });

  describe('a reconnect dial settles on the peer\'s verdict', () => {
    const reconnectReq = () => createMockReq('8.8.8.8', { 'x-flux-reconnect': 'true', 'x-flux-capabilities': 'peerExchange' });
    const peerExchange = { data: JSON.stringify({ type: 'peerExchange', outbound: [], inbound: [] }) };
    let held;
    let dial;

    beforeEach(() => {
      manager.numberOfFluxNodes = 10_000;
      held = createMockWs('8.8.8.8', '16127');
      manager.add(held, '8.8.8.8', '16127', { source: PEER_SOURCE.INBOUND });
      dial = createMockWs('8.8.8.8', '16127');
    });

    it('replaces the existing connection when the peer sends on its new one', () => {
      const exchange = sinon.stub(manager, 'handlePeerExchange');
      manager.validateAndAddInbound(dial, '16127', reconnectReq());

      dial.onmessage(peerExchange);

      const current = manager.get('8.8.8.8:16127');
      expect(current.ws).to.equal(dial);
      sinon.assert.calledWith(held.close, CLOSE_CODES.DUPLICATE_PEER);
      sinon.assert.calledOnceWithExactly(exchange, current, [], []);
      expect(dial.listenerCount('close'), 'the verdict is no longer awaited').to.equal(0);
    });

    it('keeps the existing connection when the peer closes its new one', () => {
      const original = manager.get('8.8.8.8:16127');
      manager.validateAndAddInbound(dial, '16127', reconnectReq());

      dial.emit('close', CLOSE_CODES.DUPLICATE_PEER);

      expect(manager.get('8.8.8.8:16127')).to.equal(original);
      sinon.assert.notCalled(held.close);
      expect(dial.onmessage, 'a later frame on the closed socket is not adopted').to.equal(null);
    });

    it('waits for the verdict however long it takes', () => {
      const clock = sinon.useFakeTimers();
      const original = manager.get('8.8.8.8:16127');
      manager.validateAndAddInbound(dial, '16127', reconnectReq());

      clock.tick(60_000);

      expect(manager.get('8.8.8.8:16127')).to.equal(original);
      sinon.assert.notCalled(dial.close);
      sinon.assert.notCalled(held.close);
      sinon.assert.notCalled(held.ping);
      dial.onmessage(peerExchange);
      expect(manager.get('8.8.8.8:16127').ws).to.equal(dial);
    });

    it('closes a dial still awaiting its verdict when the peer dials again', () => {
      manager.validateAndAddInbound(dial, '16127', reconnectReq());
      const second = createMockWs('8.8.8.8', '16127');
      manager.validateAndAddInbound(second, '16127', reconnectReq());

      sinon.assert.calledOnceWithExactly(dial.close, CLOSE_CODES.DUPLICATE_PEER, 'Superseded by a newer reconnect');
      expect(dial.listenerCount('close'), 'the superseded dial is no longer awaited').to.equal(0);
      expect(dial.onmessage).to.equal(null);
      sinon.assert.notCalled(second.close);

      second.onmessage(peerExchange);
      expect(manager.get('8.8.8.8:16127').ws).to.equal(second);
    });

    it('leaves a dial it has adopted alone when the peer dials again', () => {
      manager.validateAndAddInbound(dial, '16127', reconnectReq());
      dial.onmessage(peerExchange);
      const adopted = manager.get('8.8.8.8:16127');

      manager.validateAndAddInbound(createMockWs('8.8.8.8', '16127'), '16127', reconnectReq());

      sinon.assert.notCalled(dial.close);
      expect(manager.get('8.8.8.8:16127')).to.equal(adopted);
      expect(dial.onmessage, 'the adopted connection keeps its handler').to.not.equal(null);
    });

    it('keeps one dial awaiting per peer however many arrive', () => {
      const dials = [dial, ...Array.from({ length: 4 }, () => createMockWs('8.8.8.8', '16127'))];
      dials.forEach((ws) => manager.validateAndAddInbound(ws, '16127', reconnectReq()));

      const open = dials.filter((ws) => ws.close.notCalled);
      expect(open).to.deep.equal([dials[4]]);
    });

    it('closes a dial awaiting its verdict when the node stops accepting peers', () => {
      manager.validateAndAddInbound(dial, '16127', reconnectReq());

      manager.disconnectAll();

      sinon.assert.calledOnceWithExactly(dial.close, CLOSE_CODES.NODE_UNCONFIRMED, 'node unconfirmed');
      expect(dial.onmessage, 'a late verdict adopts nothing').to.equal(null);
    });

    it('closes a dial awaiting its verdict when the existing connection ends', () => {
      manager.validateAndAddInbound(dial, '16127', reconnectReq());

      held.onclose({ code: 1006 });

      sinon.assert.calledOnceWithExactly(dial.close, CLOSE_CODES.DEAD_CONNECTION, 'The connection it contested is gone');
      expect(dial.onmessage, 'a late verdict adopts nothing').to.equal(null);
      expect(dial.listenerCount('close'), 'the dial is no longer awaited').to.equal(0);
    });

    it('closes a dial awaiting its verdict when the existing connection is replaced', () => {
      manager.validateAndAddInbound(dial, '16127', reconnectReq());
      const fresh = createMockWs('8.8.8.8', '16127');

      manager.add(fresh, '8.8.8.8', '16127', { source: PEER_SOURCE.INBOUND });

      sinon.assert.calledOnceWithExactly(dial.close, CLOSE_CODES.DEAD_CONNECTION, 'The connection it contested is gone');
      expect(dial.onmessage, 'a late verdict cannot replace the newer connection').to.equal(null);
      expect(manager.get('8.8.8.8:16127').ws).to.equal(fresh);
    });

    it('sends on a connection the moment it is kept: the frame a reconnecting peer awaits', () => {
      const ws = createMockWs('9.9.9.9', '16127');
      manager.add(ws, '9.9.9.9', '16127', { source: PEER_SOURCE.DETERMINISTIC, remoteCapabilities: ['peerExchange'] });
      sinon.assert.calledOnce(ws.send);
    });

    it('refuses a duplicate that is not a reconnect', (done) => {
      manager.validateAndAddInbound(dial, '16127', createMockReq('8.8.8.8'));

      setTimeout(() => {
        sinon.assert.calledWith(dial.close, CLOSE_CODES.DUPLICATE_PEER, sinon.match(/already connected/));
        expect(manager.get('8.8.8.8:16127').ws).to.equal(held);
        done();
      }, 1100);
    });

    it('reports no crossing for a reconnect dial meeting a held inbound one', () => {
      const count = sinon.stub(fluxEventBus, 'count');
      manager.validateAndAddInbound(dial, '16127', reconnectReq());

      dial.emit('close', CLOSE_CODES.DUPLICATE_PEER);

      sinon.assert.neverCalledWith(count, 'peers:crossing');
    });

    // This node at 1.1.1.1 holds its own dial when the peer's reconnect dial
    // arrives. They crossed only if the peer holds that dial and closes its own.
    describe('meeting a held outbound one', () => {
      let count;

      beforeEach(() => {
        manager.reset();
        manager.allowConnections();
        manager.numberOfFluxNodes = 10_000;
        manager.setOwnSocketAddress('1.1.1.1:16127');
        held = createMockWs('8.8.8.8', '16127');
        manager.add(held, '8.8.8.8', '16127', { source: PEER_SOURCE.DETERMINISTIC });
        count = sinon.stub(fluxEventBus, 'count');
        manager.validateAndAddInbound(dial, '16127', reconnectReq());
      });

      it('reports nothing before the verdict', () => {
        sinon.assert.neverCalledWith(count, 'peers:crossing');
      });

      it('reports a crossing when the peer closes its dial', () => {
        dial.emit('close', CLOSE_CODES.DUPLICATE_PEER);
        sinon.assert.calledOnceWithExactly(count, 'peers:crossing', DIRECTION.OUTBOUND);
        expect(manager.get('8.8.8.8:16127').ws).to.equal(held);
      });

      it('reports no crossing when the peer keeps its dial', () => {
        dial.onmessage(peerExchange);
        sinon.assert.neverCalledWith(count, 'peers:crossing');
        expect(manager.get('8.8.8.8:16127').ws).to.equal(dial);
      });

      it('reports no crossing when the held one is gone by the verdict', () => {
        held.onclose({ code: 1006 });
        dial.emit('close', CLOSE_CODES.DUPLICATE_PEER);
        sinon.assert.neverCalledWith(count, 'peers:crossing');
      });
    });

    it('reports a crossing at once when the peer\'s reconnect dial is the one kept', () => {
      manager.reset();
      manager.allowConnections();
      manager.numberOfFluxNodes = 10_000;
      manager.setOwnSocketAddress('9.9.9.9:16127');
      held = createMockWs('8.8.8.8', '16127');
      manager.add(held, '8.8.8.8', '16127', { source: PEER_SOURCE.DETERMINISTIC });
      const count = sinon.stub(fluxEventBus, 'count');

      manager.validateAndAddInbound(dial, '16127', reconnectReq());

      expect(manager.get('8.8.8.8:16127').ws).to.equal(dial);
      sinon.assert.calledOnceWithExactly(count, 'peers:crossing', DIRECTION.INBOUND);
    });
  });

  describe('peer history', () => {
    let manager;

    beforeEach(() => {
      manager = new FluxPeerManager();
    });

    afterEach(() => {
      manager.reset();
    });

    it('should record connected events on add', () => {
      const ws = createMockWs('10.0.0.1', '16127');
      manager.add(ws, '10.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });

      const history = manager.getHistory();
      expect(history).to.have.lengthOf(1);
      expect(history[0].event).to.equal('connected');
      expect(history[0].ip).to.equal('10.0.0.1');
      expect(history[0].port).to.equal('16127');
      expect(history[0].direction).to.equal('outbound');
      expect(history[0].timestamp).to.be.a('number');
    });

    it('should record disconnected events on remove with close code details', () => {
      const ws = createMockWs('10.0.0.1', '16127');
      manager.add(ws, '10.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });
      manager.remove('10.0.0.1:16127', 4004);

      const history = manager.getHistory();
      expect(history).to.have.lengthOf(2);
      const disc = history[1];
      expect(disc.event).to.equal('disconnected');
      expect(disc.closeCode).to.equal(4004);
      expect(disc.closeCodeName).to.equal('BAD_ORIGIN_INBOUND');
      expect(disc.duration).to.be.a('number');
      expect(disc.latency).to.equal(null);
      expect(disc.missedPongs).to.equal(0);
    });

    it('should wrap around when buffer is full', () => {
      // Fill buffer beyond capacity
      for (let i = 0; i < 1005; i += 1) {
        const ip = `10.0.${Math.floor(i / 256)}.${i % 256}`;
        const ws = createMockWs(ip, { recording: false });
        manager.add(ws, ip, '16127', { source: PEER_SOURCE.RANDOM });
      }

      const history = manager.getHistory();
      expect(history).to.have.lengthOf(1000);
      // The oldest kept is the 6th add (index 5) and the newest the 1005th
      // (index 1004), in the order they were made.
      expect(history[0].ip).to.equal('10.0.0.5');
      expect(history[999].ip).to.equal('10.0.3.236');
      expect(history[0].timestamp).to.be.at.most(history[999].timestamp);
    });

    it('should return empty array when no events', () => {
      expect(manager.getHistory()).to.deep.equal([]);
    });

    it('should be cleared by reset', () => {
      const ws = createMockWs('10.0.0.1', '16127');
      manager.add(ws, '10.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });
      manager.reset();
      expect(manager.getHistory()).to.deep.equal([]);
    });
  });

  describe('singleton export', () => {
    it('peerManager should be an instance of FluxPeerManager', () => {
      expect(peerManager).to.be.instanceOf(FluxPeerManager);
    });
  });

  describe('per-peer metrics', () => {
    describe('message and byte counters', () => {
      it('should initialize counters to zero', () => {
        const ws = createMockWs('44.0.0.1');
        const peer = manager.add(ws, '44.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });
        expect(peer.messagesReceived).to.equal(0);
        expect(peer.messagesSent).to.equal(0);
        expect(peer.bytesReceived).to.equal(0);
        expect(peer.bytesSent).to.equal(0);
      });

      it('should increment messagesReceived and bytesReceived on ws.onmessage', () => {
        const ws = createMockWs('44.0.0.1');
        const peer = manager.add(ws, '44.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });
        const data = '{"type":"test"}';
        ws.onmessage({ data });
        expect(peer.messagesReceived).to.equal(1);
        expect(peer.bytesReceived).to.equal(Buffer.byteLength(data, 'utf8'));
      });

      it('should increment messagesSent and bytesSent on send()', () => {
        const ws = createMockWs('44.0.0.1');
        const peer = manager.add(ws, '44.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });
        const payload = '{"type":"hello"}';
        peer.send(payload);
        expect(peer.messagesSent).to.equal(1);
        expect(peer.bytesSent).to.equal(Buffer.byteLength(payload, 'utf8'));
      });

      it('should track bytes including transmission timestamp prefix', () => {
        const ws = createMockWs('44.0.0.1');
        const peer = manager.add(ws, '44.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });
        peer.remoteCapabilities.add('transmissionTimestamps');
        const payload = '{"type":"hello"}';
        peer.send(payload);
        expect(peer.messagesSent).to.equal(1);
        // bytesSent should include the T{timestamp}| prefix
        expect(peer.bytesSent).to.be.greaterThan(Buffer.byteLength(payload, 'utf8'));
      });
    });

    describe('remoteVersion', () => {
      it('should default to null', () => {
        const ws = createMockWs('44.0.0.1');
        const peer = manager.add(ws, '44.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });
        expect(peer.remoteVersion).to.be.null;
      });

      it('should set remoteVersion from options', () => {
        const ws = createMockWs('44.0.0.1');
        const peer = manager.add(ws, '44.0.0.1', '16127', { source: PEER_SOURCE.RANDOM, remoteVersion: '8.8.0' });
        expect(peer.remoteVersion).to.equal('8.8.0');
      });

      it('should not set remoteVersion for empty string', () => {
        const ws = createMockWs('44.0.0.1');
        const peer = manager.add(ws, '44.0.0.1', '16127', { source: PEER_SOURCE.RANDOM, remoteVersion: '' });
        expect(peer.remoteVersion).to.be.null;
      });
    });

    describe('reconnect count', () => {
      it('should start at zero for new peers', () => {
        const ws = createMockWs('44.0.0.1');
        const peer = manager.add(ws, '44.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });
        expect(peer.reconnects).to.equal(0);
      });

      it('should increment on RECONNECT source', () => {
        const ws = createMockWs('44.0.0.1');
        const peer = manager.add(ws, '44.0.0.1', '16127', { source: PEER_SOURCE.RECONNECT });
        expect(peer.reconnects).to.equal(1);
      });

      it('should increment when replacing an existing peer', () => {
        const ws1 = createMockWs('44.0.0.1');
        manager.add(ws1, '44.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });

        const ws2 = createMockWs('44.0.0.1');
        const peer2 = manager.add(ws2, '44.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });
        expect(peer2.reconnects).to.equal(1);
      });

      it('should accumulate across multiple reconnects', () => {
        const ws1 = createMockWs('44.0.0.1');
        manager.add(ws1, '44.0.0.1', '16127', { source: PEER_SOURCE.RECONNECT });

        const ws2 = createMockWs('44.0.0.1');
        const peer2 = manager.add(ws2, '44.0.0.1', '16127', { source: PEER_SOURCE.RECONNECT });
        expect(peer2.reconnects).to.equal(2);
      });

      it('should be cleared by reset()', () => {
        const ws = createMockWs('44.0.0.1');
        manager.add(ws, '44.0.0.1', '16127', { source: PEER_SOURCE.RECONNECT });
        manager.reset();
        expect(manager.reconnectCountsSize).to.equal(0);
      });
    });

    describe('disconnect history includes counters', () => {
      it('should record message/byte counters in disconnect event', () => {
        const ws = createMockWs('44.0.0.1');
        const peer = manager.add(ws, '44.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });
        const payload = '{"type":"test"}';
        peer.send(payload);
        manager.remove(peer.key, 1000);
        const history = manager.getHistory();
        const disconnectEvent = history.find((e) => e.event === 'disconnected' && e.ip === '44.0.0.1');
        expect(disconnectEvent).to.exist;
        expect(disconnectEvent.messagesSent).to.equal(1);
        expect(disconnectEvent.bytesSent).to.equal(Buffer.byteLength(payload, 'utf8'));
        expect(disconnectEvent.messagesReceived).to.equal(0);
        expect(disconnectEvent.bytesReceived).to.equal(0);
      });
    });
  });

  describe('peer exchange', () => {


    describe('sendPeerExchange', () => {
      it('should send peer list to capable peer (binary)', () => {
        const ws1 = createMockWs('44.0.0.1');
        manager.add(ws1, '44.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });
        const ws2 = createMockWs('45.0.0.1');
        const peer2 = manager.add(ws2, '45.0.0.1', '16127', {
          source: PEER_SOURCE.RANDOM,
          remoteCapabilities: ['peerExchange', 'binaryMessages'],
        });
        // sendPeerExchange is called inside add(), check ws2 received a binary buffer
        const sendCalls = ws2.send.getCalls();
        const binaryCall = sendCalls.find((c) => Buffer.isBuffer(c.args[0]) && c.args[0][0] === peerCodec.MSG_TYPE.PEER_EXCHANGE);
        expect(binaryCall).to.exist;
        const decoded = peerCodec.decodePeerExchange(binaryCall.args[0]);
        // First peer was added as outbound (RANDOM source)
        expect(decoded.outbound).to.include('44.0.0.1:16127');
        expect(decoded.outbound).to.not.include(peer2.key);
        expect(decoded.inbound).to.not.include(peer2.key);
      });

      it('should send JSON to peer with peerExchange but without binaryMessages', () => {
        const ws1 = createMockWs('44.0.0.1');
        manager.add(ws1, '44.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });
        const ws2 = createMockWs('45.0.0.1');
        manager.add(ws2, '45.0.0.1', '16127', {
          source: PEER_SOURCE.RANDOM,
          remoteCapabilities: ['peerExchange'],
        });
        const sendCalls = ws2.send.getCalls();
        const jsonCall = sendCalls.find((c) => typeof c.args[0] === 'string' && c.args[0].includes('peerExchange'));
        expect(jsonCall).to.exist;
        const parsed = JSON.parse(jsonCall.args[0]);
        expect(parsed.type).to.equal('peerExchange');
        expect(parsed.outbound).to.include('44.0.0.1:16127');
      });

      it('should not send to peer without peerExchange capability', () => {
        const ws1 = createMockWs('44.0.0.1');
        manager.add(ws1, '44.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });
        const ws2 = createMockWs('45.0.0.1');
        manager.add(ws2, '45.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });
        // ws2 should not have received any peerExchange
        const sendCalls = ws2.send.getCalls();
        const exchangeCall = sendCalls.find((c) => {
          if (Buffer.isBuffer(c.args[0])) return c.args[0][0] === peerCodec.MSG_TYPE.PEER_EXCHANGE;
          if (typeof c.args[0] === 'string') return c.args[0].includes('peerExchange');
          return false;
        });
        expect(exchangeCall).to.be.undefined;
      });
    });

    describe('handlePeerExchange', () => {
      it('should store topology from reporter', () => {
        const ws = createMockWs('44.0.0.1');
        const peer = manager.add(ws, '44.0.0.1', '16127', {
          source: PEER_SOURCE.RANDOM,
          remoteCapabilities: ['peerExchange'],
        });
        manager.handlePeerExchange(peer, ['50.0.0.1:16127'], ['50.0.0.2:16127']);
        expect(manager.hasTopologyEntry(peer.key)).to.be.true;
        const entry = manager.getTopologyEntry(peer.key);
        expect(entry.outbound.size).to.equal(1);
        expect(entry.inbound.size).to.equal(1);
        expect(entry.outbound.has('50.0.0.1:16127')).to.be.true;
        expect(entry.inbound.has('50.0.0.2:16127')).to.be.true;
      });

      it('should enforce max peers cap per direction', () => {
        const ws = createMockWs('44.0.0.1');
        const peer = manager.add(ws, '44.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });
        const bigOut = [];
        const bigIn = [];
        for (let i = 0; i < 100; i++) bigOut.push(`50.0.${i % 256}.${i}:16127`);
        for (let i = 0; i < 100; i++) bigIn.push(`20.0.${i % 256}.${i}:16127`);
        manager.handlePeerExchange(peer, bigOut, bigIn);
        const entry = manager.getTopologyEntry(peer.key);
        expect(entry.outbound.size).to.equal(60);
        expect(entry.inbound.size).to.equal(60);
      });

      it('should notify listeners', () => {
        const ws = createMockWs('44.0.0.1');
        const peer = manager.add(ws, '44.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });
        const events = [];
        manager.onPeerTopologyChange((evt) => events.push(evt));
        manager.handlePeerExchange(peer, ['50.0.0.1:16127'], []);
        expect(events).to.have.length(1);
        expect(events[0].type).to.equal('exchange');
        expect(events[0].reporter).to.equal(peer.key);
      });
    });

    describe('handlePeerUpdate', () => {
      it('should add and remove peers incrementally with direction', () => {
        const ws = createMockWs('44.0.0.1');
        const peer = manager.add(ws, '44.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });
        manager.handlePeerExchange(peer, ['50.0.0.1:16127'], ['50.0.0.2:16127']);
        manager.handlePeerUpdate(peer, ['50.0.0.3:16127'], ['50.0.0.4:16127'], ['50.0.0.1:16127']);
        const entry = manager.getTopologyEntry(peer.key);
        expect(entry.outbound.has('50.0.0.3:16127')).to.be.true;
        expect(entry.inbound.has('50.0.0.4:16127')).to.be.true;
        expect(entry.outbound.has('50.0.0.1:16127')).to.be.false;
        expect(entry.inbound.has('50.0.0.2:16127')).to.be.true;
      });

      // A frame is whatever the peer sent: a field that is not a list is read as no entries
      for (const [name, args] of [
        ['numbers', [5, 5, 5]],
        ['objects', [{}, { length: 2 }, { length: 2 }]],
        ['strings', ['a', 'b', 'c']],
        ['nulls', [null, null, null]],
      ]) {
        it(`should not throw for ${name} where lists are expected`, () => {
          const ws = createMockWs('44.0.0.1');
          const peer = manager.add(ws, '44.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });
          manager.handlePeerExchange(peer, ['50.0.0.1:16127'], []);
          const events = [];
          manager.onPeerTopologyChange((event) => events.push(event));

          expect(() => manager.handlePeerUpdate(peer, ...args)).to.not.throw();
          expect(events).to.eql([]);
          expect(manager.getTopologyEntry(peer.key).outbound.has('50.0.0.1:16127')).to.be.true;
        });
      }

      it('should ignore update without prior exchange', () => {
        const ws = createMockWs('44.0.0.1');
        const peer = manager.add(ws, '44.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });
        manager.handlePeerUpdate(peer, ['50.0.0.1:16127'], [], []);
        expect(manager.hasTopologyEntry(peer.key)).to.be.false;
      });
    });

    describe('knownPeers', () => {
      it('should compute union across reporters', () => {
        const ws1 = createMockWs('44.0.0.1');
        const peer1 = manager.add(ws1, '44.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });
        const ws2 = createMockWs('45.0.0.1');
        const peer2 = manager.add(ws2, '45.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });
        manager.handlePeerExchange(peer1, ['50.0.0.1:16127'], ['50.0.0.2:16127']);
        manager.handlePeerExchange(peer2, ['50.0.0.2:16127'], ['50.0.0.3:16127']);
        const known = manager.knownPeers;
        expect(known.size).to.equal(3);
        expect(known.has('50.0.0.1:16127')).to.be.true;
        expect(known.has('50.0.0.2:16127')).to.be.true;
        expect(known.has('50.0.0.3:16127')).to.be.true;
      });
    });

    describe('onPeerTopologyChange', () => {
      it('should call listener and support unsubscribe', () => {
        const ws = createMockWs('44.0.0.1');
        const peer = manager.add(ws, '44.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });
        const events = [];
        const unsub = manager.onPeerTopologyChange((evt) => events.push(evt));
        manager.handlePeerExchange(peer, ['50.0.0.1:16127'], []);
        expect(events).to.have.length(1);
        unsub();
        manager.handlePeerExchange(peer, ['50.0.0.2:16127'], []);
        expect(events).to.have.length(1); // no new event after unsub
      });
    });

    describe('remove() topology cleanup', () => {
      it('should delete topology entry on peer disconnect', () => {
        const ws = createMockWs('44.0.0.1');
        const peer = manager.add(ws, '44.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });
        manager.handlePeerExchange(peer, ['50.0.0.1:16127'], []);
        expect(manager.hasTopologyEntry(peer.key)).to.be.true;
        manager.remove(peer.key, 1000);
        expect(manager.hasTopologyEntry(peer.key)).to.be.false;
      });
    });

    describe('schedulePeerUpdate debounce', () => {
      it('should batch add+remove that cancel out', function batchTest(done) {
        this.timeout(5000);
        const ws1 = createMockWs('44.0.0.1');
        manager.add(ws1, '44.0.0.1', '16127', {
          source: PEER_SOURCE.RANDOM,
          remoteCapabilities: ['peerExchange', 'binaryMessages'],
        });
        // Cancel the timer from add() and clear pending state
        manager.cancelPendingUpdate();
        ws1.send.resetHistory();
        // Simulate add then immediate remove of the same peer — should cancel out
        manager.injectPendingUpdate(['99.99.99.99:16127'], [], ['99.99.99.99:16127']);
        setTimeout(() => {
          const updateCalls = ws1.send.getCalls().filter((c) => {
            if (Buffer.isBuffer(c.args[0])) return c.args[0][0] === peerCodec.MSG_TYPE.PEER_UPDATE;
            return false;
          });
          expect(updateCalls).to.have.length(0);
          done();
        }, 2500);
      });
    });

    describe('reset() cleanup', () => {
      it('should reset all peer exchange structures', () => {
        const ws = createMockWs('44.0.0.1');
        const peer = manager.add(ws, '44.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });
        manager.handlePeerExchange(peer, ['50.0.0.1:16127'], []);
        manager.onPeerTopologyChange(() => {});
        manager.reset();
        expect(manager.peerTopologySize).to.equal(0);
        expect(manager.peerExchangeListenerCount).to.equal(0);
        const state = manager.getPendingUpdateState();
        expect(state.pendingAddsOutboundSize).to.equal(0);
        expect(state.pendingAddsInboundSize).to.equal(0);
        expect(state.pendingRemovesSize).to.equal(0);
        expect(state.hasPeerUpdateTimer).to.be.false;
      });
    });
  });

  describe('binary message handling', () => {


    describe('handleBinaryMessage', () => {
      it('should dispatch HASH_PRESENT to hashHandlers', () => {
        const ws = createMockWs('44.0.0.1');
        const peer = manager.add(ws, '44.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });
        const hexHash = 'abcdef0123456789abcdef0123456789abcdef01';
        let received = null;
        manager.hashHandlers = {
          handleHashPresent: (p, h) => { received = { peer: p, hash: h }; },
          handleHashRequest: () => {},
        };
        manager.handleBinaryMessage(peer, peerCodec.encodeHashPresent(hexHash));
        expect(received).to.not.be.null;
        expect(received.hash).to.equal(hexHash);
        expect(received.peer).to.equal(peer);
      });

      it('should dispatch HASH_REQUEST to hashHandlers', () => {
        const ws = createMockWs('44.0.0.1');
        const peer = manager.add(ws, '44.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });
        const hexHash = 'abcdef0123456789abcdef0123456789abcdef01';
        let received = null;
        manager.hashHandlers = {
          handleHashPresent: () => {},
          handleHashRequest: (p, h) => { received = { peer: p, hash: h }; },
        };
        manager.handleBinaryMessage(peer, peerCodec.encodeHashRequest(hexHash));
        expect(received).to.not.be.null;
        expect(received.hash).to.equal(hexHash);
      });

      it('should dispatch NAK to peer.onNakReceived with hash and reason', () => {
        const ws = createMockWs('44.0.0.1');
        const peer = manager.add(ws, '44.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });
        const spy = sinon.spy(peer, 'onNakReceived');
        const hexHash = 'abcdef0123456789abcdef0123456789abcdef01';
        manager.handleBinaryMessage(peer, peerCodec.encodeNak(hexHash, peerCodec.NAK_REASON.STALE));
        expect(peer.nakCount).to.equal(1);
        sinon.assert.calledWithExactly(spy, hexHash, peerCodec.NAK_REASON.STALE);
      });

      it('should dispatch PEER_EXCHANGE to handlePeerExchange', () => {
        const ws = createMockWs('44.0.0.1');
        const peer = manager.add(ws, '44.0.0.1', '16127', {
          source: PEER_SOURCE.RANDOM,
          remoteCapabilities: ['peerExchange', 'binaryMessages'],
        });
        manager.handleBinaryMessage(peer, peerCodec.encodePeerExchange(['50.0.0.1:16127'], ['50.0.0.2:16137']));
        expect(manager.hasTopologyEntry(peer.key)).to.be.true;
        const entry = manager.getTopologyEntry(peer.key);
        expect(entry.outbound.size).to.equal(1);
        expect(entry.inbound.size).to.equal(1);
      });

      it('passes a stateSyncReady on, with the connection it came on, from a peer that speaks it', () => {
        const ws = createMockWs('44.0.0.1');
        const peer = manager.add(ws, '44.0.0.1', '16127', {
          source: PEER_SOURCE.RANDOM,
          remoteCapabilities: ['binaryMessages', 'appStateSyncReady'],
        });
        const heard = sinon.spy();
        appSyncEvents.on(EVENTS.PEER_STATE_SYNC_READY, heard);
        try {
          manager.handleBinaryMessage(peer, peerCodec.encodeStateSyncReady());
        } finally {
          appSyncEvents.removeListener(EVENTS.PEER_STATE_SYNC_READY, heard);
        }
        sinon.assert.calledOnceWithExactly(heard, peer.key, peer.connectionId);
      });

      it('ignores a stateSyncReady from a peer that never said it speaks it', () => {
        const ws = createMockWs('44.0.0.1');
        const peer = manager.add(ws, '44.0.0.1', '16127', {
          source: PEER_SOURCE.RANDOM,
          remoteCapabilities: ['binaryMessages'],
        });
        const heard = sinon.spy();
        appSyncEvents.on(EVENTS.PEER_STATE_SYNC_READY, heard);
        try {
          manager.handleBinaryMessage(peer, peerCodec.encodeStateSyncReady());
        } finally {
          appSyncEvents.removeListener(EVENTS.PEER_STATE_SYNC_READY, heard);
        }
        sinon.assert.notCalled(heard);
      });

      it('should ignore unknown message types', () => {
        const ws = createMockWs('44.0.0.1');
        const peer = manager.add(ws, '44.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });
        const buf = Buffer.from([0xFF, 0x00, 0x01]);
        // Should not throw
        manager.handleBinaryMessage(peer, buf);
      });
    });

    describe('broadcastHash', () => {
      it('should send binary to capable peers and JSON to others', () => {
        const ws1 = createMockWs('44.0.0.1');
        manager.add(ws1, '44.0.0.1', '16127', {
          source: PEER_SOURCE.RANDOM,
          remoteCapabilities: ['binaryMessages'],
        });
        const ws2 = createMockWs('45.0.0.1');
        manager.add(ws2, '45.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });

        ws1.send.resetHistory();
        ws2.send.resetHistory();

        const hexHash = 'abcdef0123456789abcdef0123456789abcdef01';
        manager.broadcastHash(hexHash);

        // ws1 should get binary
        const bin = ws1.send.getCalls().find((c) => Buffer.isBuffer(c.args[0]));
        expect(bin).to.exist;
        expect(bin.args[0][0]).to.equal(peerCodec.MSG_TYPE.HASH_PRESENT);

        // ws2 should get JSON
        const json = ws2.send.getCalls().find((c) => typeof c.args[0] === 'string');
        expect(json).to.exist;
        const parsed = JSON.parse(json.args[0]);
        expect(parsed.messageHashPresent).to.equal(hexHash);
      });

      it('should exclude specified peer', () => {
        const ws1 = createMockWs('44.0.0.1');
        manager.add(ws1, '44.0.0.1', '16127', {
          source: PEER_SOURCE.RANDOM,
          remoteCapabilities: ['binaryMessages'],
        });
        ws1.send.resetHistory();
        manager.broadcastHash('abcdef0123456789abcdef0123456789abcdef01', '44.0.0.1:16127');
        expect(ws1.send.called).to.be.false;
      });
    });

    describe('sendHashRequest', () => {
      it('should send binary to capable peer', () => {
        const ws = createMockWs('44.0.0.1');
        manager.add(ws, '44.0.0.1', '16127', {
          source: PEER_SOURCE.RANDOM,
          remoteCapabilities: ['binaryMessages'],
        });
        ws.send.resetHistory();
        const hexHash = 'abcdef0123456789abcdef0123456789abcdef01';
        manager.sendHashRequest('44.0.0.1:16127', hexHash);
        const call = ws.send.getCall(0);
        expect(Buffer.isBuffer(call.args[0])).to.be.true;
        expect(call.args[0][0]).to.equal(peerCodec.MSG_TYPE.HASH_REQUEST);
      });

      it('should send JSON to legacy peer', () => {
        const ws = createMockWs('44.0.0.1');
        manager.add(ws, '44.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });
        ws.send.resetHistory();
        manager.sendHashRequest('44.0.0.1:16127', 'abcdef0123456789abcdef0123456789abcdef01');
        const call = ws.send.getCall(0);
        expect(typeof call.args[0]).to.equal('string');
        const parsed = JSON.parse(call.args[0]);
        expect(parsed.requestMessageHash).to.equal('abcdef0123456789abcdef0123456789abcdef01');
      });
    });
  });

  describe('binary frame interception in _bindHandlers', () => {


    it('should route binary Buffer to handleBinaryMessage', () => {
      const ws = createMockWs('44.0.0.1');
      const peer = manager.add(ws, '44.0.0.1', '16127', {
        source: PEER_SOURCE.RANDOM,
        remoteCapabilities: ['peerExchange', 'binaryMessages'],
      });
      const spy = sinon.spy(manager, 'handleBinaryMessage');
      const buf = peerCodec.encodePeerExchange(['50.0.0.1:16127'], ['50.0.0.2:16127']);
      ws.onmessage({ data: buf });
      expect(spy.calledOnce).to.be.true;
      expect(spy.firstCall.args[0]).to.equal(peer);
      expect(Buffer.isBuffer(spy.firstCall.args[1])).to.be.true;
    });

    it('should count binary message in messagesReceived and bytesReceived', () => {
      const ws = createMockWs('44.0.0.1');
      const peer = manager.add(ws, '44.0.0.1', '16127', {
        source: PEER_SOURCE.RANDOM,
        remoteCapabilities: ['peerExchange', 'binaryMessages'],
      });
      const buf = peerCodec.encodeHashPresent('abcdef0123456789abcdef0123456789abcdef01');
      manager.hashHandlers = { handleHashPresent: sinon.stub(), handleHashRequest: sinon.stub() };
      ws.onmessage({ data: buf });
      expect(peer.messagesReceived).to.equal(1);
      expect(peer.bytesReceived).to.equal(buf.length);
    });
  });

  describe('JSON peerExchange/peerUpdate receive in _bindHandlers', () => {
    it('should handle JSON peerExchange from capable peer', () => {
      const ws = createMockWs('44.0.0.1');
      const peer = manager.add(ws, '44.0.0.1', '16127', {
        source: PEER_SOURCE.RANDOM,
        remoteCapabilities: ['peerExchange'],
      });
      const msg = JSON.stringify({ type: 'peerExchange', outbound: ['50.0.0.1:16127'], inbound: ['50.0.0.2:16127'] });
      ws.onmessage({ data: msg });
      expect(manager.hasTopologyEntry(peer.key)).to.be.true;
      const entry = manager.getTopologyEntry(peer.key);
      expect(entry.outbound.has('50.0.0.1:16127')).to.be.true;
      expect(entry.inbound.has('50.0.0.2:16127')).to.be.true;
    });

    it('should handle JSON peerUpdate from capable peer', () => {
      const ws = createMockWs('44.0.0.1');
      const peer = manager.add(ws, '44.0.0.1', '16127', {
        source: PEER_SOURCE.RANDOM,
        remoteCapabilities: ['peerExchange'],
      });
      // First send a full exchange
      manager.handlePeerExchange(peer, ['50.0.0.1:16127'], []);
      // Then a JSON update
      const msg = JSON.stringify({ type: 'peerUpdate', addOutbound: ['50.0.0.3:16127'], addInbound: [], rm: ['50.0.0.1:16127'] });
      ws.onmessage({ data: msg });
      const entry = manager.getTopologyEntry(peer.key);
      expect(entry.outbound.has('50.0.0.3:16127')).to.be.true;
      expect(entry.outbound.has('50.0.0.1:16127')).to.be.false;
    });

    it('should ignore peerExchange from peer without capability', () => {
      const ws = createMockWs('44.0.0.1');
      manager.add(ws, '44.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });
      const msg = JSON.stringify({ type: 'peerExchange', outbound: ['50.0.0.1:16127'], inbound: [] });
      ws.onmessage({ data: msg });
      expect(manager.peerTopologySize).to.equal(0);
    });
  });

  describe('isValidPeerKey (private IP rejection)', () => {
    it('should reject 10.x.x.x private IPs in peer exchange', () => {
      const ws = createMockWs('44.0.0.1');
      const peer = manager.add(ws, '44.0.0.1', '16127', {
        source: PEER_SOURCE.RANDOM,
        remoteCapabilities: ['peerExchange'],
      });
      manager.handlePeerExchange(peer, ['10.0.0.1:16127', '50.0.0.1:16127'], []);
      const entry = manager.getTopologyEntry(peer.key);
      expect(entry.outbound.size).to.equal(1);
      expect(entry.outbound.has('50.0.0.1:16127')).to.be.true;
      expect(entry.outbound.has('10.0.0.1:16127')).to.be.false;
    });

    it('should reject 172.16-31.x.x private IPs', () => {
      const ws = createMockWs('44.0.0.1');
      const peer = manager.add(ws, '44.0.0.1', '16127', {
        source: PEER_SOURCE.RANDOM,
        remoteCapabilities: ['peerExchange'],
      });
      manager.handlePeerExchange(peer, ['172.16.0.1:16127', '172.31.255.1:16127', '172.15.0.1:16127', '172.32.0.1:16127'], []);
      const entry = manager.getTopologyEntry(peer.key);
      expect(entry.outbound.has('172.16.0.1:16127')).to.be.false;
      expect(entry.outbound.has('172.31.255.1:16127')).to.be.false;
      expect(entry.outbound.has('172.15.0.1:16127')).to.be.true;
      expect(entry.outbound.has('172.32.0.1:16127')).to.be.true;
    });

    it('should reject 192.168.x.x private IPs', () => {
      const ws = createMockWs('44.0.0.1');
      const peer = manager.add(ws, '44.0.0.1', '16127', {
        source: PEER_SOURCE.RANDOM,
        remoteCapabilities: ['peerExchange'],
      });
      manager.handlePeerExchange(peer, ['192.168.1.1:16127', '192.169.1.1:16127'], []);
      const entry = manager.getTopologyEntry(peer.key);
      expect(entry.outbound.has('192.168.1.1:16127')).to.be.false;
      expect(entry.outbound.has('192.169.1.1:16127')).to.be.true;
    });

    it('should reject loopback 127.x.x.x IPs', () => {
      const ws = createMockWs('44.0.0.1');
      const peer = manager.add(ws, '44.0.0.1', '16127', {
        source: PEER_SOURCE.RANDOM,
        remoteCapabilities: ['peerExchange'],
      });
      manager.handlePeerExchange(peer, ['127.0.0.1:16127', '50.0.0.1:16127'], []);
      const entry = manager.getTopologyEntry(peer.key);
      expect(entry.outbound.has('127.0.0.1:16127')).to.be.false;
      expect(entry.outbound.has('50.0.0.1:16127')).to.be.true;
    });

    it('should reject link-local 169.254.x.x IPs', () => {
      const ws = createMockWs('44.0.0.1');
      const peer = manager.add(ws, '44.0.0.1', '16127', {
        source: PEER_SOURCE.RANDOM,
        remoteCapabilities: ['peerExchange'],
      });
      manager.handlePeerExchange(peer, ['169.254.1.1:16127', '50.0.0.1:16127'], []);
      const entry = manager.getTopologyEntry(peer.key);
      expect(entry.outbound.has('169.254.1.1:16127')).to.be.false;
      expect(entry.outbound.has('50.0.0.1:16127')).to.be.true;
    });

    it('should reject CGN 100.64-127.x.x IPs', () => {
      const ws = createMockWs('44.0.0.1');
      const peer = manager.add(ws, '44.0.0.1', '16127', {
        source: PEER_SOURCE.RANDOM,
        remoteCapabilities: ['peerExchange'],
      });
      manager.handlePeerExchange(peer, ['100.64.0.1:16127', '100.127.0.1:16127', '100.63.0.1:16127'], []);
      const entry = manager.getTopologyEntry(peer.key);
      expect(entry.outbound.has('100.64.0.1:16127')).to.be.false;
      expect(entry.outbound.has('100.127.0.1:16127')).to.be.false;
      expect(entry.outbound.has('100.63.0.1:16127')).to.be.true;
    });

    it('should reject invalid port', () => {
      const ws = createMockWs('44.0.0.1');
      const peer = manager.add(ws, '44.0.0.1', '16127', {
        source: PEER_SOURCE.RANDOM,
        remoteCapabilities: ['peerExchange'],
      });
      manager.handlePeerExchange(peer, ['50.0.0.1:9999', '50.0.0.2:16127'], []);
      const entry = manager.getTopologyEntry(peer.key);
      expect(entry.outbound.has('50.0.0.1:9999')).to.be.false;
      expect(entry.outbound.has('50.0.0.2:16127')).to.be.true;
    });
  });

  describe('handlePeerUpdate size limit enforcement', () => {
    it('should not exceed PEER_EXCHANGE_MAX_PEERS * 2 during a single update', () => {
      const ws = createMockWs('44.0.0.1');
      const peer = manager.add(ws, '44.0.0.1', '16127', {
        source: PEER_SOURCE.RANDOM,
        remoteCapabilities: ['peerExchange'],
      });
      // Seed with 118 peers (close to 120 limit)
      const initialOut = [];
      const initialIn = [];
      for (let i = 0; i < 59; i++) initialOut.push(`50.${Math.floor(i / 256)}.${i % 256}.1:16127`);
      for (let i = 0; i < 59; i++) initialIn.push(`51.${Math.floor(i / 256)}.${i % 256}.1:16127`);
      manager.handlePeerExchange(peer, initialOut, initialIn);
      const entry = manager.getTopologyEntry(peer.key);
      expect(entry.outbound.size + entry.inbound.size).to.equal(118);

      // Try to add 50 more outbound — should only allow 2 before hitting 120
      const extraOut = [];
      for (let i = 0; i < 50; i++) extraOut.push(`52.${Math.floor(i / 256)}.${i % 256}.1:16127`);
      manager.handlePeerUpdate(peer, extraOut, [], []);
      expect(entry.outbound.size + entry.inbound.size).to.be.at.most(120);
    });
  });

  describe('binary frame rate limiting', () => {
    it('should rate limit binary frames', () => {

      sinon.stub(rateLimit, 'lruRateLimit').returns(false);

      const ws = createMockWs('44.0.0.1');
      const peer = manager.add(ws, '44.0.0.1', '16127', {
        source: PEER_SOURCE.RANDOM,
        remoteCapabilities: ['peerExchange', 'binaryMessages'],
      });
      const spy = sinon.spy(manager, 'handleBinaryMessage');

      const buf = peerCodec.encodeHashPresent('abcdef0123456789abcdef0123456789abcdef01');
      ws.onmessage({ data: buf });

      expect(spy.called).to.be.false;
      expect(peer.messagesReceived).to.equal(0);
    });
  });

  describe('network health monitor integration', () => {


    it('should call recordConnect on add()', () => {
      const monitor = new NetworkHealthMonitor();
      monitor.setPeerManager(manager);
      manager.networkHealthMonitor = monitor;
      const spy = sinon.spy(monitor, 'recordConnect');

      const ws = createMockWs('44.0.0.1');
      manager.add(ws, '44.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });

      expect(spy.calledOnce).to.be.true;
    });

    it('should call recordDisconnect on remove() with connectedAt and closeCode', () => {
      const monitor = new NetworkHealthMonitor();
      monitor.setPeerManager(manager);
      manager.networkHealthMonitor = monitor;
      const spy = sinon.spy(monitor, 'recordDisconnect');

      const ws = createMockWs('44.0.0.1');
      const peer = manager.add(ws, '44.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });
      manager.remove(peer.key, 1006);

      expect(spy.calledOnce).to.be.true;
      expect(spy.firstCall.args[0]).to.equal(peer.connectedAt);
      expect(spy.firstCall.args[1]).to.equal(1006);
    });

    it('should not crash if no monitor is set', () => {
      manager.networkHealthMonitor = null;
      const ws = createMockWs('44.0.0.1');
      const peer = manager.add(ws, '44.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });
      // Should not throw
      manager.remove(peer.key, 1006);
    });
  });

  describe('ephemeral peers', () => {
    it('should add an ephemeral peer with EPHEMERAL source', () => {
      const ws = createMockWs('50.0.0.1');
      const peer = manager.addEphemeral(ws, '50.0.0.1', '16127');
      expect(peer.source).to.equal(PEER_SOURCE.EPHEMERAL);
      expect(peer.key).to.equal('50.0.0.1:16127');
    });

    it('should not include ephemeral peers in allValues', () => {
      const ws = createMockWs('50.0.0.1');
      manager.addEphemeral(ws, '50.0.0.1', '16127');
      const keys = [...manager.allValues()].map((p) => p.key);
      expect(keys).to.not.include('50.0.0.1:16127');
    });

    it('should not include ephemeral peers in outbound or inbound iterators', () => {
      const ws = createMockWs('50.0.0.1');
      manager.addEphemeral(ws, '50.0.0.1', '16127');
      const outbound = [...manager.outboundValues()].map((p) => p.key);
      const inbound = [...manager.inboundValues()].map((p) => p.key);
      expect(outbound).to.not.include('50.0.0.1:16127');
      expect(inbound).to.not.include('50.0.0.1:16127');
    });

    it('should not affect peer count thresholds', () => {
      const spy = sinon.spy();
      manager.on('peerThresholdReached', spy);
      for (let i = 0; i < 15; i += 1) {
        const ws = createMockWs(`50.0.${i}.1`);
        manager.addEphemeral(ws, `50.0.${i}.1`, '16127');
      }
      expect(spy.called).to.be.false;
    });

    it('should remove ephemeral peer without triggering reconnection', () => {
      const ws = createMockWs('50.0.0.1');
      manager.addEphemeral(ws, '50.0.0.1', '16127');
      const removed = manager.removeEphemeral('50.0.0.1:16127');
      expect(removed).to.not.be.null;
      expect(removed.key).to.equal('50.0.0.1:16127');
      // Leaves no trace behind: not held, nothing pending
      expect(manager.has('50.0.0.1:16127')).to.equal(false);
      expect(manager.isPending('50.0.0.1:16127')).to.equal(false);
    });

    it('should coexist with a regular peer on the same IP:port', () => {
      const ws1 = createMockWs('50.0.0.1');
      const ws2 = createMockWs('50.0.0.1');
      const regular = manager.add(ws1, '50.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });
      const ephemeral = manager.addEphemeral(ws2, '50.0.0.1', '16127');
      expect(regular.key).to.equal(ephemeral.key);
      // Regular peer in allValues, ephemeral not
      const keys = [...manager.allValues()].map((p) => p.key);
      expect(keys).to.include('50.0.0.1:16127');
      // Remove ephemeral — regular should still exist
      manager.removeEphemeral('50.0.0.1:16127');
      expect(manager.has('50.0.0.1:16127')).to.be.true;
      // Remove regular — should be gone
      manager.remove('50.0.0.1:16127');
      expect(manager.has('50.0.0.1:16127')).to.be.false;
    });

    it('should set remote capabilities on ephemeral peer', () => {
      const ws = createMockWs('50.0.0.1');
      const peer = manager.addEphemeral(ws, '50.0.0.1', '16127', {
        remoteCapabilities: ['transmissionTimestamps', 'appStateSync'],
      });
      expect(peer.remoteCapabilities.has('appStateSync')).to.be.true;
    });
  });
});

describe('sync peer availability', () => {
  let manager;

  // A peer the manager can actually ask: it speaks appStateSync and has reported
  // its uptime. Both arrive at handshake, so this mirrors a completed handshake.
  function addAskablePeer(mgr, ip, uptime = 9000) {
    return mgr.add(createMockWs(ip), ip, '16127', {
      source: PEER_SOURCE.RANDOM,
      remoteCapabilities: ['appStateSync'],
      remoteFluxUptime: uptime,
    });
  }

  beforeEach(() => {
    manager = new FluxPeerManager();
    manager.messageDispatcher = sinon.stub().resolves();
    manager.syncResponseDispatcher = sinon.stub().resolves();
  });

  afterEach(() => {
    sinon.restore();
    manager.reset();
  });

  it('announces the edge when the first askable peer arrives', () => {
    const spy = sinon.spy();
    manager.on('syncPeersAvailable', spy);

    addAskablePeer(manager, '10.0.0.1');

    expect(spy.calledOnce).to.equal(true);
  });

  it('does not re-announce while a peer is still askable', () => {
    addAskablePeer(manager, '10.0.0.1');
    const spy = sinon.spy();
    manager.on('syncPeersAvailable', spy);

    addAskablePeer(manager, '10.0.0.2');

    expect(manager.hasSyncCandidate()).to.equal(true);
    expect(spy.called, 'level already high, no new edge').to.equal(false);
  });

  it('does not count a peer that has not reported its uptime', () => {
    const spy = sinon.spy();
    manager.on('syncPeersAvailable', spy);

    manager.add(createMockWs('10.0.0.1'), '10.0.0.1', '16127', {
      source: PEER_SOURCE.RANDOM,
      remoteCapabilities: ['appStateSync'],
    });

    expect(manager.hasSyncCandidate(), 'uptime unknown, cannot be asked').to.equal(false);
    expect(spy.called).to.equal(false);
    expect(manager.getEligibleSyncPeers(0)).to.have.lengthOf(0);
  });

  it('does not count a peer that cannot serve app state sync', () => {
    const spy = sinon.spy();
    manager.on('syncPeersAvailable', spy);

    manager.add(createMockWs('10.0.0.1'), '10.0.0.1', '16127', {
      source: PEER_SOURCE.RANDOM,
      remoteCapabilities: ['peerExchange'],
      remoteFluxUptime: 9000,
    });

    expect(manager.hasSyncCandidate()).to.equal(false);
    expect(spy.called).to.equal(false);
  });

  it('re-announces after an unanswered ping drops the fleet out of candidacy', () => {
    const peer = addAskablePeer(manager, '10.0.0.1');
    const spy = sinon.spy();
    manager.on('syncPeersAvailable', spy);

    // A ping in flight is not a missed pong: candidacy goes only once a ping has
    // gone unanswered for a whole interval, which is the window a sync round can
    // land in and find nobody to ask.
    peer.onPingSent();
    peer.onPingSent();
    manager.refreshSyncAvailability();
    expect(manager.hasSyncCandidate(), 'unanswered ping is not askable').to.equal(false);
    expect(spy.called, 'falling is not an edge').to.equal(false);

    peer.onPongReceived();

    expect(manager.hasSyncCandidate()).to.equal(true);
    expect(spy.calledOnce, 'the pong that restores candidacy is the edge').to.equal(true);
  });

  // Rewritten at the rebase, not deleted, because its premise was retired rather
  // than its subject. It asserted that the uptime floor is a caller decision and
  // candidacy is purely structural; development's #1797 removed the floor
  // parameter entirely (its serviceManager wiring passes none) and replaced it
  // with a capability test, so there is no caller floor left to keep out of
  // candidacy. The rule below is what is now true, and candidacy has to carry it:
  // announcing syncPeersAvailable for a peer that selection will reject is
  // exactly the vacuous round this edge exists to prevent.
  it('admits a peer that can refuse whatever its uptime, and holds the bar for one that cannot', () => {
    // Cannot refuse and below the legacy bar: an older build answers a request it
    // cannot serve with an empty batch, indistinguishable from a complete survey
    // of an empty network - so it is not askable.
    addAskablePeer(manager, '10.0.0.1', 100);
    expect(manager.hasSyncCandidate(), 'young, cannot refuse: not askable').to.equal(false);
    expect(manager.getEligibleSyncPeers(), 'and not selectable').to.have.lengthOf(0);

    // Can refuse: asked whatever its uptime, because refusing answers the
    // question the uptime was standing in for.
    manager.add(createMockWs('10.0.0.2'), '10.0.0.2', '16127', {
      source: PEER_SOURCE.RANDOM,
      remoteCapabilities: ['appStateSync', 'appStateSyncRefusal'],
      remoteFluxUptime: 100,
    });
    expect(manager.hasSyncCandidate(), 'young, can refuse: askable').to.equal(true);
    expect(manager.getEligibleSyncPeers(), 'and selectable').to.have.lengthOf(1);
  });
});

describe('FluxPeerManager — a stopping process closes its held connections with a code', () => {
  let manager;

  beforeEach(() => {
    manager = new FluxPeerManager();
    manager.messageDispatcher = sinon.stub().resolves();
    manager.syncResponseDispatcher = sinon.stub().resolves();
    manager.allowConnections();
  });

  afterEach(() => {
    sinon.restore();
    manager.reset();
  });

  // A socket whose close() completes like a real one: the close frame goes
  // out and the 'close' event follows on the next turn.
  function closingWs(ip) {
    const ws = createMockWs(ip);
    ws.close = sinon.stub().callsFake((code, reason) => {
      setImmediate(() => ws.emit('close', code, reason));
    });
    return ws;
  }

  it('the two stop codes sit above every policy code, and a drop with either is reconnect-worthy', () => {
    expect(CLOSE_CODES.SHUTTING_DOWN).to.equal(4023);
    expect(CLOSE_CODES.RESTARTING).to.equal(4024);
    expect(FluxPeerManager.shouldReconnect(CLOSE_CODES.SHUTTING_DOWN)).to.equal(true);
    expect(FluxPeerManager.shouldReconnect(CLOSE_CODES.RESTARTING)).to.equal(true);
    // NODE_UNCONFIRMED is reconnect-worthy too, and that is development's, not an
    // over-broadening of this commit: its comment records the remote still booting
    // and dialling back 150ms later on the fleet, which makes it a statement about
    // WHEN rather than about us. Asserted here so the two reasons stay distinct -
    // a stop code says "coming back", this one says "not ready yet".
    expect(FluxPeerManager.shouldReconnect(CLOSE_CODES.NODE_UNCONFIRMED)).to.equal(true);
    // A real policy close still backs the dialer off, and nobody accuses.
    // LOCKED_OUT is this commit's rename of QUARANTINED; asserting the old name
    // here passed `undefined` and answered true off the no-close-code branch.
    expect(CLOSE_CODES.LOCKED_OUT).to.equal(4022);
    expect(FluxPeerManager.shouldReconnect(CLOSE_CODES.LOCKED_OUT)).to.equal(false);
  });

  it('closeAllForStop closes every held peer with the code and resolves once their close frames have gone', async () => {
    const ws1 = closingWs('10.0.0.1');
    const ws2 = closingWs('10.0.0.2');
    manager.add(ws1, '10.0.0.1', '16127', { source: PEER_SOURCE.RANDOM });
    manager.add(ws2, '10.0.0.2', '16127', { source: PEER_SOURCE.INBOUND });

    const closed = await manager.closeAllForStop(CLOSE_CODES.RESTARTING, { flushMs: 2000 });

    expect(closed).to.equal(2);
    sinon.assert.calledWith(ws1.close, CLOSE_CODES.RESTARTING);
    sinon.assert.calledWith(ws2.close, CLOSE_CODES.RESTARTING);
  });

  it('closeAllForStop sends the stop statement to a processStop peer, immediately before its close frame', async () => {
    const ws = closingWs('10.0.0.11');
    const peer = manager.add(ws, '10.0.0.11', '16127', { source: PEER_SOURCE.INBOUND });
    peer.remoteCapabilities.add('processStop');

    await manager.closeAllForStop(CLOSE_CODES.RESTARTING, { flushMs: 2000, statement: '{"stop":1}' });

    sinon.assert.calledOnce(ws.send);
    expect(ws.send.firstCall.args[0]).to.match(/\{"stop":1\}$/);
    expect(ws.send.calledBefore(ws.close)).to.equal(true);
    sinon.assert.calledWith(ws.close, CLOSE_CODES.RESTARTING);
  });

  it('closeAllForStop sends a peer that does not claim processStop the close alone', async () => {
    const ws = closingWs('10.0.0.12');
    manager.add(ws, '10.0.0.12', '16127', { source: PEER_SOURCE.INBOUND });

    await manager.closeAllForStop(CLOSE_CODES.RESTARTING, { flushMs: 2000, statement: '{"stop":1}' });

    sinon.assert.notCalled(ws.send);
    sinon.assert.calledWith(ws.close, CLOSE_CODES.RESTARTING);
  });

  it('closeAllForStop with no statement sends nothing before the close', async () => {
    const ws = closingWs('10.0.0.13');
    const peer = manager.add(ws, '10.0.0.13', '16127', { source: PEER_SOURCE.INBOUND });
    peer.remoteCapabilities.add('processStop');

    await manager.closeAllForStop(CLOSE_CODES.SHUTTING_DOWN, { flushMs: 2000 });

    sinon.assert.notCalled(ws.send);
    sinon.assert.calledWith(ws.close, CLOSE_CODES.SHUTTING_DOWN);
  });

  it('a held connection\'s removal carries the stop statement its far end sent, or null', () => {
    const removed = [];
    manager.on('peer:removed', (info) => removed.push(info));
    const stopping = manager.add(createMockWs('10.0.0.14'), '10.0.0.14', '16127', { source: PEER_SOURCE.RANDOM });
    manager.add(createMockWs('10.0.0.15'), '10.0.0.15', '16127', { source: PEER_SOURCE.RANDOM });
    stopping.stopStatement = { data: { type: 'fluxprocessstop' } };

    manager.remove('10.0.0.14:16127', CLOSE_CODES.RESTARTING);
    manager.remove('10.0.0.15:16127', 1006);

    expect(removed.map((info) => info.stopStatement)).to.deep.equal([{ data: { type: 'fluxprocessstop' } }, null]);
  });

  it('a peer that never acknowledges does not hold the exit past the bound', async () => {
    const clock = sinon.useFakeTimers();
    const ws = createMockWs('10.0.0.3'); // close() is a bare stub: no frame, no event
    manager.add(ws, '10.0.0.3', '16127', { source: PEER_SOURCE.RANDOM });

    let settled = false;
    const pending = manager.closeAllForStop(CLOSE_CODES.SHUTTING_DOWN, { flushMs: 2000 })
      .then((count) => { settled = true; return count; });
    await clock.tickAsync(1999);
    expect(settled).to.equal(false);
    await clock.tickAsync(1);
    expect(await pending).to.equal(1);
    sinon.assert.calledWith(ws.close, CLOSE_CODES.SHUTTING_DOWN);
    clock.restore();
  });

  it('an ephemeral connection is not a held one: it is left to its own lifetime', async () => {
    const held = closingWs('10.0.0.4');
    manager.add(held, '10.0.0.4', '16127', { source: PEER_SOURCE.RANDOM });
    const ephemeral = closingWs('10.0.0.5');
    manager.addEphemeral(ephemeral, '10.0.0.5', '16127');

    const closed = await manager.closeAllForStop(CLOSE_CODES.RESTARTING, { flushMs: 2000 });

    expect(closed).to.equal(1);
    sinon.assert.notCalled(ephemeral.close);
  });

  it('once the stop has begun, a newcomer is closed with the stop code and never held', async () => {
    // A dial in flight can complete after the held connections were
    // announced, and an upgrade can arrive during the flush. Either would
    // be held by the far end for the moments this process has left and then
    // drop unannounced when it exits — a death to its juror, on a stop that
    // was announced. So the stop refuses every peering after it began, with
    // the same code, and the far end reads the same announcement.
    const held = closingWs('10.0.0.6');
    manager.add(held, '10.0.0.6', '16127', { source: PEER_SOURCE.RANDOM });
    expect(manager.stopping).to.equal(false);
    const stop = manager.closeAllForStop(CLOSE_CODES.RESTARTING, { flushMs: 2000 });
    expect(manager.stopping).to.equal(true);

    const late = closingWs('10.0.0.7');
    const added = manager.add(late, '10.0.0.7', '16127', { source: PEER_SOURCE.RANDOM });
    expect(added).to.equal(null);
    sinon.assert.calledWith(late.close, CLOSE_CODES.RESTARTING);
    expect(manager.has('10.0.0.7:16127')).to.equal(false);

    const upgrade = createMockWs('10.0.0.8', '16127');
    upgrade.close = sinon.stub();
    manager.validateAndAddInbound(upgrade, '16127', createMockReq('10.0.0.8'));
    sinon.assert.calledWith(upgrade.close, CLOSE_CODES.RESTARTING);
    expect(manager.has('10.0.0.8:16127')).to.equal(false);

    expect(await stop).to.equal(1); // the held one, and only it
  });

  it('a socket admitted and awaiting its deferred refusal at the stop is closed with the stop code, not left to die with the process', async () => {
    // A refused inbound is closed a second after the upgrade, and until
    // then the far end holds it as a peer. A stop that begins inside that
    // second used to exit before the refusal landed, and the holder read
    // 1006 on a stop that was announced everywhere else.
    manager.numberOfFluxNodes = 10_000;
    manager.allowConnections();
    const held = closingWs('8.8.8.8');
    manager.add(held, '8.8.8.8', '16127', { source: PEER_SOURCE.INBOUND });
    const clock = sinon.useFakeTimers();
    const duplicate = closingWs('8.8.8.8');
    manager.validateAndAddInbound(duplicate, '16127', createMockReq('8.8.8.8'));
    sinon.assert.notCalled(duplicate.close); // its refusal is a second away

    const stop = manager.closeAllForStop(CLOSE_CODES.SHUTTING_DOWN, { flushMs: 2000 });
    sinon.assert.calledWith(duplicate.close, CLOSE_CODES.SHUTTING_DOWN);
    sinon.assert.calledWith(held.close, CLOSE_CODES.SHUTTING_DOWN);
    await clock.tickAsync(1500);
    sinon.assert.neverCalledWith(duplicate.close, CLOSE_CODES.DUPLICATE_PEER); // the refusal timer is spent
    expect(await stop).to.equal(1);
    clock.restore();
  });

  describe('incomingCap', () => {
    it('grows with the network within four and nine times the inbound minimum', () => {
      expect(FluxPeerManager.incomingCap(0)).to.equal(16);
      expect(FluxPeerManager.incomingCap(3200)).to.equal(20);
      expect(FluxPeerManager.incomingCap(16_000)).to.equal(36);
    });

    it('never falls below the network\'s floor', () => {
      const { get } = config;
      sinon.stub(config, 'get').callsFake((key) => ({
        'fluxapps.minIncoming': 2, 'fluxapps.incomingCapFloor': 32,
      }[key] ?? get.call(config, key)));
      try {
        expect(FluxPeerManager.incomingCap(100)).to.equal(32);
      } finally {
        config.get.restore();
      }
    });
  });

  // The cache entries this file's cases wrote expire on timers.
  after(() => {
    cacheManager.resetCaches();
  });
});
