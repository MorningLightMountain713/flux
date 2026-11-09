'use strict';

const config = require('config');
const fs = require('fs').promises;
const stream = require('stream');
const tar = require('tar');
const Docker = require('dockerode');
const path = require('path');
const serviceHelper = require('./serviceHelper');
const pgpService = require('./pgpService');
const deviceHelper = require('./deviceHelper');
const hostStorageCapability = require('./utils/hostStorageCapability');
const fluxNetworkHelper = require('./fluxNetworkHelper');
const log = require('../lib/log');
const { extractIp } = require('./utils/socketAddressUtils');
const { storageLinkOf } = require('./utils/fluxStorage');
const { getSpec, getSpecBackend } = require('./utils/specLibs');
const { appNetworkOwner } = require('./utils/appNetworkOwner');
const { obtainPayloadFromStorage } = require('./utils/fluxStorageRefs');
const fluxEventBus = require('./utils/fluxEventBus');
const cpuBurstHelper = require('./utils/cpuBurstHelper');
const LogFrameDecoder = require('./utils/logFrameDecoder');
const appSlice = require('./appLifecycle/appSlice');
const { requirePlainMountSources } = require('./utils/plainPaths');
const { appsFolder } = require('./utils/appConstants');
const telemetryLogClient = require('./telemetryLogClient');


const operationRegistry = require('./utils/operationRegistry');
const globalState = require('./utils/globalState');

const docker = new Docker();

const PROBE_TIMEOUT_MS = config.get('fluxapps.dockerProbeTimeoutMs');
const STOP_SLACK_MS = config.get('fluxapps.dockerStopSlackMs');
const REQUEST_TIMEOUT_MS = config.get('fluxapps.dockerRequestTimeoutMs');
// docker's own stop deadline when a stop names none, and no container sets its own.
const DEFAULT_STOP_SECONDS = 10;

/**
 * A deadline for one docker request, as the abort signal docker-modem sets on it.
 *
 * Per request, because requests are not alike: a read that cannot answer in seconds
 * means the daemon is wedged, `docker stop` answers nothing until its container
 * exits, and a transfer is silent for as long as the image takes. A request past its
 * deadline is cancelled and rejects as any failed request does, so the operation
 * holding the app fails and releases it; docker may still complete the request.
 *
 * Streams and transfers (pull, exec, events, image export and load), a sized
 * container listing or inspect, disk usage and the image prune carry none.
 *
 * @param {number} ms
 * @returns {AbortSignal}
 */
function deadline(ms) {
  return AbortSignal.timeout(ms);
}

/**
 * The deadline of a stop that asks docker for `seconds` before SIGKILL: docker
 * answers once the container has exited, so the bound is that wait plus slack.
 * @param {number} [seconds]
 * @returns {number} milliseconds
 */
function stopBudgetMs(seconds) {
  return ((seconds ?? DEFAULT_STOP_SECONDS) * 1000) + STOP_SLACK_MS;
}

/**
 * Sends one request through docker-modem under a deadline. dockerode's
 * Network#inspect and Image#inspect do not hand a signal to the request, so the
 * reads they make go through here.
 * @param {object} request - docker-modem dial options
 * @param {number} ms
 * @returns {Promise<object>}
 */
function dialWithin(request, ms) {
  return new Promise((resolve, reject) => {
    docker.modem.dial({ ...request, options: {}, abortSignal: deadline(ms) }, (error, data) => {
      if (error) reject(error);
      else resolve(data);
    });
  });
}

/**
 * Inspects a docker network by id or name, under the read deadline.
 * @param {string} id
 * @returns {Promise<object>}
 */
function inspectNetwork(id) {
  return dialWithin({
    path: `/networks/${id}?`,
    method: 'GET',
    statusCodes: { 200: true, 404: 'no such network', 500: 'server error' },
  }, PROBE_TIMEOUT_MS);
}

/**
 * Inspects an image by reference or id, under the read deadline.
 * @param {string} reference
 * @returns {Promise<object>}
 */
function inspectImage(reference) {
  return dialWithin({
    path: `/images/${reference}/json`,
    method: 'GET',
    statusCodes: { 200: true, 404: 'no such image', 500: 'server error' },
  }, PROBE_TIMEOUT_MS);
}

/**
 * Creates a docker container object with a given ID.
 *
 * @param {string} id
 *
 * @returns {object} docker container object
 */
function getDockerContainerHandle(id) {
  const dockerContainer = docker.getContainer(id);
  return dockerContainer;
}

/**
 * The docker name of a component: its identifier, `<component>_<identity>`
 * (`<identity>` alone for a flat v1-3 spec), qualified by a replica when it has
 * one. One function, so every site that names a container, its volume
 * directory or its backing image agrees. Ownership is the identity label
 * (isManagedContainer), never the name.
 *
 * @param {string} identifier bare component identifier
 * @returns {string} docker name
 */
function getAppIdentifier(identifier) {
  return identifier;
}

/**
 * Whether a container is one FluxOS manages.
 *
 * The identity label is the authority: it is stamped at the single create
 * chokepoint, so nothing else on the daemon carries it. A name cannot stand in
 * for that — the operator shares this docker daemon and may name a container of
 * their own anything at all, including `fluxfoo`, which the name test claimed
 * as ours.
 *
 * The name test remains only for containers created before the labels shipped
 * and not recreated since; those are genuinely ours and must not be abandoned.
 * It matches `zel` as well as `flux` — the legacy fleet carries that prefix, and
 * a gate testing only `flux` walks straight past it. Retires with the label
 * backfill.
 *
 * @param {{labels: object|undefined, name: string|undefined}} container
 * @param {object} labelKeys the label schema
 * @returns {boolean}
 */
function isManagedContainer({ labels, name }, labelKeys) {
  if (labels && labels[labelKeys.IDENTIFIER]) return true;
  if (!name) return false;
  const bare = name.startsWith('/') ? name.slice(1) : name;
  return bare.startsWith('flux') || bare.startsWith('zel');
}

/**
 * The bare component identifier (`{component}_{app}`, or `{app}` for v1-3)
 * behind a legacy prefixed name: a container or a volume directory named before
 * the app moved onto its identity, a container made before the labels shipped,
 * or the syncthing folder id of an app registered before v9.
 *
 * Callers must hold such a form. A name made since the move is the bare
 * identifier already and must not come through here: a component genuinely
 * named `fluxproxy` has the identifier `fluxproxy_<identity>`, which begins
 * with those four characters without carrying a prefix, and the strip would
 * yield a different component. A caller holding a name of unknown age tells
 * the two apart by the identity segment: an app identity means the bare form.
 *
 * Both namespaces are handled: the legacy fleet's containers carry `zel`, and
 * isManagedContainer claims them, so they reach the same consumers. Testing the
 * two is not the guess the old sniff was — a name cannot begin with both, so on
 * a value known to be a docker name the branches are disjoint and exact.
 *
 * @param {string} dockerName a flux- or zel-prefixed name
 * @returns {string} bare identifier
 */
function getBaseAppName(dockerName) {
  if (dockerName.startsWith('flux')) return dockerName.slice(4);
  if (dockerName.startsWith('zel')) return dockerName.slice(3);
  return dockerName;
}

/**
 * The app a container belongs to.
 *
 * The app label states it outright and is the authority. The name is the
 * fallback for containers created before the labels shipped: those predate
 * identities being minted, so their identifier's second segment IS the app's
 * name — the one population where reading a name out of an identifier is sound.
 * A flat (v1-3) identifier carries no segment and is the app name itself.
 *
 * @param {{labels: object|undefined, name: string|undefined}} container
 * @param {object} labelKeys the label schema
 * @returns {string|null} app name, or null when the container states no name
 */
function containerAppName({ labels, name }, labelKeys) {
  const labelled = labels && labels[labelKeys.APP];
  if (labelled) return labelled;
  if (!name) return null;
  const bare = name.startsWith('/') ? name.slice(1) : name;
  const identifier = getBaseAppName(bare);
  return identifier.split('_')[1] || identifier;
}

/**
 * The component a container is, as its bare identifier: the exact join key
 * against a DeploymentSpec.
 *
 * The identifier label states it outright and is the authority. The name is the
 * fallback for a container created before the labels shipped, whose name
 * carries the 8.x prefix getBaseAppName takes off.
 *
 * @param {{labels: object|undefined, name: string|undefined}} container
 * @param {{LABEL_KEYS: object, readLabel: Function}} labelSchema the label schema and its reader
 * @returns {string|null} the identifier, or null when the container states none
 */
function containerIdentifier({ labels, name }, { LABEL_KEYS: labelKeys, readLabel }) {
  const labelled = readLabel(labels, labelKeys.IDENTIFIER);
  if (labelled) return labelled;
  if (!name) return null;
  return getBaseAppName(name.startsWith('/') ? name.slice(1) : name);
}

/**
 * Generates an app docker name based on app name
 *
 * @param {string} appName
 * @returns {string} app docker name id
 */
function getDockerName(idOrName) {
  const name = getAppIdentifier(idOrName);
  return name.startsWith('/') ? name.substring(1) : name;
}

function getAppDockerNameIdentifier(appName) {
  // this id is used for volumes, docker names so we know it reall belongs to flux
  const name = getAppIdentifier(appName);
  if (name.startsWith('/')) {
    return name;
  }
  return `/${name}`;
}

/**
 * Creates a docker network object.
 *
 * @param {object} options:
 *      Name: string;
        CheckDuplicate?: boolean | undefined;
        Driver?: string | undefined;
        Internal?: boolean | undefined;
        Attachable?: boolean | undefined;
        Ingress?: boolean | undefined;
        IPAM?: IPAM | undefined;
        EnableIPv6?: boolean | undefined;
        Options?: { [option: string]: string } | undefined;
        Labels?: { [label: string]: string } | undefined;

        abortSignal?: AbortSignal;
 * @returns {object} Network
 */
async function dockerCreateNetwork(options) {
  const network = await docker.createNetwork({ ...options, abortSignal: deadline(REQUEST_TIMEOUT_MS) });
  await applyContainerFirewall();
  return network;
}

/**
 * Removes docker network.
 *
 * @param {object} netw - Network object
 *
 * @returns {Buffer}
 */
async function dockerRemoveNetwork(netw) {
  const network = await netw.remove({ abortSignal: deadline(REQUEST_TIMEOUT_MS) });
  await applyContainerFirewall();
  return network;
}

/**
 * @returns {Promise<object[]>} Every docker network, as listed.
 */
async function dockerListNetworks() {
  return docker.listNetworks({ abortSignal: deadline(PROBE_TIMEOUT_MS) });
}

/**
 * @param {string} id Network id or name.
 * @returns {object} The docker network object.
 */
function dockerGetNetwork(id) {
  return docker.getNetwork(id);
}

/**
 * Returns inspect network object.
 *
 * @param {object} netw - Network object
 *
 * @returns {object} ispect network object
 */
async function dockerNetworkInspect(netw) {
  return inspectNetwork(netw.id);
}

/**
 * Returns a list of containers.
 *
 * @param {bool} [all] - defaults to false; By default only running containers are shown
 * @param {number} [limit] - Return this number of most recently created containers, including non-running ones.
 * @param {bool} [size] - Return the size of container as fields SizeRw and SizeRootFs.
 * @param {string} [filter] Filters to process on the container list, encoded as JSON

 * @returns {array} containers list
 */
async function dockerListContainers(all, limit, size, filter) {
  const options = {
    all,
    limit,
    size,
    filter,
  };
  // docker sizes every container's filesystem for a sized listing, which takes as long as the disks do
  if (!size) options.abortSignal = deadline(PROBE_TIMEOUT_MS);
  const containers = await docker.listContainers(options);
  return containers;
}

/**
 * Returns a list of images on the server.
 *
 * @returns {array} images list
 */
async function dockerListImages() {
  const containers = await docker.listImages({ abortSignal: deadline(PROBE_TIMEOUT_MS) });
  return containers;
}

/**
 * Docker's list entry for the ONE container with this name, or undefined.
 * The name filter narrows what comes back and the exact comparison decides.
 *
 * @param {string} identifier container name (app/component identifier)
 * @returns {Promise<object|undefined>}
 */
async function containerEntryByName(identifier) {
  const dockerName = getAppDockerNameIdentifier(identifier);
  const containers = await docker.listContainers({
    all: true,
    filters: JSON.stringify({ name: [getAppIdentifier(identifier)] }),
    abortSignal: deadline(PROBE_TIMEOUT_MS),
  });
  return containers.find((container) => container.Names[0] === dockerName);
}

/**
 * The dockerode handle for ONE container, or null when there is none.
 *
 * Not found is a query result, not an error: an app is removed or redeployed
 * while something else still holds its name, and the reconciler asks whether a
 * container exists at all. Query wrappers pass the null on; action wrappers
 * throw a descriptive Error.
 *
 * Docker filters server-side, so this asks about ONE container whatever the
 * node is running - listing every container and scanning the result cost
 * twenty records to answer a question about one, on every start, stop, remove,
 * inspect, exec, stats and log poll. The name filter is a REGEX match (docker
 * runs it through regexp.MatchString), so it is at least a substring match and
 * the exact comparison below is what decides: `fluxweb` must not answer for
 * `fluxwebsite`. The filter narrows what comes back; it does not choose.
 *
 * @param {string} identifier container name (app/component identifier) or docker id
 * @param {object} [options]
 * @param {'name'|'id'} [options.identifierType='name']
 * @returns {Promise<object|null>}
 */
async function getDockerContainer(identifier, options = {}) {
  const identifierType = options.identifierType || 'name';
  let match;
  if (identifierType === 'id') {
    const containers = await docker.listContainers({
      all: true,
      filters: JSON.stringify({ id: [identifier] }),
      abortSignal: deadline(PROBE_TIMEOUT_MS),
    });
    match = containers.find((container) => container.Id === identifier);
  } else {
    match = await containerEntryByName(identifier);
  }
  if (!match) return null;
  return docker.getContainer(match.Id);
}

/**
 * A container FluxOS manages, with what its labels say of it: the handle, the
 * identifier it is known by and the identity of the app it belongs to. Null for
 * a name no container has, and for a container that carries no identifier
 * label, which is not one of ours to answer for.
 *
 * The app a container belongs to is read here, off the container, and never
 * out of the text of its name. Who owns that app is not on the container: a
 * sale changes it, and the app's record for the identity answers.
 *
 * @param {string} name the container's docker name
 * @returns {Promise<{container: object, identifier: string, identity: (string|undefined)}|null>}
 */
async function getManagedContainer(name) {
  const entry = await containerEntryByName(name);
  if (!entry) return null;
  const { LABEL_KEYS, readLabel } = await getSpecBackend();
  const identifier = readLabel(entry.Labels, LABEL_KEYS.IDENTIFIER);
  if (!identifier) return null;
  return {
    container: docker.getContainer(entry.Id),
    identifier,
    identity: readLabel(entry.Labels, LABEL_KEYS.IDENTITY),
  };
}

/**
 * Returns low-level information about a container.
 *
 * @param {string} idOrName
 * @param {object} [options]
 * @param {string} [options.identifierType='name'] - 'name' or 'id'; remaining
 *   options are passed to inspect
 * @returns {Promise<object|null>}
 */
async function dockerContainerInspect(idOrName, options = {}) {
  const { identifierType, ...inspectOptions } = options;
  const dockerContainer = await getDockerContainer(idOrName, { identifierType });
  if (!dockerContainer) return null;
  const response = await dockerContainer.inspect({
    ...inspectOptions,
    abortSignal: deadline(PROBE_TIMEOUT_MS),
  });
  return response;
}

/**
 * Returns a sample of container’s resource usage statistics.
 *
 * @param {string} idOrName
 * @returns docker container statistics
 */
async function dockerContainerStats(idOrName) {
  // container ID or name
  const dockerContainer = await getDockerContainer(idOrName);
  if (!dockerContainer) return null;

  const options = {
    stream: false,
    abortSignal: deadline(PROBE_TIMEOUT_MS),
  };
  const response = await dockerContainer.stats(options); // output hw usage statistics just once
  return response;
}

/**
 * Returns changes on a container’s filesystem.
 *
 * @param {string} idOrName
 * @returns  docker container changes
 */
async function dockerContainerChanges(idOrName) {
  // container ID or name
  const dockerContainer = await getDockerContainer(idOrName);
  if (!dockerContainer) return null;

  const response = await dockerContainer.changes({ abortSignal: deadline(PROBE_TIMEOUT_MS) });
  return response;
}

/**
 * To pull a Docker Hub image and follow progress of the stream.
 * @param {object} pullConfig Pulling config consisting of repoTag and optional authToken
 * @param {object} res Response.
 * @param {function} callback Callback.
 */
function dockerPullStream(pullConfig, res, callback) {
  const {
    repoTag, provider, authToken, authConfig, abortSignal: signal, stallMs, progressTap,
  } = pullConfig;
  const pullOptions = {};

  // A pull that stops moving is a dead transfer (a registry that accepts and never
  // answers): the pull fails and the transfer is aborted. Moving is a layer's
  // status or byte count changing - docker's containerd image store re-reads
  // every download's offset every 100 ms and reports it whether or not it moved,
  // so a report that repeats the last one for its layer is not progress. Total
  // pull time is not bounded: a large image that keeps moving is work, and docker
  // resumes completed layers but not a partial one, so a wall clock could fail a
  // large layer every time.
  const stallWindowMs = stallMs ?? config.get('fluxapps.pullStallMs');
  const stallController = new AbortController();
  let stallTimer = null;
  let settled = false;
  let downloading = false;
  // What each layer last reported, by its id.
  const lastReported = new Map();
  // A caller's signal ends the pull the way a stall does, failing it with the
  // signal's reason.
  const stopped = () => {
    // eslint-disable-next-line no-use-before-define
    done(signal.reason);
    stallController.abort();
  };
  const done = (error, data) => {
    if (settled) return;
    settled = true;
    clearTimeout(stallTimer);
    if (signal) signal.removeEventListener('abort', stopped);
    // a failed pull is logged by the caller, which knows the install context
    if (!error) log.info(`Pull of ${repoTag} complete`);
    callback(error, data);
  };
  if (signal?.aborted) {
    done(signal.reason);
    return;
  }
  if (signal) signal.addEventListener('abort', stopped, { once: true });
  const armStallTimer = () => {
    clearTimeout(stallTimer);
    stallTimer = setTimeout(() => {
      // A stall is the registry not delivering, a node-side condition: transient.
      const stallError = new Error(`Pull of ${repoTag} stalled: no progress for ${Math.round(stallWindowMs / 1000)}s`);
      stallError.registryErrorClass = 'transient';
      // Reported first: an error the abort surfaces afterwards lands on a settled callback.
      done(stallError);
      stallController.abort();
      fluxEventBus.publish('image:pullStalled', { repoTag });
    }, stallWindowMs);
    if (stallTimer.unref) stallTimer.unref();
  };

  // Preferred: an explicit { username, password } object - unambiguous for
  // passwords that contain ':' (the string form below splits on the first one).
  if (authConfig && authConfig.username && authConfig.password) {
    pullOptions.authconfig = {
      username: authConfig.username,
      password: authConfig.password,
    };
    if (provider) {
      pullOptions.authconfig.serveraddress = provider;
    }
  } else if (authToken) {
    if (authToken.includes(':')) { // specified by username:token
      pullOptions.authconfig = {
        username: authToken.split(':')[0],
        password: authToken.split(':')[1],
      };
      if (provider) {
        pullOptions.authconfig.serveraddress = provider;
      }
    } else {
      throw new Error('Invalid login credentials for docker provided');
    }
  }
  // docker-modem sets the signal on the request, so aborting it ends the transfer.
  pullOptions.abortSignal = stallController.signal;

  log.info(`Pulling image ${repoTag}`);
  armStallTimer();
  docker.pull(repoTag, pullOptions, (err, mystream) => {
    function onFinished(error, output) {
      if (error) {
        done(tagIfRegistryUnreachable(error));
        return;
      }
      // docker reports a registry or blob failure as an {error} event in the
      // stream and then ends it cleanly; followProgress fails only on the socket.
      const errorEvent = Array.isArray(output) ? output.find((e) => e && e.error) : null;
      if (errorEvent) done(tagIfRegistryUnreachable(new Error(errorEvent.errorDetail?.message || errorEvent.error)));
      else done(null, output);
    }
    function onProgress(event) {
      const layer = event?.id ?? '';
      const reported = `${event?.status}:${event?.progressDetail?.current ?? ''}`;
      if (lastReported.get(layer) !== reported) {
        lastReported.set(layer, reported);
        armStallTimer();
      }
      if (!downloading && event?.status === 'Downloading') {
        downloading = true;
        fluxEventBus.publish('image:pullDownloading', { repoTag });
      }
      if (res) {
        res.write(serviceHelper.ensureString(event));
        if (res.flush) res.flush();
      }
      // Optional capture hook (the image cache renders per-layer progress from
      // it); a tap failure must never break the pull itself.
      if (typeof progressTap === 'function') {
        try {
          progressTap(event);
        } catch (tapError) {
          log.warn(`dockerPullStream progressTap error: ${tapError.message}`);
        }
      }
    }
    if (err) {
      done(tagIfRegistryUnreachable(err));
    } else {
      docker.modem.followProgress(mystream, onFinished, onProgress);
    }
  });
}

/**
 * Runs a command inside a running container.
 *
 * @param {object} container Docker container object
 * @param {string} cmd Command to execute
 * @param {array} env Environment variables
 * @param {object} res response object
 * @param {function} callback
 */
async function dockerContainerExec(container, cmd, env, res, callback) {
  try {
    const options = {
      AttachStdin: false,
      AttachStdout: true,
      AttachStderr: true,
      Cmd: cmd,
      Env: env,
      Tty: false,
    };
    const optionsExecStart = {
      Detach: false,
      Tty: false,
    };
    let resultString = '';
    const exec = await container.exec(options);
    exec.start(optionsExecStart, (err, mystream) => {
      // The container can stop between the exec being created and started, and
      // docker then answers 404 "no such exec" with a NULL stream rather than no
      // callback at all. This callback is dockerode's, not ours, so the try
      // around it does not catch a throw here - dereferencing that null reached
      // apiServer's uncaughtException handler and exited the node.
      if (err || !mystream) {
        callback(err || new Error('Exec started with no stream'));
        return;
      }
      mystream.on('data', (data) => {
        resultString = serviceHelper.dockerBufferToString(data);
        res.write(resultString);
        if (res.flush) res.flush();
      });
      mystream.on('end', () => callback(null));
    });
  } catch (error) {
    callback(error);
  }
}

/**
 * Follow a container's log output.
 *
 * Returns the stream and its stop handle rather than writing anywhere itself:
 * how long to follow for, and where the bytes go, are the caller's business.
 * An HTTP endpoint pipes it to a response and stops on its own schedule; the
 * playground follows one for the length of a session.
 *
 * The returned stream ends by itself when the container goes, which for a
 * short-lived container is the normal end of the log rather than a failure.
 *
 * @param {string} idOrName
 * @param {object} [options] since / timestamps / tail, forwarded to docker
 * @returns {Promise<{stream: object, stop: function}>}
 */
async function dockerContainerLogsStream(idOrName, options = {}) {
  const dockerContainer = await getDockerContainer(idOrName);
  if (!dockerContainer) throw new Error(`Container ${idOrName} not found`);

  const logStream = new stream.PassThrough();
  const raw = await dockerContainer.logs({
    follow: true,
    stdout: true,
    stderr: true,
    ...options,
  });

  // Docker multiplexes stdout and stderr down one connection with a per-frame
  // header; both are demuxed into the one stream because a log reader wants the
  // container's output in the order it was written, not split by descriptor.
  dockerContainer.modem.demuxStream(raw, logStream, logStream);
  raw.on('end', () => logStream.end());
  raw.on('error', (err) => logStream.destroy(err));

  return {
    stream: logStream,
    stop() {
      raw.destroy();
      logStream.end();
    },
  };
}

/**
 * Returns requested number of lines of logs from the container.
 *
 * @param {string} idOrName
 * @param {number} lines
 *
 * @returns {buffer}
 */
async function dockerContainerLogs(idOrName, lines, options = {}) {
  const dockerContainer = await getDockerContainer(idOrName);
  if (!dockerContainer) return null;
  const logOptions = {
    follow: false,
    stdout: true,
    stderr: true,
    tail: lines,
    abortSignal: deadline(REQUEST_TIMEOUT_MS),
    // Both off by default, so every existing caller reads exactly as before.
    // A reader that wants to follow a log INCREMENTALLY needs them: `since`
    // bounds what comes back to what is new, and timestamps are what let the
    // caller work out where it got to for the next read. Without them the only
    // way to follow a log is to re-read the last N lines and guess which are
    // new, which loses anything that arrived faster than the poll.
    ...(options.since && { since: options.since }),
    ...(options.timestamps && { timestamps: true }),
  };
  const logs = await dockerContainer.logs(logOptions);
  return logs;
}

/**
 * The last `lines` lines of a container's log as text, without timestamps -
 * through the node's log reader (telemetryLogClient).
 *
 * @param {string} idOrName
 * @param {number|string} lines a whole number, or 'all'
 * @returns {Promise<string>}
 */
async function dockerContainerLogText(idOrName, lines) {
  if (!telemetryLogClient.readsThroughDaemon()) {
    return serviceHelper.dockerBufferToString(await dockerContainerLogs(idOrName, lines));
  }
  const dockerContainer = await getDockerContainer(idOrName);
  if (!dockerContainer) throw new Error(`Container ${idOrName} not found`);
  return withContainerNotFound(idOrName, telemetryLogClient.readText(dockerContainer.id, lines));
}

/**
 * The daemon's `not_found` - the container's log directory is gone - answered
 * as the docker reader answers a container it cannot find.
 *
 * @param {string} idOrName
 * @param {Promise} read
 * @returns {Promise}
 */
async function withContainerNotFound(idOrName, read) {
  try {
    return await read;
  } catch (error) {
    if (error.code === 'not_found') throw new Error(`Container ${idOrName} not found`);
    throw error;
  }
}

/**
 * How many of `lines` docker will hand back again when asked from `ms`, so that
 * many can be skipped next time.
 *
 * Everything stamped at or after `ms` comes back, and so does anything earlier
 * that sits after the first such line in the file - docker stops filtering on
 * `since` once it has found its starting point, which is what makes an
 * out-of-order line reappear. Counting from the first line at or after `ms` to
 * the end of what was delivered is exactly that set.
 *
 * `ms` is the NEWEST timestamp delivered, so the first line at or after it may
 * sit anywhere in the block, and everything from there on was delivered.
 *
 * @param {string[]} lines - timestamped lines, in docker's order
 * @param {number} ms
 * @returns {number}
 */
function countFrom(lines, ms) {
  const start = lines.findIndex((line) => Math.floor(Date.parse(line.split(' ')[0])) >= ms);
  return start === -1 ? 0 : lines.length - start;
}

/**
 * How much of a log payload is decoded before the event loop is released.
 *
 * Roughly one socket read, so the work between yields is the size the streaming
 * path already handles per chunk. Smaller yields more often and costs more
 * scheduling; larger holds the loop for longer. At 64KB an 8.47MB log decodes
 * in 130 slices and the worst slip measured on a node was 0.4ms.
 */
const LOG_DECODE_CHUNK_BYTES = 65_536;

/**
 * The whole of a container's log, as `appDockerCreate` configures the daemon to
 * keep it. Named here rather than written into the create call, because a read
 * has to be sized against what a log can hold and the two must be the same fact.
 */
const LOG_MAX_FILES = 4;
const LOG_MAX_FILE_MB = 5;

/**
 * The most lines that log can hold. The smallest thing docker can return is one
 * frame carrying an empty message: its 8-byte header, an RFC3339Nano timestamp,
 * the space before the message and the newline after it.
 */
const MIN_LOG_LINE_BYTES = 8 + 30 + 1 + 1;
const MAX_RETAINED_LINES = Math.ceil(
  (LOG_MAX_FILES * LOG_MAX_FILE_MB * 1024 * 1024) / MIN_LOG_LINE_BYTES,
);

/**
 * The lines a reader has not seen yet, and the position it has reached.
 *
 * Through the node's log reader: on a node that reads through flux-telemetryd
 * the daemon answers under the same rules (telemetryLogClient). What follows
 * is the docker reader.
 *
 * A poll, not a subscription: docker is asked for what it has and closes the
 * connection itself, so the read costs what the read costs. `follow: true` was
 * asked for instead, which never closes - the only way out was a 1500ms timer,
 * so every poll took 1500ms to answer whether one line was waiting or none.
 *
 * `since` is inclusive and millisecond-resolved, so a reader is always handed
 * back lines it already holds. `position.count` says how many of them, and they
 * are dropped here rather than by the reader - the overlap is the proof there is
 * no gap between two polls, and dropping it exactly is what the count is for.
 *
 * `tail` is not a companion to a position: docker applies it AFTER `since`, so
 * `tail: 100` over a burst of 500 answers a reader asking for everything since T
 * with the last 100 and no indication the rest existed.
 *
 * A positioned read is ONE read, and it always carries a `tail`. That bound is
 * what keeps the cost flat: a read with `since` and no `tail` has no index to
 * seek with, so docker decodes forward from the oldest file and this function
 * then walks every frame of it. Measured on a live node against a 5MB log,
 * 97,510 lines: 1099ms to fetch and 349ms of BLOCKING decode, against 104ms and
 * 1ms for the bounded read - and the event loop is the whole node, so those
 * 349ms answer no peer and no other request. `position.ms` is a value the caller
 * supplies, so a millisecond older than the log takes that path on every poll.
 *
 * @param {string} idOrName
 * @param {{position: {ms: number, count: number}|null, lineCount: number|'all', maxLines: number}} options
 * @returns {Promise<{lines: string[], position: {ms: number, count: number}|null, rolledOver: boolean, truncated: boolean, skipped: boolean}>}
 */
async function dockerContainerLogsPolling(idOrName, options = {}) {
  const {
    position = null, since = null, lineCount = 'all', maxLines = 5000,
  } = options;

  const dockerContainer = await getDockerContainer(idOrName);
  if (!dockerContainer) throw new Error(`Container ${idOrName} not found`);

  if (telemetryLogClient.readsThroughDaemon()) {
    return withContainerNotFound(idOrName, telemetryLogClient.readPolling(dockerContainer.id, {
      position, since, lineCount, maxLines,
    }));
  }

  const logOptions = {
    follow: false,
    stdout: true,
    stderr: true,
    timestamps: true,
    abortSignal: deadline(REQUEST_TIMEOUT_MS),
  };

  // A `since` timestamp is a FILTER; a position is a receipt for lines the reader
  // already holds. Only the second one earns the behaviour below - dropping the
  // line limit, capping, and reporting rolled-over - because only the second one
  // is a reader walking forward who will come back for the rest. Treating a
  // typed-in date as a position removed its line limit and answered it with a
  // data-loss warning for a line it never claimed to have.
  if (since !== null) {
    logOptions.since = since / 1000;
    if (lineCount && lineCount !== 'all') logOptions.tail = lineCount;
  } else if (position) {
    logOptions.since = position.ms / 1000;
    // `since` on its own has no index to seek with: docker reads from the start
    // of the oldest file and decodes forward until it finds the first matching
    // line, so it re-reads the whole retained log on every poll and gets slower
    // as that log grows - 74ms at 3.5MB, 273ms at 14MB, measured. With `tail`
    // present it opens at the END and works backwards applying `since` as it
    // goes, which answers byte-for-byte the same in ~4ms and stays flat however
    // big the log is.
    //
    // `tail` bounds the window over the FILE and `since` is applied to that
    // window afterwards - measured on a live daemon 2026-09-07: asked for the
    // last 1884 lines at-or-after a timestamp, it answered 1883, having dropped
    // a leading line stamped before it. So the window has to hold the overlap
    // this reader already acknowledged as well as the page it is owed, or the
    // filter trims the front of the window and `count` - a place in the sequence
    // docker returns - is measured from a different first line than the one it
    // was taken from. That loses the lines in between with nothing to report it:
    // the answer comes back shorter than a page, which reads as "the whole set
    // fitted".
    //
    // Capped at what the log can hold, because `position.count` is a value the
    // caller writes and this is the bound that keeps the read cheap: uncapped, a
    // crafted position sizes the window itself and asks for the whole retained
    // log. Capped by the page instead it would be too SMALL - `count` grows past
    // a page whenever a burst lands inside one millisecond - and a window that
    // does not cover the overlap answers a reader with nothing, forever, and
    // says nothing about it.
    logOptions.tail = Math.min(maxLines + 1 + position.count, MAX_RETAINED_LINES);
  } else if (lineCount && lineCount !== 'all') {
    logOptions.tail = lineCount;
  }

  const payload = await dockerContainer.logs(logOptions);

  // Every app container is created with Tty false (appDockerCreate), so docker
  // frames each write with an 8-byte header carrying the stream id and length.
  //
  // Decoded a slice at a time with the event loop released between slices, and
  // through the decoder the follow stream already uses - it carries a partial
  // frame AND a partial line across a boundary, which is what makes an
  // arbitrary slice safe to hand it. What this replaced walked every frame in
  // one synchronous pass and then joined every body into a single string.
  //
  // Measured on a node against an 8.47MB log, 163,417 lines: that pass held the
  // event loop for 40ms on a clean heap and 564ms on a warm one, against a
  // 0.3ms idle baseline - and the event loop is the whole node, so those
  // milliseconds answer no peer and no other request. This holds it for 0.4ms.
  // Peak RSS halves as well, because the joined 8MB string is never built. The
  // answer is identical line for line; only who else gets to run changes.
  const decoder = new LogFrameDecoder({ timestamped: true });
  let lines = [];
  for (let at = 0; at < payload.length; at += LOG_DECODE_CHUNK_BYTES) {
    const decoded = decoder.push(payload.subarray(at, Math.min(at + LOG_DECODE_CHUNK_BYTES, payload.length)));
    // Appended rather than spread: a slice can finish tens of thousands of
    // lines, and push(...lines) at that width is an argument list long enough
    // to overflow the stack.
    for (let i = 0; i < decoded.length; i += 1) lines.push(decoded[i]);
    // eslint-disable-next-line no-await-in-loop
    await new Promise((resolve) => { setImmediate(resolve); });
  }
  const held = decoder.flush();
  for (let i = 0; i < held.length; i += 1) lines.push(held[i]);

  // The window came back full, so more is waiting than this read can see. The
  // reader is moved to the end of the log rather than walked to it: seeing past
  // the window means a read with no `tail`, which is the unbounded decode the
  // docblock measures, and a reader writing faster than a page per poll would
  // pay it on every poll forever without ever arriving.
  //
  // Moving them is also the answer they want. A viewer more than a page behind
  // is asking to see what is happening now, which is what `docker logs`,
  // kubectl and journalctl all answer by default. What it must not do is stay
  // silent about the gap, so `skipped` says it outright.
  //
  // Counted in lines, which is why it sits after the decode: `tail` bounds the
  // read in lines and a frame is a write, so docker splitting a write larger
  // than its buffer put several frames behind one line. Counting those declared
  // an overflow that had not happened - which reported a gap the reader never
  // had and, because an overflow skips the overlap drop below, handed back the
  // lines it had just acknowledged. The decode below the old count ran
  // unconditionally, so reading the bodies never cost anything to avoid.
  // Against the NEW lines, not the window: the window is a page plus the
  // overlap, so comparing its whole length would call a reader that is up to
  // date more than a page behind and resync it.
  const skipped = position !== null && lines.length - position.count > maxLines;

  // The line asked from is absent, so docker rotated it away between polls and
  // what sat between it and the oldest line here is gone. Reporting it is the
  // only honest answer: nothing can recover those lines, and a reader that is
  // not told sees a silent gap it has no way to notice.
  let rolledOver = false;
  if (position && !skipped) {
    const firstMs = lines.length ? Date.parse(lines[0].split(' ')[0]) : position.ms;
    if (firstMs > position.ms) {
      rolledOver = true;
    } else {
      lines = lines.slice(position.count);
    }
  }

  // A resync keeps the NEWEST of the window: the reader is being moved to where
  // the log is now, and the lines below are the ones `skipped` accounts for.
  if (skipped) lines = lines.slice(-maxLines);

  // There is no "more is waiting" answer, because the window read and the page
  // returned are the same size: a positioned reader is either answered
  // completely or resynced. A reader up to a page behind gets all of it in this
  // one response, which is better than being handed it a page at a time, and
  // past that there is nothing to page towards - the lines it would walk are the
  // ones `skipped` accounts for.
  //
  // `truncated` is a different question and a live one: what lies BEHIND a line
  // limit, which is the answer this endpoint has always given a caller that
  // asked for the last N lines and got N. Nothing can walk backwards to fetch
  // the rest, so a positioned reader is never told it - the only thing it could
  // do about it is a poll that returns nothing. A caller without a position is
  // not capped at all: "all logs" is a download, not a page, and the retention
  // config already bounds what a container can hold.
  const truncated = position === null && lineCount !== 'all' && lines.length >= lineCount;

  // The position is the last line handed over, never the newest line seen: a
  // reader that is behind must come back for the rest, and it comes back from
  // where it actually got to.
  //
  // `count` is how many lines have been delivered FROM THE FRONT of what docker
  // returns for `ms` - a place in that sequence, not a property of a timestamp.
  // The distinction is the whole correctness of the skip. A container writing to
  // stdout and stderr has two writers that each stamp a line before it is
  // serialised into the file, so the file is NOT in timestamp order: measured on
  // a real daemon, 3,304 backwards steps in 40,000 lines. Counting "lines whose
  // millisecond equals the last one's" therefore missed the already-delivered
  // lines stamped just before `ms`, the skip came up short, and the tail of each
  // page was delivered twice. Counting position in the returned sequence is
  // exact whatever order docker returns, because it counts the same sequence
  // docker returns again.
  let nextPosition = position;
  if (lines.length) {
    // The NEWEST timestamp delivered, not the last line's. Out of order they are
    // different, and only the newest is monotonic: taking the last line's would
    // drag the window backwards and re-read everything after it.
    const carried = position && !rolledOver && !skipped ? position : null;
    const newestMs = lines.reduce(
      (max, line) => Math.max(max, Math.floor(Date.parse(line.split(' ')[0]))),
      carried ? carried.ms : 0,
    );
    // When nothing newer arrived, the line docker will start from is one an
    // earlier page already delivered, so that page's count still applies and
    // this page's lines are added to it. When something newer did arrive, the
    // starting line is in this page and the count is measured from there.
    nextPosition = carried && newestMs === carried.ms
      ? { ms: newestMs, count: carried.count + lines.length }
      : { ms: newestMs, count: countFrom(lines, newestMs) };
  }

  return {
    lines, position: nextPosition, rolledOver, truncated, skipped,
  };
}

/**
 * Converts an IPv4 address string (e.g., "192.168.1.1") into a 32-bit integer.
 * This allows for easier calculations and comparisons.
 *
 * @param {string} ip - The IPv4 address as a string.
 * @returns {number} - The corresponding 32-bit integer representation.
 */
function ipToLong(ip) {
  // eslint-disable-next-line no-bitwise
  return ip.split('.').reduce((acc, octet) => (acc << 8) + parseInt(octet, 10), 0) >>> 0;
}

/**
 * Converts a 32-bit integer back into an IPv4 address string.
 * This reverses the `ipToLong` function.
 *
 * @param {number} long - The 32-bit integer representation of an IPv4 address.
 * @returns {string} - The IPv4 address in dot-decimal format.
 */
function longToIp(long) {
  return [
    // eslint-disable-next-line no-bitwise
    (long >>> 24) & 255,
    // eslint-disable-next-line no-bitwise
    (long >>> 16) & 255,
    // eslint-disable-next-line no-bitwise
    (long >>> 8) & 255,
    // eslint-disable-next-line no-bitwise
    long & 255,
  ].join('.');
}

/**
 * Parses a CIDR subnet (e.g., "192.168.1.0/24") and extracts useful information.
 * Determines the first usable IP and the last usable IP in the subnet.
 *
 * @param {string} cidr - The subnet in CIDR notation (e.g., "192.168.1.0/24").
 * @returns {Object} - An object containing:
 *   - `firstAddress`: The first usable IP in the subnet.
 *   - `lastAddress`: The last usable IP in the subnet.
 */
function parseCidrSubnet(cidr) {
  const [ip, prefix] = cidr.split('/');
  const subnetLong = ipToLong(ip);
  const hostBits = 32 - Number(prefix);
  // eslint-disable-next-line no-bitwise
  const subnetMask = (0xFFFFFFFF << hostBits) >>> 0;
  // eslint-disable-next-line no-bitwise
  const network = subnetLong & subnetMask;
  // eslint-disable-next-line no-bitwise
  const broadcast = network | (~subnetMask >>> 0);

  return {
    firstAddress: longToIp(network + 1),
    lastAddress: longToIp(broadcast - 1),
  };
}

/**
 * Finds the next available IP address in a Docker network for a given app.
 *
 * This function inspects the Docker network associated with the app, retrieves
 * the subnet and gateway details, and determines the next free IP within the
 * subnet range. It avoids allocated IPs and the gateway address.
 *
 * @param {string} appName - The name of the application.
 * @param {string} [networkName] - the network to allocate within, when it is not
 *   the app's own. The network's own Containers map is the authority for what is
 *   already taken; the by-name container sweep below only ever adds addresses
 *   from other subnets, which are never candidates here.
 * @returns {Promise<string|null>} - The next available IP address, or null if no IP is available.
 */
async function getNextAvailableIPForApp(appName, networkName = `fluxDockerNetwork_${appName}`) {
  try {
    const { IPAM, Containers } = await inspectNetwork(networkName);
    if (!IPAM?.Config?.length) throw new Error('No IPAM configuration found');

    const { Subnet, Gateway } = IPAM.Config[0];
    log.info(`Subnet: ${Subnet}, Gateway: ${Gateway}`);

    const { firstAddress, lastAddress } = parseCidrSubnet(Subnet);
    log.info(`First usable IP: ${firstAddress}, Last usable IP: ${lastAddress}`);

    const allocatedIPs = new Set();
    if (Containers) {
      Object.values(Containers).forEach((containerInfo) => {
        const containerIP = containerInfo.IPv4Address.split('/')[0];
        if (containerIP) {
          allocatedIPs.add(containerIP);
        }
      });
    }

    const filteredContainers = await getAppContainerObjects(appName);

    // eslint-disable-next-line no-restricted-syntax
    for (const container of filteredContainers) {
      try {
        // eslint-disable-next-line no-await-in-loop
        const containerInfo = await docker.getContainer(container.Id).inspect({ abortSignal: deadline(PROBE_TIMEOUT_MS) });
        const containerIP = containerInfo.NetworkSettings.Networks[networkName]?.IPAMConfig?.IPv4Address;
        if (containerIP && !allocatedIPs.has(containerIP)) {
          allocatedIPs.add(containerIP);
        }
      } catch (error) {
        log.error(`Error inspecting container ${container.Id}: ${error.message}`);
      }
    }

    if (allocatedIPs?.size) {
      log.info(`Allocated IPs: ${Array.from(allocatedIPs)}`);
    }

    const gatewayLong = ipToLong(Gateway);

    // eslint-disable-next-line no-plusplus
    for (let ipLong = ipToLong(firstAddress); ipLong <= ipToLong(lastAddress); ipLong++) {
      const ip = longToIp(ipLong);
      if (ipLong !== gatewayLong && !allocatedIPs.has(ip)) {
        log.info(`Available IP found: ${ip}`);
        return ip;
      }
    }

    log.info(`No available IP addresses found in the subnet ${Subnet}.`);
    return null;
  } catch (error) {
    log.error(`Error in getNextAvailableIPForApp: ${error.message}`);
    return null;
  }
}


/**
 * Create a container from a fully-formed options object and return its handle.
 *
 * The thin wrapper appDockerCreate does not provide: that one assembles an
 * application's container from a spec. Callers that run a short-lived container
 * of their own build their own options and need the handle back to wait on it.
 *
 * @param {object} options - docker create options
 * @returns {Promise<object>} dockerode container
 */
async function createContainer(options) {
  return docker.createContainer({ ...options, abortSignal: deadline(REQUEST_TIMEOUT_MS) });
}

/**
 * Whether a container summary is one FluxOS put there, in ANY role.
 *
 * The broader question than isManagedContainer, and the one a sweep that stops
 * foreign containers has to ask. A file-operation container is emphatically not
 * an application, so isManagedContainer answers no about it - and a sweep
 * phrased as "stop everything that is not an app" would therefore stop the
 * node's own work mid-copy.
 *
 * A container FluxOS runs for itself is created with no name, because a name it
 * does not need is one more thing that can collide with a tenant's. Docker then
 * assigns a random one, which no prefix test can recognise, and it carries no
 * identity label either - it has no component to take one from. So the role
 * label is the only thing that can answer this question about it at all.
 *
 * @param {{labels: object|undefined, name: string|undefined}} container
 * @param {{LABEL_KEYS: object, readLabel: Function}} labelSchema the label schema and its reader
 * @returns {boolean}
 */
function isFluxOwnedContainer({ labels, name }, { LABEL_KEYS: labelKeys, readLabel }) {
  if (isManagedContainer({ labels, name }, labelKeys)) return true;
  return Boolean(readLabel(labels, labelKeys.ROLE));
}

/**
 * A container's CPU limit as docker's NanoCpus.
 *
 * Docker reads a NanoCpus of 0 as no limit, which gives the container every
 * core on the node, so a limit that is not a positive whole number of nanoCPUs
 * is refused rather than passed on.
 * @param {number} nanoCpus
 * @returns {number} nanoCpus
 * @throws {Error} If nanoCpus is not a positive integer.
 */
function cpuLimit(nanoCpus) {
  if (!Number.isSafeInteger(nanoCpus) || nanoCpus <= 0) {
    throw new Error(`A CPU limit of ${nanoCpus} nanoCPUs is not a limit`);
  }
  return nanoCpus;
}

/**
 * The environment and command line a component declares: its environment with
 * its decrypted secrets added (the declared array is extended in place), and its
 * commands without `--privileged`.
 * @param {object} appSpecifications Component specifications.
 * @returns {Promise<{envParams: string[], adjustedCommands: string[]}>}
 */
async function declaredEnvAndCmd(appSpecifications) {
  const envParams = appSpecifications.environmentParameters || appSpecifications.enviromentParameters;
  if (appSpecifications.secrets) {
    const decodedEnvParams = await pgpService.decryptMessage(appSpecifications.secrets);
    const arraySecrets = JSON.parse(decodedEnvParams);
    if (Array.isArray(arraySecrets)) {
      arraySecrets.forEach((parameter) => {
        if (typeof parameter !== 'string' || parameter.length > 5_000_000) {
          throw new Error('Environment parameters from Secrets are invalid - type or length');
        } else if (parameter !== 'privileged') {
          envParams.push(parameter);
        }
      });
    } else {
      throw new Error('Environment parameters from Secrets are invalid - not an array');
    }
  }
  const adjustedCommands = [];
  appSpecifications.commands.forEach((command) => {
    if (command !== '--privileged') {
      adjustedCommands.push(command);
    }
  });
  return { envParams, adjustedCommands };
}

/**
 * Completes a container's environment and command line in place: each Flux
 * Storage link is replaced by the payload it names, and the node's own
 * variables are added.
 * @param {string[]} env
 * @param {string[]} cmd
 * @param {string} appName
 * @param {string} identifier The container's component identifier, for the log.
 * @returns {Promise<void>}
 */
async function expandStorageAndNodeEnv(env, cmd, appName, identifier) {
  if (env.length) {
    const fluxStorageEnv = env.find((entry) => entry.startsWith(('F_S_ENV=')));
    if (fluxStorageEnv) {
      const index = env.indexOf(fluxStorageEnv);
      if (index > -1) {
        env.splice(index, 1);
      }
      const url = storageLinkOf(fluxStorageEnv);
      const envVars = await obtainPayloadFromStorage(url, appName);
      if (Array.isArray(envVars) && envVars.length < 200) {
        envVars.forEach((parameter) => {
          if (typeof parameter !== 'string' || parameter.length > 5_000_000) {
            throw new Error(`Environment parameters from Flux Storage ${fluxStorageEnv} are invalid`);
          } else if (parameter !== '--privileged') {
            env.push(parameter);
          }
        });
      } else {
        throw new Error(`Environment parameters from Flux Storage ${fluxStorageEnv} are invalid`);
      }
    }
  }

  if (cmd.length) {
    const fluxStorageCmd = cmd.find((entry) => entry.startsWith(('F_S_CMD=')));
    if (fluxStorageCmd) {
      const index = cmd.indexOf(fluxStorageCmd);
      if (index > -1) {
        cmd.splice(index, 1);
      }
      const url = storageLinkOf(fluxStorageCmd);
      const cmdVars = await obtainPayloadFromStorage(url, appName);
      if (Array.isArray(cmdVars) && cmdVars.length < 200) {
        cmdVars.forEach((parameter) => {
          if (typeof parameter !== 'string' || parameter.length > 5_000_000) {
            throw new Error(`Commands parameters from Flux Storage ${fluxStorageCmd} are invalid`);
          } else if (parameter !== '--privileged') {
            cmd.push(parameter);
          }
        });
      } else {
        throw new Error(`Commands parameters from Flux Storage ${fluxStorageCmd} are invalid`);
      }
    }
  }

  // Inject Flux-provided env vars so apps can reference them directly or
  // via ${VAR} expansion in their own config files (e.g. Datadog's
  // DD_HOSTNAME=${FLUX_NODE_HOST_IP}). Appended last so they win over any
  // identically-named values supplied by the operator.
  const localSocketAddr = await fluxNetworkHelper.getLocalSocketAddress();
  const nodeHostIp = localSocketAddr ? extractIp(localSocketAddr) : null;
  if (nodeHostIp) {
    env.push(`FLUX_NODE_HOST_IP=${nodeHostIp}`);
  } else {
    log.warn(`FLUX_NODE_HOST_IP not injected for ${identifier}: node IP not available`);
  }
  env.push(`FLUX_APP_NAME=${appName}`);
}

/**
 * Creates an app container from a resolved component. The chokepoint for every
 * label, resource limit and network placement a flux APPLICATION container
 * carries, so nothing else in the tree builds one.
 *
 * createContainer above is the deliberate exception and not a second route to
 * this: it takes a fully-formed options object for a short-lived container of
 * the caller's own, which has no spec, no component and none of the identity
 * this function stamps.
 *
 * @param {object} deployComp - DeploymentComponent, the resolved per-component view
 * @param {object} [options]
 * @param {boolean} [options.burstEligible] stamp the CPU-burst labels
 * @param {string} [options.restartPolicy] docker restart policy name; defaults to 'no'
 * @param {string[]} [options.extraEnv] env entries appended to the component's own
 * @param {number} [options.measuredImageSizeBytes] on-disk image size, for the writable-layer cap
 * @param {boolean} [options.requiresEncryption] stamp the shutdown-budget labels
 * @param {object} [options.labels] extra container labels merged over the standard set
 * @param {boolean} [options.publishPorts] bind the component's ports on the host; default true
 * @param {string} [options.cgroupSlice] a slice of the caller's own in place of the
 *   app's (appSlice.sliceName), used on a managed-storage host only
 * @param {string[]} [options.dns] resolver chain for the container's embedded
 *   resolver. Omitted, the host's resolvers apply; a mesh component states the
 *   flux-dnsd chain so mesh names resolve.
 * @param {string} [options.networkName] the docker network to attach to, when it
 *   is not the app's own. Defaults to fluxDockerNetwork_<appName>. A playground
 *   session states it, because its network belongs to the session rather than to
 *   the app whose spec it is running — deriving it from the name would attach a
 *   guest to a paid app's network, or a paid app to the guest's.
 * @returns {Promise<object>} the created dockerode container
 */
async function appDockerCreate(deployComp, options = {}) {
  const burstEligible = options.burstEligible || false;
  const restartPolicyOverride = options.restartPolicy || null;
  const extraEnv = options.extraEnv || [];
  const measuredImageSizeBytes = options.measuredImageSizeBytes || 0;
  // The playground runs a spec with no inbound path at all: no host port is
  // bound, so no firewall hole or UPnP mapping is needed and nothing outside the
  // node can reach the container. The ports stay EXPOSED, so the component's own
  // probe and its sibling components still reach them inside the app network -
  // what is withdrawn is the binding on the host, not the port itself.
  const publishPorts = options.publishPorts !== false;
  // Managed-storage host (host-swap fence + flux-apps.slice + xfs/prjquota). Cached, local check.
  const managedStorage = await hostStorageCapability.supportsManagedStorage();

  const { appName } = deployComp;
  // Which cgroup slice the container lands in. An app's containers run in the
  // app's own slice inside flux-apps.slice, so the apps share the host-swap fence
  // as one group and each app's processes are found and killed by its name. The
  // playground passes its own so a guest's load is capped in aggregate
  // independently of the apps this node is paid to run.
  const cgroupParent = options.cgroupSlice
    ? (managedStorage ? options.cgroupSlice : null)
    : appSlice.sliceName(appName);
  const { identifier } = deployComp;
  const networkName = options.networkName ?? deployComp.networkName ?? `fluxDockerNetwork_${appName}`;

  const effectiveCpu = deployComp.cpu;

  const portBindings = deployComp.toDockerPortBindings();
  const exposedPorts = deployComp.toDockerExposedPorts();

  const envParams = deployComp.toDockerEnv();
  envParams.push(...extraEnv);

  const adjustedCommands = (deployComp.cmd || []).filter((c) => c !== '--privileged');

  // Docker treats Entrypoint:[] as an explicit clear of the image's own
  // ENTRYPOINT, so only override when the component actually set one — omit the
  // key entirely otherwise (see the spread on containerConfig below).
  const entrypoint = deployComp.entrypoint || [];

  // v9 livenessProbe -> Docker HEALTHCHECK. Probe durations are seconds in the
  // spec; Config.Healthcheck wants nanoseconds. cmd is exec-form argv, so Test
  // uses CMD (not CMD-SHELL). The probe is canonical when present (all five keys
  // filled by the spec), so no defensive defaults here.
  const { livenessProbe } = deployComp;
  const healthcheck = livenessProbe
    ? {
      Test: ['CMD', ...livenessProbe.cmd],
      Interval: livenessProbe.interval * 1_000_000_000,
      Timeout: livenessProbe.timeout * 1_000_000_000,
      Retries: livenessProbe.retries,
      StartPeriod: livenessProbe.startPeriod * 1_000_000_000,
    }
    : null;

  // json-file is the one log driver: `docker logs`, the FluxOS log
  // endpoints, and flux-telemetryd's tailer all read it. Log shipping is
  // the otlp telemetry block's job (spec-declared, identity-socket routed)
  // — never a per-container driver swap.
  const logConfig = {
    Type: 'json-file',
    Config: {
      // The constants, not a second copy of them: a read is sized against what a
      // log can hold, so the two have to be one fact. Four files rather than one
      // of the same total, because docker discards a FULL file - at max-file 1 a
      // rotation takes the entire history, and a 400-line log was measured
      // retaining 20 lines against 107 across four.
      'max-file': `${LOG_MAX_FILES}`,
      'max-size': `${LOG_MAX_FILE_MB}m`,
    },
  };
  const autoAssignedIP = await getNextAvailableIPForApp(appName, networkName);

  const { LABEL_KEYS, identityLabels, shutdownBudgetLabels } = await getSpecBackend();

  const burstLabels = burstEligible
    ? {
      [LABEL_KEYS.BURST_ELIGIBLE]: 'true',
      [LABEL_KEYS.BURST_CORES]: String(effectiveCpu),
    }
    : null;
  // Identity goes on every flux container at this single create chokepoint so
  // flux-shutdownd can enumerate and stop any app. Budget labels (drain/preStop/
  // graceful timing) are added only for apps that use a graceful feature; a plain
  // app drains on the daemon's defaults. Nothing stamped says who owns the app:
  // a label is fixed for the container's life and a sale changes the owner.
  const identity = identityLabels(deployComp, {
    uuid: options.uuid || null,
  });
  const budgetLabels = options.requiresEncryption
    ? shutdownBudgetLabels(deployComp, deployComp.maxDrainTimeoutSeconds())
    : null;
  // Identity is merged LAST so it always wins. A caller-supplied label that
  // happened to reuse an identity key would otherwise silently retag the
  // container as a different app, and every reader downstream believes it.
  const containerLabels = {
    ...(options.labels || {}), ...(burstLabels || {}), ...(budgetLabels || {}), ...identity,
  };
  if (burstEligible) {
    log.info(`CPU burst: marking ${identifier} as burst-eligible (cores=${effectiveCpu})`);
  }

  const restartPolicy = restartPolicyOverride || 'no';

  const nanoCpus = cpuLimit(deployComp.toDockerNanoCpus());
  const memoryBytes = deployComp.toDockerMemoryBytes();
  const memorySwapBytes = deployComp.toDockerMemorySwapBytes();

  const containerConfig = {
    Image: deployComp.image,
    name: getAppIdentifier(identifier),
    // What the container calls itself: `<replica>_<component>`, or the bare component
    // name when unreplicated — unless the caller states an identity hostname (a mesh
    // member name, which the app reads to learn which member it is).
    Hostname: options.hostname ?? deployComp.hostname ?? deployComp.name,
    AttachStdin: true,
    AttachStdout: true,
    AttachStderr: true,
    Cmd: adjustedCommands,
    ...(entrypoint.length > 0 && { Entrypoint: entrypoint }),
    Env: envParams,
    Tty: false,
    ExposedPorts: exposedPorts,
    ...(containerLabels && { Labels: containerLabels }),
    ...(healthcheck && { Healthcheck: healthcheck }),
    HostConfig: {
      ...(cgroupParent && { CgroupParent: cgroupParent }),
      NanoCPUs: nanoCpus,
      Memory: memoryBytes,
      MemorySwap: memorySwapBytes,
      Mounts: deployComp.mounts,
      // tini as PID 1 (reaps zombies, forwards signals) — v9 `init`, default true.
      Init: deployComp.init,
      Ulimits: [
        {
          Name: 'nofile',
          Soft: 100_000,
          Hard: 100_000,
        },
      ],
      PortBindings: publishPorts ? portBindings : {},
      RestartPolicy: {
        Name: restartPolicy,
      },
      NetworkMode: networkName,
      LogConfig: logConfig,
      ExtraHosts: [`fluxnode.service:${config.get('server.fluxNodeServiceAddress')}`],
      ...(Array.isArray(options.dns) && options.dns.length > 0 && { Dns: options.dns }),
      // A bare `web` is resolved against EVERY network the container is attached to,
      // and docker walks them in network-name order — which is identity-derived, so
      // between two linked apps that both declare a `web` the winner would be settled
      // by whichever identity happened to sort first, and re-rolled on
      // re-registration. Searching the app's own name first makes a short name mean
      // this app's OWN component wherever it is attached: `web` is tried as
      // `web.<appname>`, which only this app publishes. ndots:1 is what sends a
      // single-label name through the search list at all — docker defaults to 0,
      // which tries it verbatim first and is the ordering-dependent lookup being
      // avoided. A qualified name carries a dot and still resolves directly, so
      // `<component>.<appname>` remains how one app addresses another.
      DnsSearch: [deployComp.appName],
      DnsOptions: ['ndots:1'],
    },
    ...((autoAssignedIP || (Array.isArray(options.networkAliases) && options.networkAliases.length > 0)) && {
      NetworkingConfig: {
        EndpointsConfig: {
          [networkName]: {
            ...(autoAssignedIP && {
              IPAMConfig: {
                IPv4Address: autoAssignedIP,
              },
            }),
            // Extra resolvable names on the app's network beside the container
            // name and hostname — how a mesh container whose hostname is its
            // member name stays reachable as plain `<component>`.
            ...(Array.isArray(options.networkAliases) && options.networkAliases.length > 0 && {
              Aliases: options.networkAliases,
            }),
          },
        },
      },
    }),
  };

  // XFS quota: apply StorageOpt if the backing filesystem supports it.
  // eslint-disable-next-line no-use-before-define
  const dockerInfoResp = await dockerInfo();
  const driverStatus = dockerInfoResp.DriverStatus;
  const backingFs = driverStatus.find((status) => status[0] === 'Backing Filesystem');
  if (backingFs && backingFs[1] === 'xfs') {
    // The docker data-root is the real discriminator (not node identity): check
    // prjquota support on the filesystem docker actually reports as its root.
    const mountTarget = dockerInfoResp.DockerRootDir;
    const hasQuotaPossibility = await deviceHelper.hasQuotaOptionForMountTarget(mountTarget);
    if (hasQuotaPossibility) {
      // Cap the writable layer at the per-app budget: v9 subtracts the measured
      // image size from rootFsGb (image + writable); legacy stays flat at rootFsGb
      // (== the old hddFileSystemMinimum for v1-v8, so live apps are unchanged).
      const capGb = deployComp.writableLayerCapGb(measuredImageSizeBytes);
      containerConfig.HostConfig.StorageOpt = { size: `${capGb.toFixed(2)}G` };
    }
  }

  if (containerConfig.Env.length) {
    const fluxStorageEnv = containerConfig.Env.find((env) => env.startsWith('F_S_ENV='));
    if (fluxStorageEnv) {
      const index = containerConfig.Env.indexOf(fluxStorageEnv);
      if (index > -1) {
        containerConfig.Env.splice(index, 1);
      }
      const url = storageLinkOf(fluxStorageEnv);
      const envVars = await obtainPayloadFromStorage(url, appName);
      if (Array.isArray(envVars) && envVars.length < 200) {
        envVars.forEach((parameter) => {
          if (typeof parameter !== 'string' || parameter.length > 5_000_000) {
            throw new Error(`Environment parameters from Flux Storage ${fluxStorageEnv} are invalid`);
          } else if (parameter !== '--privileged') {
            containerConfig.Env.push(parameter);
          }
        });
      } else {
        throw new Error(`Environment parameters from Flux Storage ${fluxStorageEnv} are invalid`);
      }
    }
  }

  if (containerConfig.Cmd.length) {
    const fluxStorageCmd = containerConfig.Cmd.find((cmd) => cmd.startsWith('F_S_CMD='));
    if (fluxStorageCmd) {
      const index = containerConfig.Cmd.indexOf(fluxStorageCmd);
      if (index > -1) {
        containerConfig.Cmd.splice(index, 1);
      }
      const url = storageLinkOf(fluxStorageCmd);
      const cmdVars = await obtainPayloadFromStorage(url, appName);
      if (Array.isArray(cmdVars) && cmdVars.length < 200) {
        cmdVars.forEach((parameter) => {
          if (typeof parameter !== 'string' || parameter.length > 5_000_000) {
            throw new Error(`Commands parameters from Flux Storage ${fluxStorageCmd} are invalid`);
          } else if (parameter !== '--privileged') {
            containerConfig.Cmd.push(parameter);
          }
        });
      } else {
        throw new Error(`Commands parameters from Flux Storage ${fluxStorageCmd} are invalid`);
      }
    }
  }

  // Platform env — one map, delivered two ways. The component's spec-derived
  // share (FLUX_APP_NAME, FLUX_REPLICA under named placement, FLUX_PORT_<name>
  // per declared port with its effective hostPort) plus the node-scoped facts
  // only the runtime knows. ${FLUX_*} references in user env values resolve
  // against the same map (validated at submission; an unresolvable token stays
  // verbatim rather than silently emptying), and every variable is appended
  // after the user's entries — docker's last-duplicate-wins makes platform
  // values authoritative.
  const { substitutePlatformEnv } = await getSpec();
  const platformEnv = deployComp.platformEnv();
  const localSocketAddr = await fluxNetworkHelper.getLocalSocketAddress();
  const nodeHostIp = localSocketAddr ? extractIp(localSocketAddr) : null;
  if (nodeHostIp) {
    platformEnv.FLUX_NODE_HOST_IP = nodeHostIp;
  } else {
    log.warn(`FLUX_NODE_HOST_IP not injected for ${identifier}: node IP not available`);
  }
  containerConfig.Env = containerConfig.Env.map((entry) => substitutePlatformEnv(entry, platformEnv));
  containerConfig.Env.push(...Object.entries(platformEnv).map(([name, value]) => `${name}=${value}`));



  const app = await docker.createContainer(containerConfig).catch((error) => {
    log.error(error);
    throw error;
  });

  return app;
}

/**
 * Updates the CPU limits of a Docker container.
 *
 * @param {string} idOrName - The ID or name of the Docker container.
 * @param {number} nanoCpus - The CPU limit in nanoCPUs (1 CPU = 1,000,000,000 nanoCPUs).
 * @returns {Promise<string>} message
 */
async function appDockerUpdateCpu(idOrName, nanoCpus) {
  try {
    const limit = cpuLimit(nanoCpus);
    // Get the Docker container by ID or name
    const dockerContainer = await getDockerContainer(idOrName);
    if (!dockerContainer) throw new Error(`Container ${idOrName} not found`);

    // Update the container's CPU resources
    await dockerContainer.update({
      NanoCpus: limit,
      abortSignal: deadline(REQUEST_TIMEOUT_MS),
    });

    return `Flux App ${idOrName} successfully updated with ${nanoCpus / 1e9} CPUs.`;
  } catch (error) {
    log.error(error);
    throw new Error(`Failed to update CPU resources for ${idOrName}: ${error.message}`);
  }
}

/**
 * Refuses to start a container whose bind mounts under the apps folder have
 * become links since it was created. Docker resolves a bind source when the
 * container starts, and the entries at the root of an app's volume are the
 * owner's to replace, so the check made at creation does not hold at start.
 * @param {object} containerInfo What the container's inspect returned.
 * @returns {Promise<void>}
 * @throws {Error} When a mount source under the apps folder is not a plain directory or file.
 */
async function requirePlainBindSources(containerInfo) {
  const sources = (containerInfo.Mounts || [])
    .filter((mount) => mount.Type === 'bind' && typeof mount.Source === 'string' && mount.Source.startsWith(appsFolder))
    .map((mount) => mount.Source);
  await requirePlainMountSources(sources);
}

/**
 * Starts app's docker.
 *
 * @param {string} idOrName
 * @returns {string} message
 */
// Acquire a component-transition lease (actuating | stopping | removing) or fail
// closed. These three types are mutually exclusive on one container, so a conflicting
// transition already in flight means this one must NOT race it — it throws a structured
// ETRANSITIONHELD the caller defers on (the reconciler retries; a teardown's best-effort
// catch skips the component and keeps it owed). Fail-closed acquisition + own-lease-only
// release is what makes the lease a real lock rather than the decoupled advisory marker
// it started as.
function acquireTransitionLease(dockerName, type, reason) {
  const token = operationRegistry.acquire(dockerName, type, 'dockerService', reason);
  if (!token) {
    const held = operationRegistry.get(dockerName);
    const error = new Error(`${dockerName}: a '${held ? held.type : 'concurrent'}' container transition is in flight; deferring '${type}'`);
    error.code = 'ETRANSITIONHELD';
    throw error;
  }
  return token;
}

/**
 * Refuses a start or restart once the node is shutting down, giving back the
 * lease it took. Read after the lease is held: the shutdown sets the flag, then
 * waits for every 'actuating' and 'stopping' lease (nodeProcess), so a start
 * either refuses here or is held when the shutdown waits, and stopped after.
 * @param {string} dockerName
 * @param {string} token the lease this start holds
 * @param {string} message
 */
function refuseDuringShutdown(dockerName, token, message) {
  if (!globalState.shutdownInProgress) return;
  operationRegistry.release(dockerName, token);
  throw new Error(message);
}

// A container that vanishes between a caller's state read and its docker call (an
// out-of-band `docker rm -f` mid-pass) is not a crash of the workload. Tagged
// ENOCONTAINER so a caller pacing a crash ladder treats it as "the world changed"
// (re-read actual state) instead of recording a failed run.
function containerGoneError(idOrName) {
  const error = new Error(`Container ${idOrName} not found`);
  error.code = 'ENOCONTAINER';
  return error;
}

// docker's own rejections from the same removal window: the container 404s (removal
// just finished) or docker refuses the transition while its removal is in progress.
function tagIfContainerGone(err) {
  const message = err.message || '';
  // A start that could not set up networking also comes back 404, worded as if the
  // CONTAINER were missing ("no such container - failed to set up container
  // networking: network <id> not found"). The container is right where we left it;
  // its network is what is gone. Reading that as "the world changed underneath us"
  // defers forever on a paced retry: it never records the failure, never advances
  // the backoff ladder and never fail-converges, so the app sits down silently.
  if (/failed to set up container networking|network .* not found/i.test(message)) {
    return err;
  }
  if (err.statusCode === 404 || /removal of container .* is already in progress|marked for removal|being removed/i.test(message)) {
    err.code = 'ENOCONTAINER';
  }
  return err;
}

// A pull that failed because the registry could not be REACHED - a network-path
// failure, timeout, rate limit, or registry 5xx, as the daemon or socket reports
// it - is a node-side condition, not a verdict on the image. Tagged 'transient'
// so provisioning consumers defer or fall back to a local image instead of
// failing the app; anything unrecognized stays untagged and reads permanent.
// Deliberately excludes abort/cancel shapes - a cancelled pull belongs to the
// cancel machinery, not the retry path.
const REGISTRY_TRANSIENT_TEXT = /connection refused|i\/o timeout|tls handshake timeout|no such host|timeout exceeded|context deadline exceeded|toomanyrequests|too many requests|temporary failure|connection reset|unexpected eof|service unavailable|received unexpected http status: 5\d\d/i;
const REGISTRY_TRANSIENT_CODES = ['ECONNREFUSED', 'ECONNABORTED', 'ENETUNREACH', 'ETIMEDOUT', 'ECONNRESET', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH'];
function tagIfRegistryUnreachable(err) {
  if (
    REGISTRY_TRANSIENT_CODES.includes(err.code)
    || err.statusCode === 429
    || (err.statusCode >= 500 && err.statusCode <= 599)
    || REGISTRY_TRANSIENT_TEXT.test(err.message || '')
  ) {
    err.registryErrorClass = 'transient';
  }
  return err;
}

async function appDockerStart(idOrName) {
  const dockerName = getDockerName(idOrName);
  // Hold 'actuating' across the start so a concurrent teardown's remove defers instead
  // of tearing the container down mid-create; released own-lease-only in finally.
  const token = acquireTransitionLease(dockerName, 'actuating', `start ${dockerName}`);
  refuseDuringShutdown(dockerName, token, `Not starting ${idOrName}: this node is shutting down`);
  try {
    // container ID or name
    const dockerContainer = await getDockerContainer(idOrName);
    if (!dockerContainer) throw containerGoneError(idOrName);

    await requirePlainBindSources(await dockerContainer.inspect({ abortSignal: deadline(PROBE_TIMEOUT_MS) }));
    try {
      await dockerContainer.start({ abortSignal: deadline(REQUEST_TIMEOUT_MS) }); // may throw
    } catch (err) {
      throw tagIfContainerGone(err);
    }

    // Apply CFS burst after start — cgroup paths only exist once the container
    // is running. Eligibility was decided at appDockerCreate time and stamped
    // onto the container as labels; we just read them here. This means burst
    // is reapplied on every start path (initial install, restart, recovery)
    // without each caller having to know about burst.
    try {
      const containerInspect = await dockerContainer.inspect({ abortSignal: deadline(PROBE_TIMEOUT_MS) });
      const dockerLabels = containerInspect.Config?.Labels || {};
      const { LABEL_KEYS, readLabel } = await getSpecBackend();
      // Through readLabel: a container created before the label scheme was
      // unified carries the old key, and reading only the current one would
      // silently stop reapplying its burst for the rest of its life.
      if (readLabel(dockerLabels, LABEL_KEYS.BURST_ELIGIBLE) === 'true') {
        const cpuCores = parseFloat(readLabel(dockerLabels, LABEL_KEYS.BURST_CORES));
        const pid = containerInspect.State?.Pid;
        if (pid && cpuCores > 0) {
          await cpuBurstHelper.applyBurst(pid, cpuCores, idOrName);
        } else {
          log.warn(`CPU burst: ${idOrName} marked eligible but pid/cores missing (pid=${pid}, cores=${cpuCores})`);
        }
      }
    } catch (burstError) {
      // Burst is best-effort — do not fail container start
      log.warn(`CPU burst: failed to configure burst for ${idOrName}: ${burstError.message}`);
    }

    return `Flux App ${idOrName} successfully started.`;
  } catch (error) {
    log.error(error);
    throw error;
  } finally {
    operationRegistry.release(dockerName, token);
  }
}

/**
 * Stops app's docker.
 *
 * @param {string} idOrName
 * @param {number} [timeout] Seconds to wait before Docker sends SIGKILL. Uses Docker default (~10s) when omitted.
 * @returns {string} message
 */
async function appDockerStop(idOrName, timeout) {
  // container ID or name
  const dockerContainer = await getDockerContainer(idOrName);
  if (!dockerContainer) throw new Error(`Container ${idOrName} not found`);

  // Check if container is running before attempting to stop
  const containerInfo = await dockerContainer.inspect({ abortSignal: deadline(PROBE_TIMEOUT_MS) });
  if (!containerInfo.State.Running) {
    return `Flux App ${idOrName} is already stopped.`;
  }

  const dockerName = getDockerName(idOrName);
  // The component-scoped 'stopping' lease is held for the duration of the stop
  // (legitimately hours under a graceful shutdown) so the die handler swallows the
  // deliberate stop and the reconciler defers. Keyed on the docker name, released
  // own-lease-only when the operation settles - never by the die event: a lost event
  // (stream outage) would otherwise leak it and permanently wedge the reconciler's
  // actuation for this component. Fail-closed: if a create/start ('actuating') is in
  // flight, the stop defers rather than racing it.
  const token = acquireTransitionLease(dockerName, 'stopping', `stop ${dockerName}`);

  try {
    // The bound is this stop's own SIGKILL deadline plus slack: the daemon
    // answers nothing until the container exits, so anything shorter aborts a
    // healthy stop.
    const opts = timeout !== undefined ? { t: timeout } : {};
    opts.abortSignal = deadline(stopBudgetMs(timeout));
    await dockerContainer.stop(opts);
  } finally {
    operationRegistry.release(dockerName, token);
  }
  return `Flux App ${idOrName} successfully stopped.`;
}

/**
 * Restarts app's docker.
 * If the container is stopped, it will be started instead of restarted.
 *
 * @param {string} idOrName
 * @returns {string} message
 */
async function appDockerRestart(idOrName) {
  // container ID or name
  const dockerContainer = await getDockerContainer(idOrName);
  if (!dockerContainer) throw containerGoneError(idOrName);

  const dockerName = getDockerName(idOrName);
  // Check if container is running
  const containerInfo = await dockerContainer.inspect({ abortSignal: deadline(PROBE_TIMEOUT_MS) });
  await requirePlainBindSources(containerInfo);
  if (!containerInfo.State.Running) {
    // Stopped -> this is really a start, so hold 'actuating' (a die here is a real
    // crash) rather than 'stopping'; a concurrent teardown's remove defers on it.
    const startToken = acquireTransitionLease(dockerName, 'actuating', `restart(start) ${dockerName}`);
    refuseDuringShutdown(dockerName, startToken, `Not restarting ${idOrName}: this node is shutting down`);
    try {
      await dockerContainer.start({ abortSignal: deadline(REQUEST_TIMEOUT_MS) });
    } catch (err) {
      throw tagIfContainerGone(err);
    } finally {
      operationRegistry.release(dockerName, startToken);
    }
    return `Flux App ${idOrName} was stopped, successfully started.`;
  }

  const token = acquireTransitionLease(dockerName, 'stopping', `restart ${dockerName}`);
  refuseDuringShutdown(dockerName, token, `Not restarting ${idOrName}: this node is shutting down`);
  try {
    // a restart is a stop at docker's own deadline, then a start
    await dockerContainer.restart({ abortSignal: deadline(stopBudgetMs() + REQUEST_TIMEOUT_MS) });
  } catch (err) {
    throw tagIfContainerGone(err);
  } finally {
    operationRegistry.release(dockerName, token);
  }
  return `Flux App ${idOrName} successfully restarted.`;
}

/**
 * Kills app's docker.
 *
 * @param {string} idOrName
 * @returns {string} message
 */
async function appDockerKill(idOrName) {
  // container ID or name
  const dockerContainer = await getDockerContainer(idOrName);
  if (!dockerContainer) throw new Error(`Container ${idOrName} not found`);

  const dockerName = getDockerName(idOrName);
  // same lease lifetime as appDockerStop: operation-scoped, never event-scoped, and
  // fail-closed against an in-flight 'actuating' start; released own-lease-only.
  const token = acquireTransitionLease(dockerName, 'stopping', `kill ${dockerName}`);

  try {
    await dockerContainer.kill({ abortSignal: deadline(REQUEST_TIMEOUT_MS) });
  } finally {
    operationRegistry.release(dockerName, token);
  }
  return `Flux App ${idOrName} successfully killed.`;
}

/**
 * Removes app's docker.
 *
 * @param {string} idOrName
 * @returns {string} message
 */
async function appDockerRemove(idOrName) {
  // container ID or name
  const dockerContainer = await getDockerContainer(idOrName);
  if (!dockerContainer) throw new Error(`Container ${idOrName} not found`);
  // Lease-free: the only caller is the teardown, which already holds this component's
  // 'removing' lease across the whole stop->remove->cleanup. Touching the registry here
  // would either conflict with that hold (acquire) or drop it (release).
  await dockerContainer.remove({ abortSignal: deadline(REQUEST_TIMEOUT_MS) });
  return `Flux App ${idOrName} successfully removed.`;
}

/**
 * Force removes app's docker container (even if running).
 *
 * @param {string} idOrName
 * @param {boolean} removeVolumes - Also remove anonymous volumes
 * @param {object} [options]
 * @param {'name'|'id'} [options.identifierType='name'] - how idOrName is resolved
 * @returns {string} message
 */
async function appDockerForceRemove(idOrName, removeVolumes = true, options = {}) {
  const dockerContainer = await getDockerContainer(idOrName, { identifierType: options.identifierType });
  if (!dockerContainer) throw new Error(`Container ${idOrName} not found`);
  // Lease-free: see appDockerRemove — the teardown owns the 'removing' lease.
  await dockerContainer.remove({ force: true, v: removeVolumes, abortSignal: deadline(REQUEST_TIMEOUT_MS) });
  return `Flux App ${idOrName} successfully force removed.`;
}

/**
 * Whether an image is in this node's local store.
 *
 * Creating a container does NOT pull. Docker answers 404 for an image it does
 * not hold, so anything running a pinned image has to ask this first and fetch
 * it itself.
 *
 * @param {string} reference - repo:tag or repo@digest
 * @returns {Promise<boolean>}
 */
async function imageExists(reference) {
  try {
    await inspectImage(reference);
    return true;
  } catch (error) {
    if (error.statusCode === 404) return false;
    throw error;
  }
}

/**
 * The id an image reference currently resolves to, or null if there is none.
 *
 * A tag says nothing about WHICH image it names - it is moved by whoever loads
 * or pulls one next - so anything deciding what to do with a reference someone
 * else chose has to ask what it points at now.
 *
 * @param {string} reference - repo:tag, an id, or repo@digest
 * @returns {Promise<string|null>}
 */
async function getImageId(reference) {
  try {
    const info = await inspectImage(reference);
    return info.Id;
  } catch (error) {
    if (error.statusCode === 404) return null;
    throw error;
  }
}

/**
 * Pull an image, resolving when the pull has finished.
 *
 * dockerPullStream reports progress through a callback, so a caller that wants
 * to await it has to wrap it - and wrapping it at the call site, as two of them
 * did, captures this function when the CALLING module loads. That pins whichever
 * version was in place at that moment, which is a detail of this module that has
 * no business reaching callers, and it makes the wrapped copy unreachable to
 * anything that replaces this one afterwards.
 *
 * @param {object} pullConfig - repoTag and optional auth
 * @param {object} [res] - response to stream progress to, if any
 * @returns {Promise<*>}
 */
function pullImage(pullConfig, res = null) {
  return new Promise((resolve, reject) => {
    dockerPullStream(pullConfig, res, (error, result) => {
      if (error) reject(error);
      else resolve(result);
    });
  });
}

/**
 * Stream an image out of the local store as a tar archive.
 *
 * The archive carries the image's config and layers, which is what makes an id
 * checkable at the other end: the id IS the digest of that config, so a receiver
 * can tell what it was sent from the bytes rather than from the sender.
 *
 * @param {string} reference - repo:tag, repo@digest or an image id
 * @returns {Promise<NodeJS.ReadableStream>}
 */
async function exportImage(reference) {
  return docker.getImage(reference).get();
}

/**
 * Load images from a tar archive, answering what arrived.
 *
 * The ids are what identifies the image. An archive names itself - its tags are
 * whatever the sender wrote - so a caller taking one from anywhere it does not
 * control decides from the ids, and removes whatever it did not want.
 *
 * Tags are reported as well, and separately. They cannot say WHICH image
 * something is, but an archive can carry them, and something loaded onto this
 * node under a name of the sender's choosing is exactly what a caller has to be
 * able to remove again. Reporting only the ids left those on the disk with
 * nothing that could name them.
 *
 * The daemon narrates the load as a JSON stream and dockerode's reader frames
 * it, the same way pullImage does. Concatenating chunks and matching a regex
 * over them - which this did - loses any line that falls across two network
 * writes, so an archive that did contain the wanted image reported that it did
 * not.
 *
 * @param {NodeJS.ReadableStream} stream - a docker image archive
 * @returns {Promise<{ids: Array<string>, tags: Array<string>}>} what the daemon
 *   reports loading
 */
async function loadImage(stream) {
  const progress = await docker.loadImage(stream);

  const events = await new Promise((resolve, reject) => {
    docker.modem.followProgress(progress, (error, output) => (
      error ? reject(error) : resolve(output || [])
    ));
  });

  const ids = new Set();
  const tags = new Set();

  for (const event of events) {
    const narration = (event && event.stream) || '';

    const id = narration.match(/Loaded image ID: (sha256:[0-9a-f]{64})/);
    if (id) {
      ids.add(id[1]);
    } else {
      const tag = narration.match(/Loaded image: (\S+)/);
      if (tag) tags.add(tag[1]);
    }
  }

  return { ids: [...ids], tags: [...tags] };
}

/**
 * What a manifest can legitimately weigh.
 *
 * The archive holds ONE image - a peer packs a single id - and docker refuses
 * to build deeper than 125 layers, each listed as a path of about 80 bytes.
 * That is ~10KB of Layers, plus a config path and any tags; a real one measures
 * 1.2KB. 64KB is several times the format's own ceiling.
 *
 * It needs a ceiling at all because this entry is read into memory while the
 * archive around it is a file, bounded at PEER_IMAGE_MAX_BYTES. Nothing stops a
 * peer making the manifest the whole of that, and the reason the archive goes
 * to disk in the first place is not holding it in heap.
 */
const MANIFEST_MAX_BYTES = 64 * 1024;

/** What a gzip stream starts with, and the only two bytes needed to know. */
const GZIP_MAGIC = Buffer.from([0x1f, 0x8b]);

/**
 * Refuse an archive that arrives compressed.
 *
 * The ceiling a peer's archive is taken under counts the bytes on the wire, and
 * the reader below is node-tar, which inflates gzip transparently - so a
 * compressed archive is bounded at what it weighs rather than at what it
 * becomes. Measured at level 9 on zeros, that is 1029:1: the 32MB a peer may
 * send expands to about 34GB, which is a minute of inflate on a laptop and
 * longer on a node, on a threadpool thread the filesystem also wants.
 *
 * Refused by FORMAT rather than bounded by size, because this node never sends
 * one: the serve path exports with `docker save`, which writes a plain tar. An
 * archive that arrives compressed is doing something we do not do, so there is
 * nothing to weigh and no limit to choose - and the next peer is asked instead.
 *
 * @param {string} archivePath
 */
async function refuseCompressedArchive(archivePath) {
  const handle = await fs.open(archivePath, 'r');
  try {
    const head = Buffer.alloc(GZIP_MAGIC.length);
    const { bytesRead } = await handle.read(head, 0, head.length, 0);
    if (bytesRead === head.length && head.equals(GZIP_MAGIC)) {
      throw new Error('the archive is compressed, which this node does not accept from a peer');
    }
  } finally {
    await handle.close();
  }
}

/**
 * The names a docker image archive declares for what it carries.
 *
 * `docker load` applies these: an archive naming `some/app:v1` MOVES that name
 * onto whatever the archive holds, taking it off whatever the node had under it.
 * From a source this node does not control that is not a detail - it is the
 * sender choosing what this node's own images are called - so a caller has to be
 * able to look before loading rather than repair afterwards. Repairing is too
 * late: removing the stolen name does not give it back to the image that had it,
 * and that image is then nameless, which is to say dangling, which is to say the
 * next prune deletes it.
 *
 * Read from the archive rather than from the sender's word about it. Only
 * manifest.json is parsed; the layers are not touched, so this costs a scan of
 * the tar's headers.
 *
 * @param {string} archivePath - a docker image archive on disk
 * @returns {Promise<Array<string>>} every name the archive declares
 */
async function archiveNames(archivePath) {
  await refuseCompressedArchive(archivePath);

  let manifest = '';
  let taken = 0;
  let found = false;
  let oversize = false;

  await tar.t({
    file: archivePath,
    onReadEntry(entry) {
      if (entry.path !== 'manifest.json') {
        entry.resume();
        return;
      }
      found = true;
      entry.on('data', (chunk) => {
        taken += chunk.length;
        // Past the ceiling the bytes are drained and dropped rather than kept:
        // the entry still has to be walked to finish the scan, but nothing more
        // of it is held.
        if (taken > MANIFEST_MAX_BYTES) {
          oversize = true;
          return;
        }
        manifest += chunk.toString();
      });
      entry.resume();
    },
  });

  // An archive with no manifest is not a docker image archive. Saying so here
  // is better than letting the daemon report it as an empty load, which reads
  // as "the peer did not have it" and sends the caller to another peer.
  if (!found) throw new Error('the archive carries no manifest');

  if (oversize) {
    throw new Error(`the archive's manifest is over ${MANIFEST_MAX_BYTES} bytes, so it is not describing one image`);
  }

  const entries = JSON.parse(manifest);
  return entries.flatMap((entry) => (entry && entry.RepoTags) || []);
}

/**
 * Give a loaded image the name it is pinned under.
 *
 * An archive addressed by id carries no names - the daemon writes RepoTags only
 * for a reference that has one - so an image taken from a peer arrives nameless.
 * A nameless image is a DANGLING image, and the prune that runs before every app
 * install takes dangling images. Naming it is what leaves the peer path in the
 * same state a registry pull leaves, so the image survives to be used.
 *
 * Named after the id has been checked, never before: the name is this node's
 * word for what it verified, not the sender's word for what it sent.
 *
 * @param {string} id - the image id, already verified
 * @param {string} reference - the repo:tag to name it with
 * @returns {Promise<void>}
 */
async function tagImage(id, reference) {
  // The tag is what follows the last colon, and only when no slash follows it:
  // a registry host names its port with a colon too, so cutting at the first
  // one turns `fluxregistry:5000/x` into the repository `fluxregistry`.
  const cut = reference.lastIndexOf(':');
  const tagged = cut > 0 && !reference.slice(cut).includes('/');

  await docker.getImage(id).tag({
    repo: tagged ? reference.slice(0, cut) : reference,
    tag: tagged ? reference.slice(cut + 1) : 'latest',
    abortSignal: deadline(REQUEST_TIMEOUT_MS),
  });
}

/**
 * Removes app's docker image.
 *
 * @param {string} idOrName
 * @returns {string} message
 */
async function appDockerImageRemove(idOrName) {
  // container ID or name
  const dockerImage = docker.getImage(idOrName);
  await dockerImage.remove({ abortSignal: deadline(REQUEST_TIMEOUT_MS) });
  return `Flux App ${idOrName} image successfully removed.`;
}

/**
 * Inspects a docker image by id or repotag. Resolves the inspect object when the image
 * is present; rejects (statusCode 404) when it is absent. Authoritative present/absent
 * check for a single image - more reliable than scanning dockerListImages().
 *
 * @param {string} idOrName
 * @returns {Promise<object>} the docker image inspect result
 */
async function dockerImageInspect(idOrName) {
  const dockerImage = docker.getImage(idOrName);
  const info = await dockerImage.inspect();
  return info;
}

/**
 * Reads a container's network attachment against its own configured NetworkMode.
 *
 * A Flux app component container is created with NetworkMode =
 * fluxDockerNetwork_<app> and a matching endpoint in NetworkSettings.Networks
 * (see appDockerCreate). A start that fails "programming external connectivity"
 * - e.g. a host-port bind conflict during a restart after an unclean reboot -
 * can leave libnetwork holding a stale endpoint for that container: the next
 * `docker start` then brings the task up attached to NO network at all.
 * NetworkMode still names the network, but NetworkSettings.Networks no longer
 * carries it (or carries it without an IP). Such a container runs with no IP, no
 * embedded DNS (it cannot resolve sibling components by name) and no published
 * ports, and a plain start never repairs it - only a recreate, which allocates a
 * fresh endpoint, clears the stale state. This pure classifier over a Docker
 * inspect object surfaces that condition so callers (the reconciler, which
 * already holds the inspect) can detect and heal it.
 *
 * @param {object} info - a Docker container inspect object
 * @returns {{managed: boolean, running: boolean, networkMode: (string|null), attached: boolean}}
 *   managed  - NetworkMode is a fluxDockerNetwork_* (we own its networking)
 *   running  - the container task is running
 *   attached - the NetworkMode network is present in Networks with an IP
 */
function classifyContainerNetworkAttachment(info) {
  const networkMode = info && info.HostConfig ? info.HostConfig.NetworkMode || null : null;
  const running = !!(info && info.State && info.State.Running);
  const managed = typeof networkMode === 'string' && networkMode.startsWith('fluxDockerNetwork_');
  let attached = false;
  if (managed) {
    const networks = (info && info.NetworkSettings && info.NetworkSettings.Networks) || {};
    const endpoint = networks[networkMode];
    attached = !!(endpoint && endpoint.IPAddress);
  }
  return {
    managed, running, networkMode, attached,
  };
}

/**
 * Whether a container is running but not attached to its own managed network -
 * the unrecoverable-by-restart state described in classifyContainerNetworkAttachment.
 * A non-managed (host/none/bridge) container is never considered detached.
 *
 * @param {{managed: boolean, running: boolean, attached: boolean}} attachment
 * @returns {boolean}
 */
function isContainerDetachedFromNetwork(attachment) {
  if (!attachment) return false;
  return !!(attachment.managed && attachment.running && !attachment.attached);
}

/**
 * Reads whether a docker network is present, by name. Used to distinguish a
 * stale endpoint (network present, container not attached - recreatable) from a
 * pruned network (network gone - a recreate would fail on a missing NetworkMode).
 *
 * A failed inspect is ambiguous - the network may be genuinely gone, or the one
 * call may have failed while docker is fine - and the caller acts destructively
 * on the answer, so absence is never inferred from an error. On an inspect
 * failure we probe the daemon with a list call and use its ANSWER, not just its
 * success (the same pattern the reconciler's observedContainerState uses):
 *   - list throws          -> 'unknown'  (docker is unhappy: the caller defers)
 *   - the network IS listed -> 'exists'  (the inspect failure was transient)
 *   - NOT listed            -> 'absent'  (docker itself confirms absence)
 *
 * @param {string} networkName
 * @returns {Promise<'exists'|'absent'|'unknown'>}
 */
async function dockerNetworkState(networkName) {
  if (!networkName) return 'absent';
  try {
    await inspectNetwork(networkName);
    return 'exists';
  } catch (err) {
    let networks;
    try {
      networks = await dockerListNetworks();
    } catch (probeErr) {
      return 'unknown';
    }
    return networks.some((n) => n.Name === networkName) ? 'exists' : 'absent';
  }
}

/**
 * The live docker id of a network, or null if it is not there.
 *
 * Docker binds a container to the network's ID, not its name: a network removed
 * and recreated under the same name is a DIFFERENT network to every container
 * that was on the old one, and their recorded id keeps pointing at the dead one
 * forever. Comparing this against what a container recorded is the only way to
 * see that, since the name still matches on both sides and the container still
 * lists the network as one of its own.
 *
 * Null on any failure: a caller comparing ids must treat "cannot tell" as "no
 * evidence of a mismatch" and leave the container alone, never destroy it.
 *
 * @param {string} networkName
 * @returns {Promise<string|null>} docker network id, or null
 */
async function dockerNetworkId(networkName) {
  if (!networkName) return null;
  try {
    const info = await inspectNetwork(networkName);
    return info?.Id ?? null;
  } catch (err) {
    return null;
  }
}

/**
 * Measured on-disk size of a pulled image, in bytes (docker inspect .Size). Used
 * to size the per-app writable-layer (StorageOpt) cap. Returns 0 if unavailable so
 * callers fall back to the full rootFsGb budget rather than fail.
 * @param {string} idOrName image id or repo:tag
 * @returns {Promise<number>} on-disk image size in bytes
 */
async function appDockerImageSize(idOrName) {
  try {
    const info = await docker.getImage(idOrName).inspect();
    return info.Size || 0;
  } catch (error) {
    log.warn(`appDockerImageSize - could not inspect ${idOrName}: ${error.message}`);
    return 0;
  }
}

/**
 * The digest the daemon holds an image under, `sha256:…`, or null when the
 * daemon does not hold the image or holds it without one (an image built or
 * loaded locally).
 * @param {string} idOrName
 * @returns {Promise<string|null>}
 */
async function appDockerImageDigest(idOrName) {
  try {
    const info = await docker.getImage(idOrName).inspect();
    const repoDigest = (info.RepoDigests || []).find((entry) => entry.includes('@'));
    return repoDigest ? repoDigest.slice(repoDigest.indexOf('@') + 1) : null;
  } catch (error) {
    log.warn(`appDockerImageDigest - could not inspect ${idOrName}: ${error.message}`);
    return null;
  }
}

/**
 * Sends an explicit unix signal to an app's container (e.g. SIGHUP to reload
 * config after a content slot update). Distinct from appDockerKill, which is a
 * SIGKILL termination: this is a benign in-container reload, so it takes no
 * operation-registry lease — it doesn't change the container's run-state.
 *
 * @param {string} idOrName
 * @param {string} signal - e.g. 'SIGHUP', 'SIGUSR1', 'SIGUSR2'
 * @returns {string} message
 */
async function appDockerSignal(idOrName, signal) {
  const dockerContainer = await getDockerContainer(idOrName);
  if (!dockerContainer) throw new Error(`Container ${idOrName} not found`);

  await dockerContainer.kill({ signal });
  return `Flux App ${idOrName} successfully signalled ${signal}.`;
}

/**
 * Returns app's docker's active processes.
 *
 * @param {string} idOrName
 * @returns {string} message
 */
async function appDockerTop(idOrName) {
  // container ID or name
  const dockerContainer = await getDockerContainer(idOrName);
  if (!dockerContainer) return null;

  const processes = await dockerContainer.top({ abortSignal: deadline(PROBE_TIMEOUT_MS) });
  return processes;
}

/**
 * Creates flux docker network if doesn't exist
 * OBSOLETE
 * @returns {object} response
 */
async function createFluxDockerNetwork() {
  // check if fluxDockerNetwork exists
  const fluxNetworkOptions = {
    Name: 'fluxDockerNetwork',
    IPAM: {
      Config: [{
        Subnet: '172.23.0.0/24',
        Gateway: '172.23.0.1',
      }],
    },
  };
  let fluxNetworkExists = true;
  const network = docker.getNetwork(fluxNetworkOptions.Name);
  await dockerNetworkInspect(network).catch(() => {
    fluxNetworkExists = false;
  });
  let response;
  // create or check docker network
  if (!fluxNetworkExists) {
    response = await dockerCreateNetwork(fluxNetworkOptions);
  } else {
    response = 'Flux Network already exists.';
  }
  return response;
}

/**
 * The interface of a docker bridge network: its com.docker.network.bridge.name
 * option when set, as on the default network (docker0), else br- and the first
 * 12 characters of its id.
 * @param {{Id: string, Options?: Object<string, string>}} network
 * @returns {string}
 */
function bridgeInterfaceName(network) {
  return (network.Options && network.Options['com.docker.network.bridge.name']) || `br-${network.Id.slice(0, 12)}`;
}

/**
 * Whether a network is one FluxOS creates: the system network or an app's.
 * @param {string} name
 * @returns {boolean}
 */
function isFluxNetworkName(name) {
  return name === 'fluxDockerNetwork' || name.startsWith('fluxDockerNetwork_');
}

/**
 * Whether a network summary is one FluxOS creates: by its name, or by the
 * runonflux.role label a network FluxOS creates for its own purposes carries.
 * @param {{Name: string, Labels?: Object<string, string>}} network
 * @returns {boolean}
 */
function isFluxNetwork(network) {
  return isFluxNetworkName(network.Name) || Boolean(network.Labels && network.Labels['runonflux.role']);
}

/**
 * The bridges the container firewall names, read from Docker's network list.
 * Docker lists networks in no fixed order, so each list is sorted: the chain
 * built from them is the same for the same networks, and one that already
 * matches is left alone.
 * @returns {Promise<{fluxBridges: string[], dockerBridges: string[]}>} fluxBridges:
 *   the bridge of each network FluxOS creates. dockerBridges: the bridge of every
 *   docker bridge network, docker0 included.
 */
async function containerFirewallBridges() {
  const networks = (await dockerListNetworks()).filter((network) => network.Driver === 'bridge');
  return {
    fluxBridges: networks.filter(isFluxNetwork).map(bridgeInterfaceName).sort(),
    dockerBridges: networks.map(bridgeInterfaceName).sort(),
  };
}

let containerFirewallRuns = Promise.resolve();

/**
 * Applies the container firewall for the networks Docker holds now. Runs one at
 * a time, each reading the network list afresh, so a run that begins after a
 * network is created or removed accounts for it. When Docker does not answer,
 * the chain is left as it is.
 * @returns {Promise<boolean>} True when the chain is in place. Never rejects.
 */
function applyContainerFirewall() {
  const run = async () => {
    let bridges;
    try {
      bridges = await containerFirewallBridges();
    } catch (error) {
      log.error(`IPTABLES: docker networks unreadable, DOCKER-USER left as it is: ${error.message}`);
      return false;
    }
    return fluxNetworkHelper.applyContainerEgressRules(bridges);
  };
  const result = containerFirewallRuns.then(run, run);
  containerFirewallRuns = result.catch(() => {});
  return result;
}

/**
 *
 * @returns {Promise<Docker.NetworkInspectInfo[]>}
 */
async function getFluxDockerNetworks() {
  const fluxNetworks = await docker.listNetworks({
    filters: JSON.stringify({
      name: ['fluxDockerNetwork'],
    }),
    abortSignal: deadline(PROBE_TIMEOUT_MS),
  });

  return fluxNetworks;
}

/**
 * Every docker network carrying a label, whatever it is named.
 *
 * The name filter above is a SUBSTRING match on a naming convention; this asks
 * who owns a network instead, which is the question a sweep or an allocator
 * actually has. Networks outside the app namespace are reachable no other way.
 *
 * @param {string} label - label key; presence is the test, not its value
 * @returns {Promise<Docker.NetworkInspectInfo[]>}
 */
async function dockerListNetworksByLabel(label) {
  return docker.listNetworks({
    filters: JSON.stringify({ label: [label] }),
  });
}

/**
 *
 * @returns {Promise<string[]>}
 */
async function getFluxDockerNetworkSubnets() {
  const fluxNetworks = await getFluxDockerNetworks();
  // a network without an address range (empty IPAM config) has nothing to report; it must not
  // make the whole answer throw, which callers read as "docker did not say"
  const subnets = fluxNetworks
    .map((network) => network.IPAM && network.IPAM.Config && network.IPAM.Config[0] && network.IPAM.Config[0].Subnet)
    .filter(Boolean);
  return subnets;
}

/**
 * Returns the lowest free third octet for a new flux app network
 * (172.23.<octet>.0/24). It scans EVERY docker network's subnet (not just flux
 * ones) because docker enforces subnet uniqueness across all networks - a non-flux
 * network sitting on a 172.23.x block must be treated as used or the create would
 * fail. The optional excludeOctets lets a caller skip octets it has already lost a
 * create race on this attempt, so a bounded collision retry keeps advancing to a
 * genuinely free octet rather than re-picking the same one. Deterministic and
 * reports exhaustion definitively (null) rather than guessing.
 * @param {Set<number>} [excludeOctets] octets to treat as used (already tried/lost)
 * @returns {Promise<number|null>} lowest free octet in 1..255, or null if none free
 */
async function getFreeFluxAppNetworkOctet(excludeOctets = new Set()) {
  const networks = await dockerListNetworks();
  const used = new Set(excludeOctets);
  networks.forEach((network) => {
    const configs = (network.IPAM && network.IPAM.Config) || [];
    configs.forEach((cfg) => {
      // Any prefix length, not just /24: an octet carved into smaller subnets
      // (the playground allocates /27s inside one) is still fully spoken for,
      // and a /24 create over the top of it would fail. Matching only /24 here
      // would leave that octet looking free.
      const match = /^172\.23\.(\d{1,3})\.\d{1,3}\/\d{1,2}$/.exec((cfg && cfg.Subnet) || '');
      if (match) used.add(Number(match[1]));
    });
  });
  for (let octet = 1; octet <= 255; octet += 1) {
    if (!used.has(octet)) return octet;
  }
  return null;
}


/**
 * Creates flux application docker network if doesn't exist
 *
 * The subnet is sized by the caller rather than fixed at /24. An app gets the
 * whole octet, which is the default; the playground carves one reserved octet
 * into /27s so that a feature running one session at a time does not take
 * sixteen octets out of a pool of 255 that also has to serve maxAppsPerNode
 * apps. Both go through here, so subnet arithmetic lives in one place.
 *
 * @param {string} appname - names the network and stamps its ownership label
 * @param {number} number - third octet, from getFreeFluxAppNetworkOctet
 * @param {object} [options]
 * @param {number} [options.prefix] - prefix length; default 24 (the whole octet)
 * @param {number} [options.base] - fourth-octet offset for a sub-/24 subnet, so
 *   /27s sit at .0, .32, .64 and so on. Ignored at /24.
 * @param {string} [options.bridgeName] - explicit kernel interface name for the
 *   bridge. Left unset, docker derives br-<network id>, which is unpredictable
 *   until the network exists. The playground names its bridges so its firewall
 *   and traffic-shaping rules can be written once against a name pattern rather
 *   than rebuilt per session against whatever id docker happened to mint.
 * @param {string} [options.networkName] - the docker network name, when the
 *   caller's network is not an app's. Defaults to fluxDockerNetwork_<appname>.
 * @param {object} [options.labels] - ownership labels, replacing the app-network
 *   stamp. A network carrying a different stamp is invisible to the app debris
 *   sweep, which is the point: a playground session's network is not an app's
 *   and must not be reaped by the machinery that reclaims one.
 * @returns {object} response
 */
async function createFluxAppDockerNetwork(appname, number, options = {}) {
  const prefix = options.prefix ?? 24;
  const base = options.base ?? 0;
  const { bridgeName } = options;
  const { LABEL_KEYS } = await getSpecBackend();
  // check if fluxDockerNetwork of an appexists
  const fluxNetworkOptions = {
    Name: options.networkName ?? `fluxDockerNetwork_${appname}`,
    // Ownership stamp, same scheme as container identity labels: management
    // decisions (e.g. the reconciler disconnecting a stale membership) key on
    // this label, never on name matching.
    Labels: options.labels ?? { [LABEL_KEYS.APP_NETWORK]: appname },
    ...(bridgeName && { Options: { 'com.docker.network.bridge.name': bridgeName } }),
    IPAM: {
      Config: [{
        Subnet: `172.23.${number}.${base}/${prefix}`,
        // .0 is the network address, so the gateway is the first host in
        // whichever block this is - .1 for a /24, .33 for the /27 at .32.
        Gateway: `172.23.${number}.${base + 1}`,
      }],
    },
  };
  let fluxNetworkExists = true;
  const network = docker.getNetwork(fluxNetworkOptions.Name);
  await dockerNetworkInspect(network).catch(() => {
    fluxNetworkExists = false;
  });
  let response;
  // create or check docker network
  if (!fluxNetworkExists) {
    response = await dockerCreateNetwork(fluxNetworkOptions);
  } else {
    response = `Flux App Network of ${appname} already exists.`;
  }
  return response;
}

/**
 * Removes flux application docker network if exists
 *
 * @returns {object} response
 */
async function removeFluxAppDockerNetwork(appname) {
  // check if fluxDockerNetwork of an app exists
  const fluxAppNetworkName = `fluxDockerNetwork_${appname}`;
  let fluxNetworkExists = true;
  const network = docker.getNetwork(fluxAppNetworkName);
  await dockerNetworkInspect(network).catch(() => {
    fluxNetworkExists = false;
  });
  let response;
  // remove docker network
  if (fluxNetworkExists) {
    response = await dockerRemoveNetwork(network);
  } else {
    response = `Flux App Network of ${appname} already does not exist.`;
  }
  return response;
}

/**
 * Force removes flux application docker network by disconnecting all endpoints first
 *
 * @param {string} appname - Application name
 * @param {object} [options]
 * @param {string} [options.networkName] - the docker network name, when the
 *   caller's network is not an app's. Defaults to fluxDockerNetwork_<appname>.
 * @returns {object} response
 */
async function forceRemoveFluxAppDockerNetwork(appname, options = {}) {
  const fluxAppNetworkName = options.networkName ?? `fluxDockerNetwork_${appname}`;
  const network = docker.getNetwork(fluxAppNetworkName);

  // Check if network exists
  let networkInfo;
  try {
    networkInfo = await dockerNetworkInspect(network);
  } catch (error) {
    return `Network ${fluxAppNetworkName} already does not exist.`;
  }

  // Disconnect all containers from the network
  if (networkInfo.Containers) {
    const containerIds = Object.keys(networkInfo.Containers);
    if (containerIds.length > 0) {
      log.info(`Force disconnecting ${containerIds.length} container(s) from network ${fluxAppNetworkName}`);

      // Disconnect each container
      // eslint-disable-next-line no-restricted-syntax
      for (const containerId of containerIds) {
        try {
          // eslint-disable-next-line no-await-in-loop
          await network.disconnect({ Container: containerId, Force: true, abortSignal: deadline(REQUEST_TIMEOUT_MS) });
          log.info(`Disconnected container ${containerId} from network ${fluxAppNetworkName}`);
        } catch (error) {
          log.warn(`Failed to disconnect container ${containerId}: ${error.message}`);
        }
      }
    }
  }

  // Now try to remove the network
  try {
    const response = await dockerRemoveNetwork(network);
    log.info(`Successfully removed network ${fluxAppNetworkName}`);
    return response;
  } catch (error) {
    log.error(`Failed to remove network ${fluxAppNetworkName} after disconnecting endpoints: ${error.message}`);
    throw error;
  }
}

/**
 * Connects a container to an existing docker network. Idempotent — if the
 * container is already attached to the network this resolves without error.
 *
 * Strategy: inspect the container's NetworkSettings.Networks and return early
 * if the network is already present. Falls back to a narrow string-match catch
 * only for the connect race window (another caller wired the container between
 * our inspect and connect). The previous blanket 403 catch is gone — 403 is
 * overloaded by docker for unrelated failure modes (e.g. forbidden swarm-scoped
 * operations) and was silently masking them.
 *
 * @param {string} componentIdentifier - bare component identifier
 * @param {string} networkName - target docker network name
 * @returns {Promise<void>}
 */
/**
 * The names a container should answer to on one network, from its identity labels.
 *
 * Its OWN app network gets the short forms as well; anyone else's gets the
 * app-qualified ones only, so an attached stranger cannot shadow the host app's bare
 * component names. A container without the labels (created before they shipped) gets
 * none, which is what it has today.
 *
 * @param {object} labels container labels as inspected
 * @param {string} networkName
 * @returns {Promise<string[]>}
 */
async function networkAliasesFromLabels(labels, networkName) {
  const {
    LABEL_KEYS, DeploymentSpec, networkAliasesFor, qualifiedNetworkAliasesFor, appNetworkNameFor,
  } = await getSpecBackend();
  const component = labels[LABEL_KEYS.COMPONENT];
  const appName = labels[LABEL_KEYS.APP];
  if (!component || !appName) return [];
  const replica = labels[LABEL_KEYS.REPLICA] || null;
  const parts = { component, appName, replica };
  // The own-network test compares against the network's IDENTITY spelling, which
  // the identity label states. A container stamped before that label shipped
  // carries it only inside the identifier, read by the library's inverse until
  // the backfill restamps it. Spelling this from the app label alone sends a
  // container its QUALIFIED aliases on its own network, where it must answer to
  // the short ones.
  const identifier = labels[LABEL_KEYS.IDENTIFIER];
  const identity = labels[LABEL_KEYS.IDENTITY]
    ?? (identifier ? DeploymentSpec.identityFromIdentifier(identifier) : null);
  return networkName === appNetworkNameFor({ identity, appName })
    ? networkAliasesFor(parts)
    : qualifiedNetworkAliasesFor(parts);
}

async function appDockerNetworkConnect(componentIdentifier, networkName, aliases = null) {
  // Docker callers normalise through getAppIdentifier: accept the bare
  // component identifier (web_myapp) as well as the docker name (fluxweb_myapp).
  const appId = getAppIdentifier(componentIdentifier);
  // One inspect answers both questions: is it already attached, and what should it be
  // called there. The labels are the identity of record, so the names are derived from
  // the container itself rather than threaded through every convergence sweep.
  let labels = {};
  try {
    const containerInfo = await docker.getContainer(appId).inspect({ abortSignal: deadline(PROBE_TIMEOUT_MS) });
    labels = containerInfo?.Config?.Labels || {};
    const attached = containerInfo && containerInfo.NetworkSettings && containerInfo.NetworkSettings.Networks;
    if (attached && Object.prototype.hasOwnProperty.call(attached, networkName)) {
      return;
    }
  } catch (error) {
    // Inspect failed (container not found, transient docker error). Let the
    // connect attempt below surface the real error message.
  }

  const network = docker.getNetwork(networkName);
  // Aliases are per-endpoint and are NOT remembered across a disconnect, so every
  // reattach has to state them again or the container silently loses the names other
  // apps address it by. Derived from the container's own identity labels rather than
  // threaded through each caller: reconnect runs from convergence sweeps that hold a
  // container name and nothing else.
  // Never fail an attach over addressing: a container connected without its aliases is
  // still reachable by its docker name, which is how it behaved before.
  const resolved = aliases ?? await networkAliasesFromLabels(labels, networkName)
    .catch((error) => {
      log.warn(`appDockerNetworkConnect: aliases for ${appId} on ${networkName}: ${error.message}`);
      return [];
    });
  try {
    await network.connect({
      Container: appId,
      ...(resolved.length > 0 && { EndpointConfig: { Aliases: resolved } }),
      abortSignal: deadline(REQUEST_TIMEOUT_MS),
    });
  } catch (error) {
    if (/already exists in network|already connected/i.test(error.message || '')) {
      return;
    }
    throw error;
  }
}

/**
 * Disconnects a container from a docker network. Idempotent — a container
 * not attached to the network (or already gone) resolves without error.
 *
 * Same strategy as appDockerNetworkConnect: inspect and return early when
 * there is nothing to do, then disconnect and let real errors throw. 404 is
 * structured (dockerode statusCode: the container or network is gone —
 * nothing to disconnect); the one string match left covers the disconnect
 * race window only ("is not connected" arrives as a 500, indistinguishable
 * by status from a real server error).
 *
 * @param {string} componentIdentifier - bare component identifier
 * @param {string} networkName - docker network name
 * @returns {Promise<void>}
 */
async function appDockerNetworkDisconnect(componentIdentifier, networkName) {
  const appId = getAppIdentifier(componentIdentifier);
  try {
    const containerInfo = await docker.getContainer(appId).inspect();
    const attached = containerInfo && containerInfo.NetworkSettings && containerInfo.NetworkSettings.Networks;
    if (!attached || !Object.prototype.hasOwnProperty.call(attached, networkName)) {
      return;
    }
  } catch (error) {
    if (error.statusCode === 404) {
      return;
    }
    // Transient inspect failure: fall through and let the disconnect attempt
    // surface the real error.
  }

  const network = docker.getNetwork(networkName);
  try {
    await network.disconnect({ Container: appId });
  } catch (error) {
    if (error.statusCode === 404 || /is not connected/i.test(error.message || '')) {
      return;
    }
    throw error;
  }
}

/**
 * Whether a docker network is a flux app network — carries the app-network
 * ownership label stamped at creation. False for a network that is gone (404):
 * nothing there is ours to manage.
 *
 * @param {string} networkName - docker network name
 * @returns {Promise<boolean>}
 */
async function isFluxAppNetwork(networkName) {
  try {
    const info = await inspectNetwork(networkName);
    const { LABEL_KEYS } = await getSpecBackend();
    return !!(info && info.Labels
      && Object.prototype.hasOwnProperty.call(info.Labels, LABEL_KEYS.APP_NETWORK));
  } catch (error) {
    if (error.statusCode === 404) {
      return false;
    }
    throw error;
  }
}

/**
 * Whether a docker network exists (any network, by name). Distinguishes a gone
 * network (404 → false) from a transient inspect failure (rethrows). Lets a
 * caller tell "the linked app's network disappeared" (a transient ordering
 * condition to defer on) from a real docker error.
 *
 * @param {string} networkName - docker network name
 * @returns {Promise<boolean>}
 */
async function fluxDockerNetworkExists(networkName) {
  try {
    await inspectNetwork(networkName);
    return true;
  } catch (error) {
    if (error.statusCode === 404) {
      return false;
    }
    throw error;
  }
}

/**
 * Escapes a string for safe use inside a RegExp source.
 */
function escapeRegExp(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Returns the docker container summary objects (output of listContainers)
 * belonging to a given Flux app — both the modern component form
 * `flux<componentName>_<appName>` / `zel<componentName>_<appName>` and the
 * legacy single-component form `flux<appName>` / `zel<appName>`.
 *
 * Docker-listing based on purpose: the local DB blanks `compose` for enterprise
 * apps, so iterating spec.compose would miss components on non-Arcane nodes. The
 * regex anchors the `flux`/`zel` prefix so non-Flux containers cannot match.
 *
 * @param {string} appName
 * @returns {Promise<Array<object>>} container summary objects
 */
async function getAppContainerObjects(appName) {
  const containers = await dockerListContainers(true);
  // A container made before the labels shipped carries the legacy prefix and
  // the app's name: `flux<name>` for a flat spec, `flux<component>_<name>`
  // with an optional replica segment for a composed one.
  const legacyFlat = new RegExp(`^/(?:flux|zel)${escapeRegExp(appName)}$`);
  const legacyComponent = new RegExp(`^/(?:flux|zel)[a-zA-Z0-9]+_${escapeRegExp(appName)}(?:_[a-z0-9-]+)?$`);
  const { LABEL_KEYS } = await getSpecBackend();

  return (containers || []).filter((container) => {
    // Labels are the identity authority; the name regex remains for pre-label
    // containers (created before identity labels shipped, never recreated).
    if (container.Labels && container.Labels[LABEL_KEYS.APP]) {
      return container.Labels[LABEL_KEYS.APP] === appName;
    }
    const names = container.Names || [];
    return names.some((name) => legacyFlat.test(name) || legacyComponent.test(name));
  });
}

/**
 * Returns the docker container names (without leading slash) belonging to a
 * given Flux app. Thin wrapper around getAppContainerObjects.
 *
 * @param {string} appName
 * @returns {Promise<string[]>}
 */
async function getAppContainerNames(appName) {
  const objects = await getAppContainerObjects(appName);
  const names = [];
  objects.forEach((container) => {
    const raw = container.Names && container.Names[0];
    if (!raw) return;
    const name = raw.replace(/^\//, '');
    if (!names.includes(name)) names.push(name);
  });
  return names;
}

// No blanket container/network/volume prune primitive is exposed, deliberately.
// Docker's "unused" is a runtime predicate - nothing attached right now - which
// is true of every healthy app whose container is momentarily down, so a prune
// keyed on it destroys live apps' networks and containers, and then the
// anonymous volumes those containers were holding. Removal of flux objects is
// scoped by OWNERSHIP instead: appNetwork/appDockerNetwork for app networks,
// appUninstaller for an app's containers and volumes.

/**
 * Return docker system information
 *
 * @returns {object}
 */
async function dockerInfo() {
  const info = await docker.info({ abortSignal: deadline(PROBE_TIMEOUT_MS) });
  return info;
}

/**
 * Returns the version of Docker that is running and various information about the system that Docker is running on.
 *
 * @returns {object}
 */
async function dockerVersion() {
  const version = await docker.version({ abortSignal: deadline(PROBE_TIMEOUT_MS) });
  return version;
}

/**
 * Returns docker events stream
 *
 * @param {object} options - Docker event filter options
 * @returns {object} Readable stream of Docker events
 */
async function dockerGetEvents(options = {}) {
  const events = await docker.getEvents(options);
  return events;
}

async function waitForDocker() {
  const RETRY_DELAY_MS = 5000;
  const LOG_INTERVAL_MS = 60_000;
  let lastLogAt = 0;

  // eslint-disable-next-line no-constant-condition
  while (true) {
    try {
      await docker.ping({ abortSignal: deadline(PROBE_TIMEOUT_MS) });
      log.info('Docker daemon connected');
      return;
    } catch (error) {
      const now = Date.now();
      if (!lastLogAt || now - lastLogAt >= LOG_INTERVAL_MS) {
        log.info(`Waiting for Docker daemon... (${error.message})`);
        lastLogAt = now;
      }
      // eslint-disable-next-line no-await-in-loop
      await serviceHelper.delay(RETRY_DELAY_MS);
    }
  }
}

/**
 * Returns docker usage information
 *
 * @returns {object}
 */
async function dockerGetUsage() {
  const df = await docker.df();
  return df;
}

/**
 * Fix docker logs.
 * @returns {Promise<void>}
 */
async function dockerLogsFix() {
  try {
    const cwd = path.join(__dirname, '../../../helpers');
    const scriptPath = path.join(cwd, 'dockerLogsFix.sh');
    const { stdout } = await serviceHelper.runCommand(scriptPath, { cwd });

    // we do this so we don't log empty lines if there is no output
    const lines = stdout.split('\n');
    // this always has length
    if (lines.slice(-1)[0] === '') lines.pop();

    lines.forEach((line) => log.info(line));
  } catch (error) {
    log.error(error);
  }
}

async function getAppNameByContainerIp(ip) {
  const fluxNetworks = await getFluxDockerNetworks();

  const fluxNetworkNames = fluxNetworks.map((n) => n.Name);

  const networkPromises = [];
  fluxNetworkNames.forEach((networkName) => {
    networkPromises.push(inspectNetwork(networkName));
  });

  const fluxNetworkData = await Promise.all(networkPromises);
  const { LABEL_KEYS } = await getSpecBackend();

  let appName = null;
  // eslint-disable-next-line no-restricted-syntax
  for (const fluxNetwork of fluxNetworkData) {
    const subnet = fluxNetwork.IPAM.Config[0].Subnet;
    if (serviceHelper.ipInSubnet(ip, subnet)) {
      // The network is named from the app's identity; the app's name is its label.
      appName = appNetworkOwner(fluxNetwork, LABEL_KEYS);
      break;
    }
  }

  return appName;
}


/**
 * Whether the Docker daemon answers a ping.
 * @returns {Promise<boolean>}
 */
async function pingDocker() {
  try {
    await docker.ping();
    return true;
  } catch {
    return false;
  }
}

async function migrateContainerRestartPolicies() {
  try {
    const containers = await dockerListContainers(true);
    if (!containers) return;
    const { LABEL_KEYS } = await getSpecBackend();
    const fluxContainers = containers.filter(
      (c) => isManagedContainer({ labels: c.Labels, name: c.Names?.[0] }, LABEL_KEYS),
    );
    let migrated = 0;
    for (const c of fluxContainers) {
      try {
        const container = docker.getContainer(c.Id);
        // eslint-disable-next-line no-await-in-loop
        const info = await container.inspect({ abortSignal: deadline(PROBE_TIMEOUT_MS) });
        if (info.HostConfig.RestartPolicy.Name !== 'no') {
          // eslint-disable-next-line no-await-in-loop
          await container.update({ RestartPolicy: { Name: 'no' }, abortSignal: deadline(REQUEST_TIMEOUT_MS) });
          migrated += 1;
        }
      } catch (err) {
        log.warn(`Failed to migrate restart policy for ${c.Names[0]}: ${err.message}`);
      }
    }
    if (migrated > 0) {
      log.info(`Migrated restart policy to 'no' for ${migrated} containers`);
    }
  } catch (error) {
    log.error(`Failed to migrate container restart policies: ${error.message}`);
  }
}

/**
 *
 * @returns {Promise<string[]>}
 */
async function getFluxDockerNetworkPhysicalInterfaceNames() {
  const fluxNetworks = await getFluxDockerNetworks();

  const interfaceNames = fluxNetworks.map((network) => {
    // the physical interface name is br-<first 12 chars of Id>
    const intName = `br-${network.Id.slice(0, 12)}`;
    return intName;
  });

  return interfaceNames;
}

module.exports = {
  appDockerCreate,
  declaredEnvAndCmd,
  expandStorageAndNodeEnv,
  appDockerUpdateCpu,
  tagIfRegistryUnreachable,
  appDockerImageRemove,
  imageExists,
  getImageId,
  pullImage,
  exportImage,
  loadImage,
  archiveNames,
  tagImage,
  dockerImageInspect,
  appDockerImageSize,
  appDockerImageDigest,
  appDockerKill,
  appDockerRemove,
  appDockerForceRemove,
  LOG_MAX_FILES,
  LOG_MAX_FILE_MB,
  appDockerRestart,
  appDockerStart,
  appDockerStop,
  appDockerSignal,
  appDockerTop,
  applyContainerFirewall,
  bridgeInterfaceName,
  containerFirewallBridges,
  createFluxAppDockerNetwork,
  createFluxDockerNetwork,
  dockerContainerChanges,
  dockerContainerExec,
  dockerContainerInspect,
  dockerContainerLogs,
  dockerContainerLogText,
  dockerContainerLogsStream,
  dockerContainerLogsPolling,
  dockerContainerStats,
  dockerCreateNetwork,
  dockerGetEvents,
  dockerGetUsage,
  dockerInfo,
  dockerListContainers,
  dockerListImages,
  dockerLogsFix,
  dockerNetworkInspect,
  dockerPullStream,
  dockerRemoveNetwork,
  dockerListNetworks,
  dockerGetNetwork,
  dockerVersion,
  getAppDockerNameIdentifier,
  getAppIdentifier,
  getBaseAppName,
  isManagedContainer,
  containerAppName,
  containerIdentifier,
  getDockerContainer,
  getManagedContainer,
  getDockerContainerHandle,
  getFluxDockerNetworks,
  dockerListNetworksByLabel,
  getFluxDockerNetworkPhysicalInterfaceNames,
  getFluxDockerNetworkSubnets,
  getFreeFluxAppNetworkOctet,
  migrateContainerRestartPolicies,
  removeFluxAppDockerNetwork,
  forceRemoveFluxAppDockerNetwork,
  appDockerNetworkConnect,
  appDockerNetworkDisconnect,
  isFluxAppNetwork,
  fluxDockerNetworkExists,
  getAppContainerNames,
  getAppContainerObjects,
  isFluxOwnedContainer,
  createContainer,
  getAppNameByContainerIp,
  classifyContainerNetworkAttachment,
  isContainerDetachedFromNetwork,
  dockerNetworkState,
  dockerNetworkId,
  waitForDocker,
  pingDocker,
};
