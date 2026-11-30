'use strict';

const deploymentProvider = require('../appRuntime/deploymentProvider');
const appHistory = require('../appDecisions/appHistory');
const componentKeyMap = require('./componentKeyMap');

/**
 * What an installed app becomes on this node at its registered specification:
 * its deployments now and at that specification, the instances present in both
 * (`replacing`) and the ones the update leaves as they are (`kept`).
 * @param {object} installed - hydrated installed spec
 * @param {object} registrySpec - hydrated registry row
 * @returns {Promise<{oldDeployments: object[], newDeployments: object[], naming: object,
 *   replacing: object[], kept: object[]}>}
 */
async function plannedReplacement(installed, registrySpec) {
  const oldDeployments = await deploymentProvider.getInstalledDeployments(installed.name);
  // The registry spec carries no identity - an update KEEPS the identity the
  // app was installed with, or the diff's new side spells <component>_<appName>
  // and matches nothing (no component ever redeploys, and the row's identifier
  // list is rewritten wrong).
  const naming = await componentKeyMap.namingForUpdate(installed, registrySpec);
  const newDeployments = await deploymentProvider.planDeployments(registrySpec, {
    identity: installed.identity ?? null,
    registrationVersion: await appHistory.registrationVersionOf(installed.name, installed.uuid) ?? undefined,
    componentKeys: naming.componentKeys,
  });
  const newReplicas = new Set(newDeployments.map((deployment) => deployment.replica ?? null));
  const replacing = newDeployments.filter((deployment) => oldDeployments
    .some((old) => (old.replica ?? null) === (deployment.replica ?? null)));
  const kept = oldDeployments.filter((old) => !newReplicas.has(old.replica ?? null));
  return {
    oldDeployments, newDeployments, naming, replacing, kept,
  };
}

module.exports = {
  plannedReplacement,
};
