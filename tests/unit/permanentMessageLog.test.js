'use strict';

const http = require('node:http');
const net = require('node:net');
const { Readable } = require('node:stream');
const zlib = require('node:zlib');
const { once, EventEmitter } = require('node:events');
const { expect } = require('chai');
const sinon = require('sinon');
const proxyquire = require('proxyquire');
const express = require('express');
const compression = require('compression');
const config = require('config');

const dbHelper = require('../../ZelBack/src/services/dbHelper');
const permanentMessageLog = require('../../ZelBack/src/services/appMessaging/permanentMessageLog');
const { FluxServer } = require('../../ZelBack/src/lib/fluxServer');
const { requireMongo } = require('./dbTestHelper');
const { asConfig } = require('./fixtures/config');
const appRecords = require('../../ZelBack/src/services/appDatabase/appRecords');
const appDomain = require('./fixtures/appDomain');

const { readMessageLog, writeMessageLog, MESSAGE_LOG_CONTENT_TYPE } = permanentMessageLog;

const message = (i, height = 1000 + i) => ({
  type: 'fluxappregister',
  version: 1,
  hash: `log-hash-${i}`,
  timestamp: 1_700_000_000_000 + i,
  signature: `sig${i}`,
  txid: `tx${i}`,
  height,
  valueSat: 100,
  appSpecifications: { name: `logapp${i}`, version: 4, owner: 'alice' },
});

async function collect(iterable) {
  const items = [];
  // eslint-disable-next-line no-restricted-syntax
  for await (const item of iterable) items.push(item);
  return items;
}

/**
 * Serves the route through the compression filter the node uses, and returns the server's base
 * URL and a way to close it.
 */
async function serve(handler) {
  const app = express();
  app.use(compression({ filter: FluxServer.shouldCompress }));
  app.get('/apps/permanentmessagesbyheight', handler);
  const server = http.createServer(app);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { url: `http://127.0.0.1:${server.address().port}/apps/permanentmessagesbyheight`, server };
}

/** GETs a URL, returning the response and its body decoded as a client asking for gzip sees it. */
async function get(url) {
  const res = await new Promise((resolve, reject) => {
    http.get(url, { headers: { 'Accept-Encoding': 'gzip' } }, resolve).on('error', reject);
  });
  const body = res.headers['content-encoding'] === 'gzip' ? res.pipe(zlib.createGunzip()) : res;
  return { res, body };
}

describe('permanentMessageLog tests', () => {
  afterEach(() => {
    sinon.restore();
  });

  describe('readMessageLog', () => {
    const closing = (count) => JSON.stringify({ status: 'success', data: { count } });
    const body = (...pieces) => Readable.from(pieces.map((piece) => Buffer.from(piece)));

    it('yields each message of a complete log, across chunk boundaries', async () => {
      const text = `${JSON.stringify(message(1))}\n${JSON.stringify(message(2))}\n${closing(2)}\n`;
      const read = await collect(readMessageLog(body(text.slice(0, 17), text.slice(17, 200), text.slice(200))));
      expect(read).to.deep.equal([message(1), message(2)]);
    });

    it('yields what arrived, then throws, for a log without its closing line', async () => {
      const read = [];
      let error;
      try {
        // eslint-disable-next-line no-restricted-syntax
        for await (const entry of readMessageLog(body(`${JSON.stringify(message(1))}\n`))) read.push(entry);
      } catch (e) {
        error = e;
      }
      expect(read).to.deep.equal([message(1)]);
      expect(error.message).to.equal('message log ended after 1 messages without its closing line');
    });

    it('throws for a log whose closing count does not match its lines', async () => {
      const text = `${JSON.stringify(message(1))}\n${closing(2)}\n`;
      await collect(readMessageLog(body(text))).then(
        () => expect.fail('read a short log as whole'),
        (error) => expect(error.message).to.equal('message log closed on 2 messages, 1 arrived'),
      );
    });

    it('throws for a line after the closing line', async () => {
      const text = `${closing(0)}\n${JSON.stringify(message(1))}\n`;
      await collect(readMessageLog(body(text))).then(
        () => expect.fail('read past the closing line'),
        (error) => expect(error.message).to.equal('message log continues past its closing line'),
      );
    });

    it('throws for a body cut off part way through a line', async () => {
      const text = `${JSON.stringify(message(1))}\n${JSON.stringify(message(2)).slice(0, 30)}`;
      await collect(readMessageLog(body(text))).then(
        () => expect.fail('read a cut-off line'),
        (error) => expect(error).to.be.instanceOf(SyntaxError),
      );
    });

    it('yields the messages before a line longer than any message a node takes, then throws without reading on', async () => {
      const longest = 16 * 1024;
      const { readMessageLog: readWithLimit } = proxyquire('../../ZelBack/src/services/appMessaging/permanentMessageLog', {
        config: asConfig({ ...config, fluxapps: { ...config.fluxapps, gossipMessageMaxBytes: longest } }),
      });
      const padding = 'x'.repeat(1024);
      let piecesRead = 0;
      // a line twice as long as the limit, never ended
      async function* endless() {
        yield Buffer.from(`${JSON.stringify(message(1))}\n{"hash":"log-hash-2","pad":"`);
        while (piecesRead * padding.length < 2 * longest) {
          piecesRead += 1;
          yield Buffer.from(padding);
        }
      }
      const read = [];
      let error;
      try {
        // eslint-disable-next-line no-restricted-syntax
        for await (const entry of readWithLimit(endless())) read.push(entry);
      } catch (e) {
        error = e;
      }
      expect(read).to.deep.equal([message(1)]);
      expect(error.message).to.equal(`message log line 2 runs past ${longest} characters`);
      expect(piecesRead, 'pieces read past the limit').to.equal(Math.ceil(longest / padding.length));
    });

    it('throws the server\'s reason for a request it refused', async () => {
      const refusal = JSON.stringify({ status: 'error', data: { code: undefined, name: 'Error', message: 'fromHeight must be a block height' } });
      await collect(readMessageLog(body(refusal))).then(
        () => expect.fail('read a refusal as a log'),
        (error) => expect(error.message).to.equal('peer could not read its message log: fromHeight must be a block height'),
      );
    });
  });

  describe('writeMessageLog', () => {
    // A response that takes nothing more until drained, as a client that stopped reading leaves it.
    function stalledResponse() {
      const res = new EventEmitter();
      res.written = [];
      res.write = sinon.stub().callsFake((piece) => { res.written.push(piece); return false; });
      res.end = sinon.stub();
      return res;
    }

    it('reads no further from the database while the client is not taking the log', async () => {
      const big = { ...message(0), padding: 'x'.repeat(70 * 1024) };
      let pulled = 0;
      async function* cursor() {
        for (let i = 0; i < 10; i += 1) {
          pulled += 1;
          yield { ...big, hash: `log-hash-${i}` };
        }
      }
      const res = stalledResponse();
      let closed = false;
      res.once('close', () => { closed = true; });
      const writing = writeMessageLog(res, cursor(), () => closed);
      await new Promise((resolve) => { setImmediate(resolve); });

      expect(pulled).to.equal(1);
      expect(res.write.callCount).to.equal(1);

      res.emit('drain');
      await new Promise((resolve) => { setImmediate(resolve); });
      expect(pulled).to.equal(2);

      res.emit('close');
      await writing;
      expect(pulled).to.equal(2);
      expect(res.end.called).to.equal(false);
    });

    it('stops reading from the database once the client has gone', async () => {
      let pulled = 0;
      let closed = false;
      async function* cursor() {
        for (let i = 0; i < 10; i += 1) {
          pulled += 1;
          if (i === 3) closed = true;
          yield message(i);
        }
      }
      const res = stalledResponse();
      await writeMessageLog(res, cursor(), () => closed);

      expect(pulled).to.equal(4);
      expect(res.end.called).to.equal(false);
    });
  });

  describe('getPermanentMessagesByHeightAPI', () => {
    let server;

    afterEach(async () => {
      if (server) {
        server.closeAllConnections();
        server.close();
        server = null;
      }
    });

    /** A confirmed message as the records answer it. */
    const confirmed = (entry) => ({ permanentForm: () => entry });

    /**
     * The route served over confirmed messages that answer `messages` by height, failing with
     * `failure` once those have been read, on a node whose chain is at `tip`.
     */
    async function serveFrom(messages, failure, { tip = 3_000_000 } = {}) {
      let served = 0;
      const confirmedByHeight = sinon.stub().callsFake(async ({ fromHeight, toHeight }) => {
        if (failure && served === messages.length && served > 0) throw failure;
        if (failure && messages.length === 0) throw failure;
        const window = messages.filter((m) => m.height >= fromHeight && m.height <= toHeight);
        served += window.length;
        return window.map(confirmed);
      });
      const log = proxyquire('../../ZelBack/src/services/appMessaging/permanentMessageLog', {
        '../appDatabase/appRecords': { messages: () => ({ confirmedByHeight }) },
        '../daemonService/daemonStatus': { getCurrentDaemonHeader: () => tip },
        '../../lib/log': { error: sinon.stub() },
      });
      const app = await serve(log.getPermanentMessagesByHeightAPI);
      ({ server } = app);
      return { url: app.url, confirmedByHeight };
    }

    it('serves a log compressed, as one message per line and a closing count', async () => {
      const messages = Array(2000).fill(null).map((_, i) => message(i));
      const { url, confirmedByHeight } = await serveFrom(messages);

      const { res, body } = await get(`${url}?fromHeight=1000&toHeight=2999`);

      expect(res.headers['content-type']).to.equal(MESSAGE_LOG_CONTENT_TYPE);
      expect(res.headers['content-encoding']).to.equal('gzip');
      expect(await collect(readMessageLog(body))).to.deep.equal(messages);
      sinon.assert.calledOnceWithExactly(confirmedByHeight, { fromHeight: 1000, toHeight: 2999 });
    });

    it('reads the range ten thousand blocks at a time, no higher than the chain\'s tip', async () => {
      const { url, confirmedByHeight } = await serveFrom([message(0)], null, { tip: 21_000 });

      const { body } = await get(`${url}?fromHeight=1000&toHeight=99999`);
      await collect(readMessageLog(body));

      expect(confirmedByHeight.getCalls().map((call) => call.args[0])).to.deep.equal([
        { fromHeight: 1000, toHeight: 10_999 }, { fromHeight: 11_000, toHeight: 20_999 }, { fromHeight: 21_000, toHeight: 21_000 },
      ]);
    });

    it('answers an error before reading anything while it does not know the chain\'s height', async () => {
      const { url, confirmedByHeight } = await serveFrom([message(0)], null, { tip: 0 });

      const { body } = await get(`${url}?fromHeight=1000&toHeight=2000`);
      const [text] = await collect(body);

      expect(JSON.parse(text.toString()).data.message).to.equal('This node does not know the chain\'s height yet');
      sinon.assert.notCalled(confirmedByHeight);
    });

    it('listens once for the response to take more, however many pieces wait for it', async () => {
      const compressors = [];
      const { createGzip } = zlib;
      sinon.stub(zlib, 'createGzip').callsFake(function recordCompressor(...args) {
        const compressor = createGzip.apply(zlib, args);
        sinon.spy(compressor, 'emit');
        compressors.push(compressor);
        return compressor;
      });
      try {
        const messages = Array(40).fill(null).map((_, i) => ({ ...message(i), padding: 'x'.repeat(70 * 1024) }));
        const { url } = await serveFrom(messages);

        const { body } = await get(`${url}?fromHeight=1000&toHeight=1039`);
        expect(await collect(readMessageLog(body))).to.have.lengthOf(40);

        const [compressor] = compressors;
        const drains = compressor.emit.getCalls().filter((call) => call.args[0] === 'drain').length;
        expect(drains, 'times the response waited to take more').to.be.above(10);
        expect(compressor.listenerCount('drain')).to.equal(1);
      } finally {
        zlib.createGzip.restore();
      }
    });

    it('sends each piece as it is written, while the log is still being read', async () => {
      const messages = Array(400).fill(null).map((_, i) => ({ ...message(i), padding: 'x'.repeat(300) }));
      let finish;
      const finished = new Promise((resolve) => { finish = resolve; });
      // the first window answers at once, the next only once the case lets it
      const confirmedByHeight = sinon.stub();
      confirmedByHeight.onFirstCall().resolves(messages.map((entry) => ({ permanentForm: () => entry })));
      confirmedByHeight.onSecondCall().callsFake(async () => { await finished; return []; });
      const log = proxyquire('../../ZelBack/src/services/appMessaging/permanentMessageLog', {
        '../appDatabase/appRecords': { messages: () => ({ confirmedByHeight }) },
        '../daemonService/daemonStatus': { getCurrentDaemonHeader: () => 3_000_000 },
      });
      const served = await serve(log.getPermanentMessagesByHeightAPI);
      ({ server } = served);

      const { body } = await get(`${served.url}?fromHeight=1000&toHeight=11399`);
      const arrived = [];
      const reading = (async function readAll() {
        // eslint-disable-next-line no-restricted-syntax
        for await (const entry of readMessageLog(body)) arrived.push(entry);
      }());
      const deadline = Date.now() + 5000;
      while (arrived.length === 0 && Date.now() < deadline) {
        // eslint-disable-next-line no-await-in-loop
        await new Promise((resolve) => { setTimeout(resolve, 20); });
      }

      expect(arrived.length, 'messages received while the log is open').to.be.above(0);
      finish();
      await reading;
      expect(arrived).to.have.lengthOf(400);
    });

    it('ends a log it could not read to the end with an error line, after the messages it sent', async () => {
      const messages = Array(2000).fill(null).map((_, i) => message(i));
      const { url } = await serveFrom(messages, new Error('cursor killed'));

      const { body } = await get(`${url}?fromHeight=1000&toHeight=12999`);
      const read = [];
      let error;
      try {
        // eslint-disable-next-line no-restricted-syntax
        for await (const entry of readMessageLog(body)) read.push(entry);
      } catch (e) {
        error = e;
      }

      expect(read).to.deep.equal(messages);
      expect(error.message).to.equal('peer could not read its message log: cursor killed');
    });

    it('answers an error envelope when the log fails before its first line', async () => {
      const { url } = await serveFrom([], new Error('database gone'));

      const { res, body } = await get(`${url}?fromHeight=1&toHeight=2`);

      expect(res.headers['content-type']).to.match(/^application\/json/);
      await collect(readMessageLog(body)).then(
        () => expect.fail('read a failure as a log'),
        (error) => expect(error.message).to.equal('peer could not read its message log: database gone'),
      );
    });

    [
      ['no heights', '', 'fromHeight must be a block height'],
      ['a height that is not a number', '?fromHeight=abc&toHeight=5', 'fromHeight must be a block height'],
      ['a negative height', '?fromHeight=-1&toHeight=5', 'fromHeight must be a block height'],
      ['a fractional height', '?fromHeight=1&toHeight=5.5', 'toHeight must be a block height'],
      ['a height given twice', '?fromHeight=1&fromHeight=2&toHeight=5', 'fromHeight must be a block height'],
      ['a range that runs backwards', '?fromHeight=6&toHeight=5', 'fromHeight must not be above toHeight'],
    ].forEach(([name, query, reason]) => {
      it(`refuses ${name} without reading the database`, async () => {
        const { url, confirmedByHeight } = await serveFrom([]);

        const { body } = await get(`${url}${query}`);
        const [text] = await collect(body);

        expect(JSON.parse(text.toString())).to.deep.equal({ status: 'error', data: { name: 'Error', message: reason } });
        expect(confirmedByHeight.called).to.equal(false);
      });
    });

    describe('against the database', () => {
      const OWNER = '1EHNa6Q4Jz2uvNExL497mE43ikXhwF6kZm';
      let appMessages;

      // A confirmed v8 message paid at a height, as the chain and the store record it.
      async function storeConfirmed(i, height) {
        const hash = `log-hash-${i}`;
        await appRecords.messages().recordPayment({
          hash, txid: `tx-${hash}`, height, txIndex: 0, value: 100,
        });
        const spec = await appDomain.v8Spec({ name: `LogApp${i}`, owner: OWNER });
        await appRecords.messages().storeContents({
          hash, type: 'fluxappregister', version: 1, timestamp: 1_700_000_000_000 + i, signature: OWNER, appSpecifications: spec.serialize(),
        }, { receivedAt: new Date() });
      }

      before(async function () {
        await requireMongo.call(this);
        appMessages = dbHelper.databaseConnection().db(config.database.appsglobal.database)
          .collection(config.database.appsglobal.collections.appMessages);
      });

      beforeEach(async () => {
        await appMessages.deleteMany({ hash: /^log-hash-/ });
      });

      after(async () => {
        await appMessages?.deleteMany({ hash: /^log-hash-/ });
      });

      it('serves the confirmed messages paid within the range, inclusive, in height order, in their permanent form', async () => {
        await Promise.all([[1, 1003], [2, 999], [3, 1000], [4, 1005], [5, 1006]].map(([i, height]) => storeConfirmed(i, height)));
        const log = proxyquire('../../ZelBack/src/services/appMessaging/permanentMessageLog', {
          '../daemonService/daemonStatus': { getCurrentDaemonHeader: () => 3_000_000 },
        });
        const served = await serve(log.getPermanentMessagesByHeightAPI);
        ({ server } = served);

        const { body } = await get(`${served.url}?fromHeight=1000&toHeight=1005`);
        const read = await collect(readMessageLog(body));

        expect(read.map((entry) => [entry.hash, entry.height])).to.deep.equal([['log-hash-3', 1000], ['log-hash-1', 1003], ['log-hash-4', 1005]]);
        const [stored] = await appRecords.messages().confirmedByHashes(['log-hash-3']);
        expect(read[0]).to.deep.equal(stored.permanentForm());
      });
    });
  });

  describe('a reader that takes nothing', () => {
    // 40 MB of log, uncompressed: more than the socket buffers at both ends hold, so a reader that
    // stops reading leaves the server waiting for it.
    const PADDING = 'x'.repeat(10 * 1024);
    const LOG_MESSAGES = 4000;
    let server;

    afterEach(() => {
      server?.closeAllConnections();
      server?.close();
      server = null;
    });

    /**
     * Serves a log read from `messages`, `perWindow` of them for each window of heights the
     * node reads, with the given reader limit, and resolves `closed` with how long after the
     * request each response closed.
     */
    async function serveLog(messages, readerIdleMs, { perWindow = 500 } = {}) {
      const log = { info: sinon.stub(), error: sinon.stub() };
      const source = messages();
      const confirmedByHeight = async () => {
        const window = [];
        while (window.length < perWindow) {
          // eslint-disable-next-line no-await-in-loop
          const { value, done } = await source.next();
          if (done) break;
          window.push({ permanentForm: () => value });
        }
        return window;
      };
      const logModule = proxyquire('../../ZelBack/src/services/appMessaging/permanentMessageLog', {
        config: asConfig({ ...config, fluxapps: { ...config.fluxapps, messageReaderIdleMs: readerIdleMs } }),
        '../appDatabase/appRecords': { messages: () => ({ confirmedByHeight }) },
        '../daemonService/daemonStatus': { getCurrentDaemonHeader: () => 3_000_000 },
        '../../lib/log': log,
      });
      let closed;
      const responseClosed = new Promise((resolve) => { closed = resolve; });
      const served = await serve((req, res) => {
        const at = Date.now();
        res.once('close', () => closed(Date.now() - at));
        return logModule.getPermanentMessagesByHeightAPI(req, res);
      });
      ({ server } = served);
      return { url: `${served.url}?fromHeight=1000&toHeight=3000000`, log, responseClosed };
    }

    async function* paddedLog() {
      for (let i = 0; i < LOG_MESSAGES; i += 1) yield { ...message(i), padding: PADDING };
    }

    it('closes the connection of a reader that takes nothing for messageReaderIdleMs', async function () {
      this.timeout(10_000);
      const { url, log, responseClosed } = await serveLog(paddedLog, 200);
      const { port } = server.address();

      const reader = net.connect(port, '127.0.0.1');
      reader.on('error', () => {});
      reader.write(`GET ${new URL(url).pathname}${new URL(url).search} HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n`);
      reader.pause();

      const closedAfterMs = await responseClosed;
      reader.destroy();

      expect(closedAfterMs, 'closed before the reader had been waited on for the limit').to.be.at.least(200);
      sinon.assert.calledOnce(log.info);
      expect(log.info.firstCall.args[0]).to.include('took nothing for 0.2s');
    });

    it('serves the whole log to a reader that keeps reading', async function () {
      this.timeout(20_000);
      const { url, log } = await serveLog(paddedLog, 500);

      const res = await new Promise((resolve, reject) => { http.get(url, resolve).on('error', reject); });
      const read = await collect(readMessageLog(res));

      expect(read).to.have.lengthOf(LOG_MESSAGES);
      sinon.assert.notCalled(log.info);
    });

    it('does not count the time this node spends reading the log against the reader', async function () {
      this.timeout(20_000);
      // Each message fills a piece by itself, and the node takes three limits to read each one.
      const BIG = 'x'.repeat(64 * 1024);
      async function* slowLog() {
        for (let i = 0; i < 3; i += 1) {
          // eslint-disable-next-line no-await-in-loop
          await new Promise((resolve) => { setTimeout(resolve, 600); });
          yield { ...message(i), padding: BIG };
        }
      }
      const { url, log } = await serveLog(slowLog, 200, { perWindow: 1 });

      const res = await new Promise((resolve, reject) => { http.get(url, resolve).on('error', reject); });
      const read = await collect(readMessageLog(res));

      expect(read).to.have.lengthOf(3);
      sinon.assert.notCalled(log.info);
    });
  });
});
