// eslint-disable-next-line prefer-const
let userconfig = require(require('../runtimePaths').userconfigPath());
const volumeToolsImage = require('./volumeToolsImage.json');
const networks = require('./networks');

// The Flux network this node runs on. Every network-dependent value below comes
// from its profile; a network with no usable profile stops FluxOS here, at load.
const network = userconfig.initial.network ?? 'mainnet';
const net = networks.profileFor(network);

const dbPrefix = '';

module.exports = {
  network,
  loglevel: 'debug', // severity ordering specified by RFC5424
  testEventStream: false,
  system: {
    bootIdPath: '/proc/sys/kernel/random/boot_id',
    heartbeatIntervalMs: 30_000,
    bootSyncTimeoutMs: 300_000,
    bootDaemonTimeoutMs: 300_000,
    bootAppsReconcileTimeoutMs: 300_000,
  },
  peers: {
    wsPingIntervalMs: 15_000,
    wsMaxMissedPongs: 3,
  },
  confirmation: {
    pollIntervalMs: 30_000,
    daemonStaleMs: 7_500_000,
    // Post-PON a node must re-confirm between 500 and 640 blocks after its last
    // confirmation — fluxd's FLUXNODE_CONFIRM_UPDATE_MIN_HEIGHT_V3 and
    // FLUXNODE_CONFIRM_UPDATE_EXPIRATION_HEIGHT_V4. Expiry is a height, not a
    // duration; the block interval only estimates it when the chain view is gone.
    confirmExpirationBlocks: 640,
    confirmWindowOpensBlocks: 500,
    blockIntervalMs: 30_000,
  },
  server: {
    allowedPorts: [16_127, 16_137, 16_147, 16_157, 16_167, 16_177, 16_187, 16_197],
    apiport: 16_127, // homeport is -1, ssl port is +1
    fluxNodeServiceAddress: '169.254.43.43',
    fluxDnsdServiceAddress: '169.254.43.53', // the mesh resolver (flux-dnsd), beside the node service on loopback

  },
  fluxadm: {
    // ed25519 public keys granted maintenance SSH access on legacy nodes via a
    // dedicated hardened sshd instance on apiport - 5. Nodes reconcile
    // authorized_keys to exactly this list, so rolling a key is a normal
    // FluxOS release. An empty list disables the feature and revokes any
    // previously installed access.
    sshAuthorizedKeys: [
      'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIIfVQ1HBlOYD61OEzV19gSWPG6yVWvz+TyHXflXIHsPg fluxadm-legacy',
    ],
  },
  // A thread of a process FluxOS depends on that stays in the kernel without
  // running for one interval holds the node back from new placements, and for
  // stuckIntervals intervals takes it out of service until it reboots. Its apps
  // are then asked to stop all at once, and whatever of them can still run after
  // stopWindowMs is killed: longer than the slowest removal of a component seen on
  // the fleet (39 s), which stops it first.
  hostStall: {
    readIntervalMs: 5 * 60 * 1000,
    stuckIntervals: 6,
    stopWindowMs: 60 * 1000,
  },
  // The least time between two fetches of the node list: under the 30 s block
  // time, so the list refreshes on every block.
  networkState: {
    minFetchIntervalMs: 25_000,
  },
  // A node that keeps going out of service is held out longer each time. Its
  // episodes are counted over the last windowBlocks; a 1st or 2nd keeps it from
  // new apps for quarantineBlocks once back in service, the 3rd holds it out for
  // shortHoldBlocks and then from new apps for heldQuarantineBlocks, and the 4th
  // and later hold it out for longHoldBlocks. 120 blocks is one hour of 30 s blocks.
  dosRecurrence: {
    windowBlocks: 2880,
    quarantineBlocks: 120,
    heldQuarantineBlocks: 720,
    shortHoldBlocks: 720,
    longHoldBlocks: 2880,
  },
  database: {
    url: '127.0.0.1',
    port: 27_017,
    // How long one round trip, or the wait for a pooled connection, may take
    // before the call fails. callTimeoutMs bounds every call on the main client:
    // over four times the slowest healthy round trip seen on the fleet.
    // maintenanceCallTimeoutMs bounds the client for the named long operations:
    // index builds, the explorer restore's deletes and the registry rebuild.
    // quickCallTimeoutMs bounds every step of a call on the client for callers
    // that cannot wait long (dbHelper.onQuickClient), finding the server
    // included. A local write takes milliseconds.
    callTimeoutMs: 60 * 1000,
    maintenanceCallTimeoutMs: 15 * 60 * 1000,
    quickCallTimeoutMs: 5 * 1000,
    // The database is suspect, and the node takes on no new apps, once
    // suspectRoundTrips round trips have run out within suspectWindowMs. It stops
    // being suspect suspectWindowMs after the last one.
    suspectRoundTrips: 4,
    suspectWindowMs: 30 * 60 * 1000,
    local: {
      database: `${dbPrefix}zelfluxlocal`,
      collections: {
        loggedUsers: 'loggedusers',
        activeLoginPhrases: 'activeloginphrases',
        activeSignatures: 'activesignatures',
        // a login's signature, read by the login websocket for the first minute
        // after the login; a login row never holds it
        loginSignatures: 'loginsignatures',
        geolocation: 'geolocation',
        benchmark: 'benchmark',
        appTamperingEvents: 'apptamperingevents',
        nodeStartupTracker: 'nodestartuptracker',
        nodeIdentity: 'nodeidentity', // node runtime state generated/discovered by FluxOS: the PGP keypair and the last-known external IP
        policyDocuments: 'policydocuments', // last-known-good network policy documents, so an unreachable source does not drop enforcement
        ipRanges: 'ipranges', // the IP location baseline, one document per allocated range, rebuilt and swapped in whole
        nodeLocations: 'nodelocations', // per-node view derived from the baseline, invalidated when a new baseline lands
        ownAddress: 'ownaddress', // the address this node last adopted as its own, and the one it moved from
        dosRecurrence: 'dosrecurrence', // the heights of this node's recent DOS episodes, and the holds they put on it
        upnpMappings: 'upnpmappings', // every UPnP mapping this node asked its router for and has not seen removed
        syncthingDroppedDevices: 'syncthingdroppeddevices', // each device this node took out of an app folder and has not added back
        unannouncedRemovals: 'unannouncedremovals', // removals this node could not announce when it made them, until their location row would have expired
        quorumGrants: 'quorumgrants', // the grantor's per-key register: promised epochs and accepted grants, journaled before any reply
        fileOperations: 'fileoperations', // in-flight file operations: the container and staging directory each one owns, so boot recovery can tell a live operation from a previous process's debris
        foundingCommittees: 'foundingcommittees', // the materialized founding committee per mesh app: the photo, not the album
      },
    },
    daemon: {
      database: `${dbPrefix}zelcashdata`,
      collections: {
        scannedHeight: 'scannedheight',
        fluxnodeAddresses: 'fluxnodeaddresses',
        appsHashes: 'zelappshashes',
      },
    },
    appslocal: {
      database: `${dbPrefix}localzelapps`,
      collections: {
        appsInformation: 'zelappsinformation',
        appsRuntimeState: 'zelappsruntimestate', // node-local per-component controller state: desiredState, restartHistory (crash backoff), last exit
        appsPlacements: 'zelappsplacements', // when this node took each app it holds, kept through redeploys
        pendingAppTeardowns: 'zelappspendingteardowns', // durable owed-teardown records: the crash-safe handoff between the removal prelude and the deferred destructive teardown
        cachedImages: 'cachedimages', // enterprise image cache: owner-pinned docker images (the durable pin the uninstall retention gate + per-fluxId quota consult)
        playgroundSessions: 'playgroundsessions', // node-local, never gossiped: one sealed+signed record per playground session, self-reaping on its retention TTL
      },
    },
    appsglobal: {
      database: `${dbPrefix}globalzelapps`,
      collections: {
        appsMessages: 'zelappsmessages', // storage for all flux apps messages done on flux network
        appsInformation: 'zelappsinformation', // stores actual state of flux app configuration info - initial state and its overwrites with update messages
        appsTemporaryMessages: 'zelappstemporarymessages', // storages for all flux apps messages that are not yet confirmed on the flux network
        appsHeldMessages: 'zelappsheldmessages', // temp app messages received and not yet checked
        appsMessagesStaging: 'zelappsmessagesstaging', // messages fetched from peers in bulk, held until this node has verified them
        appsInstallingLocations: 'appsinstallinglocations', // stores install location of flux apps as documents containing name, ip, obtainedAt
        limitCounterRecords: 'limitcounterrecords', // gossiped record of one caller's use of a limited feature, keyed by the counter's hash; self-reaping on its own endsAt
        appsInstallingErrorsLocations: 'appsInstallingErrorsLocations', // stores install errors location of flux apps as documents containing name, hash, ip, obtainedAt
        appStateEvents: 'appstateevents', // event log for running app state (apprunning, sigterm, appremoved, evicted)
        appsInstallingBroadcasts: 'fluxappinstallingbroadcasts', // stores signed appinstalling broadcasts for sync
        appsInstallingErrorsBroadcasts: 'fluxappinstallingerrorsbroadcasts', // stores signed appinstalling error broadcasts for sync
        appContentManifests: 'appcontentmanifests', // latest owner-signed content-slot manifest per app (one doc per app, version-monotonic)
        appsIngressAttestations: 'appingressattestations', // node-signed record of where a register/update entered the network (keyed by hash+node); fluxteam-only
        appsIngressAttestationDigests: 'appingressattestationdigests', // materialized per-bucket digests of the confirmed ingress set, for O(K) reconcile
      },
    },
    marketplace: {
      database: `${dbPrefix}marketplace`,
      collections: {
        templates: 'marketplacetemplates', // local cache of v9 marketplace templates (keyed by uuid+templateVersion), fetched from the marketplace v2 API
      },
    },
    chainparams: {
      database: `${dbPrefix}chainparams`,
      collections: {
        chainMessages: 'chainmessages',
        priceMessages: 'pricemessages',
        rateMessages: 'ratemessages',
        priceModifierMessages: 'pricemodifiermessages',
        oracleKeyMessages: 'oraclekeymessages',
        marketplacePricingMessages: 'marketplacepricingmessages',
        policyGroupMessages: 'policygroupmessages',
      },
    },
  },
  // Log verbosity (pino level names: error/warn/info/debug). Where systemd
  // runs fluxos, stdout is the one sink and journald owns storage; elsewhere
  // a rolling fluxos.N.log is written beside the checkout, and logConsole
  // additionally mirrors NDJSON to stdout (dev + the test harness — humans
  // pipe through pino-pretty).
  logLevel: 'info',
  logConsole: false,
  upnp: {
    gatewayUrl: '',
    nodeIp: '',
    // The stale-mapping cleanup's wall-clock cycle, eight slots long: a node runs
    // its cleanup once per start, in the slot its api port's tens digit names, and
    // the slot is the pass's whole budget (upnpService.removeStaleMappings).
    cleanupCycleMs: 10 * 60 * 1000,
    // a removal of this node's own mapping the router refuses is asked again
    // after this long, the wait doubling up to removalRetryMaxMs
    removalRetryFirstMs: 30 * 1000,
    removalRetryMaxMs: 60 * 1000,
    // A UPnP node whose router does not answer its verification, or does not take
    // its own ports, asks again after this long, the wait doubling up to
    // verifyRetryMaxMs, until the router does (upnpService.startMapping).
    verifyRetryFirstMs: 10 * 1000,
    verifyRetryMaxMs: 120 * 1000,
    // The lease a test mapping is made with on a router that keeps one, so a
    // mapping the router took after this node stopped waiting for its answer
    // goes when the lease ends. Longer than a test holds its mapping: two
    // protocols, each up to three router requests of the client's 10 s
    // (upnpRouter.mapProtocol), then the port test's 10 s question to a peer
    // (availabilityChecker.checkMyAppsAvailability) - under 100 s.
    testMappingLeaseS: 3 * 60,
    // The lease long-lived mappings (the node's own ports, each app's) are made
    // with on a router that renews a lease when the mapping is added again
    // (upnpService.learnLeaseRenewal), so the mappings of a node that stops go
    // when it last refreshed them plus this. A refresh
    // (fluxapps.portRestoreIntervalMs) leaves a mapping made since the last one
    // (portReconciler.wantedMaps), so a renewed mapping has three refreshes
    // inside its lease and a new one two.
    longLivedLeaseS: 35 * 60,
    // The lease learnLeaseRenewal tests with: renewed halfway through, looked up
    // 10 s after it would have ended - before the renewed lease ends only while
    // half of this is longer than those 10 s.
    renewalTestLeaseS: 60,
    // How long one turn on the router may run (portReconciler.onRouter): a turn
    // is a few requests, each answered in milliseconds by nearly every router.
    turnLimitMs: 60 * 1000,
  },
  benchmark: {
    host: '127.0.0.1',
    port: net.benchmark.port,
    rpcport: net.benchmark.rpcport,
  },
  daemon: {
    host: '127.0.0.1',
    chainValidHeight: net.daemon.chainValidHeight,
    port: net.daemon.port,
    rpcport: net.daemon.rpcport,
    initialHeaderFloor: net.daemon.initialHeaderFloor,
    chainSubdir: net.daemon.chainSubdir,
    zmqport: 16_123,
    subscriptions: {
      // Shallow on purpose: falling behind becomes a sequence gap, and the gap
      // handlers resync from one RPC call. A deep queue would hide the stall.
      receiveHighWaterMark: 400,
      // fluxd answers ZMTP heartbeats but never initiates them, so this side decides
      // how quickly a socket that is open but dead gets noticed. Worst case is the
      // interval plus the timeout, because a peer can die immediately after the last
      // reply and nothing arms the timer until the next ping. 25s keeps that inside
      // one block, so a dead stream costs at most one delta, which the gap path
      // recovers. Lower still would start to be within reach of a badly loaded host,
      // and a teardown is not free: it resyncs from a full snapshot.
      heartbeatIntervalMs: 5000,
      heartbeatTimeoutMs: 20_000,
      reconnectIntervalMs: 500,
      reconnectMaxIntervalMs: 15_000,
      connectTimeoutMs: 3000,
      // Blocks are ~30s, so this is three missed in a row before we spend an RPC.
      silenceThresholdMs: 90_000,
      probeIntervalMs: 30_000,
      // Push carries the tip every block; this only keeps `headers` honest, which push
      // cannot supply — a post-IBD daemon still catching up publishes a block per
      // connection and would otherwise read as synced.
      headerRefreshIntervalMs: 300_000,
      livenessCheckIntervalMs: 10_000,
      // One aggregate line rather than one per block. Long enough that a healthy node is
      // quiet, short enough that the numbers still mean something when read after the fact.
      usageReportIntervalMs: 300_000,
      // Ten blocks at ~30s. Past this nothing recent has arrived from either the
      // socket or RPC, so the tip we hold is no longer evidence about the chain.
      chainStaleAfterMs: 300_000,
      // Shortest gap between two rebuilds caused by reconnecting. A rebuild is a full
      // snapshot, and libzmq reconnects from half a second, so a flapping link would
      // otherwise pay for one per flap. Safe to skip: a delta against a stale view
      // does not chain, and one that does not chain forces the rebuild anyway.
      reconnectResyncMinIntervalMs: 30_000,
    },
  },
  minimumFluxBenchAllowedVersion: '6.2.0',
  minimumFluxOSAllowedVersion: '8.22.0',
  // The NodeJS this process runs on. Below the floor a node fails whichever
  // paths need what the runtime lacks, one at a time and silently, instead of
  // reporting itself unfit. Unset allows: the check runs bare in
  // startFluxFunctions, whose catch re-enters it.
  minimumNodeJsAllowedVersion: '24.14.1',
  minimumSyncthingAllowedVersion: '2.0.10',
  // The Docker a node runs: the oldest release FluxOS supports. 28.0 rewrote
  // Docker's networking rules and its patch releases fixed them; 28.1.1 is the
  // oldest release the fleet runs in numbers.
  minimumDockerAllowedVersion: '28.1.1',
  // The MongoDB a node runs: the oldest release FluxOS supports. From 6.0 a
  // $group or $sort past the memory limit spills to disk rather than failing,
  // which the registry rebuild and the duplicate merges at boot rely on; the
  // patch level is the oldest 6.0 release the fleet runs in numbers.
  minimumMongoDbAllowedVersion: '6.0.27',
  fluxTeamFluxID: net.fluxTeamFluxID,
  fluxSupportTeamFluxID: net.fluxSupportTeamFluxID,
  deterministicNodesStart: 558_000,
  fluxapps: {
    latestSupportedSpecVersion: 8, // version changes on app updates must target this version
    // reconciler crash-recovery backoff: ladder of waits between restart attempts,
    // and the run length that counts as stable (resets the ladder)
    crashBackoffDelaysMs: [0, 30_000, 300_000, 900_000, 1_800_000],
    crashBackoffStableRunMs: 600_000,
    // how long a container must stay up to count as having run on this node
    firstRunProofMs: 60_000,
    // Backstop for images whose entrypoint discards the payload's exit status.
    // A clean exit proves nothing, so for those images restart RATE is the only
    // fault evidence left and this is the only thing that ever paces them.
    // This many automatic restarts inside the window is treated as a crash and
    // enters the ladder above, which reaches anything restarting closer together
    // than window/count - 60s apart at these values. Slower is deliberately left
    // alone: Palworld's segfault-restart cycle is ~77s at its worst, and coming
    // straight back is better for the customer than being paced.
    // Keep the window wider than the reconciler's retry interval times this
    // count. A container that fails to START never ran, so it is never a fault
    // and never walks the ladder directly - it reaches it only by filling this
    // window, and a window narrower than that retries forever.
    // Counted as restarts ALREADY RECORDED, so at 5 the sixth restart is the one
    // that earns a rung and the seventh is the first one held back.
    restartBurstCount: 5,
    restartBurstWindowMs: 300_000,
    // How long a finished operation stays readable at /apps/operations/:jobId,
    // and how long a client is told to wait between polls while one runs. A
    // RUNNING job never expires - only terminal ones are retained on a clock.
    // Shared by EVERY endpoint that answers 202, not just one of them.
    operationRetentionMs: 60 * 60 * 1000,
    operationRetryAfterSeconds: 2,
    // File operations on an app's volume, each run in a throwaway container.
    volumeOperations: {
      // The tag is the NAME and the id is the PROOF, and they rotate together.
      //
      // In their own file because the harness reads them too, and reads them
      // from here rather than repeating them: a rebuilt image must not leave
      // the harness testing something the fleet does not run.
      //
      // A tag alone decides nothing: it is mutable at the registry, and one
      // inside an image a peer hands over is whatever that peer wrote in it. So
      // what a node runs is decided by the image id - the digest of the image's
      // own config - which is checked on every path, whether the image arrived
      // from the registry, from a peer, or was already here. An id is per
      // architecture, hence one for each.
      //
      // ROTATING THIS MEANS CHANGING BOTH, which is why they sit together. An
      // id belongs to a specific build: the same commit rebuilt under a new tag
      // carries different labels and therefore a different id. Read them from
      // the release that published the tag, never from a previous one. A tag
      // moved without its ids is refused by every node, loudly, which is the
      // right direction to fail in but is not something to discover during a
      // rollout.
      //
      // It also means rotating the image needs a FluxOS release, which is
      // deliberate rather than a limitation to work around. What the image does
      // is coupled to the code that drives it - the staging names it creates are the
      // ones swept here, so a change to one is a change to both - and the
      // alternative,
      // publishing the pin where the fleet reads policy, would let a merge
      // choose the program every node runs as root over an app's volume, with
      // no staged rollout. The urgency that would buy is small: the container
      // has no network, a read-only rootfs, every capability dropped but three,
      // and one volume mounted, so a CVE in what it packages is not reachable
      // the way one in a network-facing service is.
      //
      // What the image DOES is proven in its own repository, not here: the
      // ceiling, the link refusal, discarding staging, the atomic exchange the
      // publish is made of, and the signal handling all have tests there
      // that run in a container configured exactly as this one configures it,
      // on both architectures. Nothing in this repository can exercise them,
      // and a reviewer looking only here should not conclude they are
      // unexercised.
      ...volumeToolsImage,
      // One per app stops a single owner monopolising a node; the node-wide cap
      // stops the disk being saturated by several at once. A reached limit is
      // refused rather than queued - a queued request waits silently behind
      // someone else's long copy until an intermediate proxy kills it.
      // How widely the fleet's registry fetch is spread. Only the registry is
      // spread: it is the one place every node reaches at once, where asking
      // peers costs the fleet nothing it does not already have. Configurable so
      // a test fleet can watch a window it would otherwise sit inside of.
      prefetchWindowMs: 6 * 60 * 60 * 1000,
      maxConcurrentPerApp: 1,
      maxConcurrentPerNode: 4,
      // How long an operation may make NO progress before it is stopped. Not a
      // limit on how long it may run: moving a hundred gigabytes legitimately
      // outruns any wall clock short enough to be useful, and a fixed ceiling
      // cannot tell that from a wedged container. The volume's own usage is
      // read every tick anyway, so "has this written or deleted anything at
      // all recently" is free and is the question actually worth asking.
      // Generous, because a slow disk under load is not a stuck one.
      stallTimeoutMs: 10 * 60 * 1000,
      // The floor an upload has to keep to count as still sending. Bytes from
      // the caller are the only evidence a slow upload is alive - it moves no
      // whole filesystem block for minutes, so the volume reads as idle - but
      // the evidence has to be a RATE. Treating any byte at all as progress
      // lets one byte per window hold a slot until the request itself times
      // out two hours later, and four of those block every file operation on
      // the node for every app on it.
      //
      // Set where a caller below it could not finish anyway: 64 kbit/s carries
      // ~58MB in the two hours server.requestTimeout allows, so this mostly
      // writes down a limit that already exists. It clears the worst usable
      // mobile link by a wide margin and sits thousands of times above the
      // trickle it is here to stop.
      minUploadBitsPerSecond: 64 * 1000,
      // Bounds a runaway archive. How much can be WRITTEN is already capped by
      // the size of the volume itself.
      memoryBytes: 512 * 1024 * 1024,
      pidsLimit: 256,
      // One core per operation. tar and zip are single-threaded, so this mostly
      // writes down what they already use - what it bounds is the tool that is
      // not: anything in the image that spawns workers has pidsLimit's worth of
      // processes to do it with, and without a quota one operation takes every
      // core the node has. The worst case across the pool is
      // maxConcurrentPerNode cores, and contention inside it is settled by
      // CpuShares in the executor's HostConfig: file operations yield to the
      // applications, which are the tenants the node is for.
      cpuCores: 1,
      // How long a cancelled operation is given to stop of its own accord. The
      // container is sent SIGTERM, which flux-op traps to stop the command and
      // reclaim its staging directory; only after this does docker escalate to
      // SIGKILL, which reaches neither - the executor's own deferred reclaim
      // then removes what was staged. Long enough to remove a large staging
      // tree, short enough that a cancel still feels like one.
      cancelGraceSeconds: 15,
      // How often a running operation is looked at: one tick reports that it is
      // alive, notices a cancellation, and reads how far it has got. Nothing is
      // holding a request open to receive any of it - the endpoints answered 202
      // before the work began - so this is the resolution of a poll, not a
      // keepalive.
      progressIntervalMs: 2000,
      // The free space an operation writing into staging leaves the
      // application. Below it the operation is stopped and its staging
      // reclaimed. It is read every progressIntervalMs, so it has to cover what
      // the operation and the application can write between two reads: 64 MiB
      // is 32 MB/s from each over one 2 s tick.
      minFreeBytes: 64 * 1024 * 1024,
    },
    // network-detach heal windows: in-pass confirm settle, wall-clock persistence a
    // detach must show before the destructive heal, re-check pace while the app's
    // network is missing, and the post-start attachment verify
    networkHealConfirmMs: 3000,
    networkHealDetachedPersistMs: 60_000,
    networkHealPrunedRetryMs: 300_000,
    postStartVerifyMs: 30_000,
    // install converge-wait (reconciler): roll an install back after this many
    // failed start attempts (a COUNT, not a clock); the backstop only stops the
    // caller hanging and never rolls back.
    convergeFailAttempts: 3,
    convergeBackstopMs: 300_000, // 5 min
    // cap on a reconciler recreate's provisioning (registry verify + image pull): a
    // transient (could-not-ask) registry failures pace their re-ask on this;
    // the verification cache and the spawner's back-off both key on it, so the
    // worst-case stacked bench is 2x this value
    registryTransientBackoffMs: 120_000,
    // absolute ceiling on a recreate's provision - the stall detector owns the
    // dead-registry case, so this only guards the residual non-pull steps (a
    // sick disk mid volume-create, a hung docker create) from wedging the
    // component's reconcile single-flight; generous so no live pull ever hits it
    recreateProvisionCapMs: 900_000,
    price: net.fluxapps.price,
    fluxUSDRate: 0.6,
    usdprice: {
      height: -1, // height from which price spec is valid
      cpu: 0.15, // per 0.1 cpu core,
      ram: 0.05, // per 100mb,
      hdd: 0.02, // per 1gb,
      minPrice: 0.01, // minimum price that has to be paid for registration or update. Flux listens only to message above or equal this price
      port: 2, // additional price per enterprise port
      scope: 4, // additional price for application targetting specific nodes, private images
      staticip: 2, // additional price per application for targetting nodes that have static ip address
      fluxmultiplier: 0.95, // discount given if payed with flux 1 would be 0%
      multiplier: 1, // multiplier in case we want to increase prices globaly
      minUSDPrice: 0.99, // min. usd price that can be paid with stripe/paypal.
    },
    teamSupportAddress: net.fluxapps.teamSupportAddress,
    usersToExtend: net.fluxapps.usersToExtend,
    // restartAlwaysOwners removed — all containers use restart policy 'no', FluxOS manages startup
    appSpecsEnforcementHeights: net.fluxapps.appSpecsEnforcementHeights,
    storageHost: net.fluxapps.storageHost,
    // App-payment collection addresses, in activation-height order. A payment
    // counts toward an app's fee when its receiver is one of these and the block
    // is at or past that entry's activeFromHeight; new deployments pay to the
    // latest active one. Entries flagged legacyMessageAuthority are also the
    // pre-v9 soft-fork message signer (the v6+ multisigs); the t1 base address
    // never was.
    appPaymentAddresses: [
      { address: net.fluxapps.address, activeFromHeight: 0 },
      { address: net.fluxapps.addressMultisig, activeFromHeight: net.fluxapps.appSpecsEnforcementHeights[6], legacyMessageAuthority: true }, // v6
      { address: net.fluxapps.addressMultisigB, activeFromHeight: net.fluxapps.multisigAddressChange, legacyMessageAuthority: true },
    ],
    epochstart: net.fluxapps.epochstart,
    publicepochstart: net.fluxapps.publicepochstart,
    explorerInsightSkipRanges: net.fluxapps.explorerInsightSkipRanges,
    // Authority for the v9 foundation soft-fork messages (PriceMessage,
    // PriceModifierMessage, OracleKeyMessage, MarketplacePricingMessage,
    // PolicyGroupMessage). Deliberately separate from the payment-collection
    // addresses above. Empty = fail-closed (those messages are rejected).
    // TEST VALUE (a key we control on the dev oracle server) — MUST be changed
    // to the production foundation authority address before mainnet.
    // See fluxModels PRICING_ORACLE / ROLLOUT docs.
    messageAuthorityAddress: 't1eW962yoqbfCYKzFYaZJVYzeopSmhaKL4f',

    portMinLegacy: 31_000, // ports 30000 - 30999 are reserved for local applications
    portMaxLegacy: 39_999,
    portBlockheightChange: net.fluxapps.portBlockheightChange,
    portMin: 1,
    portMax: 65_535,
    bannedPorts: ['16100-16299', '26100-26299', '30000-30099', 8384, 27_017, 22, 23, 25, 3389, 5900, 5800, 161, 512, 513, 5901, 3388, 4444, 123, 53],
    enterprisePorts: ['0-1023', 8080, 8081, 8443, 6667],
    upnpBannedPorts: [],
    maxImageSize: 5_000_000_000, // 5000mb
    // Image preflight. The component count bounds what a single call can ask the
    // node to fetch from registries and the queue depth bounds how many callers
    // can commit it at once - together with running one job at a time, that is
    // what keeps an unauthenticated endpoint from becoming an amplifier. The
    // envelope window bounds how long a captured sealed request stays replayable;
    // the retention window is how long a finished job stays pollable.
    preflightMaxComponents: 10,
    preflightMaxQueuedJobs: 4,
    preflightEnvelopeMaxAgeMs: 300_000,
    // The playground: one unsigned spec, run once on this node, at the resources
    // it declares. The ceiling is an ADMISSION FILTER, never a degrade - a spec
    // above it is refused with the numbers, because running an app at resources
    // its owner did not ask for is the testappinstall lie this replaces.
    //
    // The duty cycle is the security wall, and it is identity-blind on purpose:
    // the per-caller limit below is fairness and attribution (FluxIDs are free to
    // mint), while one session at a time and two per hour bound what this node
    // donates to ~30 minutes and ~1 core-hour per hour however many identities
    // ask. That, times the 2-core ceiling, is what makes mining uneconomic rather
    // than merely inconvenient.
    playgroundSessionCpu: 2,
    playgroundSessionMemoryMb: 4096,
    playgroundSessionRootFsGb: 10,
    // Per image, and across the whole spec. There is deliberately no component
    // count here: a five-component app that fits in 2 cores and 4 GB costs this
    // node exactly what a one-component app using the same costs it, so counting
    // components would refuse ordinary apps (web + worker + database + cache is
    // already four) for no gain. What component count was really standing in for
    // is pull bandwidth, and that is what the aggregate budget bounds directly.
    // flux-spec caps a spec at 10 components anyway, which is what the session
    // subnet below is sized to hold.
    playgroundSessionImageMaxBytes: 2_000_000_000,
    playgroundSessionImageTotalMaxBytes: 6_000_000_000,
    // One reserved third octet, carved into /27s. A session needs at most ten
    // container addresses plus a gateway; a /27 has 29 usable, and eight of them
    // fit in the octet against a default of one concurrent session. Reserving
    // whole /24s instead would cost eight octets out of the 255 a node has to
    // share with up to maxAppsPerNode apps.
    playgroundNetworkOctet: 255,
    playgroundNetworkPrefix: 27,
    playgroundEgressKbit: 1000,
    // Mining looks like: pegged CPU against its own allocation, nothing ever
    // answering a probe, and running to the deadline instead of exiting. All
    // three together, because each alone describes something ordinary - a queue
    // worker also answers nothing and runs to the deadline, and a transcoder
    // also pegs a core. The block that follows is deliberately node-local and
    // keyed on a one-way fingerprint, so a node can refuse a returning caller
    // without holding anything that says who they are.
    playgroundMinerCpuBusyFraction: 0.9,
    playgroundMinerBlockMs: 86_400_000,
    // The RUNNING window: containers up, owner watching. Ends on whichever comes
    // first - this deadline, a cancel, or every container stopping on its own.
    // Pulls sit outside it, which is what makes the duty cycle's arithmetic hold:
    // two sessions of fifteen running minutes is the ~30 minutes and ~1 core-hour
    // per hour a node donates.
    playgroundSessionTtlMs: 900_000,
    // Which nodes will serve a given caller this window, by rendezvous hash over
    // the deterministic node list. Every other control here is enforced from a
    // gossiped record and so has a window a simultaneous fan-out sits inside;
    // this one needs no message, so there is nothing for a burst to outrun.
    //
    // The size is the dial. Larger is friendlier to a caller whose nodes are
    // busy and permits a larger burst; smaller bounds harder. It is deliberately
    // well above the per-identity daily budget: places are spent on nodes that
    // are in the set but not Arcane (unknowable from chain data, so not filtered)
    // or simply busy.
    playgroundServingSetSize: 32,
    // A day. Its floor is the session TTL — a shorter window would move a
    // caller's set out from under a running session.
    playgroundServingSetWindowMs: 86_400_000,
    // Pin a caller's set on their resolved address rather than their FluxID.
    // The set bounds a simultaneous burst, so it keys on the thing a burster
    // cannot cheaply change: a FluxID is free to mint and each one would be a
    // fresh set, an address is the scarce resource. Requires the resolved
    // caller address — keying on the raw socket peer would map every caller
    // arriving through FDM onto one balancer and so onto one set, which is not
    // a weaker control but an outage.
    //
    // The cost is that a shared address — an office, a carrier-grade NAT —
    // shares one burst surface. Volume is not bounded here: the gossiped
    // budgets carry a limit per axis, and that is where an over-matching axis
    // is given the looser number while identity keeps the tight one.
    //
    // Changing it changes the key and never the set size, so a node with it off
    // still serves every caller and a fleet mid-rollout disagrees about which
    // 32, not about whether.
    playgroundServingSetAddressAxis: true,
    // Peak commitment, NOT total donation - the two knobs are independent. Two
    // sessions is 2 x the session ceiling held at once (4 cores, 8 GB); how much
    // a node gives away per hour is playgroundNodeSessionsPerHour below, and
    // raising this does not change it. Eight bridge slots and a /27 each were
    // sized for concurrency from the start; running one at a time was a duty
    // cycle decision rather than a limit. Their pulls are serialised node-wide,
    // because bandwidth is the one thing two sessions genuinely contend for.
    playgroundNodeConcurrentSessions: 2,
    playgroundNodeSessionsPerHour: 2,
    playgroundCallerSessionsPerHour: 3,
    playgroundWindowMs: 3_600_000,
    // Per-caller limits held by ONE node rather than by each node separately.
    // The per-node windows above cap what a single node gives away; they are
    // identity-blind across nodes, so they cap one caller across the fleet at
    // nothing. These are the fleet-wide numbers, and they are read by the node
    // holding the tally - never proposed by the node asking it.
    limitCounters: {
      playground: { maxConcurrent: 2, maxPerWindow: 5, windowMs: 86_400_000 },
      // What the DEPUTY may allow while the counter is unreachable. Deliberately
      // meaner than the real limit: a caller can work out which node holds their
      // tally, so if losing it bought a bigger allowance they would take it down
      // on purpose. Smaller means there is nothing to gain.
      'playground#deputy': { maxConcurrent: 1, maxPerWindow: 2, windowMs: 86_400_000 },
    },
    // A reservation must outlive the work it covers, or it expires under a running
    // session and a second is admitted beside it. Finite so a submitter that dies
    // after reserving cannot lock its caller out until the process restarts.
    limitCounterLeaseMs: 1_800_000,
    // How long to wait on the node holding a tally before treating it as silent.
    limitCounterAskTimeoutMs: 3000,
    limitCounterPeerAsksPerMinute: 600,
    // How long a container is given to reach a probe verdict, and how long a
    // "stayed up" pass has to stay up for. Both well inside the session TTL, so a
    // verdict is reached and reported rather than cut off by the teardown.
    playgroundProbeTimeoutMs: 180_000,
    playgroundProbeStableMs: 30_000,
    // A session learns what its containers are doing from docker's event
    // stream, so these are the two questions no event can answer. Nothing
    // reports that an app has bound its port, so the TCP rung knocks; and
    // nothing reports how busy a container is, so CPU is sampled. Mining
    // detection wants an average across the window rather than fine detail,
    // which is why the sampling is coarse.
    playgroundTcpRetryMs: 2000,
    playgroundCpuSampleMs: 15_000,
    // How many log lines a session keeps for the client - and the follow's
    // history window when it attaches, so a boot burst is retained to the same
    // bound. The log is FOLLOWED, so the poll returns numbered lines above
    // whatever cursor the client sends rather than re-reading and guessing.
    // Retention is bounded, and a client is told how many lines were dropped so
    // a truncated log never reads as a complete one.
    playgroundLogRetainedLines: 2000,
    // How long a session's sealed audit record is kept. Long enough to answer an
    // abuse report, short enough that an operator is not indefinitely holding
    // sealed records of strangers' sessions on their own hardware.
    playgroundAuditRetentionMs: 2_592_000_000,
    // How often the node collects playground containers no live session claims.
    // Also runs once at startup, which is what cleans up after a restart: sessions
    // live in memory, so a restart abandons every container one owned.
    playgroundReapIntervalMs: 300_000,
    minimumInstances: net.fluxapps.minimumInstances,
    minimumInstancesV8: 1,
    minimumInstancesV8Block: net.fluxapps.minimumInstancesV8Block,
    maximumInstances: 100,
    maxAppsPerNode: 200,
    minOutgoing: net.fluxapps.minOutgoing,
    minUniqueIpsOutgoing: net.fluxapps.minUniqueIpsOutgoing,
    minIncoming: net.fluxapps.minIncoming,
    incomingCapFloor: net.fluxapps.incomingCapFloor,
    minUniqueIpsIncoming: net.fluxapps.minUniqueIpsIncoming,
    minHashSyncPeers: net.fluxapps.minHashSyncPeers,
    minUpTime: net.fluxapps.minUpTime,
    // How often this node asks a peer whether it can reach it: every
    // availabilityCheckIntervalMs while it can, availabilityRecheckMs after it
    // could not, so a verdict from one bad moment clears.
    availabilityCheckIntervalMs: 5 * 60 * 1000,
    availabilityRecheckMs: 60 * 1000,
    // What each minute with too few peer connections adds to a reachable node's
    // DOS state: out of service once it passes 10, about 77 minutes at 0.13.
    peerShortfallDosPerMinute: 0.13,
    // While this node knows no address of its own it asks benchmark to detect its
    // public IP this often, and is out of service after this many asks find none.
    // Benchmark caches an address it found for 69 s and none it failed to find, so
    // each ask while none is known is a fresh lookup against public IP services.
    publicIpAskIntervalMs: 15 * 1000,
    publicIpAsksBeforeDos: 48,
    // The apps port check. timeoutsMs: how long it waits before testing again
    // after a pass, an error, a failed port, once its count reaches the DOS
    // threshold, and after an app error. thresholds: once portsHighEdge ports
    // have failed, each further failure counts four toward dos, where the node is
    // held out of service; a pass while more than portsLowEdge ports stand failed
    // retests another of them.
    appsPortCheck: {
      timeoutsMs: {
        default: 3_600_000,
        error: 60_000,
        failure: 15_000,
        dos: 300_000,
        appError: 240_000,
      },
      thresholds: {
        dos: 100,
        portsHighEdge: 100,
        portsLowEdge: 80,
      },
    },
    appSyncPeerThreshold: net.fluxapps.appSyncPeerThreshold,
    appSyncDegradedThreshold: net.fluxapps.appSyncDegradedThreshold,
    appSyncMinCompletions: net.fluxapps.appSyncMinCompletions,
    appSyncMinPeerUptime: net.fluxapps.appSyncMinPeerUptime,
    appSyncFallbackMinutes: net.fluxapps.appSyncFallbackMinutes,
    // A NODE WHOSE PEER SET KEEPS COLLAPSING SHOULD BE TAKEN OUT OF SERVICE.
    //
    // A "dip" is the fall edge of the same hysteretic pair the rest of this
    // block uses: the peer count crossing below appSyncDegradedThreshold having
    // been above appSyncPeerThreshold. That is not a wobble. Measured over a
    // random sample of 228 fleet nodes and ~20,700 node-hours (2026-09-12), a
    // node carries 26 peers at the tenth percentile and 36 at the median, and
    // the lowest count seen at any of 890 connectivity diagnoses was 7 - not one
    // observation at or below 4. Reaching the floor means losing roughly ninety
    // per cent of the peer set, so one dip is already an outage rather than a
    // bad minute, and the tally is a count of outages.
    //
    // Five, not the three that "keeps dipping in and out" would justify on its
    // own, because a regional network outage can take the whole set and a node
    // must not lose its customers' apps over one of those. Deliberately loose
    // to begin with: the rule is inert on the healthy fleet at any of these
    // values, and it is easier to tighten a threshold that never fires than to
    // give an operator their volumes back.
    //
    // NOT the 5-in-2-hours of UNSTABLE_DISCONNECT_THRESHOLD in FluxPeerManager,
    // which they happen to match. That one counts disconnects of INDIVIDUAL
    // peers, where there are three dozen candidates and five events is cheap.
    // This counts the node's own set, which is one thing. Same numbers, and
    // they are not the same number.
    peerSetDipDosThreshold: 5,
    peerSetDipWindowMinutes: 120,
    // Only the RELEASE needs a clock. A dip is judged as it arrives; a node that
    // has stabilised produces no events at all, so without a tick it would hold
    // the DOS until something unrelated happened to it.
    //
    // Coupled to the window, not chosen: it is the granularity of a two-hour
    // decision, so the pair compresses together. 120:1 is the ratio a harness
    // has to keep when it shortens the window, or the suite is measuring the
    // tick instead of the rule.
    peerSetDipEvaluateMs: 60 * 1000,
    // Which Flux node answers when this node dials an address (peerIdentityService).
    // A verified identity is reused for longest, since it changes only when an
    // address changes hands; a misroute is rechecked soon, since the fault is on
    // this node's side and its operator is expected to fix it.
    peerIdentityTimeoutMs: 5 * 1000,
    peerIdentityVerifiedTtlMs: 30 * 60 * 1000,
    peerIdentityMisroutedTtlMs: 2 * 60 * 1000,
    peerIdentityUnverifiableTtlMs: 10 * 60 * 1000,
    peerIdentityUnreachableTtlMs: 60 * 1000,
    // How long a partner's introduction - its identity, signed when it calls in -
    // is relied on. Twice the verified TTL, since a partner introduces itself each
    // time it verifies this node.
    peerIdentityIntroductionTtlMs: 60 * 60 * 1000,
    // How often this node checks that its calls to other nodes reach them
    // (outboundPathService).
    outboundPathCheckIntervalMs: 10 * 60 * 1000,
    installation: {
      probability: 100, // 1%
      delay: 120, // in seconds
    },
    removal: {
      probability: 25, // 4%
      delay: 300,
    },
    redeploy: {
      probability: 2, // 50%
      composedDelay: 5,
    },
    blocksLasting: 22_000, // by default registered app will live for 22000 of blocks 44000 minutes ~= 1 month
    minBlocksAllowance: 5000, // app can be registered for a minimum of this blocks ~ 1 week
    newMinBlocksAllowance: 100, // app can be registered for a minimum of this blocks ~ 3 hours - to allow users to cancel application subscription
    newMinBlocksAllowanceBlock: net.fluxapps.newMinBlocksAllowanceBlock,
    cancel1BlockMinBlocksAllowance: 1, // app can be registered for a minimum of 1 block for cancellation purposes
    cancel1BlockMinBlocksAllowanceBlock: net.fluxapps.cancel1BlockMinBlocksAllowanceBlock,
    maxBlocksAllowance: 264_000, // app can be registered up for a maximum of this blocks ~ 1 year
    postPonMaxBlocksAllowance: 1_056_000, // after PON fork, chain works 4x faster, so max blocks is 4x higher ~ 1 year
    daemonPONFork: net.fluxapps.daemonPONFork,
    blocksAllowanceInterval: 1000, // ap differences can be in 1000s - more than 1 day
    removeBlocksAllowanceIntervalBlock: net.fluxapps.removeBlocksAllowanceIntervalBlock,
    expireFluxAppsPeriod: 100, // every 100 blocks we run a check that deletes apps specifications and stops/removes the application from existence if it has been lastly updated more than 22k blocks ago
    updateFluxAppsPeriod: 9, // every 9 blocks we check for reinstalling of old application versions
    removeFluxAppsPeriod: 11, // every 11 blocks we check for more than maximum number of instances of an application
    benchUpnpPeriod: 6480, // every 9 days execute upnp bench
    imageReapPeriod: 720, // every day remove the images nothing wants
    hddFileSystemMinimum: 10, // right now 10, to be decreased to a minimum of 5GB of free space on hdd for docker with v8 specs activation
    defaultSwap: 2, // 2gb swap memory minimum, this is in gb
    applyMinimumPriceOn3Instances: net.fluxapps.applyMinimumPriceOn3Instances,
    applyMinimumForExtraInstances: net.fluxapps.applyMinimumForExtraInstances,
    latestAppSpecification: 8,
    bootDelayMultiplier: 1,
    spawnDelayMs: 0,
    removalSpacingMs: 60_000,
    // How long one app's removal may take, when every app is removed, before the
    // next app's starts. A removal past it keeps running.
    appRemovalDeadlineMs: 5 * 60 * 1000,
    // Per-document expiry for the ephemeral app collections, in seconds, read by
    // appConstants.js. Each record carries its own deadline and the collection
    // index is expireAt/expireAfterSeconds:0, so changing one of these takes
    // effect on records written after it, not on the ones already stored.
    // A running-app location record: 125 minutes. It also SETS how often a node
    // announces - appConstants derives the interval from it, two announcements
    // to a lifetime with slack, so the pair cannot drift. There is no separate
    // announce interval to keep in step with this number.
    locationTtlS: 7500,
    // The node-down graces, in seconds. Every node of a fleet must carry the
    // same values: a node whose grace differed would negate a certified
    // node's rows at a different instant and replace apps the rest of the
    // fleet still believes placed. They are config so a whole fleet can be
    // scaled together (the harness runs them at the block cadence's factor),
    // never for one node.
    nodeDownGraceS: 420,
    restartGraceS: 120,
    offListGraceS: 120,
    installingTtlS: 900, // an in-progress install: 15 minutes
    // Renewal cadence for an in-flight install's fluxappinstalling claim. MUST
    // undercut installingTtlS with slack for gossip propagation, or a live install
    // loses the seat it is still using. Absent, appConstants derives 80% of the TTL.
    installingRenewalS: 720,
    // Freshness window for accepting an app gossip broadcast. Compressed with the
    // TTLs above by the harness; a window that does not move with them makes peers
    // refuse each other's current messages.
    gossipValidityS: 300, // freshness window for accepting app gossip broadcasts
    // 24 hours. This was 3600 while a collection-level TTL index on `cachedAt`
    // drove it; that index was dropped when expiry moved per-document, and the
    // key kept the old mechanism's number for three months while nothing read
    // it. The 24h the code has actually run since is the value.
    installErrorTtlS: 86_400,
    tempMsgTtlS: 3600, // from the time a temp message was signed, or was received by a node holding it for checking
    tempCheckConcurrency: 4,
    // How many unpaid app messages a node holds, within tempMsgTtlS, from one
    // client (by its client tag) and from one admitting operator (by the key that
    // signed the frame admitting them). A message without a client tag is not
    // counted. The network policy's `unpaidallowances` document sets both, and
    // grants submitter ranges caps of their own (utils/unpaidAllowances.js);
    // these apply while a node holds no readable copy of it.
    clientTagCap: 20,
    originKeyCap: 100,
    // Authenticated Arcane links (services/arcaneLink.js). Each handshake costs one
    // node-auth fluxbench call, so: at most linkHandshakesPerIp per peer IP in
    // linkHandshakeWindowMs, none from an IP for linkHandshakeBackoffMs after one
    // of its links failed to prove the secret, at most nodeAuthCallsConcurrent
    // calls at once with nodeAuthCallsQueued waiting, and the rest dropped (the
    // link stays unauthenticated).
    linkHandshakesPerIp: 6,
    linkHandshakeWindowMs: 600_000,
    linkHandshakeBackoffMs: 600_000,
    nodeAuthCallsConcurrent: 2,
    nodeAuthCallsQueued: 32,
    // Fetching an announced message (services/utils/announcementFetch.js). A peer
    // asked has hashFetchRttMultiplier round trips plus hashFetchBaseMs to deliver,
    // or hashFetchDefaultMs before its latency is measured, doubled for each peer
    // asked before it up to 2^hashFetchMaxBackoff. A timer more than hashFetchLateMs
    // late means this node is behind. hashFetchesMax is how many messages are
    // fetched at once. A peer's connection ends at hashFetchMissesToDisconnect
    // misses within hashFetchMissWindowMs, while it has missed more than
    // hashFetchMissesPerServed for each message it served there, once
    // minimumFluxOSAllowedVersion is at least hashFetchDisconnectFrom, the first
    // release that fetches from one peer.
    hashFetchRttMultiplier: 3,
    hashFetchBaseMs: 100,
    hashFetchDefaultMs: 500,
    hashFetchLateMs: 50,
    hashFetchMaxBackoff: 4,
    hashFetchesMax: 5000,
    hashFetchMissesToDisconnect: 20,
    hashFetchMissesPerServed: 10,
    hashFetchMissWindowMs: 600_000,
    hashFetchDisconnectFrom: '8.24.0',
    // A connection between two Arcane nodes joins the peer set when its link
    // handshake settles, or unauthenticated at this deadline.
    linkHandshakeDeadlineMs: 10_000,
    // The first release that tags every unpaid app message it admits. Once
    // minimumFluxOSAllowedVersion is at least this, an unpaid message without a
    // client tag is refused; below it one is taken from any peer, uncounted
    // (services/appMessaging/unpaidAdmission.js).
    untaggedRefusedFrom: '8.24.0',
    // The first release that reads a fluxappremoved naming several apps. Once
    // minimumFluxOSAllowedVersion is at least this, the removals a node announces
    // while one is being sent go out in one message (utils/appRemovedMessage.js).
    appRemovedListFrom: '8.25.0',
    // Admitting an unpaid app message (services/appMessaging/admissionQuorum.js).
    // Only an ArcaneOS node admits one, only while it holds admissionQuorum
    // authenticated links on distinct IPs, and answers success only once peers on
    // admissionQuorum distinct IPs hold it, within admissionTimeoutMs; nothing is
    // committed after that. A peer holds a proposed message for admissionHoldMs
    // awaiting the commit, and at most admissionHoldMax at once.
    admissionQuorum: 3,
    // The authenticated links on distinct IPs a node keeps: the quorum and a margin of
    // two, so a peer or two can be away and the node still admits.
    admissionLinkTarget: 5,
    admissionTimeoutMs: 10_000,
    admissionHoldMs: 25_000,
    admissionHoldMax: 500,
    clockSkewAllowanceMs: 120_000, // how far a peer's self-reported timestamp may run AHEAD of ours before we distrust it. Bounds clock disagreement, NOT message usefulness, so it is deliberately not the 5-min staleness window in verifyTimestampInFluxBroadcast. Consumed by both the envelope guard in verifyFluxBroadcast and the broadcastedAt guard in messageStore; boundary tests in both suites are written relative to this value, so changing it moves the tested boundary with it rather than breaking them
    hashSyncIntervalMs: 1_800_000,
    cpuCheckIntervalMs: 900_000,
    statsSampleIntervalMs: 60_000,
    portRestoreIntervalMs: 600_000,
    // How long a node waits, at most, before acting on a blocklist change. Adoption
    // reaches the fleet within seconds of itself, so a pass taken on arrival would put
    // every node's removals - and the broadcast of each one - into the same moment.
    // Each node picks a point in this window instead.
    complianceSweepStaggerMs: 120_000,
    // Between one removal and the next on a node. The stagger above spreads the fleet;
    // this spreads one node's own.
    complianceRemovalSpacingMs: 180_000,
    // An application the sweep could not finish with is asked again on this, doubling
    // to the ceiling. It covers what has no event to wait on: an enterprise
    // specification that did not decrypt, and a removal that threw.
    complianceRetryBaseMs: 60_000,
    complianceRetryMaxMs: 3_600_000,
    imageComplianceIntervalMs: 3_600_000,
    tamperingCheckIntervalMs: 43_200_000, // 12h — how often a node re-checks whether it is on the tampering blocklist
    imageCacheEnabled: true, // master switch for the image-cache API + retention pin
    imageCachePerFluxIdQuotaGb: 20, // soft per-fluxId quota, accounted from real docker df() on-disk size
    imageCachePerImageBurstCapGb: 5, // per-image admission cap vs (compressed * 2); bounds the burst to ~one image
    imageCacheNodeMaxGb: 60, // node-wide cap across all owners (the only node-side guard until disk-fit integrates)
    imageCacheMaxConcurrentPulls: 3, // parallel pull bound (a congested registry link favours few-at-once)
    imageCacheMaxPullRetries: 3, // transient-failure retries before a pull is marked failed
    imageCacheJobTtlMs: 10_800_000, // in-memory download-job/progress retention (3h)
    imageReaperIntervalMs: 86_400_000, // cold-unused-image reaper cadence (daily; runs on ALL nodes, not gated on imageCacheEnabled)
    adoptionStaggerStepMs: 60_000, // named-replica rolling-update step (floors at the app's graceful-shutdown budget)
    adoptionStaggerWindowMs: 300_000, // loose-instance adoption spread window (bounds the fleet-wide restart stagger)
    orphanSweepIntervalMs: 7_200_000, // docker-orphan janitor cadence (containers with no installed-app row)
    dockerDebrisIntervalMs: 21_600_000, // docker prune cadence (stopped containers/unused networks/volumes; guarded)
    meshReconcileIntervalMs: 1_800_000, // mesh reconcile cadence (membership, certs incl. aged-replacement promotion, detector)
    backendTlsRenewalIntervalMs: 21_600_000, // managed backend-TLS renewal cadence (6h; the 30-day leaf is re-issued with ~10 days to spare, so the pace only bounds how fast a missing cert heals)
    installCollisionWaitMs: 90_000,
    activeStandbyStaggerMs: 180_000, // per-index delay before a history-less standby self-promotes (index * this); 6 election cycles at the 30s cadence
    portTestPeerTimeoutMs: 5000, // per-peer reachability round-trip timeout
    portTestBindDelayMs: 5000,
    portTestPropagationDelayMs: 10_000,
    portTestMaxAttempts: 5,
    // Asking the other Flux nodes at our own public address which ports they
    // hold. Short: they are one hop away, and a sibling that does not answer
    // promptly is left unasked rather than delaying an install - the port test
    // that follows is what decides.
    siblingPortsTimeoutMs: 5000,
    // How long a signed sibling ask stays good for. The exchange itself is
    // bounded by siblingPortsTimeoutMs; the rest is allowance for two nodes
    // that were never required to agree on the time.
    siblingAskValidityMs: 60_000,
    portTestPeerQueryCount: 3, // peers queried concurrently per round - distinct /16, excluding our own
    portTestMaxRounds: 3, // max retry rounds when a round is inconclusive (no peer answered)
    portTestPrefixLength: 16, // bits of IP prefix (whole octets) defining an "independent" peer for the reachability probe
    contentManifestReapGraceMs: 7_200_000, // manifests younger than this are never reaped - covers the register window where the manifest exists before the app tx confirms on-chain
    spawnReconfirmDelayMs: 7_500_000,
    manageCollectorLifecycle: false, // node-managed lifecycle for shareWith dependency apps (collectors). Off: the flux console owns this lifecycle and a dependency is "ready" once installed; on: FluxOS also requires the dependency to be running before a consumer installs against it.
    globalCmdDelayMs: 500,
    // How many times a global command retries a node that answers 503 while it
    // is still reconciling its apps after boot. The refusal carries a 15s
    // Retry-After, so this is ~2 minutes of coverage - long enough for a
    // booting node to settle, bounded so a genuinely wedged one is not hammered.
    globalCmdBootRetries: 8,
    discoveryAutostart: true,
    discoveryRetryMs: 60_000,
    discoveryFailRetryMs: 120_000,
    discoveryConnectionDelayMs: 500,
    // The random peers discovery keeps beyond the deterministic ring: it dials
    // until a node holds discoveryMaxOutbound outbound (discoveryMinUniqueOutboundIps
    // of them on distinct IPs) and asks to be dialled until it holds
    // discoveryMaxInbound inbound (discoveryMinUniqueInboundIps distinct), drawing at
    // most discoveryMaxIterations candidates for each.
    discoveryMaxOutbound: 14,
    discoveryMinUniqueOutboundIps: 9,
    discoveryMaxInbound: 12,
    discoveryMinUniqueInboundIps: 5,
    discoveryMaxIterations: 100,
    connectionBackoffMs: [120_000, 300_000, 600_000, 900_000],
    // how long rows at an address the chain has not listed wait on a signed move to it
    addressMoveWaitMs: 1_200_000,
    // how long an image pull's progress may stay silent before the pull fails and its transfer is aborted
    pullStallMs: 90_000,
    // A docker read that cannot answer in seconds is a wedged daemon.
    dockerProbeTimeoutMs: 20_000,
    // `docker stop` answers nothing until its container exits, so a stop's deadline is
    // its own SIGKILL wait plus this, and is never used alone.
    dockerStopSlackMs: 30_000,
    // Any other short docker request: create, start, kill, remove, update, a network or
    // image change, a log read. Past it the request is cancelled and fails; docker may
    // still complete it.
    dockerRequestTimeoutMs: 120_000,
    // between a node's removals of its own apps when it goes out of service (nodeSelfDefense)
    nodeMonitorRemovalDelayMs: 5000,
    // events per message of an answer to a peer's state sync
    syncAnswerBatchSize: 2000,
    // bytes of events per message of an answer to a peer's state sync. At least
    // gossipMessageMaxBytes, so any event a node takes fits in one.
    syncAnswerBatchBytes: 8 * 1024 * 1024,
    // the largest event a node takes from a peer, as a broadcast or inside a sync
    // answer. The largest app message the validator allows is under 3 MB
    // (tests/unit/gossipMessageSize.test.js).
    gossipMessageMaxBytes: 8 * 1024 * 1024,
    // the largest frame a node takes from a peer: a sync answer of
    // syncAnswerBatchBytes of events, a separator per event and its envelope. A
    // frame over it closes the connection before it is parsed
    // (utils/FluxPeerSocket.js), but for a sync answer owed by a release that
    // batches by count alone.
    peerFrameMaxBytes: (8 * 1024 * 1024) + (64 * 1024),
    // the largest websocket message a peer socket takes, ws's default. Once
    // minimumFluxOSAllowedVersion is at least 8.24.0, the first release that
    // batches sync answers by bytes, every peer is held to peerFrameMaxBytes:
    // this falls to that value and FluxPeerSocket's exception goes.
    wsMaxPayloadBytes: 100 * 1024 * 1024,
    // Residential-node staging. The placement hold is immediate and is not
    // tunable; these pace only the part that moves customer data.
    residentialCheckIntervalMs: 6 * 60 * 60 * 1000, // re-evaluate the verdict
    residentialSettleMs: 24 * 60 * 60 * 1000, // verdict must hold before any app moves
    residentialEvacuationIntervalMs: 6 * 60 * 60 * 1000, // minimum gap between departures
    // One turn to hand an app back. It MUST hold two give-up passes, because a
    // holder acts only on the second pass of a turn it owns: the pass runs every
    // removeFluxAppsPeriod (11) x speedMultiplier (4 post-PON) = 44 blocks = 22
    // minutes at 30s blocks, and 60 minutes holds two of them until blocks slow
    // to ~41s. A turn holding one is lost to its owner, who acts in a later one.
    // It must also stay shorter than the time a holder's announcement still has
    // to run when it is renewed (locationTtlS less the announce interval, 65
    // minutes), or no holder's announcement outlasts the turn it would act in.
    // Asserted against production's own config in the unit tests.
    handbackTurnMs: 60 * 60 * 1000,
    spawnDeferrals: {
      targetedNodesMs: { encrypted: 1_800_000, standard: 3_420_000 },
      staticIpMs: { encrypted: 1_620_000, standard: 3_420_000 },
      datacenterMs: { encrypted: 1_620_000, standard: 3_420_000 },
      capacityGap: {
        largeMs: { encrypted: 1_800_000, standard: 7_020_000 },
        mediumMs: { encrypted: 1_260_000, standard: 5_220_000 },
        smallMs: { encrypted: 720_000, standard: 3_420_000 },
      },
      // A synced app's node steps aside for a better-placed fault domain this long
      // before it places the copy in its own; another domain is preferred if it takes
      // the copy within the window. The enterprise window is kept above every
      // enterprise deferral above, so a node in another domain that picked the app
      // up at the same moment is not beaten by sitting one of them out. The standard
      // window is the same 32m: a standard node elsewhere that is sitting out a
      // longer deferral above can be beaten by the copy in this domain, which is
      // accepted to get a short synced app back to its count sooner. Each node
      // picks apps on its own schedule, so the window says nothing about a node
      // that picks the app up later.
      domainShareMs: { enterprise: 1_920_000, standard: 1_920_000 },
    },
    spawnDelayMultiplier: 1,
    daemonInfoIntervalMs: 30_000,
    // NOT how often the chain is asked. pollForNewBlocks reads a height cached
    // by daemonServiceMiscRpcs and refreshed on the daemonInfoIntervalMs timer
    // above, so this is the rate at which the node works THROUGH blocks once it
    // knows it is behind. Its share of that refresh window - 5000/30000, 16.7% -
    // is what decides whether a block is still the tip when it is processed,
    // and everything hung off block processing inherits that.
    explorerPollIntervalMs: 5000,
    explorerSyncRetryMs: 120_000,
    explorerDeepRestoreBlocks: 100,
    syncTimeoutMs: 120_000,
    hashSyncMaxRetries: 3,
    hashSyncRetryMs: 300_000,
    hashSyncSettleMs: 4000,
    hashSyncResponseTimePerHashMs: 150,
    hashSyncBufferMs: 5000,
    hashSyncMaxRounds: 4,
    hashSyncPeersPerRound: 3,
    hashSyncEphemeralPeers: 5,
    hashSyncFallbackRecheckBlocks: 100,
    // a peer that sends nothing for this long during a bulk fetch is abandoned; it covers the wait for
    // the first byte, which the whole-log route spends building its answer
    hashSyncBulkIdleMs: 120_000,
    // apps whose messages a bulk hash sync verifies at once
    hashSyncVerifyConcurrency: 4,
    // a reader of this node's permanent messages that takes nothing of the answer for this long has
    // its connection closed; a healthy reader pauses only to store each 1000 messages it receives
    messageReaderIdleMs: 30_000,
    manifestRefreshBlocks: 100, // steady-state content-manifest anti-entropy cadence (~50 min)
    manifestRefreshPeers: 3, // peers sampled per steady-state manifest refresh
    manifestRefreshMinPeerUptime: 30, // refresh sync-source uptime floor (s) - token, NOT the boot sync's 2h anti-flap gate
    syncResponseThrottleMs: 300_000,
    wsHandshakeTimeoutMs: 10_000,
    imageUpdateCheckIntervalMs: 21_600_000,
    imageUpdateInitialDelayMinMs: 600_000,
    imageUpdateInitialDelayMaxMs: 1_800_000,
    imageUpdateDelayBetweenAppsMs: 5000,
    imageUpdateDelayAfterRedeployMs: 120_000,
    imageUpdateDelayBetweenComponentsMs: 1000,
    masterSlaveIntervalMs: 30_000, // masterSlave (g:) FDM election cycle
    // ---- knobs whose value lived only in the reader ----
    //
    // Each of these was read as `config.fluxapps.x ?? <literal>` with nothing
    // shipping x, so the literal was the only definition and the knob could not
    // be set - by an operator, by the harness, or by a fork. The values here are
    // exactly what those literals evaluated to, so nothing changes by shipping
    // them; what changes is that they can now be changed.

    // app state sync
    appSyncMaxPeers: 5, // distinct peers one sync round may ask, initial batch plus replacements
    ingressRefreshBlocks: 200, // steady-state ingress-attestation anti-entropy cadence
    reconnectSyncSlackMs: 120_000, // how far before an observed loss a scoped reconnect pull reaches back
    manifestIndexTimeoutMs: 15_000,
    manifestFetchSettleMs: 8000,
    ingressIndexTimeoutMs: 15_000,
    ingressFetchSettleMs: 8000,

    // app reconciler
    convergeRetryMs: 10_000, // between convergence attempts for one app

    // explorer
    explorerCursorBatchSize: 500,
    explorerUnsyncedRetryMs: 5000,
    explorerRecoveryRetryMs: 60_000,
    explorerIdlePollMs: 5000,

    // peer dialling
    dialJitterMs: 250, // spread on outbound dials, so a fleet restart does not arrive as one burst

    // membership history - R1: retention MUST exceed the nodedown record
    // lifetime (6h) plus issue-to-publish slack (30m), or a standing
    // certificate stops being cold-verifiable. Change both together.
    membershipHistoryRetentionMs: 23_400_000,
    membershipHistoryMaxEntries: 4000,

    // founding committee
    quorumGrantOneshotCommitteeSize: 9,
    quorumGrantHeldCommitteeSize: 9,
    founderFlipNBlocks: 720,
    founderGateLagBlocks: 240,
    founderQuietZoneBlocks: 10,
    founderFlipEvaluateIntervalMs: 60_000,

    // quorum grant
    quorumGrantAskTimeoutMs: 5000,
    quorumGrantAskFreshnessMs: 120_000,
    quorumGrantLockDelayMs: 30_000,
    quorumGrantMaxTtlMs: 300_000,
    quorumGrantDrainMs: 300_000, // must not exceed quorumGrantMaxTtlMs
    quorumGrantHeldTtlMs: 150_000,
    quorumGrantRenewIntervalMs: 20_000,
    quorumGrantRepairIntervalMs: 30_000,
    quorumGrantPursuitIntervalMs: 30_000,
    quorumGrantDemotionSlackMs: 15_000,
    quorumGrantMinHolderAgeMs: 420_000,
    quorumGrantPeerAsksPerMinute: 600,
    quorumGrantPreWindowBlocks: 40,
    quorumGrantGenerationDrainBlocks: 20,

    // playground
    playgroundFinalLogReadMs: 2000,

    // Registry pull governor OVERRIDES, keyed by provider. Empty ships the
    // policies compiled into registryGovernor; an entry here replaces one.
    registryGovernor: {},

    // ---- knobs whose ABSENCE used to be the setting ----
    //
    // These four were read with no value shipped, and "not set" was how each
    // said something: the grant plane is not scheduled, mastership is off,
    // nobody is on the restart list, the verify pool takes its own default.
    // Absence is a poor way to say anything - it cannot be read, cannot be
    // grepped, and is indistinguishable from a key that was dropped by mistake.
    // Each now ships the value that says the same thing out loud, and every
    // guard that read them treats these identically to undefined.
    quorumGrantActivationHeight: null, // null = not scheduled; the plane stays inert
    quorumGrantMastership: false, // the mastership gate is off until this is true
    restartAlwaysOwners: [], // FluxIDs whose apps always restart; nobody by default
    verifyPoolSize: null, // null = cpus-1, which is what production runs
  },
  // Attestation key for an arcane app, read out-of-band from a secure-backend
  // build carrying the `app` purpose (GET /v2/attestationPublicKey?purpose=app)
  // and verified on cabbage 2026-08-27: distinct from both the network-wide
  // attestation key and the mesh key, and a signature made under one does not
  // verify under another. Shipped rather than left to a literal in the reader -
  // it is a verification identity, and a value nobody can see is a value nobody
  // can rotate.
  arcane: {
    appAttestationPubkey: 'ERXxzVN8fg4sCjhIPp37XRu1ealmD4TA6tU7A3o6tQM=',
  },
  // The x25519 key ingress nodes seal attestations to. Rotation is reactive: on
  // a suspected compromise, generate a new keypair with a new kid, ship the
  // public key here, and records stamped with the old kid stay readable through
  // the retained private key.
  ingress: {
    encryptionKid: 'ft-2026a',
    encryptionPubkey: 'O01u/HX30SEtJFDqPOLhoReQCKEpbKNSqOP9cQo0txk=',
  },
  lockedSystemResources: {
    cpu: 10, // 1 cpu core
    ram: 2000, // 2000mb
    hdd: 60, // 60gb // this value is likely to raise
    extrahdd: 20, // extra 20gb to be left on a node // this value is likely to raise
  },
  fluxSpecifics: { // tbd during forks
    cpu: {
      cumulus: 40, // 30 available for apps
      nimbus: 80, // 70 available for apps
      stratus: 160, // 150 available for apps
    },
    ram: {
      cumulus: 7000, // 5000 available for apps
      nimbus: 30_000, // 28000 available for apps
      stratus: 61_000, // available 59000 for apps
    },
    hdd: {
      cumulus: 220, // 180 for apps
      nimbus: 440, // 400 for apps
      stratus: 880, // 840 for apps
    },
    collateral: { // tbd during forks
      cumulusold: 10_000,
      nimbusold: 25_000,
      stratusold: 100_000,
      cumulus: 1000,
      nimbus: 12_500,
      stratus: 40_000,
    },
  },
  syncthing: { // operates on apiPort + 2
    ip: '127.0.0.1',
    port: 8384,
    monitorIntervalMs: 30_000, // syncthingApps reconfiguration/sync-readiness cycle
    // How long a copy stopped to be handed back waits for a peer to hold it before it
    // serves again, its scan included.
    leavingCopyWaitMs: 300_000,
    // How long a node goes without a successful health probe before it reports
    // syncthing down. Four missed passes of the 60s sentinel loop: wide enough
    // that a slow adjustSyncthing or a couple of blips cannot mark the node
    // down, short enough that a real outage is reported within minutes. It is
    // also the grace the sentinel gets to land its FIRST probe, after which
    // silence is a fault rather than an absence.
    healthWindowMs: 300_000,
    // The sentinel's own cadence. The window above is four missed passes of
    // this, so a suite that shortens one must shorten the other - shorten the
    // window alone and a healthy node goes stale between two good probes.
    sentinelIntervalMs: 60_000,
    // stall ladder (receive-only convergence): wait -> device pause/resume nudge with
    // doubling backoff -> removal only with a connected synced peer, repeated nudges
    // and zero progress over the minimum window
    stallNudgeAfterMs: 180_000, // 3min idle with no byte progress before the first nudge
    stallNudgeMaxIntervalMs: 900_000, // nudge backoff cap (15min)
    stallRemoveMinWindowMs: 1_200_000, // 20min minimum evidence window before removal
    stallRemoveMinNudges: 3, // nudges that must have failed before removal
    // Where a legacy node installs syncthing from. Arcane nodes ship it in the image and
    // never reach either of these.
    aptSourceUrl: 'https://apt.syncthing.net/',
    releaseKeyUrl: 'https://syncthing.net/release-key.gpg',
  },
  enterprisePublicKeys: net.enterprisePublicKeys,
  cpuBurst: {
    // Enables CFS CPU burst for enterprise app owners on cgroups-v2 + kernel >= 5.14 hosts.
    // The kernel rule (cgroup-v2: 0 <= cpu.max.burst <= cpu.max quota) lets a container
    // temporarily peak at up to 2x its base allocation in any single CFS period, drawing from
    // a bank that fills with unused idle quota from prior periods.
    //
    // reservedCores caps each container's peak so it cannot consume the entire host during a
    // burst window: peak <= (hostCpus - reservedCores) * period. This is a per-container cap,
    // not a host-aggregate budget — multiple burstable apps on the same host can collectively
    // oversubscribe during simultaneous spikes, which CFS handles by sharing fairly.
    enabled: true,
    periodUs: 100_000, // CFS period in microseconds (100ms, Linux default)
    reservedCores: 1, // cores reserved for system services; bounds any single container's burst peak
  },
  registryAuth: {
    // Token refresh buffer in milliseconds
    // Tokens will be refreshed when they expire within this time window
    // Default: 15 minutes (15 * 60 * 1000 = 900000ms)
    tokenRefreshBufferMs: 15 * 60 * 1000,
  },
  // The load balancers whose X-Forwarded-For this node will believe; empty trusts none.
  fdmAddresses: net.fdmAddresses,
  github: {
    // The REST API only. Nothing here reads files from github: the policy documents are
    // served from config.policy.baseUrl.
    apiBaseUrl: 'https://api.github.com',
  },
  policy: {
    // The directory holding the network's enforcement documents. A repo of its own, so a
    // merge to the application cannot change fleet policy as a side effect and a policy
    // change is not a commit to the application's default branch.
    //
    // `main` is what people edit. `signed` is what nodes read: the same documents, bundled
    // under one signature with a sequence number. baseUrl stays for the releases that fetch
    // the plain documents directly and for the artifact they name.
    baseUrl: 'https://raw.githubusercontent.com/RunOnFlux/fluxos-network-policy/main',
    signedBaseUrl: net.policy.signedBaseUrl,
    publicKeys: net.policy.publicKeys,
    // The backstop poll. Long, because it is not how a change reaches a node: adoption
    // is announced to peers and spreads outwards in seconds. This covers the node that
    // missed the announcement -- offline at the time, or with no peers holding it yet --
    // and the cold start where there is nothing to miss.
    //
    // CONFIG, not a constant, so the harness can compress it. A 24-hour tick is
    // unobservable in a test, and a suite that cannot watch the backstop fire has to
    // restart a node to approximate it - which tests the boot path instead, and leaves
    // the periodic one with no coverage at all.
    refreshIntervalMs: {
      blockedRepositories: 21_600_000, // 6h
      tamperingBlocklist: 43_200_000, // 12h
      enterpriseNodes: 21_600_000, // 6h
      ipLocationTable: 86_400_000, // 24h
    },
    // How long a refresh waits for a peer to answer before falling through to the
    // source. Peers are on the local network and answer in milliseconds; this bounds how
    // long a refresh is prepared to sit doing nothing, so it is an ABSOLUTE latency
    // bound and does not compress with the clocks.
    peerWindowMs: 3 * 1000,
    // Bound on a single backstop fetch, so a boot is never stuck on one source. Absolute,
    // for the same reason as above.
    fetchTimeoutMs: {
      default: 10_000,
      ipLocationTable: 120_000,
    },
    // How long a FAILED backstop fetch stands as the answer before the source is asked
    // again. The decision to ask is derived from the peer picture and re-evaluated
    // whenever it changes, which is right - but a peer connecting says nothing about
    // whether the source is reachable, so without this every connect and disconnect
    // re-asks a source that just refused. Worst in the first rollout wave: peers that
    // predate the protocol are never asked, so nothing is ever outstanding and every peer
    // event reaches the source, across the whole fleet, against one rate-limited host.
    //
    // A floor, not a backoff: it does not grow, it caps no number of attempts, and the
    // next peer event after it passes tries again. A minute costs an inert node a minute.
    //
    // CONFIG, not a constant, for the reason refreshIntervalMs is: a suite that cannot
    // compress it cannot watch the second attempt be refused.
    backstopRetryIntervalMs: 60 * 1000,
    minConfirmingPeers: net.policy.minConfirmingPeers,
  },
  geolocation: {
    ipApiBaseUrl: net.geolocation.ipApiBaseUrl,
  },
  // The network's statistics service. One host, several paths: node location,
  // marketplace listings, app USD pricing, and the minimum module versions a node
  // checks its syncthing against at boot.
  stats: {
    baseUrl: net.stats.baseUrl,
  },
  fdm: {
    // Per-region FDM API bases; %i is the app's deterministic server index
    // (getFdmIndex, by app-name first letter).
    regions: [
      { name: 'EU', baseUrlTemplate: 'http://fdm-fn-1-%i.runonflux.io:16130' },
      { name: 'USA', baseUrlTemplate: 'http://fdm-usa-1-%i.runonflux.io:16130' },
      { name: 'ASIA', baseUrlTemplate: 'http://fdm-sg-1-%i.runonflux.io:16130' },
    ],
  },
  pricing: {
    fluxRatesBaseUrl: net.pricing.fluxRatesBaseUrl,
    coingeckoBaseUrl: net.pricing.coingeckoBaseUrl,
  },
  mongodb: {
    // Where a replacement server signing key is fetched from when the installed one
    // has expired. The version is appended: /server-<major.minor>.asc
    signingKeyBaseUrl: 'https://pgp.mongodb.com',
  },
  analytics: {
    url: net.analytics.url, // analytics server URL. Empty = disabled.
  },
  marketplace: {
    // v2 marketplace API (versioned v9 templates). Dev/prod switched by the development flag.
    apiBaseUrl: 'https://api.marketplace.runonflux.io',
  },
  fluxDrive: {
    // FluxDrive blob API base for content delivery (upload + fetch-by-locator). Set
    // per environment; empty disables content uploads (the client fails loud).
    blobApiUrl: '',
  },
};
