'use strict';

const config = require('config');
const axios = require('axios');
const serviceHelper = require('../serviceHelper');
const fluxNetworkHelper = require('../fluxNetworkHelper');
const log = require('../../lib/log');
const appsRepository = require('../appDatabase/appsRepository');
const { extractIp, extractPort } = require('../utils/socketAddressUtils');

const globalCmdDelayMs = config.get('fluxapps.globalCmdDelayMs');
// Guaranteed a finite non-negative integer, so a missing or malformed config
// value can never spin the retry loop below forever.
const globalCmdBootRetries = (Number.isInteger(config.get('fluxapps.globalCmdBootRetries'))
  && config.get('fluxapps.globalCmdBootRetries') >= 0)
  ? config.get('fluxapps.globalCmdBootRetries')
  : 8;

// A node still reconciling its apps after boot refuses these routes with 15s.
const BOOT_RETRY_AFTER_FALLBACK_S = 15;
// Caps a node's Retry-After so a hostile or absurd value cannot stall delivery.
const BOOT_RETRY_MAX_WAIT_MS = 60 * 1000;

/**
 * Deliver one node's copy of a global command, retrying a boot-gate 503.
 *
 * Moved here with the fan-out (development's #1780): a node that is still
 * reconciling its apps after boot answers 503 with a Retry-After, and a command
 * dropped at that moment is a command that node never carries out.
 *
 * @param {string} url
 * @param {object} axiosConfig
 * @returns {Promise<void>}
 */
async function deliverGlobalCommand(url, axiosConfig) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      // eslint-disable-next-line no-await-in-loop
      const response = await axios.get(url, axiosConfig);
      // The transport answers 200 for a refusal too: the node's verdict is the
      // envelope, and a refused command is the outcome to record.
      const envelope = response.data;
      if (envelope && envelope.status === 'error') {
        const message = envelope.data && (envelope.data.message || envelope.data.name);
        log.warn(`Command refused by ${url}: ${message || JSON.stringify(envelope.data)}`);
        return;
      }
      log.info(`Successfully sent command to ${url}: ${response.status}`);
      return;
    } catch (error) {
      const status = error.response && error.response.status;
      if (status !== 503) {
        log.error(`Axios request failed for ${url}`, error);
        return;
      }
      if (attempt >= globalCmdBootRetries) {
        log.warn(`Node at ${url} still reconciling apps after boot; command not delivered after ${globalCmdBootRetries} retries`);
        return;
      }
      const headerRetryAfter = Number(error.response.headers && error.response.headers['retry-after']);
      const retryAfterS = headerRetryAfter > 0 ? headerRetryAfter : BOOT_RETRY_AFTER_FALLBACK_S;
      // eslint-disable-next-line no-await-in-loop
      await serviceHelper.delay(Math.min(retryAfterS * 1000, BOOT_RETRY_MAX_WAIT_MS));
    }
  }
}

/**
 * Get application locations from the global database
 * @param {string} appname - Application name
 * @returns {Promise<Array>} Application locations
 */
async function appLocation(appname) {
  return appsRepository.appLocationFromEvents(appname ? { appname } : {});
}

/**
 * Run this node's share of a global command. Its errors are logged here: the
 * global command has already been answered.
 * @param {Function} runHere
 * @param {string} appname
 * @param {*} [paramA]
 * @returns {Promise<void>}
 */
async function runGlobalCommandHere(runHere, appname, paramA) {
  try {
    await runHere(appname, paramA);
  } catch (error) {
    log.error(error);
  }
}

/**
 * Execute a global command on an application across the network.
 *
 * Every other instance is sent the command's route over HTTP. This node is
 * never sent a request: a node behind NAT reaches its own public address only
 * if its router hairpins, so this node's share runs in process through runHere
 * instead. Without runHere, this node is left out.
 * @param {string} appname - Application name
 * @param {string} command - Command to execute
 * @param {string} zelidauth - Authorization header
 * @param {string} [paramA] - Additional parameter to append to URL
 * @param {Function} [runHere] - This node's share, called as runHere(appname, paramA)
 * @param {?string} [replica] - The replica the command is scoped to
 * @param {{query?: string}} [options] - a query string every other instance is sent
 * @returns {Promise<void>}
 */
async function executeAppGlobalCommand(appname, command, zelidauth, paramA, runHere, replica = null, { query } = {}) {
  try {
    // get a list of the specific app locations
    let locations = await appLocation(appname);
    // A replica-scoped command goes only to the node(s) that run that identity
    // (location rows carry the replica).
    if (replica != null) {
      locations = locations.filter((appInstance) => appInstance.replica === replica);
    }
    const localSocketAddr = await fluxNetworkHelper.getLocalSocketAddress();
    const localIp = extractIp(localSocketAddr);
    const localPort = extractPort(localSocketAddr);
    // eslint-disable-next-line no-restricted-syntax
    for (const appInstance of locations) {
      const instanceIp = extractIp(appInstance.ip);
      const instancePort = extractPort(appInstance.ip);
      if (localIp === instanceIp && localPort === instancePort) {
        // Fire-and-forget, as the other instances' deliveries are.
        if (runHere) runGlobalCommandHere(runHere, appname, paramA);
        // eslint-disable-next-line no-await-in-loop
        await serviceHelper.delay(globalCmdDelayMs);
        // eslint-disable-next-line no-continue
        continue;
      }
      const axiosConfig = {
        headers: {
          zelidauth,
        },
      };
      let url = `http://${instanceIp}:${instancePort}/apps/${command}/${appname}`;
      if (paramA) {
        url += `/${paramA}`;
      }
      const queries = [
        ...(replica != null ? [`replica=${encodeURIComponent(replica)}`] : []),
        ...(query ? [query] : []),
      ];
      if (queries.length) url += `?${queries.join('&')}`;
      // Fire-and-forget: each node's delivery, with its own bounded retry of a
      // boot-gate 503, runs on its own while the loop paces the sends.
      deliverGlobalCommand(url, axiosConfig);
      // eslint-disable-next-line no-await-in-loop
      await serviceHelper.delay(globalCmdDelayMs);
    }
  } catch (error) {
    log.error(error);
  }
}

module.exports = {
  executeAppGlobalCommand,
  deliverGlobalCommand,
};
