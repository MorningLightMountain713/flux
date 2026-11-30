'use strict';

const apicache = require('apicache');

/**
 * Empties apicache's module-global store and stops every entry's expiry timer.
 * apicache.clear() with no target empties the store but leaves the timers armed;
 * clearing entry by entry stops both.
 */
function clearApiCache() {
  apicache.getIndex().all.forEach((key) => apicache.clear(key));
}

module.exports = { clearApiCache };
