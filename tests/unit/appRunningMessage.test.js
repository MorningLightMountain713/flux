'use strict';

const { expect } = require('chai');
const proxyquire = require('proxyquire').noCallThru();
const serviceHelper = require('../../ZelBack/src/services/serviceHelper');
const { asConfig } = require('./fixtures/config');

describe('appRunningMessage', () => {
  const atFloor = (minimumFluxOSAllowedVersion) => proxyquire('../../ZelBack/src/services/utils/appRunningMessage', {
    config: asConfig({ minimumFluxOSAllowedVersion, fluxapps: { appRunningV3From: '9.0.0' } }),
    '../serviceHelper': serviceHelper,
  });

  it('sends version 2 while a node below the first release that reads version 3 may be on the network', () => {
    expect(atFloor('8.25.0').sendsVersion3()).to.equal(false);
  });

  it('sends version 3 once every node on the network reads it', () => {
    expect(atFloor('9.0.0').sendsVersion3()).to.equal(true);
    expect(atFloor('9.1.2').sendsVersion3()).to.equal(true);
  });
});
