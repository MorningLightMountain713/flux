// First, and above every other require: the environment this process answers from. This
// file runs as an entry point of its own under `require.main === module`, so it settles
// the environment rather than relying on whoever required it having done so.
require('./ZelBack/pinEnvironment');
// Second, and above everything that reads config: every fluxapps knob this code
// names must be one config ships. Same refusal as the userconfig check below,
// for the half of the configuration that ships with the node rather than being
// written by the operator.
require('./ZelBack/configReconciliation').reconcile();
// Before anything connects: how this thread opens outbound connections.
require('./ZelBack/src/services/utils/networkDefaults').applyNetworkDefaults();

const configManager = require('./ZelBack/src/services/utils/configManager');

// Refuse to start on a config that could not be read or did not validate, rather than
// running on defaults. A node with no zelid cannot authenticate its own operator, so it
// would come up looking healthy while being unable to do anything or to be fixed through
// its own API. Exiting non-zero instead means systemd retries, and the node recovers on
// its own once the file is corrected.
const configError = configManager.getLastLoadError();
if (configError) {
  console.error(`FluxOS cannot start - config/userconfig.js ${configError}`);
  process.exit(1);
}

if (typeof AbortController === 'undefined') {
  // polyfill for nodeJS 14.18.1 - without having to use experimental features
  // eslint-disable-next-line global-require
  const abortControler = require('node-abort-controller');
  globalThis.AbortController = abortControler.AbortController;
}

const fs = require('node:fs');
const path = require('node:path');

const config = require('config');

// The core, and only the core: the API listens once these are loaded, and every
// service loads after it (lib/moduleLoader.js).
const fluxServer = require('./ZelBack/src/lib/fluxServer');
const moduleLoader = require('./ZelBack/src/lib/moduleLoader');
const log = require('./ZelBack/src/lib/log');
const serviceHelper = require('./ZelBack/src/services/serviceHelper');
const capabilities = require('./ZelBack/src/services/utils/capabilities');
const systemdNotify = require('./ZelBack/src/services/utils/systemdNotify');
const dnsLookup = require('./ZelBack/src/services/utils/dnsLookup');
const apiSocket = require('./ZelBack/src/services/utils/apiSocket');
const publicPorts = require('./ZelBack/src/services/utils/publicPorts');
const fluxdCredentials = require('./ZelBack/src/services/daemonService/fluxdCredentials');

// Read through the manager rather than off globalThis: the dependency on the config
// having been loaded is then a real one, not an ordering convention between requires.
const apiPort = configManager.getConfigValue('initial.apiport') || config.server.apiport;
const apiPortHttps = +apiPort + 1;

let listeningPorts = { apiPort: null, apiPortHttps: null };

/**
 * The ports the API's HTTP and HTTPS servers are listening on, as their sockets
 * report them; null for a server not yet listening.
 * @returns {{apiPort: number|null, apiPortHttps: number|null}}
 */
function getListeningPorts() {
  return { ...listeningPorts };
}

/**
 * Utility function to log error before exiting. As the logging is async, if
 * we don't wait a while, the process exits bofore the logging takes place
 *
 * @param {string} msg
 * @param {{delay?: number, exitCode?: number}} options
 */
async function logErrorAndExit(msg, options = {}) {
  const delayMs = options.delay || 1000;
  const exitCode = options.exitCode || 0;

  if (msg) log.error(msg);

  const delayS = Math.round((delayMs / 1000) * 100) / 100;

  log.info(`Waiting: ${delayS}s, before exiting with code: ${exitCode}`);

  await serviceHelper.delay(delayMs);
  process.exit(exitCode);
}



/**
 * Main entrypoint
 *
 * @returns {Promise<String>}
 */
async function initiate() {
  if (!config.server.allowedPorts.includes(+apiPort)) {
    await logErrorAndExit(`Flux port ${apiPort} is not supported. Shutting down.`, { exitCode: systemdNotify.EXIT_CONFIG });
  }
  // The node key credential decides how FluxOS reaches fluxd; one that exists but
  // cannot be used stops FluxOS before it serves anything.
  try {
    await fluxdCredentials.loadNodeKey();
  } catch (error) {
    await logErrorAndExit(`${error.message}. Shutting down.`, { exitCode: systemdNotify.EXIT_CONFIG });
  }

  process.on('uncaughtException', (err) => {
    const dnsErrors = ['ENOTFOUND', 'EAI_AGAIN', 'ESERVFAIL'];
    if (dnsErrors.includes(err.code) && err.hostname) {
      log.error('Uncaught DNS Lookup Error!!, swallowing.');
      log.error(err);
      return;
    }

    logErrorAndExit(err, { exitCode: 1 });
  });

  dnsLookup.install();

  const socketPath = apiSocket.socketPath();
  if (socketPath) {
    const server = new fluxServer.FluxServer();
    const socketError = await server.listen({
      path: socketPath, backlog: apiSocket.SOCKET_BACKLOG, group: apiSocket.socketGroup(),
    }).catch((err) => err);

    if (socketError) {
      logErrorAndExit(`Flux api server unable to start. ${socketError}`, { exitCode: systemdNotify.EXIT_CONFIG });
      return '';
    }

    log.info(`Flux listening on ${socketPath}!`);
    // Before the services, each of which reads the node's ports as it starts.
    await publicPorts.start();
    systemdNotify.notifyReady();
    capabilities.claim('apiListening', 'apiServer').raise(`listening on ${socketPath}`);
    moduleLoader.load('services/nodeProcess').start({ apiPort, socketIoServers: [server.socketIo] });
    return apiPort;
  }

  const appRoot = process.cwd();
  // ToDo: move this to async
  const certExists = fs.existsSync(path.join(appRoot, 'certs/v1.key'));

  if (!certExists) {
    const cwd = path.join(appRoot, 'helpers');
    const scriptPath = path.join(cwd, 'createSSLcert.sh');
    await serviceHelper.runCommand(scriptPath, { cwd });
  }

  // ToDo: move these to async
  const key = fs.readFileSync(path.join(appRoot, 'certs/v1.key'), 'utf8');
  const cert = fs.readFileSync(path.join(appRoot, 'certs/v1.crt'), 'utf8');

  const httpServer = new fluxServer.FluxServer();
  const httpsServer = new fluxServer.FluxServer({
    mode: 'https', key, cert, expressApp: httpServer.app,
  });

  const httpError = await httpServer.listen(apiPort).catch((err) => err);

  if (httpError) {
    // if shutting down clean, nodemon won't restart
    logErrorAndExit(`Flux api server unable to start. ${httpError}`, { exitCode: systemdNotify.EXIT_CONFIG });
    return '';
  }

  const httpsError = await httpsServer.listen(apiPortHttps).catch((err) => err);

  if (httpsError) {
    // if shutting down clean, nodemon won't restart
    logErrorAndExit(`Flux api server unable to start. ${httpsError}`, { exitCode: systemdNotify.EXIT_CONFIG });
    return '';
  }

  listeningPorts = { apiPort: httpServer.port, apiPortHttps: httpsServer.port };
  log.info(`Flux listening on port ${apiPort}!`);
  log.info(`Flux https listening on port ${apiPortHttps}!`);
  // Ready means the API answers. Mongo, Docker and fluxd come up behind this,
  // each with its own unit. Not awaited: nothing below depends on it.
  systemdNotify.notifyReady();
  capabilities.claim('apiListening', 'apiServer').raise(`listening on ${apiPort} and ${apiPortHttps}`);


  // Every service loads here, once the API answers.
  moduleLoader.load('services/nodeProcess').start({
    apiPort, socketIoServers: [httpServer.socketIo, httpsServer.socketIo],
  });

  return apiPort;
}




if (require.main === module) {
  initiate();
}

module.exports = {
  getListeningPorts,
  initiate,
};
