import type { HarnessV1PortEndpoint, HarnessV1RequestTransformation } from '@ai-sdk/harness';

import { HarnessSandboxAuthenticationError } from '@ai-sdk/harness';
import { setTimeout as sleep } from 'node:timers/promises';

import type {
  CapacityRefusal,
  SandboxCommand,
  SandboxDescription,
  SandboxEgressUsage,
  SandboxInfo,
  SandboxList,
  SandboxMetrics,
  SandboxNetwork,
  SandboxReport,
} from '../../protocol/api.js';
import type { IdentityToken } from './identity-token.js';

import { SANDBOX_MAX_RUNNING } from '../../protocol/api.js';
import { PROTOCOL_HEADER, PROTOCOL_VERSION, SERVICE_TOKEN_HEADER } from '../../protocol/version.js';
import { GceSandboxCapacityError } from '../errors/gce-sandbox-capacity-error.js';
import { GceSandboxServiceError } from '../errors/gce-sandbox-service-error.js';
import { GCE_SANDBOX_PROVIDER_ID } from '../provider-id.js';

interface CallOptions {
  body?: unknown;
  abortSignal?: AbortSignal;
  /** Statuses that are an answer rather than an error. */
  accept?: readonly number[];
}

const encoder = new TextEncoder();

/** The path of a template, the image it was made on in its query. */
const templatePath = (id: string, image: string | undefined): string =>
  image === undefined
    ? `v1/templates/${id}`
    : `v1/templates/${id}?image=${encodeURIComponent(image)}`;

/** A service reached in plain HTTP on this machine: a local run, nothing in clear on a network. */
const isLocal = ({ protocol, hostname }: URL): boolean =>
  protocol === 'http:' && ['127.0.0.1', '[::1]', 'localhost'].includes(hostname);

/** Statuses of a call worth sending again: Cloud Run's front end, or an instance starting. */
const TRANSIENT_STATUSES = new Set([429, 500, 502, 503, 504]);

/** How long to wait before each new attempt of a call that may be sent again. */
const RETRY_DELAYS_MS = [200, 500, 1000, 2000];

/** How long a template whose save was cut on the way may take to be ready. */
const TEMPLATE_SAVE_TIMEOUT_MS = 30 * 60_000;

/** The waits between two questions about a template being saved: soon at first, then every 10 s. */
function* templatePolls(): Generator<number> {
  yield* [1000, 2000, 5000];
  for (;;) yield 10_000;
}

/**
 * The report a suspension or a deletion answers: one with no measure from a service of an earlier
 * version, which answers nothing.
 */
async function reportOf(
  response: Response,
  name: string,
  event: SandboxReport['event'],
): Promise<SandboxReport> {
  const text = response.status === 204 ? '' : await response.text();
  if (text === '') return { name, event, at: new Date().toISOString() };
  return JSON.parse(text) as SandboxReport;
}

/** The refusal of a call for the most sandboxes the service runs, as the service answered it. */
function capacityError(
  request: string,
  message: string,
  { body, response }: { body: Partial<CapacityRefusal>; response: Response },
): GceSandboxCapacityError {
  const header = response.headers.get('retry-after');
  return new GceSandboxCapacityError(request, message, {
    running: body.running ?? Number.NaN,
    max: body.max ?? Number.NaN,
    retryAfterSeconds: body.retryAfterSeconds ?? (header === null ? Number.NaN : Number(header)),
  });
}

/** A time as the service reads it in a query: an ISO 8601 timestamp, or milliseconds. */
function timeParam(time: Date | number | string): string {
  if (time instanceof Date) return time.toISOString();
  return String(time);
}

/** A call cut on the way, by the network or by Cloud Run's front end, which the service may go on with. */
function isCut(error: unknown): boolean {
  return (
    error instanceof TypeError ||
    (error instanceof GceSandboxServiceError && [502, 503, 504].includes(error.status))
  );
}

/** A call that failed on the way rather than at the service: the network, or Cloud Run's front end. */
function isTransient(error: unknown): boolean {
  return (
    error instanceof TypeError ||
    (error instanceof GceSandboxServiceError && TRANSIENT_STATUSES.has(error.status))
  );
}

/**
 * The HTTP API of the sandbox service (`ai-sdk-sandbox-gce serve`). Each call carries an
 * identity token when there is one: Cloud Run's IAM checks it. Nothing else of this process goes
 * to the service, but the request transformations it is handed.
 */
export class SandboxServiceClient {
  private readonly base: URL;

  private readonly serviceToken?: string;
  private readonly token?: IdentityToken;

  /**
   * @param url The service's URL.
   * @param credentials The identity token Cloud Run's IAM checks, and the secret the service may
   *   share with its callers.
   */
  constructor(
    url: string,
    { token, serviceToken }: { serviceToken?: string; token?: IdentityToken } = {},
  ) {
    this.base = new URL(url.endsWith('/') ? url : `${url}/`);
    if (this.base.protocol !== 'https:' && !isLocal(this.base)) {
      throw new Error(
        `The sandbox service's URL must be HTTPS, but on the loopback: ${this.base.origin} would carry the identity token and the service token in clear.`,
      );
    }
    this.token = token;
    this.serviceToken = serviceToken;
  }

  /** The service's URL. */
  get baseUrl(): string {
    return this.base.toString();
  }

  /** Creates the sandbox `name`, from a template when given, its machine and disk labelled `labels`. */
  async create(
    name: string,
    options: SandboxNetwork & {
      abortSignal?: AbortSignal;
      image?: string;
      labels?: Readonly<Record<string, string>>;
      template?: string;
    },
  ): Promise<SandboxDescription> {
    const { abortSignal, ...body } = options;
    const response = await this.call('POST', 'v1/sandboxes', {
      body: { name, ...body },
      abortSignal,
    });
    return (await response.json()) as SandboxDescription;
  }

  /** The sandbox `name`, running or started again on its disk: `undefined` when there is none. */
  async resume(
    name: string,
    options: SandboxNetwork & { abortSignal?: AbortSignal },
  ): Promise<SandboxDescription | undefined> {
    const { abortSignal, ...body } = options;
    const response = await this.call('POST', `v1/sandboxes/${name}/resume`, {
      body,
      abortSignal,
      accept: [404],
    });
    return response.status === 404 ? undefined : ((await response.json()) as SandboxDescription);
  }

  /**
   * The machine of the sandbox `name`, running or stopped, as Compute Engine describes it:
   * `undefined` when there is none.
   */
  async describe(name: string, abortSignal?: AbortSignal): Promise<SandboxInfo | undefined> {
    const response = await this.call('GET', `v1/sandboxes/${name}`, { abortSignal, accept: [404] });
    return response.status === 404 ? undefined : ((await response.json()) as SandboxInfo);
  }

  /**
   * The sandboxes of the service, running or stopped, and the machines of its warm pool no sandbox
   * took: only the sandboxes holding every label of `labels` when given, and no machine of the
   * pool then.
   */
  async list({
    labels = {},
    abortSignal,
  }: {
    labels?: Readonly<Record<string, string>>;
    abortSignal?: AbortSignal;
  } = {}): Promise<SandboxList> {
    const query = new URLSearchParams(
      Object.entries(labels).map(([key, value]) => [`labels.${key}`, value]),
    ).toString();
    const response = await this.call('GET', `v1/sandboxes${query === '' ? '' : `?${query}`}`, {
      abortSignal,
    });
    return (await response.json()) as SandboxList;
  }

  /**
   * What the connections of the running sandbox `name` carried through the egress proxy since its
   * creation or its last resume.
   */
  async usage(name: string, abortSignal?: AbortSignal): Promise<SandboxEgressUsage> {
    const response = await this.call('GET', `v1/sandboxes/${name}/usage`, { abortSignal });
    return (await response.json()) as SandboxEgressUsage;
  }

  /**
   * The samples the agent of the running sandbox `name` took of its machine after `since`, every
   * one it keeps without it.
   */
  async metrics(
    name: string,
    { since, abortSignal }: { since?: Date | number | string; abortSignal?: AbortSignal } = {},
  ): Promise<SandboxMetrics> {
    const query = since === undefined ? '' : `?since=${encodeURIComponent(timeParam(since))}`;
    const response = await this.call('GET', `v1/sandboxes/${name}/metrics${query}`, {
      abortSignal,
    });
    return (await response.json()) as SandboxMetrics;
  }

  /** Stops the sandbox's machine, its disk kept: its last measures. */
  async suspend(name: string): Promise<SandboxReport> {
    const response = await this.call('POST', `v1/sandboxes/${name}/suspend`);
    return reportOf(response, name, 'suspend');
  }

  /**
   * Deletes the sandbox, its disk included, running or stopped: one that does not exist is fine.
   * Its last measures.
   */
  async remove(name: string, abortSignal?: AbortSignal): Promise<SandboxReport> {
    const response = await this.call('DELETE', `v1/sandboxes/${name}`, { abortSignal });
    return reportOf(response, name, 'delete');
  }

  /**
   * Starts `command`, `stdin` as its standard input: the response streams its output as frames,
   * and names the process in `x-process-id`.
   */
  exec(
    name: string,
    { command, stdin = new Uint8Array() }: { command: SandboxCommand; stdin?: Uint8Array },
    abortSignal?: AbortSignal,
  ): Promise<Response> {
    const line = encoder.encode(`${JSON.stringify(command)}\n`);
    const body = new Uint8Array(line.byteLength + stdin.byteLength);
    body.set(line);
    body.set(stdin, line.byteLength);
    return this.call('POST', `v1/sandboxes/${name}/exec`, { body, abortSignal });
  }

  /** Waits for a process to exit, a few minutes at most: its exit code, or `undefined`. */
  async wait(name: string, id: string): Promise<number | undefined> {
    const response = await this.call('GET', `v1/sandboxes/${name}/processes/${id}`);
    const { exitCode } = (await response.json()) as { exitCode?: number };
    return exitCode;
  }

  /**
   * Gives a process started with `stdin` the bytes of its input from `offset` on. Sent again after
   * a passing error: the service writes nothing twice.
   */
  async writeInput(
    name: string,
    id: string,
    { offset, bytes }: { bytes: Uint8Array; offset: number },
  ): Promise<void> {
    const path = `v1/sandboxes/${name}/processes/${id}/stdin?offset=${offset}`;
    await this.retried(() => this.call('POST', path, { body: bytes }));
  }

  /** Ends the input of a process started with `stdin`. */
  async endInput(name: string, id: string): Promise<void> {
    await this.retried(() => this.call('DELETE', `v1/sandboxes/${name}/processes/${id}/stdin`));
  }

  /** Stops a process and everything it started. A process already gone is no error. */
  async kill(name: string, id: string): Promise<void> {
    await this.call('DELETE', `v1/sandboxes/${name}/processes/${id}`, { accept: [404] });
  }

  /** Stops every process started in the sandbox. */
  async killAll(name: string): Promise<void> {
    await this.call('DELETE', `v1/sandboxes/${name}/processes`);
  }

  async addTransformations(
    name: string,
    transformations: readonly HarnessV1RequestTransformation[],
  ): Promise<void> {
    await this.call('POST', `v1/sandboxes/${name}/transformations`, { body: { transformations } });
  }

  async setTransformations(
    name: string,
    transformations: readonly HarnessV1RequestTransformation[],
  ): Promise<void> {
    await this.call('PUT', `v1/sandboxes/${name}/transformations`, { body: { transformations } });
  }

  /** Replaces the hosts the sandbox may reach, those the service allows every sandbox aside. */
  async setAllowedHosts(name: string, allowedHosts: readonly string[]): Promise<void> {
    await this.call('PUT', `v1/sandboxes/${name}/network`, { body: { allowedHosts } });
  }

  /** Saves the running sandbox as the template `id`. */
  /**
   * Saves the sandbox `name` as the template `id`, made on `image`. Making the image of its disk
   * takes minutes, sometimes longer than fetch waits for an answer: a call cut on the way, which
   * the service goes on with, is followed by asking for the template until it is ready.
   */
  async saveTemplate(
    name: string,
    id: string,
    { image, abortSignal }: { image?: string; abortSignal?: AbortSignal } = {},
  ): Promise<void> {
    const request = `POST /v1/sandboxes/${name}/template`;
    try {
      await this.call('POST', `v1/sandboxes/${name}/template`, { body: { id }, abortSignal });
      return;
    } catch (error) {
      if (abortSignal?.aborted === true || !isCut(error)) throw error;
    }
    const deadline = Date.now() + TEMPLATE_SAVE_TIMEOUT_MS;
    for (const delay of templatePolls()) {
      if (await this.retried(() => this.templateExists(id, image, abortSignal))) return;
      if (Date.now() + delay > deadline) break;
      await sleep(delay, undefined, { signal: abortSignal });
    }
    throw new GceSandboxServiceError(
      request,
      504,
      `the template ${id} was not ready ${TEMPLATE_SAVE_TIMEOUT_MS / 60_000} min after the call was cut.`,
    );
  }

  /** Whether the template `id` exists, made on the image `image` (the service's default without). */
  async templateExists(id: string, image?: string, abortSignal?: AbortSignal): Promise<boolean> {
    const response = await this.call('GET', templatePath(id, image), {
      abortSignal,
      accept: [404],
    });
    return response.status !== 404;
  }

  /**
   * Boots what a sandbox needs ahead of it: a machine from the template `template` of `image` too,
   * when given. A service without the route answers 404: it is fine.
   */
  async prepare({
    template,
    image,
    abortSignal,
  }: { template?: string; image?: string; abortSignal?: AbortSignal } = {}): Promise<void> {
    await this.call('POST', 'v1/prepare', {
      body: { template, image },
      abortSignal,
      accept: [404],
    });
  }

  /** Deletes the template `id` made on `image`: no error when there is none. */
  async deleteTemplate(id: string, image?: string, abortSignal?: AbortSignal): Promise<void> {
    await this.call('DELETE', templatePath(id, image), { abortSignal });
  }

  /**
   * Where a port of the sandbox is reached: a WebSocket through the service. The token is read
   * anew each time the harness connects: a bridge connection outlives a token.
   */
  portEndpoint(
    name: string,
    port: number,
    protocol: 'http' | 'https' | 'ws',
  ): HarnessV1PortEndpoint {
    const url = new URL(`v1/sandboxes/${name}/ports/${port}`, this.base);
    if (protocol === 'ws') url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    const headers: Record<string, string> = this.fixedHeaders();
    const token = this.token;
    if (token !== undefined) {
      Object.defineProperty(headers, 'Authorization', {
        enumerable: true,
        get: () => `Bearer ${token.current()}`,
      });
    }
    return { url: url.toString(), headers };
  }

  /** What every call carries but the identity token: the protocol it speaks, the service token. */
  private fixedHeaders(): Record<string, string> {
    return {
      [PROTOCOL_HEADER]: String(PROTOCOL_VERSION),
      ...(this.serviceToken === undefined ? {} : { [SERVICE_TOKEN_HEADER]: this.serviceToken }),
    };
  }

  /** A call that may be sent again, sent again while it fails on the way rather than at the service. */
  private async retried<T>(call: () => Promise<T>): Promise<T> {
    for (const delay of RETRY_DELAYS_MS) {
      try {
        return await call();
      } catch (error) {
        if (!isTransient(error)) throw error;
      }
      await sleep(delay);
    }
    return call();
  }

  private async call(method: string, path: string, options: CallOptions = {}): Promise<Response> {
    const { body, abortSignal, accept = [] } = options;
    const headers: Record<string, string> = this.fixedHeaders();
    if (this.token !== undefined) headers['authorization'] = `Bearer ${await this.token.get()}`;
    if (body !== undefined && !(body instanceof Uint8Array)) {
      headers['content-type'] = 'application/json';
    }
    const response = await fetch(new URL(path, this.base), {
      method,
      headers,
      body: body instanceof Uint8Array ? (body as Uint8Array<ArrayBuffer>) : JSON.stringify(body),
      signal: abortSignal,
    });
    if (response.ok || accept.includes(response.status)) return response;
    throw await this.failure(`${method} /${path}`, response);
  }

  private async failure(request: string, response: Response): Promise<Error> {
    const text = await response.text();
    if (response.status === 401 || response.status === 403) {
      return new HarnessSandboxAuthenticationError({
        sandboxProviderId: GCE_SANDBOX_PROVIDER_ID,
        message: `The Compute Engine sandbox service refused ${request} (${response.status}): grant the caller roles/run.invoker on the service, or check the \`auth\` option.`,
      });
    }
    let body: Partial<CapacityRefusal> = {};
    try {
      body = JSON.parse(text) as Partial<CapacityRefusal>;
    } catch {
      // Not the service's JSON: Cloud Run's own error page, say.
    }
    const message = (body.error ?? text).trim();
    if (response.status === 429 && body.code === SANDBOX_MAX_RUNNING) {
      return capacityError(request, message, { body, response });
    }
    return new GceSandboxServiceError(request, response.status, message);
  }
}
