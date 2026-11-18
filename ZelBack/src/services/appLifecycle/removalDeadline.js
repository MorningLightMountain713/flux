'use strict';

const config = require('config');
const { withinDeadline, TIMED_OUT } = require('../utils/withinDeadline');

/** What removeWithinDeadline answers for an app whose removal it started earlier and has not returned. */
const STILL_REMOVING = 'stillRemoving';

/** Apps whose removal started here and has not returned, deadline or not. */
const removalsRunning = new Set();

/**
 * Remove one app, waiting for it at most fluxapps.appRemovalDeadlineMs. A
 * removal past its deadline keeps running, so an app whose removal is still
 * running is not removed again: a second removal beside it would only wait
 * behind the same stall. Every removal of every app this node makes on a signal
 * or at boot goes through here, so one stopped waiting for in one place is not
 * started again in another.
 * @param {string} name
 * @param {function(string): Promise<string>} remove removes the app, answering its outcome
 * @returns {Promise<string>} the removal's outcome, TIMED_OUT, or STILL_REMOVING
 */
async function removeWithinDeadline(name, remove) {
  if (removalsRunning.has(name)) return STILL_REMOVING;
  removalsRunning.add(name);
  const removal = Promise.resolve()
    .then(() => remove(name))
    .finally(() => removalsRunning.delete(name));
  return withinDeadline(removal, config.get('fluxapps.appRemovalDeadlineMs'));
}

module.exports = {
  STILL_REMOVING,
  TIMED_OUT,
  removeWithinDeadline,
};
