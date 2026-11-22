'use strict';

// Which layer answers, and with what.
//
// A request that REACHED a handler is answered in the body, at HTTP 200, in the
// shapes below - including when the answer is a failure. A refusal that happens
// BEFORE a handler runs is answered with a wire status: the middlewares
// (requireHttps 403, routeGuards 503/400), a body over express.json's default
// 100kb limit (express 413), a resource that does not exist to be addressed
// (fluxEventBus 404). A handler that reads its own body bounds it itself and
// answers the same way - express.json is the only parser mounted, so nothing
// else looks at a body whose content type it does not claim.
//
// This is the rule to write NEW code to, not a description of what is already
// here. The codebase is not uniform: there are ~50 res.status( sites and a good
// share of them are inside handlers that ran, so they answer a service failure
// with a wire status. operationsController is both at once - it writes
// `res.status(200).json(createErrorMessage(...))` explicitly, refusing to let
// the two blur, and a few lines later answers 400/404/500 from inside a handler.
//
// The earlier version of this note put a count here - "roughly 315 in band
// against 27 that set a status, and the 27 are all of the second kind" - which
// was wrong, and wrong in the way its own last line warns about.
//
// The in-band shape exists so a transport failure cannot impersonate a service
// answer. An error carried at a
// non-200 status would put the two on the same channel again, which is what the
// separation is for. `code` inside an error message is therefore a FluxOS code
// and not a wire status - a deprecated endpoint answers 200 with code 410, and a
// caller reading response.ok sees success and has to read the body, which is
// exactly what every FluxOS client already does.
//
// Written down here because it was not written down anywhere, and counting the
// call sites without reading what they were gives the wrong answer.

/**
 * Creates a message object.
 *
 * @param {object} data
 *
 * @returns {object} message
 */
function createDataMessage(data) {
  const successMessage = {
    status: 'success',
    data,
  };
  return successMessage;
}

/**
 * Creates a message object indicating success.
 *
 * @param {string} message
 * @param {string} [name]
 * @param {string} [code]
 *
 * @returns {object} success message
 */
function createSuccessMessage(message, name, code) {
  const successMessage = {
    status: 'success',
    data: {
      code,
      name,
      message,
    },
  };
  return successMessage;
}

/**
 * Creates a message indicating a warning.
 *
 * @param {string} message
 * @param {string} [name]
 * @param {string} [code]
 *
 * @returns {object} warning message
 */
function createWarningMessage(message, name, code) {
  const warningMessage = {
    status: 'warning',
    data: {
      code,
      name,
      message,
    },
  };
  return warningMessage;
}

/**
 * Creates a message indicating an error.
 *
 * @param {string} message
 * @param {string} [name]
 * @param {string} [code]
 *
 * @returns {object} error message
 */
function createErrorMessage(message, name, code) {
  const errMessage = {
    status: 'error',
    data: {
      code,
      name,
      message: message || 'Unknown error',
    },
  };
  return errMessage;
}

/**
 * Returns unauthorized error message.
 *
 * @returns {object} unauthorized error message
 */
function errUnauthorizedMessage() {
  const errMessage = {
    status: 'error',
    data: {
      code: 401,
      name: 'Unauthorized',
      message: 'Unauthorized. Access denied.',
    },
  };
  return errMessage;
}

/**
 * A service's answer from a message: the message's data as the value, or as
 * the reason there is none.
 * @param {{status: string, data: *}} message
 * @returns {{value: *, reason?: {message: string, name?: string, code?: *}}}
 */
function answerOf(message) {
  return message.status === 'success' ? { value: message.data } : { value: null, reason: message.data };
}

/**
 * The message a route answers with for a service's answer: its value as data,
 * or its reason as an error.
 * @param {{value: *, reason?: {message: string, name?: string, code?: *}}} answer
 * @returns {object} message
 */
function messageOf(answer) {
  return answer.reason
    ? createErrorMessage(answer.reason.message, answer.reason.name, answer.reason.code)
    : createDataMessage(answer.value);
}

/**
 * Writes one status of a streamed reply and flushes it: an object as its JSON,
 * text as it is. A client reads the reply as these statuses written one after
 * another.
 * @param {import('express').Response} res
 * @param {object|string} message
 * @returns {void}
 */
function writeStatus(res, message) {
  res.write(typeof message === 'string' ? message : JSON.stringify(message));
  if (res.flush) res.flush();
}

// RFC 3986: encodeURIComponent leaves !'()* as they are.
const encodeComponent = (text) => encodeURIComponent(text).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

/**
 * One field's value as the socket form carries it.
 * @param {string} key
 * @param {*} value
 * @returns {string|undefined} undefined for a field left out
 */
function socketValue(key, value) {
  if (value === undefined) return undefined;
  if (value === null) return '';
  if (value instanceof Date) return value.toISOString();
  if (['string', 'number', 'boolean'].includes(typeof value)) return String(value);
  throw new Error(`socket reply field ${key} is not a plain value`);
}

/**
 * A browser socket's reply (/ws/id, /ws/sign, /ws/payment), in the form the
 * frontend reads with qs.parse and query-string: `status=success&data%5Bkey%5D=value`.
 * One level of fields under the message: each key and value percent-encoded
 * (RFC 3986), an undefined field left out, null as empty, a date as its ISO string.
 * A nested object or array throws: a reply names its fields.
 *
 * TODO: switch these sockets to JSON, as the rest of the API is. The frontend has
 * to read both forms first, as nodes on earlier releases keep sending this one, and
 * every reader of /ws/payment has to be known.
 * @param {{status: string, data?: object}} message
 * @returns {string}
 */
function socketFrame(message) {
  const fields = [];
  const add = (key, value) => {
    const text = socketValue(key, value);
    if (text !== undefined) fields.push(`${encodeComponent(key)}=${encodeComponent(text)}`);
  };
  Object.entries(message).forEach(([key, value]) => {
    if (key === 'data' && value !== null && typeof value === 'object' && !(value instanceof Date)) {
      if (Array.isArray(value)) throw new Error('socket reply data is a list');
      Object.entries(value).forEach(([field, inner]) => add(`data[${field}]`, inner));
    } else {
      add(key, value);
    }
  });
  return fields.join('&');
}

module.exports = {
  answerOf,
  createDataMessage,
  createErrorMessage,
  createSuccessMessage,
  createWarningMessage,
  errUnauthorizedMessage,
  messageOf,
  socketFrame,
  writeStatus,
};
