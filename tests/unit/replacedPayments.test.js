'use strict';

process.env.NODE_CONFIG_DIR = `${process.cwd()}/tests/unit/globalconfig`;

const sinon = require('sinon');
const { stubMessages } = require('./fixtures/appRecords');
const decider = require('../../ZelBack/src/services/appDecisions/decider');
const daemonServiceUtils = require('../../ZelBack/src/services/daemonService/daemonServiceUtils');
const fluxEventBus = require('../../ZelBack/src/services/utils/fluxEventBus');
const replacedPayments = require('../../ZelBack/src/services/appMessaging/replacedPayments');

describe('replacedPayments', () => {
  let messages;
  let executeCall;
  let paymentsChanged;
  let publish;

  beforeEach(() => {
    messages = stubMessages();
    executeCall = sinon.stub(daemonServiceUtils, 'executeCall').resolves({ status: 'success', data: [] });
    paymentsChanged = sinon.stub(decider, 'paymentsChanged').resolves([]);
    publish = sinon.stub(fluxEventBus, 'publish');
  });

  afterEach(() => {
    sinon.restore();
  });

  it('asks fluxd nothing while no replaced payment is past its tip', async () => {
    await replacedPayments.blockScanned({ height: 1001 });

    sinon.assert.calledOnceWithExactly(messages.replacedPayments, 1001);
    sinon.assert.notCalled(executeCall);
    sinon.assert.notCalled(messages.markAllNotOnChain);
  });

  it('leaves a replaced payment whose transaction fluxd still holds standing', async () => {
    messages.replacedPayments.resolves([{ hash: 'h1', txid: 'tx1' }]);
    executeCall.resolves({ status: 'success', data: ['tx1'] });

    await replacedPayments.blockScanned({ height: 1001 });

    sinon.assert.calledOnceWithExactly(executeCall, 'getRawMemPool', [false]);
    sinon.assert.notCalled(messages.markAllNotOnChain);
    sinon.assert.notCalled(paymentsChanged);
  });

  it('ends a replaced payment fluxd no longer holds, and has its name decided again without it', async () => {
    messages.replacedPayments.resolves([{ hash: 'h1', txid: 'tx1' }, { hash: 'h2', txid: 'tx2' }]);
    executeCall.resolves({ status: 'success', data: ['tx2'] });

    await replacedPayments.blockScanned({ height: 1001 });

    sinon.assert.calledOnceWithExactly(messages.markAllNotOnChain, ['h1']);
    sinon.assert.calledOnceWithExactly(paymentsChanged, ['h1']);
    sinon.assert.callOrder(messages.markAllNotOnChain, paymentsChanged);
    sinon.assert.calledWithExactly(publish, 'explorer:paymentsDropped', { hashes: ['h1'] });
  });

  it('decides nothing on a block fluxd does not answer for', async () => {
    messages.replacedPayments.resolves([{ hash: 'h1', txid: 'tx1' }]);
    executeCall.resolves({ status: 'error', data: { message: 'busy' } });

    await replacedPayments.blockScanned({ height: 1001 });

    sinon.assert.notCalled(messages.markAllNotOnChain);
    sinon.assert.notCalled(paymentsChanged);
  });
});
