'use strict';

const config = require('config');
const serviceHelper = require('./serviceHelper');

// we import this first so the caches are instantiated before any other modules
// are imported
const cacheManager = require('./utils/cacheManager').default;
const log = require('../lib/log');
const dbHelper = require('./dbHelper');
const { untilSucceeds } = require('./utils/untilSucceeds');
const explorerService = require('./explorerService');
const chainState = require('./chainState');
const fluxCommunication = require('./fluxCommunication');
const networkStateService = require('./networkStateService');
const fluxNetworkHelper = require('./fluxNetworkHelper');
const nodeDosState = require('./nodeDosState');
const databaseHealthService = require('./databaseHealthService');
const hostStallService = require('./hostStallService');
const appKill = require('./appLifecycle/appKill');
const fluxNetworkMonitor = require('./fluxNetworkMonitor');
// App modular services - replacing appsService
const decider = require('./appDecisions/decider');
const appRegistry = require('./appDatabase/appRegistry');
const decisionStore = require('./appDecisions/decisionStore');
const appInstaller = require('./appLifecycle/appInstaller');
const appTestRun = require('./appLifecycle/appTestRun');
const imageReaper = require('./appLifecycle/imageReaper');
const appUninstaller = require('./appLifecycle/appUninstaller');
const unregisteredEnterpriseCleanup = require('./appLifecycle/unregisteredEnterpriseCleanup');
const localRemovalQueue = require('./appLifecycle/localRemovalQueue');
const appController = require('./appManagement/appController');
const monitoringOrchestrator = require('./appMonitoring/monitoringOrchestrator');
const portManager = require('./appNetwork/portManager');
const publicPorts = require('./utils/publicPorts');
const { socketPath } = require('./utils/apiSocket');
const appInspector = require('./appManagement/appInspector');
const availabilityChecker = require('./appMonitoring/availabilityChecker');
const nodeSelfDefense = require('./appMonitoring/nodeSelfDefense');
const peerNotification = require('./appMessaging/peerNotification');
const drainServer = require('./appMessaging/drainServer');
const syncthingMonitor = require('./appMonitoring/syncthingMonitor');
const daemonHealthMonitor = require('./appMonitoring/daemonHealthMonitor');
const containerEventBridge = require('./appMonitoring/containerEventBridge');
const appReconciler = require('./appMonitoring/appReconciler');
const appOperations = require('./appLifecycle/appOperations');
const specReconciler = require('./appLifecycle/specReconciler');
const appShutdownCoordinator = require('./appLifecycle/appShutdownCoordinator');
const appSpawner = require('./appLifecycle/appSpawner');
const registryManager = require('./appDatabase/registryManager');
const { AppSyncOrchestrator, STATES: APP_SYNC_STATES } = require('./appMessaging/appSyncOrchestrator');
const grantorController = require('./quorumGrant/grantorController');
const grantClient = require('./quorumGrant/grantClient');
const ordinalRegister = require('./quorumGrant/ordinalRegister');
const ordinalRegisterSeam = require('./appMesh/ordinalRegisterSeam');
const meshOrdinals = require('./appMesh/meshOrdinals');
const messageStore = require('./appMessaging/messageStore');
const temporaryPoolSweep = require('./appMessaging/temporaryPoolSweep');
const crontabAndMountsCleanup = require('./appLifecycle/crontabAndMountsCleanup');
const appJanitor = require('./appLifecycle/appJanitor');
const meshReconciler = require('./appMesh/meshReconciler');
const foundingCommittee = require('./appMesh/foundingCommittee');
const backendTlsRenewal = require('./appLifecycle/backendTlsRenewal');
const fileOperationRecovery = require('./appSystem/fileOperationRecovery');
const volumeExecutor = require('./appSystem/volumeExecutor');
const appStartupManager = require('./appLifecycle/appStartupManager');
const contentSlotService = require('./appLifecycle/contentSlotService');
const hardwareValidationService = require('./appLifecycle/hardwareValidationService');
const globalState = require('./utils/globalState');
const capabilities = require('./utils/capabilities');
const nodeCapabilities = require('./utils/nodeCapabilities');
const { peerManager } = require('./utils/peerState');
const enterpriseNetwork = require('./utils/enterpriseNetwork');
const ufwHelper = require('./utils/ufwHelper');
const enterpriseConfig = require('./utils/enterpriseConfig');
const policyStore = require('./policyStore');
const containerRuntimeService = require('./containerRuntimeService');
const fluxCommunicationMessagesSender = require('./fluxCommunicationMessagesSender');
const appQueryService = require('./appQuery/appQueryService');
const chainTipSource = require('./daemonService/chainTipSource');
const daemonStatus = require('./daemonService/daemonStatus');
const daemonSubscriptionService = require('./daemonService/daemonSubscriptionService');
const fluxnodeStatusSource = require('./daemonService/fluxnodeStatusSource');
const daemonUsageReporter = require('./daemonService/daemonUsageReporter');
const reorgSource = require('./daemonService/reorgSource');
const daemonServiceUtils = require('./daemonService/daemonServiceUtils');
const placements = require('./migrations/placements');
const appMessageHashes = require('./migrations/appMessageHashes');
const enterpriseRows = require('./migrations/enterpriseRows');
const fluxService = require('./fluxService');
const geolocationService = require('./geolocationService');
const ipLocationSync = require('./appPlacement/ipLocationSync');
const upnpService = require('./upnpService');
const syncthingService = require('./syncthingService');
const pgpService = require('./pgpService');
const dockerService = require('./dockerService');
const componentIdentifierResolver = require('./appLifecycle/componentIdentifierResolver');
const backupRestoreService = require('./backupRestoreService');
const systemService = require('./systemService');
const systemdNotify = require('./utils/systemdNotify');
const fluxadmService = require('./fluxadmService');
const fluxNodeService = require('./fluxNodeService');
const volumeValidationService = require('./volumeValidationService');
const watchdogService = require('./watchdogService');
const cloudUIUpdateService = require('./cloudUIUpdateService');
const appTamperingBlocklistService = require('./appTamperingBlocklistService');
const residentialNodeDosService = require('./residentialNodeDosService');
const peerSetStabilityService = require('./peerSetStabilityService');
const dosRecurrenceService = require('./dosRecurrenceService');
const outboundPathService = require('./outboundPathService');
const uplinkService = require('./uplinkService');
const appTamperingDetectionService = require('./appTamperingDetectionService');
const appsRuntimeState = require('./appManagement/appsRuntimeState');
const appPlacements = require('./appManagement/appPlacements');
const upnpMappingRecord = require('./upnpMappingRecord');
const imageCacheStore = require('./appLifecycle/imageCacheStore');
const appsRepository = require('./appDatabase/appsRepository');
const imageManager = require('./appSecurity/imageManager');
const playgroundAudit = require('./appPlayground/playgroundAudit');
const playgroundService = require('./appPlayground/playgroundService');
const admissionControl = require('./utils/admissionControl');
const migrations = require('./migrations');
const limitCounterRecords = require('./utils/limitCounterRecords');
const imageCacheMaintenance = require('./appLifecycle/imageCacheMaintenance');
const imageUpdateService = require('./imageUpdateService');
const appsMaintenance = require('./appDatabase/appsMaintenance');
const marketplaceTemplateCache = require('./marketplace/marketplaceTemplateCache');
const telemetryIdentityService = require('./telemetryIdentityService');
const { version: fluxVersion } = require('../../../package.json');
const clockDrift = require('./clockDrift');
const appEnforcement = require('./appManagement/appEnforcement');
const nodeDownService = require('./nodeDownService');
// const throughputLogger = require('./utils/throughputLogger');

// Initialize globalState caches with cacheManager
globalState.initializeCaches(cacheManager);


const bootDelayMultiplier = config.get('fluxapps.bootDelayMultiplier');
let dependencyProbe = null;

function bootDelay(ms) { return Math.round(ms * bootDelayMultiplier); }

const cpuCheckIntervalMs = config.get('fluxapps.cpuCheckIntervalMs');
const imageComplianceIntervalMs = config.get('fluxapps.imageComplianceIntervalMs');
const imageReaperIntervalMs = config.get('fluxapps.imageReaperIntervalMs');
const imageCacheEnabled = config.get('fluxapps.imageCacheEnabled');

// State objects for monitoring services
const dosState = {
  get dosMessage() { return nodeDosState.getDosMessage(); },
  set dosMessage(value) { nodeDosState.setDosMessage(value); },
  get dosStateValue() { return nodeDosState.getDosStateValue(); },
  set dosStateValue(value) { nodeDosState.setDosStateValue(value); },
  testingPort: null,
  nextTestingPort: null,
  originalPortFailed: null,
  routerRefusalsSeen: 0,
};
// Each port the apps port check found not working, to what it found (availabilityChecker.PortFailure).
const portsNotWorking = new Map();
const appsStorageViolations = [];

/**
 * Brings every collection boot depends on to its schema: indexes, the merges
 * their unique indexes need, and the one-off repairs. Every step is safe to
 * repeat, and any failure rejects.
 * @returns {Promise<void>}
 */
async function prepareDatabaseSchema() {
  log.info('Preparing local database...');
  // Index builds: they run on the maintenance client.
  const db = dbHelper.maintenanceConnection() || dbHelper.databaseConnection();
  const database = db.db(config.get('database.local.database'));
  // Logins survive a restart: every request re-verifies its signature and
  // re-checks its privilege against the node's current config, and each
  // session collection's TTL index expires its rows. A login row never holds
  // the session's signature (loginSignatures does, for a minute); one that
  // does loses it here.
  await dbHelper.updateInDatabase(database, config.get('database.local.collections.loggedUsers'), { signature: { $exists: true } }, { $unset: { signature: '' } });
  await dbHelper.ensureIndexes(database.collection(config.get('database.local.collections.loggedUsers')), [
    { key: { createdAt: 1 }, expireAfterSeconds: 14 * 24 * 60 * 60 },
  ]);
  await dbHelper.ensureIndexes(database.collection(config.get('database.local.collections.activeLoginPhrases')), [
    { key: { createdAt: 1 }, expireAfterSeconds: 900 },
  ]);
  await dbHelper.ensureIndexes(database.collection(config.get('database.local.collections.activeSignatures')), [
    { key: { createdAt: 1 }, expireAfterSeconds: 900 },
  ]);
  await dbHelper.ensureIndexes(database.collection(config.get('database.local.collections.loginSignatures')), [
    { key: { createdAt: 1 }, expireAfterSeconds: 60 },
    { key: { loginPhrase: 1 } },
  ]);
  // legacy pre-incident-schema rows expire via detectedAt; current incident
  // documents expire via lastSeen. The tamper service purges pre-schema
  // rows at startup, so the detectedAt pair only matters where old code
  // still writes; drop it once the fleet is past the incident schema.
  await dbHelper.ensureIndexes(database.collection(config.get('database.local.collections.appTamperingEvents')), [
    { key: { detectedAt: 1 }, expireAfterSeconds: 30 * 24 * 60 * 60, name: 'detectedAt_ttl' }, // 30 days
    { key: { appName: 1, detectedAt: -1 }, name: 'appName_detectedAt' },
    { key: { lastSeen: 1 }, expireAfterSeconds: 30 * 24 * 60 * 60, name: 'lastSeen_ttl' }, // 30 days
    { key: { appName: 1, eventType: 1, lastSeen: -1 }, name: 'appName_eventType_lastSeen' },
  ]);
  // a kept removal goes when its app's location row on this node would have expired
  await dbHelper.ensureIndexes(database.collection(config.get('database.local.collections.unannouncedRemovals')), [
    { key: { expireAt: 1 }, expireAfterSeconds: 0 },
  ]);
  // The unique incident-rollup index lives with its owner: duplicate rollups
  // must have their counts SUMMED, not one dropped, so the merge needs the
  // collection's own knowledge rather than a generic dedupe. See
  // prepareIncidentRollup.
  await appTamperingDetectionService.prepareIncidentRollup();
  await appTamperingDetectionService.checkNodeReboot();
  // appsRuntimeState (localzelapps): merge any pre-unique-index duplicate docs,
  // then enforce one doc per component identifier
  await appsRuntimeState.prepareCollection();
  // cachedImages (localzelapps): unique index on (fluxId, repotag) so a re-submit
  // can't fork an owner's pin record, plus a repotag lookup for the retention gate
  await imageCacheStore.prepareCollection();
  // zelappsinformation (localzelapps): one row per deployed identity, unique on
  // (name, replica), which co-located replicas need.
  await appsRepository.prepareInstalledAppsCollection();
  // playgroundsessions (localzelapps): the retention TTL the collection's own
  // comment promises, plus the (callerFingerprint, flagged, observedAt) index
  // the admission-path miner check reads
  await playgroundAudit.prepareCollection();
  // appPlacements (localzelapps): one record per app
  await appPlacements.prepareCollection();
  // the UPnP mappings this node made at boot, before the database was connected
  await upnpMappingRecord.writeWaiting();
  await limitCounterRecords.prepareCollection();
  // The explorer's collections: their indexes are the explorer's to declare.
  await explorerService.prepareCollections();
  log.info('Local database prepared');
  log.info('Preparing temporary database...');
  // The pool's rows are kept across a restart: the chain, not a clock,
  // decides when one leaves.
  const databaseTemp = db.db(config.get('database.appsglobal.database'));
  // The pool is swept by the chain, not by a TTL (temporaryPoolSweep).
  await temporaryPoolSweep.prepareCollection();
  await dbHelper.ensureIndexes(databaseTemp.collection(config.get('database.appsglobal.collections.appsTemporaryMessages')), [
    // every check of whether a pending message is held
    { key: { hash: 1 }, unique: true, recover: dbHelper.dedupeByKey },
    // the unpaid allowances, appMessaging/unpaidAdmission.js
    { key: { clientTag: 1 } },
    { key: { originKey: 1 } },
  ]);
  await dbHelper.ensureIndexes(databaseTemp.collection(config.get('database.appsglobal.collections.appsHeldMessages')), [
    { key: { expireAt: 1 }, expireAfterSeconds: 0 },
    { key: { heldAt: 1 } },
    { key: { key: 1 }, unique: true },
    // the allowance counts what is held, by client and by admitting operator
    { key: { 'admission.clientTag': 1 } },
    { key: { 'admission.originKey': 1 } },
  ]);
  log.info('Temporary database prepared');
  log.info('Preparing Flux Apps locations');

  // ToDo: Fix all these broken database drops / index creations / removals all over the place. The prior dropIndex was removing the
  // index entirely so there was no index at all!

  // The below index is created in the Explorer Service. We need to remove all the database indexing from the Explorer Service.
  // It's not the explorer service's responsibility, and other services need these indexes before Explorer Service creates them.

  // It should be the dbService's responsibility that the db is in a state fit for use.

  // we have to create this index again here, as we need it to repair the db. As we were deleting this on every reboot (and it was only created when scannedHeight was 0)
  // Creating an index that already exists is a no-op
  await dbHelper.ensureIndexes(databaseTemp.collection(config.get('database.appsglobal.collections.appsMessages')), [
    { key: { hash: 1 }, name: 'query for getting zelapp message based on hash', unique: true, recover: dbHelper.dedupeByKey },
    { key: { txid: 1 }, name: 'query for getting zelapp message based on txid' },
    { key: { height: 1 }, name: 'query for getting zelapp message based on height' },
    { key: { 'appSpecifications.name': 1 }, name: 'query for getting app message based on zelapp specs name' },
    { key: { 'appSpecifications.owner': 1 }, name: 'query for getting app message based on zelapp specs owner' },
    { key: { 'appSpecifications.repotag': 1 }, name: 'query for getting app message based on image' },
    { key: { 'appSpecifications.version': 1 }, name: 'query for getting app message based on version' },
    { key: { 'appSpecifications.nodes': 1 }, name: 'query for getting app message based on nodes' },
  ]);
  await dbHelper.ensureNewestAppMessageIndex(databaseTemp.collection(config.get('database.appsglobal.collections.appsMessages')));
  await decisionStore.prepareCollection();
  // The registry (appRegistry writes it): one row per listed app.
  await dbHelper.ensureIndexes(databaseTemp.collection(config.get('database.appsglobal.collections.appsInformation')), [
    { key: { name: 1 }, name: 'query for getting zelapp based on zelapp specs name' },
    { key: { owner: 1 }, name: 'query for getting zelapp based on zelapp specs owner' },
    { key: { repotag: 1 }, name: 'query for getting zelapp based on image' },
    { key: { height: 1 }, name: 'query for getting zelapp based on last height update' },
    { key: { hash: 1 }, name: 'query for getting zelapp based on last hash' },
    { key: { identity: 1 }, name: 'query for getting zelapp based on its identity' },
  ]);
  await dbHelper.ensureIndexes(databaseTemp.collection(config.get('database.appsglobal.collections.appStateEvents')), [
    { key: { expireAt: 1 }, expireAfterSeconds: 0 },
    { key: { ip: 1, type: 1, dedupKey: 1 }, unique: true, recover: dbHelper.dedupeByKey },
    { key: { broadcastedAt: 1 } },
    { key: { createdAt: 1 } },
    // the events of one type still standing, every move among them
    { key: { type: 1, expireAt: 1 }, name: 'events by type and expiry' },
    // the moves that lead to an address
    { key: { 'data.newIP': 1 }, name: 'moves by the address they lead to', partialFilterExpression: { type: 'ipchanged' } },
    // an app's holders by their signed announcements, and each holder's own events
    { key: { 'data.apps.name': 1 }, name: 'announcements by the apps they name', partialFilterExpression: { type: 'apprunning' } },
    { key: { 'envelope.pubKey': 1, type: 1 }, name: 'events by signing key' },
    // the events of a type at given addresses
    { key: { type: 1, ip: 1, expireAt: 1 }, name: 'events of a type at addresses, by expiry' },
    // the reports and removals of one app, by its name lowercased
    { key: { appNames: 1, expireAt: 1 }, name: 'reports by the apps they name, lowercased', partialFilterExpression: { type: 'apprunning' } },
    { key: { removedNames: 1, expireAt: 1 }, name: 'removals by app, lowercased', partialFilterExpression: { type: 'appremoved' } },
  ]);
  await messageStore.dropMalformedStoredEvents(databaseTemp.collection(config.database.appsglobal.collections.appStateEvents));
  await messageStore.lowercaseStoredAppNames(databaseTemp.collection(config.get('database.appsglobal.collections.appStateEvents')));
  log.info('App state events collection prepared');
  // The installing-claims collections key on (name, ip, replica); their owner
  // prepares them.
  await registryManager.prepareInstallingClaimsCollections();
  // Content manifests: one row per manifest, keyed by the app identity and
  // the manifest's hash, plus a PARTIAL TTL that reaps rows held for an app
  // not yet listed (signer null) by their expireAt; a resolved row carries no
  // expireAt and persists.
  await dbHelper.ensureIndexes(databaseTemp.collection(config.get('database.appsglobal.collections.appContentManifests')), [
    { key: { identity: 1, hash: 1 }, name: 'identity_hash', unique: true },
    { key: { expireAt: 1 }, name: 'manifest_held_ttl', expireAfterSeconds: 0, partialFilterExpression: { signer: null } },
  ]);
  log.info('App content manifests collection prepared');
  // Ingress attestations: one node-signed record per (hash, node) — where a
  // register/update entered the network. The unique key makes records from
  // different ingress nodes coexist without collision or merge. The TTL reaps
  // attestations whose message never confirmed (those still carry expireAt);
  // confirmation unsets expireAt so real attributions persist.
  await dbHelper.ensureIndexes(databaseTemp.collection(config.get('database.appsglobal.collections.appsIngressAttestations')), [
    { key: { hash: 1, node: 1 }, name: 'ingress attestation identity', unique: true },
    { key: { hash: 1 }, name: 'query ingress attestations by hash' },
    // Serves the reconcile bucket fetch and per-bucket digest recompute (confirmed members of a bucket) as an indexed lookup.
    { key: { bucket: 1, expireAt: 1 }, name: 'ingress attestations by bucket' },
    { key: { expireAt: 1 }, name: 'ingress_attestation_orphan_ttl', expireAfterSeconds: 0 },
  ]);
  log.info('App ingress attestations collection prepared');
  await dbHelper.ensureIndexes(databaseTemp.collection(config.get('database.appsglobal.collections.appsInstallingErrorsLocations')), [
    { key: { expireAt: 1 }, expireAfterSeconds: 0 },
    { key: { name: 1 }, name: 'query for getting flux app install errors location based on specs name' },
    { key: { name: 1, hash: 1 }, name: 'query for getting flux app install errors location based on specs name and hash' },
    { key: { name: 1, hash: 1, ip: 1 }, name: 'query for getting flux app install errors location based on specs name and hash and node ip' },
  ]);
  // A ttl index passes over a row whose expireAt is not a date, so such a row stays for ever.
  await databaseTemp.collection(config.get('database.appsglobal.collections.appsInstallingErrorsLocations'))
    .deleteMany({ expireAt: { $not: { $type: 'date' } } });
  log.info('App installing errors locations prepared');
  await dbHelper.ensureIndexes(databaseTemp.collection(config.get('database.appsglobal.collections.appsInstallingErrorsBroadcasts')), [
    { key: { expireAt: 1 }, expireAfterSeconds: 0 },
    { key: { broadcastedAt: 1 } },
    { key: { 'data.name': 1, 'data.hash': 1, 'data.ip': 1 }, unique: true, recover: dbHelper.dedupeByKey },
  ]);
  log.info('Signed app installing errors broadcasts collection prepared');

  await enterpriseRows.blankStoredEnterpriseSecrets(db.db(config.database.appslocal.database).collection(config.database.appslocal.collections.appsInformation));

  // This fixes an issue where the appsMessage db has NaN for valueSat. Once db is repaired on all nodes,
  // we can remove this.
  await dbHelper.repairNanInAppsMessagesDb();
}

/**
 * Keep `mongoReachable` and `dockerReachable` true to what the services answer.
 * Neither announces going away, so each is pinged on an interval: the one poll
 * the capability registry has.
 */
function startDependencyProbes() {
  if (dependencyProbe) return;
  const mongo = capabilities.claim('mongoReachable', 'serviceManager');
  const docker = capabilities.claim('dockerReachable', 'serviceManager');
  dependencyProbe = setInterval(async () => {
    const [mongoUp, dockerUp] = await Promise.all([dbHelper.pingMongo(), dockerService.pingDocker()]);
    if (mongoUp) mongo.raise('MongoDB answered'); else mongo.lower('MongoDB did not answer a ping');
    if (dockerUp) docker.raise('Docker answered'); else docker.lower('Docker did not answer a ping');
  }, config.get('system.dependencyProbeMs'));
  dependencyProbe.unref?.();
}

/**
 * On a UPnP node with a router address: its firewall rules for UPnP are written again every
 * hour, against an operator removing them on a legacy node, and from a minute after the start
 * other nodes are asked every 8 minutes to call its UPnP ports. A node that does not map
 * through UPnP runs neither.
 * @returns {boolean} whether the upkeep was started
 */
function startRouterAddressUpkeep() {
  if (!upnpService.isUPNP() || !userconfig.initial.routerIP) return false;
  setInterval(() => {
    upnpService.adjustFirewallForUPNP();
  }, (60 * 60 * 1000) + 1000);
  setTimeout(() => {
    portManager.callOtherNodeToKeepUpnpPortsOpen();
    setInterval(() => {
      portManager.callOtherNodeToKeepUpnpPortsOpen();
    }, 8 * 60 * 1000);
  }, 1 * 60 * 1000);
  return true;
}

/**
 * Run one owner's start, restarting it alone after a throw so the others are
 * not started twice.
 * @param {string} name for the log
 * @param {() => Promise<void>} start
 * @returns {Promise<void>}
 */
async function runOwner(name, start) {
  // eslint-disable-next-line no-constant-condition
  while (true) {
    try {
      // eslint-disable-next-line no-await-in-loop
      await start();
      return;
    } catch (error) {
      log.error(`serviceManager - ${name} failed to start, retrying in 15s: ${error.message}`);
      // eslint-disable-next-line no-await-in-loop
      await serviceHelper.delay(15_000);
    }
  }
}

/**
 * Wait for MongoDB and Docker, both at once, and keep `mongoReachable` and
 * `dockerReachable` true to what they answer from then on.
 */
async function startDependencies() {
  await Promise.all([
    dbHelper.waitForMongo().then(async () => {
      databaseHealthService.watch(dbHelper.databaseConnection(), 'main');
      databaseHealthService.watch(dbHelper.maintenanceConnection(), 'maintenance');
      // As soon as MongoDB answers: a below-floor node stays up holding a sticky
      // DOS, so /flux/info names the version found and the version required.
      fluxNetworkHelper.checkMongoDbVersionAllowed(await dbHelper.getMongoDbVersion());
      // A node that keeps going out of service is held out longer each time:
      // restored before anything can ask whether it is fit.
      await dosRecurrenceService.start().catch((err) => log.error(`dosRecurrence start error: ${err.message}`));
      capabilities.claim('mongoReachable', 'serviceManager').raise('MongoDB answered');
    }),
    dockerService.waitForDocker().then(async () => {
      const dockerInfo = await dockerService.dockerInfo().catch(() => null);
      // Where docker keeps its records, read while it answers, for a kill made
      // while it does not.
      if (dockerInfo?.DockerRootDir) appKill.usePaths({ dockerRoot: dockerInfo.DockerRootDir });
      // As soon as Docker answers, before the container firewall is applied: a
      // below-floor node stays up holding a sticky DOS, so /flux/info names the
      // version found and the version required.
      fluxNetworkHelper.checkDockerVersionAllowed(await dockerService.dockerVersion().then((version) => version.Version, () => null));
      await fluxNetworkHelper.checkCgroupsAllowed(dockerInfo?.CgroupDriver ?? null);
      capabilities.claim('dockerReachable', 'serviceManager').raise('Docker answered');
    }),
  ]);
  startDependencyProbes();
}

// Whether fluxd keeps the address index, read once fluxd is reached. Without it
// the node serves its API holding the DOS, the hold removes its apps, and the
// network owner, which places app payments in chain order from the index and
// bootstraps the explorer from it, does not start.
let addressIndexed = false;

/**
 * Connect to the daemon and start following its chain. Raises
 * `daemonReachable` through daemonStatus at its first chain reading.
 */
async function startDaemon() {
  await daemonServiceUtils.waitForFluxd();
  // Before daemonReachable rises (the first chain reading below), so
  // manageAppsOnBoot's wait for fluxd ends on the hold.
  addressIndexed = fluxNetworkHelper.checkInsightExplorerAllowed(daemonStatus.isInsightExplorer());

  // After fluxd is reached — capability detection decides which topics this
  // daemon actually publishes. Consumers registered their interest at require
  // time, so the socket opens with them already attached.
  daemonSubscriptionService.start();
  reorgSource.start();

  // awaited so isDaemonSynced is populated before hash sync reads it. Takes the push
  // path where the daemon offers it, and the old 30s poll where it does not.
  await chainTipSource.start();
  // Confirmation is the daemon's verdict on this node and needs nothing else.
  await fluxnodeStatusSource.start();
}

/**
 * Brings FluxOS up. Every owner starts at once and waits only on the
 * capabilities it needs, so nothing is held behind work it does not depend on:
 * the daemon starts while the local database is prepared, and the apps start
 * while the daemon syncs. An owner that throws is restarted on its own, which
 * is why a repeat claim returns the owner's handle.
 */
/**
 * Hand each service the collaborators it calls but must not import. Runs
 * before any service starts: a certificate about this node can arrive by sync
 * before the node-down service's own start.
 */
function wireServices() {
  nodeDownService.setPlacementCheck(appStartupManager.enforceNodePlacement);
}

async function startFluxFunctions() {
  try {
    const apiPort = publicPorts.getApiPort();
    if (!config.get('server.allowedPorts').includes(+apiPort)) {
      log.error(`Flux port ${apiPort} is not supported. Shutting down.`);
      process.exit(systemdNotify.EXIT_CONFIG);
    }
    // Ahead of anything that might call a runtime API this NodeJS lacks. A
    // below-floor node stays up holding a sticky DOS, so /flux/info names the
    // version found and the version required.
    fluxNetworkHelper.checkNodeJsVersionAllowed();
    // Before the policy bundle is restored, so the restored bundle is the first
    // one it decides on: a container node stays up holding a sticky DOS while
    // the policy says so, and /flux/info reports it either way.
    await containerRuntimeService.start();
    // Before the dependencies are waited for: a stalled one is what this sees.
    // Awaited so a trip recorded in this boot holds the node before boot acts.
    await hostStallService.start();
    // Before any work that a restart would cut short: a registration that
    // needs its kill timeout raised restarts FluxOS, and this waits for it.
    await fluxService.ensurePm2KillTimeout();
    // Before anything runs the ufw helper: the copy root runs is installed once
    // per start.
    await ufwHelper.path();
    // Before anything reads or changes the firewall: a node whose ufw defaults
    // file is broken has no firewall until this repairs it.
    await fluxNetworkHelper.ensureUfwDefaults().catch((error) => log.error(error));
    // The node's own firewall rules, before any other code writes to the
    // firewall and before any app starts.
    await fluxNetworkHelper.adjustFirewall();
    log.info('Firewalls checked');
    // Resolve the node-capability ("is-arcane") verdict up front, before any consumer
    // reads it. Awaited: on legacy the FLUX_ARCANE_NODE pre-gate returns instantly; on
    // Arcane the systemd contract guarantees fluxbenchd's RPC is up, so this settles in
    // the latch window (usually already latched by now). Depends only on the benchmark
    // channel, not the daemon/db.
    await nodeCapabilities.resolveNodeCapability();
    wireServices();
    // De-auth hook: after each refresh that changes the enterprise owner map, drop
    // image-cache pins owned by a FluxId no longer allowed on this node. Tied to the
    // refresh (not a blind timer) because the owner list is the only input and it changes
    // only there. Enterprise-only via imageCacheEnabled; a no-op elsewhere. Registered
    // before the store starts so the boot refresh is not missed.
    if (imageCacheEnabled) {
      enterpriseConfig.onOwnerMapChange(() => imageCacheMaintenance.cleanupDeauthorizedOwners()
        .catch((err) => log.error(`imageCache - de-auth cleanup error: ${err.message}`)));
    }

    // Read once, from the local database, and shared: the boot reconcile and the
    // orchestrator both decide by it.
    const bootContextRead = capabilities.whenUp('localDbPrepared').then(() => AppSyncOrchestrator.readBootContext());

    await Promise.all([
      runOwner('dependencies', startDependencies),
      runOwner('daemon', startDaemon),
      runOwner('host', async () => {
        await capabilities.whenUp('dockerReachable');
        // Check and update CloudUI if needed (for legacy nodes without watchdog; Arcane
        // delegates to the watchdog). Detached: a UI-asset download must never gate boot —
        // nothing downstream reads it, and a slow/unreachable GitHub would stall the node.
        log.info('Checking CloudUI installation...');
        cloudUIUpdateService.startCloudUIUpdateCheck();
        startRouterAddressUpkeep();
        await fluxNetworkHelper.addFluxNodeServiceIpToLoopback();
        await fluxNetworkHelper.allowOnlyDockerNetworksToFluxNodeService();
        await fluxNetworkHelper.allowDockerNetworksToFluxDnsd();
        fluxNodeService.start();
        log.info('Checking docker log for corruption...');
        await dockerService.dockerLogsFix();
        systemService.monitorSystem();
        log.info('System service initiated');
        fluxadmService.start();
        log.info('Fluxadm access service initiated');
      }),
      runOwner('local database', async () => {
        await capabilities.whenUp('mongoReachable');
        capabilities.claim('localDbPrepared', 'serviceManager').starting('running migrations and preparing collections');
        // First, because on a legacy node a changed config restarts mongod, which
        // nothing preparing the database may be in the middle of.
        await systemService.mongodGpgKeyVeryfity();
        await systemService.mongoDBConfig();
        // Node-local state migrations, before anything reads it. pgpService and the IP
        // monitor both read what these adopt; pgpService guards itself (it reads the
        // config file directly when the database holds no identity), so this is the
        // tidy path rather than the only one.
        await migrations.runBefore('localDbPrepared');
        await untilSucceeds('Database schema preparation', prepareDatabaseSchema);
        // Rows written before the identifier index existed. The resolver lives here
        // rather than in the repository because building a deployment needs the
        // resolved spec, and the repository must not depend on what resolves it.
        await appsRepository.backfillComponentIdentifiers(
          componentIdentifierResolver.resolveComponentIdentifiers,
        ).catch((error) => {
          log.error(`Recording component identifiers failed: ${error.message}`);
        });
        // Who gives capacity back when paid work cannot otherwise fit. Registered
        // rather than imported: admissionControl is depended on by every resource
        // check, and it must not in turn depend on whichever feature happens to hold
        // reclaimable reservations.
        admissionControl.setReclaimer(playgroundService.reclaimFor);
        // Replay any owed teardowns that survived a crash: re-condemn their components
        // (synchronously, before the reconciler starts) then drain them in the background,
        // so an interrupted removal always completes and a being-torn-down app is never
        // restarted from reconcile cycle 0.
        await appUninstaller.recoverOwedTeardowns();
        capabilities.claim('localDbPrepared', 'serviceManager').raise('collections and indexes prepared');
      }),
      runOwner('chain state', async () => {
        await capabilities.whenUp('mongoReachable');
        // Not awaited: it rewinds and builds the histories at once, then scans once
        // the daemon is synced. Safe to leave unhandled: initiateBlockProcessor does
        // not reject.
        explorerService.initiateBlockProcessor({ deepRestore: true });
        log.info('Flux Block Processing Service started');
        // Decides stored app messages whenever chain state is consistent,
        // derives the app registry from the decisions, and sweeps the pool as
        // the scan moves. The collections are prepared with the local database.
        capabilities.onFirstUp('localDbPrepared', () => {
          appRegistry.start();
          decider.start();
          temporaryPoolSweep.start();
        });
      }),
      runOwner('apps', async () => {
        await capabilities.whenUp(['localDbPrepared', 'dockerReachable']);
        // The location table this node already holds, brought back as soon as the
        // database is up. Detached and best-effort - every consumer degrades safely
        // without it. On a node that has run before this is a single marker read
        // against rows already in mongo, so the residential verdict and placement's
        // fault domains hold their table within milliseconds of boot rather than
        // behind the app-database rebuild, which neither depends on. Fetching a NEW
        // baseline is the expensive half and stays in startDbDependentServices,
        // where its two-million-row ingest cannot land on top of that rebuild.
        ipLocationSync.restoreCachedTable().catch((err) => log.error(`ipLocationSync restore error: ${err.message}`));

        // Check for apps with incorrect volume mounts (containing /flux/ path)
        log.info('Checking for apps with incorrect volume mounts...');
        // BOTH CONDITIONS, because neither implies the other. The delay is for the host
        // settling - docker, mounts, crontab - and the gate is for the policy the hard
        // redeploy it performs needs to pull an image again. This pass runs ONCE per
        // boot and has nothing that retries it, so firing it into a closed gate loses
        // the fix until the node next restarts.
        // It repairs legacy mounts recorded in the crontab, which the image running FluxOS from its
        // own extension never had.
        if (!socketPath()) {
          setTimeout(() => {
            capabilities.whenUp('policyCurrent').then(() => volumeValidationService.checkAndFixIncorrectVolumeMounts()).catch((error) => {
              log.error(`Volume validation service error: ${error.message}`);
            });
          }, bootDelay(45 * 1000)); // Run after 45 seconds to allow system to stabilize
        }

        // Validate hardware requirements and remove non-compliant apps FIRST
        log.info('Scheduling hardware validation check...');
        setTimeout(() => {
          hardwareValidationService.performBootTimeHardwareValidation().catch((error) => {
            log.error(`Hardware validation service error: ${error.message}`);
          });
        }, bootDelay(50 * 1000)); // Run at 50 seconds - BEFORE boot reconciliation

        // What a test run that did not end left behind; no test run starts until this has run.
        appTestRun.sweep().catch((error) => {
          log.error(`Test run sweep did not complete, and runs again before the next test run: ${error.message}`);
        });

        // Migrate existing containers from 'unless-stopped'/'always' to 'no' restart policy.
        // Non-destructive — doesn't stop containers, just prevents Docker from auto-starting
        // them on future daemon restarts. FluxOS manages container startup once appRegistryConsistent is up.
        dockerService.migrateContainerRestartPolicies();

        // Start the reconcile workqueue (the single container actuator) and the
        // Docker container event bridge that feeds it (die / start / health_status).
        // The workqueue holds all triggers until bootReconcileDecided, then
        // drains once daemon/DB are ready.
        appReconciler.start().catch((error) => {
          log.error(`App reconciler error: ${error.message}`);
        });
        containerEventBridge.start();

        // Telemetry identity socket for flux-telemetryd (Arcane-only; self-skips
        // elsewhere). The boot reconcile in appStartupManager repopulates routing.
        telemetryIdentityService.start().catch((error) => {
          log.error(`telemetry identity service failed to start: ${error.message}`);
        });

        const bootContext = await bootContextRead;

        // The rules that keep app containers off private networks and off each
        // other's networks, applied before any app container starts. A failure is
        // logged and apps still start. Rechecked so a removed chain returns; each
        // network FluxOS creates or removes re-applies them as it goes.
        await dockerService.applyContainerFirewall();
        setInterval(() => dockerService.applyContainerFirewall(), 10 * 60 * 1000);

        // The removals a signal starts, a hold's among them, from the first point
        // boot can remove an app. A hold set earlier is replayed to it.
        nodeSelfDefense.initialize();
        // App startup manager owns all boot-time container lifecycle decisions:
        // Locations expired → remove all. Otherwise wait for daemon/DB, then reconcile.
        appStartupManager.manageAppsOnBoot(bootContext).catch((error) => {
          log.error(`App startup manager error: ${error.message}`);
        });
        // Not awaited: it waits for this node's address, and the announcer, the one
        // reader of what it writes, waits for it.
        placements.backfillPlacements();

        // Above the daemon wait, because syncthing has nothing to do with the
        // daemon: the sentinel talks to syncthing's own API and reads userconfig,
        // and the webserver is already answering. Below it, a node whose fluxd is
        // slow or dead never starts measuring syncthing at all, and a check nobody
        // is making cannot report a fault - see syncthingService's health stamps.
        syncthingService.startSyncthingSentinel();
        log.info('Syncthing service started');
        // Mount every installed app's data volume (derived from the installed-apps
        // DB) and drop the superseded legacy @reboot remount crontab entries
        log.info('crontab and mounts cleanup...');
        await crontabAndMountsCleanup.cleanupCrontabAndMounts().catch((error) => {
          log.error(`Crontab and mounts cleanup service error: ${error.message}`);
        });
        // A file operation's container is detached from the process that started
        // it, so a FluxOS restart leaves one running with nobody waiting for its
        // result, and its staging directory on the volume. The recovery below
        // reclaims both, after the volumes above are mounted, since it reads them.
        //
        // The fetch starts early so the image is in hand before the first file
        // operation arrives, rather than being pulled while an owner waits on a
        // request. The recovery does not depend on it: that is a host rm over names
        // readdir returned, and runs on a node that can reach nothing.
        //
        // Not awaited: the node takes the image at its own place in a window, so
        // the fleet ends up holding it without every node fetching at the same
        // moment. A node that cannot reach the registry takes it from one that did,
        // which only works if they have it.
        volumeExecutor.startImagePrefetch();

        log.info('Reclaiming interrupted file operations...');
        await fileOperationRecovery.recoverInterruptedFileOperations().catch((error) => {
          log.error(`File operation recovery error: ${error.message}`);
        });
      }),
      runOwner('network', async () => {
        await capabilities.whenUp(['localDbPrepared', 'daemonReachable']);
        if (!addressIndexed) return;
        // Before the hash sync reads the flags and the retry windows.
        await untilSucceeds('App message flag repair', () => appMessageHashes.repairLostMessageFlags());
        await untilSucceeds('App message retry windows', () => appMessageHashes.restartRetryWindows());
        // Initialize app sync orchestrator and spawner
        const orchestrator = new AppSyncOrchestrator({
          blockEmitter: explorerService.getBlockEmitter(),
          // remoteCapabilities travels with the peer: the orchestrator picks which
          // signature form to send from it, and a projection without it reads as a
          // peer that claims nothing - so every request goes out in the legacy form
          // and every peer holding the sender to what it advertised refuses it.
          getEligibleSyncPeers: () => peerManager.getEligibleSyncPeers()
            .map((p) => ({
              key: p.key,
              connectionId: p.connectionId,
              remoteCapabilities: p.remoteCapabilities,
              send: (msg) => p.send(msg),
            })),
          // By key, unfiltered: the reconnect pull addresses a specific peer that
          // may not be a sync candidate yet (no reported uptime at add() time).
          getPeerByKey: (key) => {
            const p = peerManager.get(key);
            return p
              ? {
                key: p.key, connectionId: p.connectionId, remoteCapabilities: p.remoteCapabilities, send: (msg) => p.send(msg),
              }
              : null;
          },
          onPeerEvent: (event, cb) => peerManager.on(event, cb),
          offPeerEvent: (event, cb) => peerManager.removeListener(event, cb),
          isAboveThreshold: () => capabilities.isUp('peersAboveFloor'),
          isEnterprise: () => enterpriseNetwork.getCachedEnterpriseIdentity(),
          networkStateReady: () => networkStateService.waitStarted(),
          // The steady-state manifest refresh's apply half: catch up any running container whose
          // register advanced (a silently-missed update) to what it should be serving.
          catchUpRunningContent: () => contentSlotService.applyBehindContentApps(),
          fluxVersion,
          getScannedHeight: () => chainState.getScannedHeight(),
        });
        // Whether an arriving sync response is still wanted. THE ROUND ANSWERS IT.
        // Only the orchestrator knows what it asked of whom, and on which socket,
        // and what has since ended that request - a completion, a refusal, an
        // unverifiable chunk, a deadline, a close. The manager keeps a marks set in
        // step with it for the socket-level fast path, but the definition of the
        // question lives with the record, not with a copy of it.
        //
        // Per CONNECTION. A peer that reconnects keeps its ip:port while becoming a
        // different connection, so nothing arriving on the new one answers a request
        // written into the old one - asked by address, a stale view is counted as
        // this round's completion.
        peerManager.syncResponseWanted = (peerSocket) => orchestrator.isSyncResponseWanted(peerSocket);
        peerManager.syncArrivalWanted = (peerSocket) => orchestrator.isSyncResponseWanted(peerSocket);

        // The other half of the peer-gated fallback. The orchestrator stops a node
        // whose peer set keeps collapsing from ever reaching READY, which is silent;
        // this says so, and puts a node that does it repeatedly out of service. Same
        // two edges, read for a different purpose, so it subscribes for itself
        // rather than being another of the orchestrator's jobs.
        peerSetStabilityService.start({
          onPeerEvent: (event, cb) => peerManager.on(event, cb),
          offPeerEvent: (event, cb) => peerManager.removeListener(event, cb),
          isAboveThreshold: () => capabilities.isUp('peersAboveFloor'),
        });

        // Whether this node's calls to other nodes reach them. Started beside the
        // peer-set watch because it draws its observer from the same network state,
        // and like it the check says why a node is out rather than leaving it silent.
        outboundPathService.start();

        // Network policy, started here rather than at the top of boot because it needs both of
        // the things that only exist by now: mongo, to restore and re-verify the bundle this
        // node last held, and peers, to ask for anything newer. Its old position could reach
        // neither, which is why it could only ever fetch from github.
        //
        // Not awaited. Boot does not wait on policy and never did: the node comes up, serves its
        // API and keeps its containers running regardless. What waits is acquisition, through
        // `policyCurrent`, which is the one decision that must not be made on a guess.
        policyStore.setPeerTransport({
          // The peers worth asking. One that does not advertise the capability has no handler
          // for the ask, so including it would buy a deadline's wait and an unrecognised-type
          // warning in its log.
          capableKeys: () => peerManager.getPolicyCapablePeers().map((peer) => peer.key),
          // The only ask. A key that no longer resolves is a peer that left between connecting
          // and being asked, which is not an error.
          requestFrom: (key, seq, correlationId) => {
            const peer = peerManager.get(key);
            if (!peer) return Promise.resolve();
            return fluxCommunicationMessagesSender.requestPolicyFromPeer(peer, seq, correlationId);
          },
          announce: (seq) => fluxCommunicationMessagesSender.announcePolicySeq(seq),
          // The latched level: peerManager already defines "enough peers to gossip with" with
          // hysteresis (appSyncPeerThreshold 12 up, appSyncDegradedThreshold 4 down). A late
          // subscriber cannot see the edge it missed, which is what this accessor exists for -
          // and reading the level rather than keeping an edge of our own is why nothing here
          // needs re-arming when a peer set collapses and rebuilds.
          aboveThreshold: () => capabilities.isUp('peersAboveFloor'),
        });
        // Discovery has not started yet - it is fifty lines below - so the peer set is empty at
        // this point on every node, always. Nothing here asks peers or the source; both are
        // driven by the two subscriptions that follow, which is what makes peers-first true at
        // boot rather than only at the 24-hour tick. It is the whole difference between a node
        // that boots while github is down getting policy from the neighbour beside it and
        // getting none for a day.
        //
        // PER JOIN for the ASK. peerThresholdReached fires when the count first crosses
        // appSyncPeerThreshold and then never again unless the set has since fallen below
        // appSyncDegradedThreshold, so as a prompt to ask peers it is the wrong signal: a node
        // asks once, its peers have nothing either, and when one of them later obtains a bundle
        // nothing tells this node to ask again - its peer set never collapsed, so the edge never
        // re-arms. Measured on a three-node fleet: node 1 asked at 08:16:09, node 0 adopted at
        // 08:16:54, and node 1 held nothing thereafter. Every join re-arms the ask, and the join
        // that crosses the threshold is one of them.
        //
        // The key is the whole point: notePeerAvailable asks THAT peer and never the source.
        // A broadcast would have to be rationed, and a rationed ask cannot serve a node that is
        // merely behind.
        //
        // The orchestrator next door draws the same distinction for its sync pool, and for the
        // same reason: a latched edge says nothing about a pool that has changed since it fired.
        peerManager.on('peerConnected', (key) => policyStore.notePeerAvailable(key));
        // Both edges, because the store's decision is about the peer SET. A peer leaving takes
        // its answer with it, and a node waiting on one that has gone waits out a deadline for an
        // answer that cannot come.
        peerManager.on('peerDisconnected', (key) => policyStore.notePeerGone(key));
        // AND the threshold itself, which is written one line after the arrival that crosses it.
        // Without this the crossing arrival decides while the level still reads false, and a set
        // that stops exactly at the threshold has nothing left to re-trigger the decision.
        peerManager.on('peerThresholdReached', () => policyStore.noteThresholdReached());
        policyStore.start().catch((err) => log.error(`policyStore start error: ${err.message}`));
        capabilities.onUp('nodeMessageCapable', () => orchestrator.onMessageCapabilityChange(true));
        capabilities.onDown('nodeMessageCapable', () => orchestrator.onMessageCapabilityChange(false));
        if (capabilities.isUp('nodeMessageCapable')) orchestrator.onMessageCapabilityChange(true);
        // The peers this node declined while it could not answer are told when it can.
        capabilities.onUp('appStateSynced', () => fluxCommunicationMessagesSender.tellDeclinedAskersStateSyncReady());
        // A grantor referees from the records this orchestrator's sync delivers,
        // so it refuses to referee until the orchestrator is READY — the live
        // level, read per ask; fail-closed until this line runs.
        grantorController.registerSyncReadyProvider(() => orchestrator.state === APP_SYNC_STATES.READY);
        // A standing generation record ends the world a held term was granted
        // in; the holder hears it from the store the moment the record lands.
        messageStore.onGrantGenerationRecord(grantClient.noteGenerationRecord);
        // The mesh's ordinals are write-once grants on the founding committee;
        // the plane registers into the mesh's seam here, and until it does every
        // ordinal answer is the closed one.
        ordinalRegisterSeam.registerProvider(ordinalRegister.provider());
        // A delisted holder resolves to nobody: the seats this cell records whose
        // holders are not on the current list start their grace now (a reboot
        // must not read a long-gone holder as present), and a node back on the
        // list re-probes its own seats before trusting them — another node may
        // have founded on them while it was off the list. The confirmation
        // service's direct listener is the production hook; the bus is the
        // harness's.
        grantorController.seedDelistedHolders().catch((error) => log.warn(`delisted-holder sweep failed: ${error.message}`));
        capabilities.onUp('nodeMessageCapable', () => meshOrdinals.noteReturnFromUnreachability());
        if (capabilities.isUp('nodeMessageCapable')) meshOrdinals.noteReturnFromUnreachability();
        peerNotification.initialize();
        // Serve the flux-shutdownd drain socket (Arcane-only, best-effort).
        drainServer.start();
        appSpawner.initialize();
        appInstaller.setOnInstallComplete(() => peerNotification.checkAndNotifyPeersOfRunningApps());
        // a removed component's in-memory controller verdict dies with it - a
        // reinstalled g:/r: app must await a fresh election, not inherit a stale one
        appUninstaller.setOnComponentRemoved((id) => appReconciler.forgetDesiredState(id));
        // an app the registry stops listing is removed here and its removal told to peers
        localRemovalQueue.setRemover((appName) => appUninstaller.uninstallApplication(appName, { forceKill: true, skipGuard: true, broadcastRemoval: true }));
        // the node's address moved, so every app that survived it has to come up on
        // the new one - asked for durably here rather than driven from the network
        // layer, which sits underneath the reconciler and cannot require it
        fluxNetworkMonitor.setOnAddressChanged((apps, reason) => appReconciler.requestRestartOf(apps, reason));
        // route the reconciler's graceful stop-but-keep through flux-shutdownd on Arcane;
        // returns false off Arcane (or when the daemon is unavailable) so it stops locally
        appReconciler.setRequestGracefulStop((id, reason) => appShutdownCoordinator.requestGracefulStop(id, reason));
        // A committed spec fans out to both reactors: the spawner wakes when the
        // spec is one this node must INSTALL (self-gated to contention-free pinned
        // cases), and the spec reconciler converges an app this node already RUNS
        // (adoption is staggered inside it, removal acts promptly). Everything else
        // rides the per-block convergence pass.
        registryManager.setOnSpecStored((specDoc) => {
          appSpawner.notifySpecStored(specDoc);
          specReconciler.notifySpecStored(specDoc);
        });
        // An app leaving the list is removed from this node at once.
        appRegistry.onRemoved((name) => specReconciler.requestAppConvergence(name, { reason: 'left the registry' }));
        log.info('App Spawner initialized');

        fluxNetworkHelper.allowNodeToBindPrivilegedPorts();
        log.info('Node allowed to bind privileged ports');
        fluxCommunication.keepConnectionsAlive();
        log.info('Connections polling prepared');
        clockDrift.initClockOffsetCache();
        log.info('Clock offset cache initialized');
        // Remove existing watchtower container (replaced by native image update service)
        imageUpdateService.removeWatchtowerContainer();
        // Start native image update service (delayed start)
        // A check that lands before the policy gate opens refuses, and the next one is
        // six hours away - so the app runs on the image it has for that long over a
        // window measured in minutes. The interval is the fallback; the gate is when
        // the first check is actually able to do its work.
        setTimeout(() => {
          capabilities.whenUp('policyCurrent').then(() => {
            imageUpdateService.startImageUpdateService();
            log.info('Native image update service started');
          }).catch((error) => log.error(`Image update service start error: ${error.message}`));
        }, bootDelay(10 * 60 * 1000)); // 10 minutes after startup
        fluxNetworkMonitor.checkDeterministicNodesCollisions();
        // STARTED ON THE POLICY, NOT ON BOOT. The blocklist this enforces is a document in the
        // signed bundle, and the bundle is not resolved by the time this line runs. Started
        // here, its first tick reads nothing - and reading nothing is correctly refused rather
        // than taken for an empty list, because an unreadable blocklist releasing a node the
        // network deliberately DOSed is the failure that contract was written for. What it
        // costs is the interval: the next tick is twelve hours away and nothing brings it
        // forward, so a node on the blocklist goes unenforced for twelve hours per restart.
        capabilities.whenUp('policyCurrent')
          .then(() => appTamperingBlocklistService.start())
          .catch((err) => log.error(`appTamperingBlocklist start error: ${err.message}`));
        // Not awaited, and started ahead of setNodeGeolocation below on purpose: the
        // first tick reads geolocation from the db when there is one, and otherwise
        // decides nothing and retries until the lookup this boot has landed.
        //
        // Injected the same way nodeStatusMonitor is, and for the same reason: the
        // app list is read from a query service deep enough in the lifecycle graph
        // that requiring it here would put geolocation and the network helper on
        // that load path. Removing the app is not this service's job - the single
        // give-up-an-app pass in appOperations does that.
        residentialNodeDosService.start({
          installedAppsFn: appQueryService.installedApps,
        }).catch((err) => {
          log.error(`residentialNodeDos start error: ${err.message}`);
        });
        uplinkService.start();
        log.info('Flux checks operational');
        fluxCommunication.initializeDiscovery();
        daemonUsageReporter.start();
        if (config.get('fluxapps.discoveryAutostart') !== false) {
          fluxCommunication.startDiscovery();
          log.info('Flux Discovery started');
        }
        // Awaited: generating an identity rewrites config/userconfig.js, and that
        // write is not atomic - a reload landing inside it leaves the process with
        // no userconfig.initial at all. A node that already has an identity returns
        // from here immediately, so this costs the fleet nothing.
        await pgpService.generateIdentity();
        log.info('PGP service initiated');
        // Ensure watchdog is installed and running on legacy OS (non-ArcaneOS) nodes
        watchdogService.ensureWatchdogRunning().catch((error) => {
          log.error(`Watchdog service error: ${error.message}`);
        });
        log.info('Watchdog service check initiated');
        networkStateService.start(
          { stateEmitter: explorerService.getBlockEmitter() },
        );
        cacheManager.logCacheSizesEvery(600_000);
        fluxCommunication.logSocketsEvery(600_000);

        // Uncomment for network interface debug traffic stats. Will move this
        // to part of the 'debug' setting in a future pull (and auto fetch the interface)

        // const throughput = new throughputLogger.ThroughputLogger(
        //   (result) => console.log(result),
        //   { intervalMs: 60_000, matchInterfaces: ['ens18'] },
        // );

        // await throughput.start();

        setTimeout(async () => {
          log.info('Rechecking firewall app rules');
          await fluxNetworkHelper.purgeUFW();
        }, bootDelay(30 * 1000));
        setTimeout(() => {
          appController.stopAllNonFluxRunningApps();
          // Best effort during boot — the reconciler starts monitoring per app as it settles.
          monitoringOrchestrator.startMonitoringOfApps(null).catch((error) => log.error(error));
        }, bootDelay(1 * 60 * 1000));
        // Resolve this node's enterprise identity once, up front. The key comes off disk and
        // policy arrives on an event, so this settles at boot rather than on a timer; the
        // interval is the fallback for a config that cannot be read at all. Once cached, hot
        // paths (spawn loop) read it synchronously via getCachedEnterpriseIdentity() with no
        // network call and no throws.
        const identityReady = enterpriseNetwork.scheduleIdentityResolution();

        // Image-cache boot bookkeeping needs the DB rebuilt (records live in
        // localzelapps) and the identity resolved (cleanupDeauthorizedOwners reads
        // the allowed-owner list, null until then). A separate block (not nested in
        // startDbDependentServices) so this pure DB-record bookkeeping runs
        // concurrently with — not behind — that function's heavy app work.
        const runImageCacheBootMaintenance = async () => {
          await capabilities.whenUp('appRegistryConsistent');
          await identityReady;
          await imageCacheMaintenance.runBootReconcile();
        };
        if (imageCacheEnabled) {
          runImageCacheBootMaintenance().catch((err) => log.error(`imageCache - boot maintenance error: ${err.message}`));
        }

        // Services that read from zelappsinformation wait for the orchestrator
        // to finish rebuilding it rather than guessing a setTimeout delay.
        const startDbDependentServices = async () => {
          await capabilities.whenUp('appRegistryConsistent');
          log.info('DB ready - starting db-dependent services');
          // Keep the iplocation table fresh. The cached copy is already back - restoreCachedTable ran with the schema prep above - so
          // what starts here is the fetch loop, whose ingest is the half worth
          // keeping clear of the rebuild that just finished. Detached; placement
          // degrades to /16 arithmetic without a table.
          ipLocationSync.startSync().catch((err) => log.error(`ipLocationSync start error: ${err.message}`));
          unregisteredEnterpriseCleanup.removeUnregisteredEnterpriseApps()
            .catch((error) => log.error(`Unregistered enterprise cleanup failed: ${error.message || error}`));
          // Warm the marketplace template cache (best-effort; cache-miss fetch covers any gaps).
          marketplaceTemplateCache.bootstrapCache().catch((error) => log.error(error));
          specReconciler.requestFullConvergence({ reason: 'boot' });
          // Driven by the policy bundle from here: a pass when the gate opens and on every
          // change while it is open. Nothing waits on it.
          imageManager.startComplianceSweeps();
          // Backstop the flux-shutdownd plan store against anything missed while
          // fluxos was down (Arcane-only, best-effort).
          appOperations.shutdownPlanResync().catch((error) => log.error(error));
          // Detached, and started once this node knows which side of the enterprise split it
          // is on: judged before that, every sweep would fail on the identity it cannot read.
          // From there it follows the policy - a pass when the gate opens and on every change
          // while it is open - since an owner granted or revoked after boot is not visible to
          // a sweep that ran once.
          identityReady.then(() => enterpriseNetwork.startOwnershipSweeps());
          // Detached: from the boot gate settling, once per cycle in this node's
          // own refresh slot. Nothing waits on it.
          portManager.refreshPortsInSlot();
          // Detached: one pass per start, once the boot gate has settled and in
          // this node's own slot. Nothing waits on it.
          portManager.removeStaleUpnpMappings();
        };
        startDbDependentServices();
        log.info('Starting setting Node Geolocation');
        geolocationService.setNodeGeolocation();
        setTimeout(() => {
          const zmqport = config.get('daemon.zmqport');
          log.info(`Ensuring zmq is enabled for fluxd on port: ${zmqport}`);
          try {
            systemService.enableFluxdZmq(`tcp://127.0.0.1:${zmqport}`);
          } catch (err) {
            log.error(err);
          }
        }, bootDelay(20 * 60 * 1000));
        setTimeout(() => {
          appInspector.checkApplicationsCpuUSage(globalState.appsMonitored, appQueryService.installedApps);
          setInterval(() => {
            appInspector.checkApplicationsCpuUSage(globalState.appsMonitored, appQueryService.installedApps);
          }, cpuCheckIntervalMs);
        }, bootDelay(cpuCheckIntervalMs));
        setTimeout(() => {
          // appsService.checkForNonAllowedAppsOnLocalNetwork();
          availabilityChecker.checkMyAppsAvailability(
            dosState,
            portsNotWorking,
            portManager.failedNodesTestPortsCache,
          );
        }, bootDelay(3 * 60 * 1000));
        // Start the syncthing/masterSlave deciders once boot container state has settled
        // (the same AsyncGate the reconciler starts on), not after a fixed delay. Each
        // decider self-gates per cycle on its own prerequisites (mounts, syncthing health,
        // own-IP, FDM), so an early start is safe - it skips and retries until ready.
        capabilities.whenUp('bootReconcileDecided').then(() => {
          // Detached: images nothing wants, once boot has settled what runs.
          imageReaper.pruneUnusedImages().catch((error) => log.error(`imageReaper - ${error.message}`));
          // The syncthing decider is declare-only: it writes desired run-state and
          // data-state (via appReconciler) and enqueues; the reconciler is the sole
          // actuator that stops, starts, and wipes - inside its per-key single-flight,
          // so a start can never race a data wipe.
          syncthingMonitor.syncthingApps(
            globalState,
            () => globalState,
          ); // rechecks syncthing configuration each cycle
          appOperations.startActiveStandbyCoordinator();
          setTimeout(() => {
            appEnforcement.monitorSharedDBApps();
          }, 60 * 1000);
        });
        // Hash sync and spawner startup are now managed by the AppSyncOrchestrator (event-driven)
        orchestrator.start(await bootContextRead);
        log.info('AppSyncOrchestrator started');
        setInterval(async () => {
          // The level-triggered backstop for everything the per-block pass is asked for.
          await specReconciler.requestFullConvergence({ reason: 'backstop' });
          // The compliance sweep removes pinned images out of band, so cache records are
          // reconciled against docker on this interval.
          if (imageCacheEnabled) {
            await imageCacheMaintenance.reconcileOrphanedRecords()
              .catch((err) => log.error(`imageCache - orphan reconcile error: ${err.message}`));
          }
        }, imageComplianceIntervalMs);
        // Cold-image reaper (ALL nodes — deliberately NOT gated on imageCacheEnabled): reclaim
        // unused tagged images. Delayed first run so docker has loaded its container objects, then
        // daily. Also triggered at the end of every image update (imageUpdateService).
        setTimeout(() => {
          imageReaper.pruneUnusedImages().catch((err) => log.error(`imageReaper boot run error: ${err.message}`));
          setInterval(() => {
            imageReaper.pruneUnusedImages().catch((err) => log.error(`imageReaper error: ${err.message}`));
          }, imageReaperIntervalMs);
        }, bootDelay(10 * 60 * 1000));
        appJanitor.start();
        // The mesh sweep: membership, certificates (aged-replacement promotion
        // rides it), the impersonation detector. Dormant on a node running no
        // mesh app.
        meshReconciler.start();
        // The founder flip evaluator: tracks sustained committee rot per world
        // and photographs the new basis at its grid height (8.5). Dormant on a
        // fleet with standing committees.
        foundingCommittee.startFlipEvaluator();
        // Re-issue managed backend-TLS leaves before their 30-day life runs out
        // (dormant on a node running no verify:required app).
        backendTlsRenewal.start();
        setTimeout(() => {
          daemonHealthMonitor.checkDaemonHealthAndCleanup();
          setInterval(() => {
            daemonHealthMonitor.checkDaemonHealthAndCleanup();
          }, bootDelay(15 * 60 * 1000));
        }, bootDelay(5 * 60 * 1000));
        // Gated for the same reason as the image updater: this pass redeploys on a
        // storage violation, and one that runs before policy refuses and re-arms
        // thirty minutes out. It re-arms itself from then on, so only the first run
        // needs the gate.
        setTimeout(() => {
          capabilities.whenUp('policyCurrent').then(() => appEnforcement.enforceWritableLayerLimit(
            appsStorageViolations,
          )).catch((error) => log.error(`Storage space check error: ${error.message}`));
        }, bootDelay(20 * 60 * 1000));
        setInterval(() => {
          backupRestoreService.cleanLocalBackup();
        }, bootDelay(25 * 60 * 1000));
      }),
    ]);
  } catch (e) {
    log.error(e);
    setTimeout(() => {
      startFluxFunctions();
    }, 15_000);
  }
}

module.exports = {
  startFluxFunctions,
  startRouterAddressUpkeep,
  prepareDatabaseSchema,
  wireServices,
  // testing exports
  dosState,
};
