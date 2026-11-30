'use strict';

// Which fluxapprunning this node sends. Version 3 carries what v9 announces of
// each app (its shutdown state, its replica, its mesh fields) and the message's
// mesh anchor. Every node reads version 3 once minimumFluxOSAllowedVersion is at
// least appRunningV3From, the first release that reads it; below that a node
// sends version 2 exactly: each app's name, hash and runningSince.

const config = require('config');
const serviceHelper = require('../serviceHelper');

/**
 * @returns {boolean} Whether every node on the network reads a fluxapprunning version 3.
 */
function sendsVersion3() {
  return serviceHelper.semverAtLeast(config.get('minimumFluxOSAllowedVersion'), config.get('fluxapps.appRunningV3From'));
}

module.exports = { sendsVersion3 };
