'use strict';

const path = require('path');
const timers = require('timers');

// Root hooks for the unit suite (mocha --require, beside databaseLeftovers.js).
//
// A file stops every timer it starts before its own after hooks finish. A timer
// left pending fires during later files, and a later file that fakes the clock
// for the whole process takes over a timer that re-arms there, so ticking that
// clock ahead fires it again and again. Counted are the timers started through
// setTimeout and setInterval, global or from 'timers': every timer our code and
// its libraries start, and the ones a fake clock replaces. Node's own timers
// (AbortSignal.timeout, the HTTP date cache, socket timeouts) are not started
// through them and are not counted. Once every after hook of a file has run - at
// the next file's start, and at the end of the run for the last - a timer it left
// pending is cancelled and the file named; the run fails at the end with every
// such file and where each timer was started. A hook added while the file runs,
// such as the close of a connection its suite opened, has run by then.

const realSetTimeout = timers.setTimeout;
const realSetInterval = timers.setInterval;
const realClearTimeout = timers.clearTimeout;
const realClearInterval = timers.clearInterval;

const started = new Map(); // timer -> { file, site }
let currentFile = null;
const leftPending = [];

function startedFrom() {
  const holder = {};
  const { stackTraceLimit } = Error;
  Error.stackTraceLimit = 4;
  Error.captureStackTrace(holder, startedFrom);
  Error.stackTraceLimit = stackTraceLimit;
  const frames = holder.stack.split('\n').slice(2).map((line) => line.trim().replace(/^at /, ''));
  return frames.map((frame) => frame.replace(`${process.cwd()}/`, '')).join(' <- ');
}

// The wrapper keeps the original's own properties, util.promisify.custom among them.
function counted(start) {
  function startCounted(...args) {
    const timer = start.apply(this, args);
    if (currentFile) started.set(timer, { file: currentFile, site: startedFrom() });
    return timer;
  }
  Object.defineProperties(startCounted, Object.getOwnPropertyDescriptors(start));
  return startCounted;
}

function forgetting(clear) {
  return function clearCounted(timer) {
    started.delete(timer);
    return clear.call(this, timer);
  };
}

function isPending(timer) {
  // eslint-disable-next-line no-underscore-dangle
  return !timer._destroyed && timer._idleTimeout >= 0;
}

timers.setTimeout = counted(realSetTimeout);
timers.setInterval = counted(realSetInterval);
timers.clearTimeout = forgetting(realClearTimeout);
timers.clearInterval = forgetting(realClearInterval);
global.setTimeout = timers.setTimeout;
global.setInterval = timers.setInterval;
global.clearTimeout = timers.clearTimeout;
global.clearInterval = timers.clearInterval;

function cancelWhatTheFileLeft(file) {
  started.forEach(({ file: owner, site }, timer) => {
    if (!isPending(timer)) {
      started.delete(timer);
      return;
    }
    if (owner !== file) return;
    leftPending.push(`${file}: ${site}`);
    realClearTimeout(timer);
    started.delete(timer);
  });
}

exports.mochaHooks = {
  beforeAll() {
    const firstSuiteOfFile = new Map();
    this.test.parent.suites.forEach((suite) => {
      if (!firstSuiteOfFile.has(suite.file)) firstSuiteOfFile.set(suite.file, suite);
    });
    // The switch runs before the suite's own before hooks, so what they start -
    // the connection a suite opens - is the file's own.
    firstSuiteOfFile.forEach((suite, file) => {
      suite.beforeAll(() => {
        if (currentFile) cancelWhatTheFileLeft(currentFile);
        currentFile = path.relative(process.cwd(), file);
      });
      // eslint-disable-next-line no-underscore-dangle
      suite._beforeAll.unshift(suite._beforeAll.pop());
    });
  },
  afterAll() {
    if (currentFile) cancelWhatTheFileLeft(currentFile);
    currentFile = null;
    if (leftPending.length) {
      throw new Error(`these files left timers pending (stop them in the file's after hooks):\n${leftPending.join('\n')}`);
    }
  },
};
