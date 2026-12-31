import { closeSync, constants, fstatSync, openSync, readdirSync, readSync, realpathSync, statSync } from 'node:fs';
import { isIP } from 'node:net';
import path from 'node:path';
import { INTENT_PRIORITY, VALID_CAPABILITIES } from './intents.js';

export const MAX_SPEC_BYTES = 32768;

const ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const KEY_RE = /^[A-Z][A-Z0-9_]{1,63}$/;
const HEADER_NAME_RE = /^[A-Za-z0-9-]+$/;
const DNS_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const PATH_SEGMENT_RE = /^[A-Za-z0-9_-]+$/;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const FORBIDDEN_HEADERS = new Set([
  'host',
  'content-length',
  'transfer-encoding',
  'connection',
  'keep-alive',
  'proxy-connection',
  'te',
  'trailer',
  'upgrade',
  'cookie',
  'content-type',
  'proxy-authorization',
]);

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function assertNoProtoKeys(obj, label) {
  for (const key of Object.keys(obj)) {
    if (FORBIDDEN_KEYS.has(key)) throw new TypeError(`Forbidden property "${key}" in ${label}`);
  }
}

export function compilePath(rawPath, label = 'path') {
  if (typeof rawPath !== 'string' || !rawPath.length) {
    throw new TypeError(`Expected non-empty dot-path string for ${label}`);
  }
  const segments = rawPath.split('.');
  for (const seg of segments) {
    if (!PATH_SEGMENT_RE.test(seg) || FORBIDDEN_KEYS.has(seg)) {
      throw new TypeError(`Invalid path segment "${seg}" in ${label}`);
    }
  }
  return Object.freeze(segments);
}

export function getPath(obj, pathOrSegments) {
  const segments = typeof pathOrSegments === 'string' ? compilePath(pathOrSegments) : pathOrSegments;
  let cur = obj;
  for (const seg of segments) {
    if (cur === null || typeof cur !== 'object' || !Object.hasOwn(cur, seg)) return undefined;
    cur = cur[seg];
  }
  return cur;
}

export function compileSelector(sel, label = 'selector', depth = 0) {
  if (depth > 4) throw new TypeError(`Selector nesting too deep in ${label}`);
  if (typeof sel === 'string') {
    const segments = compilePath(sel, label);
    return item => {
      const value = getPath(item, segments);
      return typeof value === 'string' ? value : undefined;
    };
  }
  if (Array.isArray(sel)) {
    if (!sel.length) throw new TypeError(`Selector fallback array cannot be empty in ${label}`);
    const fns = sel.map((child, i) => compileSelector(child, `${label}[${i}]`, depth + 1));
    return item => {
      for (const fn of fns) {
        const value = fn(item);
        if (typeof value === 'string' && value.length > 0) return value;
      }
      return undefined;
    };
  }
  if (isPlainObject(sel)) {
    assertNoProtoKeys(sel, label);
    const keys = Object.keys(sel);
    if (keys.length !== 2 || typeof sel.path !== 'string' || typeof sel.join !== 'string') {
      throw new TypeError(`Join selector in ${label} must have string "path" and "join"`);
    }
    const segments = compilePath(sel.path, `${label}.path`);
    const joiner = sel.join;
    return item => {
      const value = getPath(item, segments);
      if (!Array.isArray(value)) return undefined;
      const parts = value.filter(x => typeof x === 'string' && x.length > 0);
      return parts.length ? parts.join(joiner) : undefined;
    };
  }
  throw new TypeError(`Invalid selector in ${label}`);
}

export function validateEndpointUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.length || rawUrl.length > 2048 || /[\x00-\x20\x7f]/.test(rawUrl)) {
    throw new TypeError('Invalid request.url');
  }
  let url;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new TypeError('Unparseable request.url');
  }
  if (url.protocol !== 'https:') throw new TypeError('request.url must use https:');
  if (url.port) throw new TypeError('request.url must use default HTTPS port 443');
  if (url.username || url.password) throw new TypeError('request.url must not contain credentials');
  const authority = rawUrl.slice('https://'.length).split(/[/?#]/, 1)[0];
  if (!authority || authority.includes('@')) throw new TypeError('request.url must not contain credentials');
  if (url.hash) throw new TypeError('request.url must not contain a fragment');

  const rawHost = url.hostname.toLowerCase();
  if (!rawHost || rawHost.startsWith('[') || rawHost.includes(':')) {
    throw new TypeError('request.url rejects IPv6 literals');
  }
  // Allow at most one trailing DNS root dot; reject empty labels (e.g. a..b or 0x7f.0.0.1..)
  const host = rawHost.endsWith('.') ? rawHost.slice(0, -1) : rawHost;
  const labels = host.split('.');
  if (labels.length < 2 || labels.some(label => !DNS_LABEL_RE.test(label))) {
    throw new TypeError('request.url must use a valid public hostname');
  }
  if (isIP(host) !== 0 || /^\d+(?:\.\d+)*$/.test(host) || /^0x[0-9a-f]+(?:\.|$)/.test(host)) {
    throw new TypeError('request.url rejects IP literals');
  }
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host === 'local' ||
    host.endsWith('.local') ||
    host === 'internal' ||
    host.endsWith('.internal') ||
    host === 'localdomain' ||
    host.endsWith('.localdomain') ||
    host.endsWith('.arpa')
  ) {
    throw new TypeError('request.url rejects local/internal hostnames');
  }
  return url.href;
}

function cloneJsonTemplate(val, label, depth = 0) {
  if (depth > 16) throw new TypeError(`${label} nesting exceeds limit`);
  if (val === null || typeof val === 'string' || typeof val === 'boolean') return val;
  if (typeof val === 'number') {
    if (!Number.isFinite(val)) throw new TypeError(`Non-finite number in ${label}`);
    return val;
  }
  if (Array.isArray(val)) {
    return Object.freeze(val.map((item, i) => cloneJsonTemplate(item, `${label}[${i}]`, depth + 1)));
  }
  if (isPlainObject(val)) {
    assertNoProtoKeys(val, label);
    const out = {};
    for (const [k, v] of Object.entries(val)) {
      out[k] = cloneJsonTemplate(v, `${label}.${k}`, depth + 1);
    }
    return Object.freeze(out);
  }
  throw new TypeError(`Invalid JSON value in ${label}`);
}

function substituteString(template, query, goal) {
  if (!template.includes('$query') && !template.includes('$goal')) return template;
  return template.replace(/\$(query|goal)/g, (_, name) => (name === 'query' ? query : goal));
}

function substituteTemplate(val, query, goal) {
  if (typeof val === 'string') return substituteString(val, query, goal);
  if (Array.isArray(val)) return val.map(item => substituteTemplate(item, query, goal));
  if (val !== null && typeof val === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(val)) out[k] = substituteTemplate(v, query, goal);
    return out;
  }
  return val;
}

export function compileSpec(raw, { expectedId, allowCore = false } = {}) {
  if (!isPlainObject(raw)) throw new TypeError('Provider spec must be a JSON object');
  assertNoProtoKeys(raw, 'spec');

  if (raw.schemaVersion !== 1) throw new TypeError('Provider spec schemaVersion must be 1');

  if (typeof raw.id !== 'string' || !ID_RE.test(raw.id) || FORBIDDEN_KEYS.has(raw.id)) {
    throw new TypeError('Invalid provider id');
  }
  if (expectedId !== undefined && raw.id !== expectedId) {
    throw new TypeError(`Provider id "${raw.id}" does not match filename "${expectedId}.json"`);
  }

  if (raw.core !== undefined && typeof raw.core !== 'boolean') {
    throw new TypeError('Provider core must be a boolean');
  }
  const core = Boolean(raw.core);
  if (core && !allowCore) {
    throw new TypeError('External provider specs cannot set core: true');
  }

  if (!Array.isArray(raw.capabilities) || !raw.capabilities.length) {
    throw new TypeError('Provider capabilities must be a non-empty array');
  }
  for (const cap of raw.capabilities) {
    if (typeof cap !== 'string' || !VALID_CAPABILITIES.has(cap)) {
      throw new TypeError(`Invalid capability "${cap}"`);
    }
  }
  if (new Set(raw.capabilities).size !== raw.capabilities.length) {
    throw new TypeError('Provider capabilities must be unique');
  }
  const capabilities = Object.freeze([...raw.capabilities]);

  let role;
  if (raw.role === undefined) {
    role = capabilities.length === 1 && capabilities[0] === 'general' ? 'primary' : 'specialist';
  } else if (raw.role === 'primary' || raw.role === 'specialist') {
    role = raw.role;
  } else {
    throw new TypeError(`Invalid provider role "${raw.role}"`);
  }

  let intent;
  if (raw.intent !== undefined) {
    if (typeof raw.intent !== 'string' || !INTENT_PRIORITY.includes(raw.intent)) {
      throw new TypeError(`Invalid provider intent "${raw.intent}"`);
    }
    intent = raw.intent;
  }

  if (typeof raw.key !== 'string' || !KEY_RE.test(raw.key)) {
    throw new TypeError('Invalid provider key env var name');
  }
  if (!Number.isSafeInteger(raw.price) || raw.price < 0 || raw.price > 1_000_000) {
    throw new RangeError('Provider price must be a safe integer in 0..1_000_000');
  }
  if (!Number.isSafeInteger(raw.medianMs) || raw.medianMs < 1 || raw.medianMs > 60_000) {
    throw new RangeError('Provider medianMs must be a safe integer in 1..60_000');
  }
  let timeoutMs;
  if (raw.timeoutMs !== undefined) {
    if (!Number.isSafeInteger(raw.timeoutMs) || raw.timeoutMs < 500 || raw.timeoutMs > 30_000) {
      throw new RangeError('Provider timeoutMs must be a safe integer in 500..30_000');
    }
    timeoutMs = raw.timeoutMs;
  }

  // Request contract
  if (!isPlainObject(raw.request)) throw new TypeError('Provider request must be an object');
  assertNoProtoKeys(raw.request, 'request');

  const method = raw.request.method;
  if (method !== 'GET' && method !== 'POST') {
    throw new TypeError('request.method must be GET or POST');
  }
  const url = validateEndpointUrl(raw.request.url);

  if (!isPlainObject(raw.request.auth)) throw new TypeError('request.auth must be an object');
  assertNoProtoKeys(raw.request.auth, 'request.auth');
  let auth;
  let authHeaderLower;
  if (raw.request.auth.type === 'bearer') {
    auth = Object.freeze({ type: 'bearer' });
    authHeaderLower = 'authorization';
  } else if (raw.request.auth.type === 'header') {
    const name = raw.request.auth.name;
    if (typeof name !== 'string' || !HEADER_NAME_RE.test(name) || FORBIDDEN_KEYS.has(name.toLowerCase())) {
      throw new TypeError('Invalid request.auth.name header');
    }
    const lower = name.toLowerCase();
    if (FORBIDDEN_HEADERS.has(lower)) {
      throw new TypeError(`Forbidden auth header "${name}"`);
    }
    auth = Object.freeze({ type: 'header', name });
    authHeaderLower = lower;
  } else {
    throw new TypeError('request.auth.type must be "bearer" or "header"');
  }

  const staticHeaders = {};
  if (raw.request.headers !== undefined) {
    if (!isPlainObject(raw.request.headers)) throw new TypeError('request.headers must be a plain object');
    assertNoProtoKeys(raw.request.headers, 'request.headers');
    const seen = new Set();
    for (const [name, value] of Object.entries(raw.request.headers)) {
      if (!HEADER_NAME_RE.test(name)) throw new TypeError(`Invalid header name "${name}"`);
      const lower = name.toLowerCase();
      if (FORBIDDEN_HEADERS.has(lower) || FORBIDDEN_KEYS.has(lower) || lower === 'authorization' || lower === authHeaderLower || seen.has(lower)) {
        throw new TypeError(`Forbidden or duplicate header "${name}"`);
      }
      if (typeof value !== 'string' || /[\x00-\x08\x0a-\x1f\x7f]/.test(value)) {
        throw new TypeError(`Invalid header value for "${name}"`);
      }
      seen.add(lower);
      staticHeaders[name] = value;
    }
  }
  const headers = Object.freeze(staticHeaders);

  let params;
  let body;
  if (method === 'GET') {
    if (raw.request.body !== undefined) throw new TypeError('GET provider must not define request.body');
    if (!isPlainObject(raw.request.params)) throw new TypeError('GET provider requires plain object request.params');
    assertNoProtoKeys(raw.request.params, 'request.params');
    const paramTemplate = [];
    for (const [k, v] of Object.entries(raw.request.params)) {
      if (typeof v !== 'string' && typeof v !== 'number' && typeof v !== 'boolean') {
        throw new TypeError(`request.params.${k} must be string, number or boolean`);
      }
      if (typeof v === 'number' && !Number.isFinite(v)) {
        throw new TypeError(`request.params.${k} must be finite`);
      }
      paramTemplate.push([k, v]);
    }
    params = (query, goal = query) => {
      const out = {};
      for (const [k, v] of paramTemplate) {
        out[k] = typeof v === 'string'
          ? substituteString(v, query, goal)
          : String(v);
      }
      return out;
    };
  } else {
    if (raw.request.params !== undefined) throw new TypeError('POST provider must not define request.params');
    if (raw.request.body === undefined) throw new TypeError('POST provider requires request.body');
    const bodyTemplate = cloneJsonTemplate(raw.request.body, 'request.body');
    body = (query, goal = query) => substituteTemplate(bodyTemplate, query, goal);
  }

  // Response contract
  if (!isPlainObject(raw.response)) throw new TypeError('Provider response must be an object');
  assertNoProtoKeys(raw.response, 'response');

  const itemsPath = compilePath(raw.response.items, 'response.items');
  let maxItems = 5;
  if (raw.response.maxItems !== undefined) {
    if (!Number.isSafeInteger(raw.response.maxItems) || raw.response.maxItems < 1 || raw.response.maxItems > 5) {
      throw new RangeError('response.maxItems must be an integer in 1..5');
    }
    maxItems = raw.response.maxItems;
  }

  let check;
  const hasOkField = raw.response.okField !== undefined;
  const hasOkValue = raw.response.okValue !== undefined;
  if (hasOkField !== hasOkValue) {
    throw new TypeError('response.okField and response.okValue must be provided together');
  }
  if (hasOkField) {
    const okSegments = compilePath(raw.response.okField, 'response.okField');
    const okValue = raw.response.okValue;
    if (
      okValue !== null &&
      typeof okValue !== 'string' &&
      typeof okValue !== 'number' &&
      typeof okValue !== 'boolean'
    ) {
      throw new TypeError('response.okValue must be a primitive JSON value');
    }
    check = data => getPath(data, okSegments) === okValue;
  }

  const readUrl = compileSelector(raw.response.url, 'response.url');
  const readTitle = compileSelector(raw.response.title, 'response.title');
  const readSnippet = compileSelector(raw.response.snippet, 'response.snippet');

  const read = data => {
    const list = getPath(data, itemsPath);
    if (!Array.isArray(list)) {
      throw new TypeError(`Expected array at response.items (${raw.response.items})`);
    }
    return list.slice(0, maxItems).map(item => ({
      url: readUrl(item),
      title: readTitle(item),
      snippet: readSnippet(item),
    }));
  };

  const compiled = {
    id: raw.id,
    role,
    core,
    ...(intent ? { intent } : {}),
    capabilities,
    key: raw.key,
    price: raw.price,
    medianMs: raw.medianMs,
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    method,
    url,
    auth,
    headers,
    ...(params ? { params } : { body }),
    maxItems,
    ...(check ? { check } : {}),
    read,
  };
  return Object.freeze(compiled);
}

export function loadJsonDir(dirPath, { allowCore = false, existing = null, checkPerms = !allowCore } = {}) {
  const providers = {};
  const errors = [];

  if (typeof dirPath !== 'string' || !path.isAbsolute(dirPath)) {
    errors.push(`Invalid provider directory (must be absolute): ${String(dirPath)}`);
    return { providers, errors };
  }

  let realDir;
  let dirStat;
  try {
    realDir = realpathSync(dirPath);
    dirStat = statSync(realDir);
  } catch (err) {
    errors.push(`Cannot access provider directory "${dirPath}": ${err.message}`);
    return { providers, errors };
  }

  if (!dirStat.isDirectory() || realDir === path.parse(realDir).root) {
    errors.push(`Invalid provider directory "${dirPath}"`);
    return { providers, errors };
  }
  if (checkPerms && (dirStat.mode & 0o002) !== 0) {
    errors.push(`Rejected world-writable provider directory "${dirPath}"`);
    return { providers, errors };
  }

  let entries;
  try {
    entries = readdirSync(realDir).sort();
  } catch (err) {
    errors.push(`Cannot read provider directory "${dirPath}": ${err.message}`);
    return { providers, errors };
  }

  const openFlags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0);
  for (const name of entries) {
    if (!name.endsWith('.json')) continue;
    const expectedId = name.slice(0, -5);
    const entryPath = path.join(realDir, name);
    let fd;
    try {
      // Pin directly by FD with O_NOFOLLOW to eliminate symlink escapes, subdir permission bypasses, and TOCTOU races.
      fd = openSync(entryPath, openFlags);
      const fstat = fstatSync(fd);
      if (!fstat.isFile()) throw new Error('Not a regular file');
      if (checkPerms && (fstat.mode & 0o002) !== 0) {
        throw new Error('File is world-writable');
      }
      if (fstat.size > MAX_SPEC_BYTES) {
        throw new Error(`File exceeds ${MAX_SPEC_BYTES} bytes`);
      }
      const chunk = Buffer.allocUnsafe(MAX_SPEC_BYTES + 1);
      let total = 0;
      while (total < chunk.length) {
        const n = readSync(fd, chunk, total, chunk.length - total, null);
        if (n <= 0) break;
        total += n;
      }
      if (total > MAX_SPEC_BYTES) {
        throw new Error(`File exceeds ${MAX_SPEC_BYTES} bytes`);
      }
      const parsed = JSON.parse(chunk.subarray(0, total).toString('utf8'));
      const compiled = compileSpec(parsed, { expectedId, allowCore });
      if ((existing && Object.hasOwn(existing, compiled.id)) || Object.hasOwn(providers, compiled.id)) {
        throw new Error(`Provider "${compiled.id}" shadows an existing provider`);
      }
      providers[compiled.id] = compiled;
    } catch (err) {
      errors.push(`${entryPath}: ${err.message}`);
    } finally {
      if (fd !== undefined) {
        try { closeSync(fd); } catch {}
      }
    }
  }

  return { providers, errors };
}
