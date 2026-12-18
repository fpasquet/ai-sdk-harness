import type { IncomingMessage, ServerResponse } from 'node:http';

import type { Reply } from '../../common/http-reply.js';
import type { Sandboxes } from '../sandboxes/sandboxes.js';

import {
  offsetOf,
  optionalBoolean,
  optionalString,
  readBytes,
  readJson,
  requiredString,
  stringList,
  stringRecord,
  transformationList,
} from '../../common/http-body.js';
import { HttpError } from '../../common/http-error.js';
import { NO_CONTENT } from '../../common/http-reply.js';
import { PACKAGE_VERSION } from '../../common/package-version.js';
import { MAX_INPUT_WRITE_BYTES } from '../../protocol/api.js';
import { PROTOCOL_VERSION } from '../../protocol/version.js';
import { execRelay } from './exec-relay.js';

interface Context {
  sandboxes: Sandboxes;
  /** The route's captures: the sandbox's name first, then the rest. */
  params: string[];
  request: IncomingMessage;
  response: ServerResponse;
  /** The longest a command's output is streamed by the service. */
  streamMaxMs?: number;
}

/** A route handles its request, or streams its own answer and replies with nothing. */
type Handler = (context: Context) => Promise<Reply | undefined>;

export interface Route {
  method: string;
  path: RegExp;
  handle: Handler;
}

const network = async (request: IncomingMessage) => {
  const body = await readJson(request);
  return {
    allowedHosts: stringList(body, 'allowedHosts'),
    baseUrls: stringRecord(body, 'baseUrls'),
    nodeUseEnvProxy: optionalBoolean(body, 'nodeUseEnvProxy'),
    template: optionalString(body, 'template'),
    image: optionalString(body, 'image'),
    name: optionalString(body, 'name'),
    labels: stringRecord(body, 'labels'),
  };
};

/** The image a template is made on, from the query: the service's default without. */
const imageOf = (request: IncomingMessage): string | undefined =>
  new URL(request.url ?? '/', 'http://service').searchParams.get('image') ?? undefined;

/**
 * A time of the query, `key`: an ISO 8601 timestamp, or milliseconds since the epoch. In
 * milliseconds; `undefined` without it.
 */
function timeOf(request: IncomingMessage, key: string): number | undefined {
  const value = new URL(request.url ?? '/', 'http://service').searchParams.get(key);
  if (value === null) return undefined;
  const time = /^\d+$/.test(value) ? Number(value) : Date.parse(value);
  if (Number.isNaN(time)) {
    throw new HttpError(
      400,
      `\`${key}\` must be an ISO 8601 timestamp, or milliseconds since the epoch.`,
    );
  }
  return time;
}

/**
 * The labels a listing is filtered by, from the query: each `labels.<key>=<value>`, as Compute
 * Engine names them in its own filters.
 */
function labelsOf(request: IncomingMessage): Record<string, string> {
  const query = new URL(request.url ?? '/', 'http://service').searchParams;
  // No prototype: `labels.__proto__` or `labels.constructor` are keys like any other, which the
  // check of the labels refuses or keeps, never a property of Object.
  const labels: Record<string, string> = Object.create(null) as Record<string, string>;
  for (const [key, value] of query) {
    if (!key.startsWith('labels.')) continue;
    const label = key.slice('labels.'.length);
    if (labels[label] !== undefined && labels[label] !== value) {
      throw new HttpError(400, `The label "${label}" is given twice, with two values.`);
    }
    labels[label] = value;
  }
  return labels;
}

const SANDBOX = '/v1/sandboxes/([^/]+)';

const route = (method: string, path: RegExp, handle: Handler): Route => ({ method, path, handle });

/**
 * The service's API, version 1: the same as `ai-sdk-sandbox-cloud-run`'s. Every route but the
 * health check sits under `/v1`; a sandbox's ports are reached by the tunnel (`port-tunnel.ts`),
 * outside these routes.
 */
export const ROUTES: Route[] = [
  route('GET', /^\/health$/, () =>
    Promise.resolve({
      status: 200,
      body: { status: 'ok', protocol: PROTOCOL_VERSION, version: PACKAGE_VERSION },
    }),
  ),
  // Beyond `ai-sdk-sandbox-cloud-run`'s API: boots what a sandbox will need, ahead of it.
  route('POST', /^\/v1\/prepare$/, async ({ sandboxes, request }) => {
    // An earlier client sends no body: the proxy only.
    const body = await readJson(request);
    await sandboxes.prepare({
      template: optionalString(body, 'template'),
      image: optionalString(body, 'image'),
    });
    return NO_CONTENT;
  }),
  // Beyond `ai-sdk-sandbox-cloud-run`'s API: the sandboxes, and the machines of the warm pool.
  route('GET', /^\/v1\/sandboxes$/, async ({ sandboxes, request }) => ({
    status: 200,
    body: await sandboxes.list({ labels: labelsOf(request) }),
  })),
  route('POST', /^\/v1\/sandboxes$/, async ({ sandboxes, request }) => {
    const { name, ...options } = await network(request);
    return { status: 201, body: await sandboxes.create(name ?? '', options) };
  }),
  route(
    'POST',
    new RegExp(`^${SANDBOX}/resume$`),
    async ({ sandboxes, params: [name = ''], request }) => ({
      status: 200,
      body: await sandboxes.resume(name, await network(request)),
    }),
  ),
  route(
    'POST',
    new RegExp(`^${SANDBOX}/suspend$`),
    async ({ sandboxes, params: [name = ''], request }) => ({
      status: 200,
      body: await sandboxes.suspend(name, { metricsSince: timeOf(request, 'metricsSince') }),
    }),
  ),
  route(
    'GET',
    new RegExp(`^${SANDBOX}/metrics$`),
    async ({ sandboxes, params: [name = ''], request }) => ({
      status: 200,
      body: await sandboxes.metrics(name, timeOf(request, 'since')),
    }),
  ),
  route('GET', new RegExp(`^${SANDBOX}/usage$`), async ({ sandboxes, params: [name = ''] }) => ({
    status: 200,
    body: await sandboxes.usage(name),
  })),
  route('GET', new RegExp(`^${SANDBOX}$`), async ({ sandboxes, params: [name = ''] }) => ({
    status: 200,
    body: await sandboxes.describe(name),
  })),
  route(
    'DELETE',
    new RegExp(`^${SANDBOX}$`),
    async ({ sandboxes, params: [name = ''], request }) => ({
      status: 200,
      body: await sandboxes.delete(name, { metricsSince: timeOf(request, 'metricsSince') }),
    }),
  ),
  route(
    'POST',
    new RegExp(`^${SANDBOX}/exec$`),
    async ({ sandboxes, params: [name = ''], request, response, streamMaxMs }) => {
      await execRelay(sandboxes, name, {
        request,
        response,
        ...(streamMaxMs !== undefined && { maxMs: streamMaxMs }),
      });
      return undefined;
    },
  ),
  route(
    'GET',
    new RegExp(`^${SANDBOX}/processes/([^/]+)$`),
    async ({ sandboxes, params: [name = '', id = ''] }) => ({
      status: 200,
      body: await (await sandboxes.agent(name)).wait(id),
    }),
  ),
  route(
    'DELETE',
    new RegExp(`^${SANDBOX}/processes/([^/]+)$`),
    async ({ sandboxes, params: [name = '', id = ''] }) => {
      await (await sandboxes.agent(name)).kill(id);
      return NO_CONTENT;
    },
  ),
  route(
    'POST',
    new RegExp(`^${SANDBOX}/processes/([^/]+)/stdin$`),
    async ({ sandboxes, params: [name = '', id = ''], request }) => {
      const offset = offsetOf(request);
      const bytes = await readBytes(request, MAX_INPUT_WRITE_BYTES);
      await (await sandboxes.agent(name)).writeInput(id, offset, bytes);
      return NO_CONTENT;
    },
  ),
  route(
    'DELETE',
    new RegExp(`^${SANDBOX}/processes/([^/]+)/stdin$`),
    async ({ sandboxes, params: [name = '', id = ''] }) => {
      await (await sandboxes.agent(name)).endInput(id);
      return NO_CONTENT;
    },
  ),
  route(
    'DELETE',
    new RegExp(`^${SANDBOX}/processes$`),
    async ({ sandboxes, params: [name = ''] }) => {
      await (await sandboxes.agent(name)).killAll();
      return NO_CONTENT;
    },
  ),
  route(
    'POST',
    new RegExp(`^${SANDBOX}/transformations$`),
    async ({ sandboxes, params: [name = ''], request }) => {
      await sandboxes.addTransformations(name, transformationList(await readJson(request)));
      return NO_CONTENT;
    },
  ),
  route(
    'PUT',
    new RegExp(`^${SANDBOX}/transformations$`),
    async ({ sandboxes, params: [name = ''], request }) => {
      await sandboxes.setTransformations(name, transformationList(await readJson(request)));
      return NO_CONTENT;
    },
  ),
  route(
    'PUT',
    new RegExp(`^${SANDBOX}/network$`),
    async ({ sandboxes, params: [name = ''], request }) => {
      const { allowedHosts = [] } = await network(request);
      await sandboxes.setAllowedHosts(name, allowedHosts);
      return NO_CONTENT;
    },
  ),
  route(
    'POST',
    new RegExp(`^${SANDBOX}/template$`),
    async ({ sandboxes, params: [name = ''], request }) => {
      await sandboxes.saveTemplate(name, requiredString(await readJson(request), 'id'));
      return NO_CONTENT;
    },
  ),
  route('GET', /^\/v1\/templates\/([^/]+)$/, async ({ sandboxes, params: [id = ''], request }) =>
    (await sandboxes.templateExists(id, imageOf(request)))
      ? { status: 200, body: { id } }
      : { status: 404, body: { error: `No template "${id}".` } },
  ),
  route(
    'DELETE',
    /^\/v1\/templates\/([^/]+)$/,
    async ({ sandboxes, params: [id = ''], request }) => {
      await sandboxes.deleteTemplate(id, imageOf(request));
      return NO_CONTENT;
    },
  ),
];
