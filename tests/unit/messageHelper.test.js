'use strict';

const chai = require('chai');
const sinon = require('sinon');

const { expect } = chai;

const messageHelper = require('../../ZelBack/src/services/messageHelper');

describe('messageHelper tests', () => {
  describe('createDataMessage tests', () => {
    it('should return a proper data message when called correctly', () => {
      const testData = { id: 55, message: 'this is my test message' };

      const { status, data } = messageHelper.createDataMessage(testData);

      expect(status).to.equal('success');
      expect(data).to.equal(testData);
    });
  });

  describe('createSuccessMessage tests', () => {
    it('should return a proper data message when called correctly', () => {
      const code = 200;
      const name = 'Successful transfer';
      const message = 'Your funds were transfered properly!';

      const { status, data } = messageHelper.createSuccessMessage(message, name, code);

      expect(status).to.equal('success');
      expect(data.code).to.equal(code);
      expect(data.name).to.equal(name);
      expect(data.message).to.equal(message);
    });
  });

  describe('createSuccessMessage tests', () => {
    it('should return a proper success message when called with all parameters', () => {
      const code = 200;
      const name = 'Successful transfer';
      const message = 'Your funds were transfered properly!';

      const { status, data } = messageHelper.createSuccessMessage(message, name, code);

      expect(status).to.equal('success');
      expect(data.code).to.equal(code);
      expect(data.name).to.equal(name);
      expect(data.message).to.equal(message);
    });

    it('should return a proper success message when called with empty message', () => {
      const code = 200;
      const name = 'Successful transfer';
      const message = '';

      const { status, data } = messageHelper.createSuccessMessage(message, name, code);

      expect(status).to.equal('success');
      expect(data.code).to.equal(code);
      expect(data.name).to.equal(name);
      expect(data.message).to.equal(message);
    });
  });

  describe('createWarningMessage tests', () => {
    it('should return a proper warning message when called with all parameters', () => {
      const code = 214;
      const name = 'Warning!';
      const message = 'There was a slight issue!';

      const { status, data } = messageHelper.createWarningMessage(message, name, code);

      expect(status).to.equal('warning');
      expect(data.code).to.equal(code);
      expect(data.name).to.equal(name);
      expect(data.message).to.equal(message);
    });

    it('should return a proper warning message when called with empty message', () => {
      const code = 214;
      const name = 'Warning!';
      const message = '';

      const { status, data } = messageHelper.createWarningMessage(message, name, code);

      expect(status).to.equal('warning');
      expect(data.code).to.equal(code);
      expect(data.name).to.equal(name);
      expect(data.message).to.equal(message);
    });
  });

  describe('createErrorMessage tests', () => {
    it('should return a proper error message when called with all parameters', () => {
      const code = 503;
      const name = 'Error happened!!';
      const message = 'There was a big error!';

      const { status, data } = messageHelper.createErrorMessage(message, name, code);

      expect(status).to.equal('error');
      expect(data.code).to.equal(code);
      expect(data.name).to.equal(name);
      expect(data.message).to.equal(message);
    });

    it('should return a proper error message when called with empty message', () => {
      const code = 503;
      const name = 'Error happened!!';
      const message = '';
      const expectedMessage = 'Unknown error';

      const { status, data } = messageHelper.createErrorMessage(message, name, code);

      expect(status).to.equal('error');
      expect(data.code).to.equal(code);
      expect(data.name).to.equal(name);
      expect(data.message).to.equal(expectedMessage);
    });
  });

  describe('errUnauthorizedMessage tests', () => {
    it('should return a proper unauthorized message when called', () => {
      const code = 401;
      const name = 'Unauthorized';
      const message = 'Unauthorized. Access denied.';

      const { status, data } = messageHelper.errUnauthorizedMessage(message, name, code);

      expect(status).to.equal('error');
      expect(data.code).to.equal(code);
      expect(data.name).to.equal(name);
      expect(data.message).to.equal(message);
    });
  });

  describe('messageOf', () => {
    it('is a data message for an answer with a value', () => {
      expect(messageHelper.messageOf({ value: { height: 5 } })).to.deep.equal({ status: 'success', data: { height: 5 } });
    });

    it('is a data message for a value that is falsy', () => {
      expect(messageHelper.messageOf({ value: 0 })).to.deep.equal({ status: 'success', data: 0 });
    });

    it('is an error message carrying the reason for an answer without one', () => {
      expect(messageHelper.messageOf({ value: null, reason: { message: 'down', name: 'Error', code: 'EDOWN' } }))
        .to.deep.equal({ status: 'error', data: { code: 'EDOWN', name: 'Error', message: 'down' } });
    });
  });

  describe('answerOf', () => {
    it('is the data as the value of a success message', () => {
      expect(messageHelper.answerOf({ status: 'success', data: 0 })).to.deep.equal({ value: 0 });
    });

    it('is the data as the reason of an error message, with no value', () => {
      expect(messageHelper.answerOf({ status: 'error', data: { message: 'down', code: 'EDOWN' } }))
        .to.deep.equal({ value: null, reason: { message: 'down', code: 'EDOWN' } });
    });
  });


  describe('writeStatus', () => {
    it('writes an object as its JSON and text as it is, flushing each', () => {
      const res = { write: sinon.stub(), flush: sinon.stub() };

      messageHelper.writeStatus(res, { status: 'success', data: 1 });
      messageHelper.writeStatus(res, 'Removal step done');

      expect(res.write.args.map(([chunk]) => chunk)).to.deep.equal(['{"status":"success","data":1}', 'Removal step done']);
      sinon.assert.calledTwice(res.flush);
    });

    it('writes to a reply that does not flush', () => {
      const res = { write: sinon.stub() };

      messageHelper.writeStatus(res, { status: 'success' });

      sinon.assert.calledOnce(res.write);
    });
  });
  // The frontend reads these replies with qs.parse and query-string; each
  // expected string is what qs.stringify wrote for the same message.
  describe('socketFrame', () => {
    it('writes a login reply as qs did', () => {
      const frame = messageHelper.socketFrame(messageHelper.createDataMessage({
        zelid: '1Abc',
        loginPhrase: '1700000000000abc',
        signature: 'H+/x=',
        privilage: 'user',
        message: 'Successfully logged in',
        createdAt: new Date('2026-11-22T08:00:00.000Z'),
      }));

      expect(frame).to.equal('status=success&data%5Bzelid%5D=1Abc&data%5BloginPhrase%5D=1700000000000abc&data%5Bsignature%5D=H%2B%2Fx%3D'
        + '&data%5Bprivilage%5D=user&data%5Bmessage%5D=Successfully%20logged%20in&data%5BcreatedAt%5D=2026-11-22T08%3A00%3A00.000Z');
    });

    it('leaves out an undefined field, as qs did', () => {
      const frame = messageHelper.socketFrame(messageHelper.createErrorMessage('Signed message is no longer valid. Please request a new one.'));

      expect(frame).to.equal('status=error&data%5Bmessage%5D=Signed%20message%20is%20no%20longer%20valid.%20Please%20request%20a%20new%20one.');
    });

    it('writes null as empty, and a boolean and a number as text, as qs did', () => {
      expect(messageHelper.socketFrame({ status: 'success', data: { a: null, b: true, c: 0 } }))
        .to.equal('status=success&data%5Ba%5D=&data%5Bb%5D=true&data%5Bc%5D=0');
    });

    it('encodes every character qs encoded, keys included', () => {
      expect(messageHelper.socketFrame({ status: 'success', data: { m: "a b!'()*~-_.é&=+/?#[]", 'k y': 'v' } }))
        .to.equal('status=success&data%5Bm%5D=a%20b%21%27%28%29%2A~-_.%C3%A9%26%3D%2B%2F%3F%23%5B%5D&data%5Bk%20y%5D=v');
    });

    it('refuses a field that is an object or a list', () => {
      expect(() => messageHelper.socketFrame({ status: 'success', data: { _id: { buffer: 'x' } } })).to.throw(/data\[_id\]/);
      expect(() => messageHelper.socketFrame({ status: 'success', data: { list: [1] } })).to.throw(/data\[list\]/);
      expect(() => messageHelper.socketFrame({ status: 'success', data: [1] })).to.throw(/list/);
    });
  });
});
