'use strict';

const config = require('config');
const { StringDecoder } = require('string_decoder');
const appRecords = require('../appDatabase/appRecords');
const daemonStatus = require('../daemonService/daemonStatus');
const messageHelper = require('../messageHelper');
const fluxEventBus = require('../utils/fluxEventBus');
const { callerAddress } = require('../utils/apiSocket');
const log = require('../../lib/log');

/**
 * The permanent message log of a range of block heights, as GET /apps/permanentmessagesbyheight
 * serves it: one confirmed message per line as JSON, in its permanent form, in the order the chain
 * paid them, then one closing line.
 * The closing line is a success envelope carrying the number of messages before it, or an error
 * envelope when the log could not be read to the end. A message line never carries `status` and
 * the closing line always does, so a body without a success closing line whose count matches the
 * lines before it is incomplete, however its connection ended.
 */
const MESSAGE_LOG_CONTENT_TYPE = 'application/x-ndjson';

// The server reads the log this many blocks at a time and writes it in pieces of about this
// size, so a log costs the messages of one window and one piece of memory however long it is.
const HEIGHT_WINDOW_BLOCKS = 10_000;
const WRITE_PIECE_BYTES = 64 * 1024;

// A reader that takes nothing of the log for this long has its connection closed.
const READER_IDLE_MS = config.get('fluxapps.messageReaderIdleMs');

/**
 * @param {unknown} value a query parameter
 * @param {string} name
 * @returns {number}
 */
function blockHeight(value, name) {
  if (typeof value !== 'string' || !/^\d{1,10}$/.test(value)) {
    throw new Error(`${name} must be a block height`);
  }
  return Number(value);
}

/**
 * The inclusive block height range a request asks for.
 * @param {{fromHeight?: unknown, toHeight?: unknown}} query
 * @returns {{fromHeight: number, toHeight: number}}
 */
function heightRange(query) {
  const fromHeight = blockHeight(query.fromHeight, 'fromHeight');
  const toHeight = blockHeight(query.toHeight, 'toHeight');
  if (fromHeight > toHeight) throw new Error('fromHeight must not be above toHeight');
  return { fromHeight, toHeight };
}

/**
 * The confirmed messages paid within a block height range, inclusive, in the order the chain
 * paid them, each in its permanent form.
 * @param {{fromHeight: number, toHeight: number}} range
 * @returns {AsyncGenerator<object>}
 */
async function* messagesByHeight({ fromHeight, toHeight }) {
  const messages = appRecords.messages();
  for (let from = fromHeight; from <= toHeight; from += HEIGHT_WINDOW_BLOCKS) {
    // eslint-disable-next-line no-await-in-loop
    const records = await messages.confirmedByHeight({ fromHeight: from, toHeight: Math.min(toHeight, from + HEIGHT_WINDOW_BLOCKS - 1) });
    // eslint-disable-next-line no-restricted-syntax
    for (const record of records) yield record.permanentForm();
  }
}

/**
 * A wait for a response to take more, listening once for the whole response: the compression
 * middleware hands a response's drain listeners to its compressor but not their removal, so a
 * listener added for each wait stays until the response ends. A wait the reader leaves for
 * READER_IDLE_MS destroys the response's connection, which closes the response and ends the wait.
 * Only these waits are timed: the time this node spends reading the log is never the reader's.
 * @param {import('http').ServerResponse} res
 * @returns {() => Promise<void>} resolves when the response can take more, or when its
 *   connection has closed
 */
function writableWaiter(res) {
  let wake = null;
  let stalled = null;
  function onWritable() {
    clearTimeout(stalled);
    stalled = null;
    if (!wake) return;
    const resolve = wake;
    wake = null;
    resolve();
  }
  function closeStalledReader() {
    stalled = null;
    log.info(`permanentMessageLog - ${callerAddress(res.req)} took nothing for ${READER_IDLE_MS / 1000}s; closing its connection`);
    res.destroy();
  }
  res.on('drain', onWritable);
  res.once('close', onWritable);
  return function untilWritable() {
    return new Promise((resolve) => {
      wake = resolve;
      stalled = setTimeout(closeStalledReader, READER_IDLE_MS);
    });
  };
}

/**
 * Writes the log of a stream of messages into a response and ends it. Stops, without ending the
 * response, once its connection has closed. When the stream fails, every message it yielded has
 * been written before the error is thrown.
 * @param {import('http').ServerResponse} res
 * @param {AsyncIterable<object>} messages
 * @param {() => boolean} isClosed
 */
async function writeMessageLog(res, messages, isClosed) {
  let piece = '';
  let count = 0;
  let piecesWritten = 0;
  const untilWritable = writableWaiter(res);
  try {
    // eslint-disable-next-line no-restricted-syntax
    for await (const message of messages) {
      if (isClosed()) return;
      piece += `${JSON.stringify(message)}\n`;
      count += 1;
      if (piece.length >= WRITE_PIECE_BYTES) {
        // eslint-disable-next-line no-await-in-loop
        await fluxEventBus.checkpoint(fluxEventBus.Checkpoint.MESSAGE_LOG_BEFORE_PIECE, piecesWritten);
        if (isClosed()) return;
        const flowing = res.write(piece);
        // Sent now, rather than when the compressor's buffer next fills, so the client sees the
        // log advance with every piece.
        if (res.flush) res.flush();
        piece = '';
        piecesWritten += 1;
        // eslint-disable-next-line no-await-in-loop
        if (!flowing) await untilWritable();
        if (isClosed()) return;
      }
    }
  } catch (error) {
    if (piece.length > 0 && !isClosed()) res.write(piece);
    throw error;
  }
  if (isClosed()) return;
  res.end(`${piece}${JSON.stringify(messageHelper.createDataMessage({ count }))}\n`);
}

/**
 * GET /apps/permanentmessagesbyheight?fromHeight=&toHeight=
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 */
async function getPermanentMessagesByHeightAPI(req, res) {
  let range;
  try {
    range = heightRange(req.query);
    // Nothing is paid above the chain's tip, so the log reads no further.
    const tip = daemonStatus.getCurrentDaemonHeader();
    if (!(tip > 0)) throw new Error('This node does not know the chain\'s height yet');
    range = { ...range, toHeight: Math.min(range.toHeight, tip) };
  } catch (error) {
    res.json(messageHelper.createErrorMessage(error.message, error.name, error.code));
    return;
  }

  let closed = false;
  res.once('close', function markClosed() {
    closed = true;
  });
  res.setHeader('Content-Type', MESSAGE_LOG_CONTENT_TYPE);
  try {
    await writeMessageLog(res, messagesByHeight(range), () => closed);
  } catch (error) {
    log.error(`getPermanentMessagesByHeightAPI - ${range.fromHeight}-${range.toHeight}: ${error.message}`);
    const errorResponse = messageHelper.createErrorMessage(error.message, error.name, error.code);
    if (!res.headersSent) {
      res.removeHeader('Content-Type');
      res.json(errorResponse);
    } else if (!closed) {
      res.end(`${JSON.stringify(errorResponse)}\n`);
    }
  }
}

/**
 * Reads a permanent message log, yielding each message as it arrives. Throws once the body ends
 * if it was incomplete, and as soon as a line runs past config.fluxapps.gossipMessageMaxBytes
 * characters, longer than any message a node takes from a peer: the messages yielded before that
 * are still the peer's own, in height order.
 * @param {AsyncIterable<Buffer>} body the decoded response body
 * @returns {AsyncGenerator<object>}
 */
async function* readMessageLog(body) {
  const decoder = new StringDecoder('utf8');
  const longestLine = config.get('fluxapps.gossipMessageMaxBytes');
  let carry = '';
  let count = 0;
  let closing = null;

  // eslint-disable-next-line no-restricted-syntax
  for await (const chunk of body) {
    const lines = (carry + decoder.write(chunk)).split('\n');
    carry = lines.pop();
    // eslint-disable-next-line no-restricted-syntax
    for (const line of lines) {
      if (closing) throw new Error('message log continues past its closing line');
      const entry = JSON.parse(line);
      if (entry.status) {
        closing = entry;
      } else {
        count += 1;
        yield entry;
      }
    }
    if (carry.length > longestLine) throw new Error(`message log line ${count + 1} runs past ${longestLine} characters`);
  }
  // A body that is a bare envelope, with no line break, is the server's answer to a request it
  // refused before the log began.
  const rest = carry + decoder.end();
  if (rest.length > 0) {
    const entry = JSON.parse(rest);
    if (closing || !entry.status) throw new Error('message log continues past its closing line');
    closing = entry;
  }

  if (!closing) throw new Error(`message log ended after ${count} messages without its closing line`);
  if (closing.status !== 'success') throw new Error(`peer could not read its message log: ${closing.data?.message}`);
  if (closing.data?.count !== count) throw new Error(`message log closed on ${closing.data?.count} messages, ${count} arrived`);
}

module.exports = {
  MESSAGE_LOG_CONTENT_TYPE,
  getPermanentMessagesByHeightAPI,
  heightRange,
  readMessageLog,
  writeMessageLog,
};
