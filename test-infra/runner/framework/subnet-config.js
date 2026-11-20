// Single source of truth for the test network's IP layout.
//
// Each run gets its own slot: a /12 (sixteen /16s) of 25.0.0.0/8, named by
// TEST_SUBNET_BASE, the three-octet prefix of the slot's first /24 (like
// '25.144.0'). Every address in the harness - framework helpers, test-env, stub
// control clients, test assertions - derives from here, so concurrent runs use
// distinct slots.
//
// Why 25.0.0.0/8: a node treats the fleet's addresses as it treats a real fleet's,
// so they are ordinary public addresses - none in a range FluxOS refuses as a peer,
// a registry or a download. 25.0.0.0/8 is a UK MoD allocation almost none of which
// is announced in BGP. The fleet network is internal (no route off the host), so
// these addresses stand in for their real owners only inside the fleet. SLOT_BASES
// is every /12 of it that holds none of the announced prefixes (25.25.25.0/24,
// 25.26.27.0/24, 25.129.196.0/22) and none of the ranges labnet routes
// (25.47.0.0/16, 25.48.0.0/24, 25.96.0.0/11): a slot overlapping one would shadow
// a route the harness boxes need. run-all.sh claims slots in this order.
//
// A slot spans sixteen /16s because FluxOS groups peers by /16: a node never dials
// a second peer in a /16 it already has one in, nor one in its own. Infra and every
// node sit in the slot's first /16 unless a suite places a node in another
// (setIpGroups), which is how a fleet gets peers it is allowed to dial.
//
// FluxOS is IP-centric: a node's network identity IS its IP (peers dial IPs, the
// deterministic node list is IP-keyed, a node confirms itself by matching its own IP
// against that list). So the harness still ASSIGNS each node a known IP up front.
//
// The image registry is the one service NOT addressed by IP: it has a stable network
// ALIAS (REGISTRY_ALIAS) with a DNS-SAN cert, so it's reachable under any slot without
// regenerating the cert. Nodes pull `fluxregistry.test:5000/...` (Docker embedded DNS
// resolves the alias); the host pushes to the registry IP but verifies TLS against
// the alias name. The alias is dotted (a .test FQDN) because the v9 spec image regex
// only accepts a dotted host / IP / localhost as a registry - a bare single-label
// host:port is unresolvable across the real decentralised fleet, so it is rejected.
//
// Within a slot's first /24: .1 gateway, .2-.8 infra services, nodes start at .10
// (so node N -> .N+9); a node placed in /16 group g has the same last two octets in
// the slot's g-th /16.

export const REGISTRY_ALIAS = 'fluxregistry.test';
export const REGISTRY_PORT = 5000;

// The one host a storage link may address. It matches fluxapps.storageHost in
// the node config, the SAN on fixtures/registry-tls/storage-cert.pem and the
// network alias the external HTTP stub is given; all three must name the same
// host or a node resolves, refuses or distrusts it.
export const STORAGE_HOST = 'storage.runonflux.io';

// The slots, by the second octet of each /12. run-all.sh carries the same list.
export const SLOT_SECOND_OCTETS = [0, 64, 80, 144, 160, 176, 192, 208, 224, 240];
export const SLOT_WIDTH = 16; // /16s per slot
export const DEFAULT_BASE = `25.${SLOT_SECOND_OCTETS[0]}.0`;

// Which /16 group (0..SLOT_WIDTH-1) a node number is placed in; absent is group 0.
let ipGroups = new Map();

/**
 * Place nodes in the slot's other /16s for the fleet about to boot. Keyed by
 * node number (1-based); a node not named stays in group 0.
 * @param {Object<number, number>} groups node number -> group
 */
export function setIpGroups(groups = {}) {
  const placed = new Map();
  for (const [num, group] of Object.entries(groups)) {
    if (!Number.isInteger(group) || group < 0 || group >= SLOT_WIDTH) {
      throw new Error(`setIpGroups: node ${num} names group ${group}; a slot has /16 groups 0..${SLOT_WIDTH - 1}`);
    }
    placed.set(Number(num), group);
  }
  ipGroups = placed;
}

export function resolveBase() {
  const base = process.env.TEST_SUBNET_BASE || DEFAULT_BASE;
  const match = /^25\.(\d{1,3})\.0$/.exec(base);
  const second = match ? Number(match[1]) : NaN;
  if (!SLOT_SECOND_OCTETS.includes(second)) {
    throw new Error(`TEST_SUBNET_BASE must be a slot base 25.<${SLOT_SECOND_OCTETS.join('|')}>.0, like '${DEFAULT_BASE}', got '${base}'`);
  }
  return base;
}

export function getSubnetConfig(base = resolveBase()) {
  const [first, second] = base.split('.').map(Number);
  return {
    base,
    subnet: `${base}.0/12`,
    gateway: `${base}.1`,
    mongo: `${base}.2`,
    daemon: `${base}.3`,
    syncthing: `${base}.4`,
    registry: `${base}.5`,
    externalStub: `${base}.6`,
    fdm: `${base}.7`,
    fluxDrive: `${base}.8`,
    // haproxy — the real load balancer, started only by the suites that need it
    // (see haproxy-control.js), not part of the base fleet.
    //
    // .9 was the last free address in the infra range, so the next infra service
    // forces the range to widen, which touches every helper deriving from here.
    // Taken now rather than widening pre-emptively: the widening edit is the same
    // size whenever it is paid, so paying it before there is a second claimant is
    // work for a need that does not exist yet.
    haproxy: `${base}.9`,
    // Services beyond .2-.9 take addresses down from .254, clear of the nodes:
    // the real FluxDrive's GC runner (fluxdrive-real.js), started only by a
    // suite that runs the real FluxDrive.
    fluxDriveGc: `${base}.254`,
    // nodes occupy .10+ (gateway .1, services .2-.9); node number is 1-based
    nodeIp: (num) => `${first}.${second + (ipGroups.get(num) ?? 0)}.0.${num + 9}`,
  };
}

// The repotag prefix used in seeded app specs and pulled by node dockerd via the
// registry's network alias — base-independent.
export const REGISTRY_REPO_HOST = `${REGISTRY_ALIAS}:${REGISTRY_PORT}`;
