'use strict';

const config = require('config');
const { loaded } = require('./specLibrary');

let built = null;

/**
 * The chain this node runs on, as the flux-spec library defines it: named by
 * `daemon.chain`, fluxd's own name for it. Every spec this node builds from a
 * document is read on it, and boot refuses a daemon reporting another.
 *
 * `daemon.harnessV9ActivationHeight` starts the harness chain with v9's rules
 * at that height, and `daemon.harnessQuorumGrantActivationHeight` with the
 * grant plane at that one; the library refuses either on any other chain, and
 * a plane height below v9's. A chain the library names no update or renewal
 * signers for carries the network profile's (`fluxapps.teamSupportAddress`,
 * `fluxapps.usersToExtend`).
 *
 * @returns {import('@runonflux/flux-spec').Chain}
 * @throws {Error} for a chain name the library has no parameters for, a
 *   height set on a chain that follows its own rule heights, a plane height
 *   below v9's, or signers the library refuses
 */
function nodeChain() {
  const name = config.get('daemon.chain');
  const v9Height = config.get('daemon.harnessV9ActivationHeight');
  const planeHeight = config.get('daemon.harnessQuorumGrantActivationHeight');
  if (built && built.name === name && built.v9Height === v9Height && built.planeHeight === planeHeight) return built.chain;
  const {
    Chain, V9_ACTIVATION, QUORUM_GRANT_ACTIVATION, APP_SUPPORT_SIGNERS, APP_EXTEND_SIGNERS,
  } = loaded();
  const named = Chain.named(name);
  const started = [[V9_ACTIVATION, v9Height], [QUORUM_GRANT_ACTIVATION, planeHeight]].filter(([, height]) => height !== null);
  const activated = started.length === 0 ? named : named.withActivations(started);
  const signers = Object.fromEntries([
    ['appSupportSigners', APP_SUPPORT_SIGNERS, config.get('fluxapps.teamSupportAddress')],
    ['appExtendSigners', APP_EXTEND_SIGNERS, config.get('fluxapps.usersToExtend')],
  ].filter(([, schedule, entries]) => entries.length > 0 && !schedule.defines(activated.rulesNetwork))
    .map(([schedule, , entries]) => [schedule, entries.map((entry) => ({
      from: entry.height, value: Object.freeze([...(entry.addresses ?? [entry.address])]),
    }))]));
  const chain = Object.keys(signers).length === 0 ? activated : activated.withSchedules(signers);
  QUORUM_GRANT_ACTIVATION.heightOn(chain);
  built = { name, v9Height, planeHeight, chain };
  return chain;
}

/**
 * The height every v9 rule starts at on this node's chain, or null while v9 is
 * not scheduled there.
 * @returns {?number}
 */
function v9ActivationHeight() {
  return loaded().V9_ACTIVATION.heightOn(nodeChain());
}

/**
 * The height the grant plane starts governing at on this node's chain, or null
 * while it is not scheduled there. Never below v9's.
 * @returns {?number}
 */
function quorumGrantActivationHeight() {
  return loaded().QUORUM_GRANT_ACTIVATION.heightOn(nodeChain());
}

/**
 * The height each spec version is accepted from on this node's chain. A version
 * with no entry is not accepted at any height.
 * @returns {Object<number, number>}
 */
function specActivationHeights() {
  const v9Height = v9ActivationHeight();
  const legacy = config.get('fluxapps.appSpecsEnforcementHeights');
  return v9Height === null ? { ...legacy } : { ...legacy, 9: v9Height };
}

module.exports = {
  nodeChain, v9ActivationHeight, quorumGrantActivationHeight, specActivationHeights,
};
