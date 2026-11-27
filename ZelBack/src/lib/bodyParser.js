'use strict';

const express = require('express');
const routeTable = require('../routeTableV1');
const { declaresBody } = require('./routeInputs');
const messageHelper = require('../services/messageHelper');

/**
 * The v1 body gate.
 *
 * A route that declares a body (lib/routeInputs) has its body captured as raw
 * text, whatever its content type says, and its input stage parses it: the
 * frontend sends JSON labelled as a form, so the label cannot decide. A
 * multipart body is left unread for the handler's own file parser. The text is
 * held to the route's `bodyLimit`, or DEFAULT_BODY_LIMIT; a longer body is
 * refused with 413 before the route runs.
 *
 * A route that declares no body has a JSON body parsed into req.body, as express
 * does. /v2 parses its own bodies and is passed through untouched.
 */

// The most text a declared body may carry unless its route says otherwise.
const DEFAULT_BODY_LIMIT = '100kb';

const notMultipart = (req) => !(req.headers['content-type'] || '').toLowerCase().startsWith('multipart/form-data');

// A declared body route's path, to the reader of its raw text. The path is one
// express matches literally, as req.path is compared with it.
const DECLARED_BODY_READERS = new Map(routeTable.filter(declaresBody).map((route) => {
  if (route.path.includes(':')) throw new Error(`route ${route.method.toUpperCase()} ${route.path} declares a body on a path with parameters`);
  return [route.path, express.text({ type: notMultipart, limit: route.bodyLimit ?? DEFAULT_BODY_LIMIT })];
}));

const jsonBody = express.json();

/**
 * The body gate, in the global middleware slot.
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @param {Function} next
 * @returns {void}
 */
function bodyParser(req, res, next) {
  if (req.path.startsWith('/v2/') || req.path === '/v2') {
    next();
    return;
  }
  const readDeclared = DECLARED_BODY_READERS.get(req.path);
  if (readDeclared) {
    readDeclared(req, res, next);
    return;
  }
  jsonBody(req, res, next);
}

/**
 * The body gate's refusal of a body over its route's limit: 413 in the v1
 * envelope, the connection closed once the refusal is answered. Mounted after
 * the routes, as an error handler.
 * @param {Error} error
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @param {Function} next
 * @returns {void}
 */
function refuseOversizedBody(error, req, res, next) {
  if (error?.type !== 'entity.too.large' || res.headersSent) {
    next(error);
    return;
  }
  res.set('Connection', 'close');
  res.status(413).json(messageHelper.createErrorMessage('Request body too large'));
}

module.exports = { bodyParser, refuseOversizedBody, DEFAULT_BODY_LIMIT };
