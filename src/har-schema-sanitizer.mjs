import { randomUUID } from 'node:crypto';
import { open, readFile, realpath, rename, stat, unlink } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const REDACTED = '<REDACTED>';
const HOST = '<ELN_HOST>';
const METHODS = new Set('GET HEAD POST PUT PATCH DELETE OPTIONS TRACE CONNECT'.split(' '));
const PATH_SEGMENTS = new Set((
  'api rest rpc v1 v2 v3 v4 eln app auth session login logout token refresh ' +
  'record records experiment experiments notebook notebooks entry entries folder folders ' +
  'section sections block blocks attachment attachments file files resource resources ' +
  'project projects workspace workspaces template templates version versions revision revisions ' +
  'user users me list get search create update save autosave draft drafts publish submit ' +
  'detail details edit content data upload download batch export import index html'
).split(' '));
const JSON_KEYS = new Set((
  'id _id uuid type kind key name title text html content value values data body result results ' +
  'items list count total page size pageSize offset limit next previous cursor status code ' +
  'message error errors success ok enabled active visible editable required version revision ' +
  'record recordId record_id records experiment experimentId experiments notebook notebookId ' +
  'section sectionId section_id sections block blockId blocks attachment attachmentId ' +
  'attachments files fileId filename fileName mimeType contentType metadata meta attributes ' +
  'props properties children parent parentId order index position rows columns cells fields ' +
  'label description tags format payload query filter sort timestamp createdAt updatedAt ' +
  'user userId author owner ownerId draft draftId template templateId changes operations ' +
  'path op method headers url link links href src width height length language schema ' +
  'authorization Authorization cookie Cookie cookies set-cookie Set-Cookie token access_token ' +
  'refresh_token id_token accessToken refreshToken idToken jwt JWT password passwd pwd ' +
  'secret client_secret clientSecret api_key apiKey csrf csrfToken csrf_token xsrf xsrfToken ' +
  'session sessionId session_id credential credentials X-CSRF-Token X-XSRF-Token'
).split(' '));
const HEADER_NAMES = new Set((
  'accept accept-encoding accept-language authorization cache-control content-disposition ' +
  'content-encoding content-length content-type cookie date etag host if-match if-none-match ' +
  'last-modified location origin pragma proxy-authorization referer server set-cookie ' +
  'user-agent vary www-authenticate x-api-key x-auth-token x-csrf-token x-xsrf-token ' +
  'x-request-id x-requested-with :authority :method :path :scheme :status'
).split(' '));
const MEDIA_TYPES = new Set((
  'application/json application/problem+json application/ld+json application/vnd.api+json ' +
  'application/json-patch+json application/merge-patch+json application/graphql-response+json ' +
  'application/x-www-form-urlencoded multipart/form-data application/octet-stream ' +
  'application/xml application/xhtml+xml application/javascript application/pdf application/zip ' +
  'text/plain text/html text/css text/xml text/javascript text/csv text/event-stream ' +
  'image/png image/jpeg image/gif image/webp image/svg+xml'
).split(' '));
const LOCAL_NAME = /^[\p{L}_][\p{L}\p{N}_.-]{0,95}$/u;
const LOCAL_SEGMENT = /^[\p{L}][\p{L}\p{N}_-]{0,47}(?:\.(?:json|html?|xml|do|action|aspx?|php))?$/u;
const HTML = /<(?:!doctype\s+html\b|!--|\/?[a-z][\w:-]*(?=[\s/>])[^<>]*>)/i;

function sensitive(name) {
  const compact = name.toLowerCase().replace(/[^a-z0-9]/g, '');
  return /authorization|authentication|cookie|token|jwt|csrf|xsrf|password|passwd|secret|credential|apikey|privatekey|accesskey|session|bearer/.test(compact)
    || ['auth', 'xauth', 'pwd', 'sid', 'passphrase'].includes(compact);
}

function safeName(name, index, allowed, preserveNames, noun) {
  if (allowed.has(name) || (preserveNames && LOCAL_NAME.test(name))) return name;
  return '<' + noun + '_' + (index + 1) + '>';
}

function credentialString(text) {
  return typeof text === 'string' && (
    /^(?:bearer|basic)\s+\S+/i.test(text) || /^eyJ[\w-]+\.[\w-]+\.[\w-]+$/.test(text)
  );
}

function stringShape(text) {
  if (credentialString(text)) return REDACTED;
  return HTML.test(text) ? 'string(html, len=' + text.length + ')' : 'string(plain)';
}

function jsonShape(value, preserveNames) {
  if (value === null) return 'null';
  if (typeof value === 'string') return stringShape(value);
  if (Array.isArray(value)) return value.map(item => jsonShape(item, preserveNames));
  if (typeof value !== 'object') return typeof value;
  // Array positions and object member positions let a local reviewer resolve every placeholder.
  return Object.fromEntries(Object.entries(value).map(([key, child], i) => [
    preserveNames ? key : safeName(key, i, JSON_KEYS, false, 'field'),
    sensitive(key) ? REDACTED : jsonShape(child, preserveNames),
  ]));
}

function pathTemplate(rawUrl, preserveNames) {
  try {
    if (typeof rawUrl !== 'string' || !rawUrl) throw new Error();
    const url = new URL(rawUrl, 'https://eln.invalid');
    if (!['http:', 'https:'].includes(url.protocol)) throw new Error();
    const parts = url.pathname.split('/').map(part => {
      if (!part) return '';
      let segment;
      try {
        segment = decodeURIComponent(part);
      } catch {
        return '<segment>';
      }
      if (/^\d+$/.test(segment)) return '{id}';
      if (/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(segment)) return '{uuid}';
      if (PATH_SEGMENTS.has(segment)) return segment;
      if (preserveNames && LOCAL_SEGMENT.test(segment)
          && !/^[a-f\d]{12,}$|^[a-z0-9]{26,}$/i.test(segment)) {
        return segment;
      }
      return '<segment>';
    });
    return HOST + parts.join('/');
  } catch {
    return HOST + '/<segment>';
  }
}

function headersOf(message) {
  return Array.isArray(message?.headers) ? message.headers : [];
}

function headerShape(message, preserveNames) {
  return headersOf(message).map((header, i) => {
    const key = typeof header?.name === 'string' ? header.name.trim().toLowerCase() : '';
    return {
      name: safeName(key, i, HEADER_NAMES, preserveNames, 'header'),
      value: sensitive(key) || credentialString(header?.value) ? REDACTED : 'string(plain)',
    };
  });
}

function mediaType(raw) {
  if (typeof raw !== 'string') return null;
  const type = raw.split(';', 1)[0].trim().toLowerCase();
  if (MEDIA_TYPES.has(type)) return type;
  if (/^application\/[a-z0-9.+-]+\+json$/.test(type)) return 'application/*+json';
  if (/^application\/[a-z0-9.+-]+\+xml$/.test(type)) return 'application/*+xml';
  return null;
}

function contentTypeOf(message, body) {
  const header = headersOf(message).find(item =>
    typeof item?.name === 'string' && item.name.trim().toLowerCase() === 'content-type');
  return mediaType(header?.value) ?? mediaType(body?.mimeType);
}

function formShape(params, preserveNames) {
  return {
    kind: 'form',
    fields: params.map((param, i) => {
      const key = typeof param?.name === 'string' ? param.name : '';
      const name = preserveNames ? key : safeName(key, i, JSON_KEYS, false, 'field');
      const value = sensitive(key) || credentialString(param?.value) ? REDACTED
        : typeof param?.fileName === 'string' ? 'file' : 'string(plain)';
      return { name, value };
    }),
  };
}

function bodyShape(body, contentType, preserveNames) {
  if (!body || typeof body !== 'object') return null;
  if (Array.isArray(body.params) && (body.params.length || typeof body.text !== 'string')) {
    return formShape(body.params, preserveNames);
  }
  if (typeof body.text !== 'string') return null;
  let text = body.text;
  if (body.encoding) {
    if (typeof body.encoding !== 'string' || body.encoding.toLowerCase() !== 'base64') {
      return { kind: 'opaque' };
    }
    // HAR uses standard Base64. Reject malformed data instead of silently decoding a prefix.
    const encoded = text.replace(/[\t\r\n ]/g, '');
    if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(encoded)) {
      return { kind: 'opaque' };
    }
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.from(encoded, 'base64'));
    } catch {
      return { kind: 'opaque' };
    }
  }
  if (contentType === 'application/x-www-form-urlencoded') {
    const params = Array.from(new URLSearchParams(text), ([name, value]) => ({ name, value }));
    return formShape(params, preserveNames);
  }
  let parsed;
  try {
    parsed = JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch {
    if (contentType === 'text/html' || HTML.test(text) && !contentType) {
      return { kind: 'html', length: text.length };
    }
    return { kind: 'opaque' };
  }
  return { kind: 'json', shape: jsonShape(parsed, preserveNames) };
}

/**
 * Extract protocol structure offline. Select only the relevant HAR entries before calling.
 * preserveNames exposes custom JSON keys for local comparison; they can contain sample identifiers.
 * Both modes retain array cardinalities and HTML lengths.
 */
export function sanitizeHarObject(har, { preserveNames = false } = {}) {
  if (!Array.isArray(har?.log?.entries)) throw new TypeError('Invalid HAR document.');
  // Enable local names only through an explicit boolean.
  const local = preserveNames === true;
  const entries = har.log.entries.map(entry => {
    const request = entry?.request;
    const response = entry?.response;
    const method = typeof request?.method === 'string' ? request.method.toUpperCase() : '';
    const requestType = contentTypeOf(request, request?.postData);
    const responseType = contentTypeOf(response, response?.content);
    return {
      request: {
        method: METHODS.has(method) ? method : '<method>',
        path: pathTemplate(request?.url, local),
        contentType: requestType,
        headers: headerShape(request, local),
        body: bodyShape(request?.postData, requestType, local),
      },
      response: {
        status: Number.isInteger(response?.status) && response.status >= 100 && response.status <= 599
          ? response.status : null,
        contentType: responseType,
        headers: headerShape(response, local),
        body: bodyShape(response?.content, responseType, local),
      },
    };
  });
  return local ? { localNames: true, entries } : { entries };
}

async function writeOutput(inputPath, outputPath, data) {
  const input = await stat(inputPath, { bigint: true });
  let destination;
  try {
    destination = await stat(outputPath, { bigint: true });
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  if (destination && (input.dev === destination.dev && input.ino === destination.ino ||
    await realpath(outputPath) === await realpath(inputPath))) {
    throw new Error('Input and output refer to the same file.');
  }
  const temporary = join(dirname(outputPath), '.har-schema-' + randomUUID() + '.tmp');
  const file = await open(temporary, 'wx', 0o600);
  try {
    try {
      await file.writeFile(data, 'utf8');
    } finally {
      await file.close();
    }
    await rename(temporary, outputPath);
  } catch (error) {
    await unlink(temporary);
    throw error;
  }
}

async function main(args) {
  const [input, output, option] = args;
  if (!input || !output || args.length > 3 || (option !== undefined && option !== '--local-names')) {
    process.stderr.write('Usage: node har-schema-sanitizer.mjs <input.har> <output.json> [--local-names]\n');
    return 2;
  }
  try {
    const raw = await readFile(input, 'utf8');
    const har = JSON.parse(raw.replace(/^\uFEFF/, ''));
    const schema = sanitizeHarObject(har, { preserveNames: option === '--local-names' });
    await writeOutput(input, output, JSON.stringify(schema, null, 2) + '\n');
    return 0;
  } catch {
    // Parser errors, syscall errors, and paths may contain the confidential input.
    process.stderr.write('Could not convert HAR. Check input, output and file permissions locally.\n');
    return 1;
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  process.exitCode = await main(process.argv.slice(2));
}
