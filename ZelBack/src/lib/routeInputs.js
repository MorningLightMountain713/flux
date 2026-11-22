'use strict';

/**
 * A route's declared inputs, parsed before its handler runs.
 *
 * A route table entry names its inputs and their types:
 *
 *   inputs: { appname: 'string', force: 'boolean?' }
 *   body: 'object'                       the whole body, an object
 *   body: { appname: 'string', ... }     named fields of an object body
 *   bodyLimit: '25mb'                    the most text a declared body may carry
 *                                        (lib/bodyParser holds every other to its default)
 *
 * A type ending in `?` is optional: absent, it is undefined. An input is read from
 * the route's path, then from its query, as v1 clients send it either way. A body
 * is read as JSON, and as a form when it is not JSON: the frontend sends JSON
 * labelled as a form. On a surface whose bodies are JSON (jsonBody), a body field
 * is held to its JSON type: a number is a number and a boolean is a boolean, never
 * their text. The handler reads `req.inputs` (and `req.inputs.body`), every
 * value of the type declared; a value that is not one is refused before the
 * handler runs, naming the input.
 */

class InputError extends Error {}

const BOOLEANS = new Map([
  [true, true], ['true', true], [1, true], ['1', true],
  [false, false], ['false', false], [0, false], ['0', false],
]);

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

/**
 * Text as JSON, or as a flat form (`a=1&b=2`) when it is not JSON: clients send
 * both, and no form a client sends nests. An object passes as it is.
 * @param {*} value
 * @returns {*} the parsed value; text that is neither stays text
 */
function readStructured(value) {
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value);
  } catch {
    const form = Object.fromEntries(new URLSearchParams(value));
    return Object.keys(form).length ? form : value;
  }
}

/**
 * Each type's parser: the value as sent, to the value of the type, or an error
 * saying what was sent.
 */
const PARSERS = Object.freeze({
  string(value) {
    if (typeof value === 'string') return value;
    if (typeof value === 'number' && Number.isFinite(value)) return String(value);
    throw new InputError('is not text');
  },
  boolean(value) {
    if (BOOLEANS.has(value)) return BOOLEANS.get(value);
    throw new InputError('is not true, false, 1 or 0');
  },
  integer(value) {
    const number = typeof value === 'string' && /^-?\d+$/.test(value) ? Number(value) : value;
    if (Number.isSafeInteger(number)) return number;
    throw new InputError('is not a whole number');
  },
  number(value) {
    const number = typeof value === 'string' && /^-?\d+(\.\d+)?$/.test(value) ? Number(value) : value;
    if (typeof number === 'number' && Number.isFinite(number)) return number;
    throw new InputError('is not a number');
  },
  object(value) {
    const parsed = readStructured(value);
    if (isPlainObject(parsed)) return parsed;
    throw new InputError('is not an object');
  },
  // A JSON value, or text that is not JSON as the text it is.
  json(value) {
    if (typeof value !== 'string') return value;
    try {
      return JSON.parse(value);
    } catch {
      return value;
    }
  },
});

/**
 * Each type's parser for a field of a JSON body: the value as JSON carries it.
 */
const JSON_PARSERS = Object.freeze({
  ...PARSERS,
  string(value) {
    if (typeof value === 'string') return value;
    throw new InputError('is not text');
  },
  boolean(value) {
    if (typeof value === 'boolean') return value;
    throw new InputError('is not true or false');
  },
  integer(value) {
    if (Number.isSafeInteger(value)) return value;
    throw new InputError('is not a whole number');
  },
  number(value) {
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    throw new InputError('is not a number');
  },
  object(value) {
    if (isPlainObject(value)) return value;
    throw new InputError('is not an object');
  },
});

/**
 * A declared type, read: its parser and whether the input may be absent.
 * @param {string} declared
 * @param {string} where the route and input, for the error a bad declaration throws
 * @param {object} [parsers] the parsers it is read with
 * @returns {{parse: function(*): *, optional: boolean}}
 */
function typeOf(declared, where, parsers = PARSERS) {
  const optional = declared.endsWith('?');
  const parse = parsers[optional ? declared.slice(0, -1) : declared];
  if (!parse) throw new Error(`${where} declares unknown input type ${declared}`);
  return { parse, optional };
}

const isAbsent = (value) => value === undefined || value === null || value === '';

/**
 * Parses one input. Absent and optional is undefined.
 * @returns {*}
 */
function parseInput(name, value, { parse, optional }) {
  if (isAbsent(value)) {
    if (optional) return undefined;
    throw new InputError(`${name} is required`);
  }
  try {
    return parse(value);
  } catch (error) {
    throw new InputError(`${name} ${error.message}`);
  }
}

/**
 * The parser of a route's declared inputs and body, built once at registration.
 * @param {object} route a route table entry
 * @param {{jsonBody?: boolean}} [options] jsonBody: the surface's bodies are JSON,
 *   each field held to its JSON type
 * @returns {function(import('express').Request): object|null} the parsed inputs; null
 *   for a route that declares none. Throws InputError for a value that is not its type.
 */
function inputParserFor(route, { jsonBody = false } = {}) {
  const where = `route ${route.method.toUpperCase()} ${route.path}`;
  const bodyParsers = jsonBody ? JSON_PARSERS : PARSERS;
  const inputs = Object.entries(route.inputs || {}).map(([name, declared]) => [name, typeOf(declared, `${where} input ${name}`)]);
  let readBody = null;
  if (typeof route.body === 'string') {
    const type = typeOf(route.body, `${where} body`, bodyParsers);
    readBody = (raw) => parseInput('body', raw, type);
  } else if (isPlainObject(route.body)) {
    const fields = Object.entries(route.body).map(([name, declared]) => [name, typeOf(declared, `${where} body field ${name}`, bodyParsers)]);
    readBody = (raw) => {
      const body = isAbsent(raw) ? {} : parseInput('body', raw, { parse: bodyParsers.object, optional: false });
      return Object.fromEntries(fields.map(([name, type]) => [name, parseInput(name, body[name], type)]));
    };
  }
  if (!inputs.length && !readBody) return null;
  return (req) => {
    const parsed = Object.fromEntries(inputs.map(([name, type]) => [name, parseInput(name, req.params?.[name] ?? req.query?.[name], type)]));
    if (readBody) parsed.body = readBody(req.body);
    return parsed;
  };
}

/**
 * The middleware that parses a route's inputs into `req.inputs`, refusing a
 * request whose input is not its type. Null for a route that declares none.
 * @param {object} route
 * @param {function(import('express').Response, string): *} reject answers a bad
 *   request in the surface's envelope
 * @param {{jsonBody?: boolean}} [options] as inputParserFor's
 * @returns {Function|null}
 */
function inputStage(route, reject, options) {
  const parse = inputParserFor(route, options);
  if (!parse) return null;
  return function routeInputs(req, res, next) {
    try {
      req.inputs = parse(req);
    } catch (error) {
      if (error instanceof InputError) return reject(res, error.message);
      throw error;
    }
    return next();
  };
}

/**
 * Whether a route reads a body this stage parses: its raw text is captured for it.
 * @param {object} route
 * @returns {boolean}
 */
function declaresBody(route) {
  return route.body !== undefined;
}

module.exports = {
  InputError,
  PARSERS,
  declaresBody,
  inputParserFor,
  inputStage,
  readStructured,
};
