import type { ChildProcess } from 'node:child_process';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

import { spawn } from 'node:child_process';
import { cpSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { userInfo } from 'node:os';
import { join } from 'node:path';

import { TEST_BUILD } from './build-helpers.js';

/** A machine of the fake, its disk a directory, its agent a process of this host. */
interface FakeInstance {
  name: string;
  status: string;
  labels: Record<string, string>;
  /** What a change of its labels is made with, a new one at each. */
  labelFingerprint: string;
  /** The disk's directory: the machine's home, working directory and agent state. */
  disk: string;
  /** Its metadata, the agent's token in it: read by the agent as the machine boots. */
  metadata: Metadata;
  /** The port its agent listens on, while it runs. */
  port?: number;
  agent?: ChildProcess;
  /** What the service asked for when it created it. */
  body: Record<string, unknown>;
  /** When it was made, last started and last stopped, as Compute Engine writes them. */
  creationTimestamp: string;
  lastStartTimestamp?: string;
  lastStopTimestamp?: string;
}

/** The boot disk of a machine, named after it. */
interface FakeDisk {
  labels: Record<string, string>;
  labelFingerprint: string;
}

type Json = Record<string, unknown>;
type Metadata = { fingerprint: string; items: { key: string; value: string }[] };
type Answer = [number, unknown];

const NOT_FOUND: Answer = [404, { error: { message: 'not found' } }];

async function freePort(): Promise<number> {
  const server = createNetServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

/** Whether `agent` says it listens before it exits: its output read until then, drained after. */
function listening(agent: ChildProcess): Promise<boolean> {
  return new Promise((resolve) => {
    let output = '';
    agent.once('exit', () => resolve(false));
    agent.stdout?.on('data', (chunk: Buffer) => {
      output += chunk.toString();
      if (output.includes('Agent listening on')) resolve(true);
    });
  });
}

async function readBody(request: IncomingMessage): Promise<Json> {
  const chunks: Buffer[] = [];
  for await (const chunk of request as AsyncIterable<Buffer>) chunks.push(chunk);
  const text = Buffer.concat(chunks).toString();
  return text === '' ? {} : (JSON.parse(text) as Json);
}

/** The agent token the service put in an instance's metadata. */
const tokenOf = ({ items }: Metadata): string =>
  items.find(({ key }) => key === 'ai-sdk-sandbox-agent-token')?.value ?? '';

/** The size of the boot disk an instance is made with. */
function diskSizeOf(body: Json): string | undefined {
  const [disk] = (body['disks'] ?? []) as { initializeParams?: { diskSizeGb?: string } }[];
  return disk?.initializeParams?.diskSizeGb;
}

/** The image an instance boots from, by the last segment of its `sourceImage`. */
function sourceImageOf(body: Json): string {
  const [disk] = (body['disks'] ?? []) as { initializeParams?: { sourceImage?: string } }[];
  return disk?.initializeParams?.sourceImage?.split('/').at(-1) ?? '';
}

/**
 * A fake Compute Engine API on the loopback, its state in `root`. An instance's boot starts the
 * package's agent, built, as a process of this host, on a port of its own; stopping it stops the
 * agent, the disk kept. An image is a copy of a disk. Nothing is isolated: the commands run on this
 * host. Every operation is done as soon as it is answered.
 */
export class FakeCompute {
  readonly project = 'test-project';
  readonly zone = 'test-zone';
  /** The base image of the sandboxes, as the service is configured with it. */
  readonly image = `projects/${this.project}/global/images/family/sandbox`;
  /** Another image the service offers: its disk marks it, `/etc/image` holding `python`. */
  readonly pythonImage = `projects/${this.project}/global/images/family/python`;
  /** Every call, `METHOD path`, in order. */
  readonly calls: string[] = [];
  /** Images, by name: their disk's directory. */
  readonly images = new Map<string, string>();
  /** The API's root, once it listens. */
  endpoint = '';

  private readonly instances = new Map<string, FakeInstance>();
  /** The machines' boot disks, by name: gone with their machine. */
  readonly disks = new Map<string, FakeDisk>();
  private readonly server: Server;
  private operations = 0;

  private readonly routes: [
    string,
    RegExp,
    (name: string, body: Json, query: URLSearchParams) => Promise<Answer>,
  ][] = [
    ['GET', /\/zones\/[^/]+\/instances\/([^/]+)$/, (name) => Promise.resolve(this.get(name))],
    ['GET', /\/zones\/[^/]+\/instances$/, (_, __, query) => Promise.resolve(this.list(query))],
    ['POST', /\/zones\/[^/]+\/instances$/, (_, body) => this.insert(body)],
    ['POST', /\/zones\/[^/]+\/instances\/([^/]+)\/stop$/, (name) => this.stop(name)],
    ['POST', /\/zones\/[^/]+\/instances\/([^/]+)\/start$/, (name) => this.start(name)],
    [
      'POST',
      /\/zones\/[^/]+\/instances\/([^/]+)\/setMetadata$/,
      (name, body) => Promise.resolve(this.setMetadata(name, body)),
    ],
    [
      'POST',
      /\/zones\/[^/]+\/instances\/([^/]+)\/setLabels$/,
      (name, body) => Promise.resolve(this.setLabels(name, body)),
    ],
    ['DELETE', /\/zones\/[^/]+\/instances\/([^/]+)$/, (name) => this.remove(name)],
    ['GET', /\/zones\/[^/]+\/disks\/([^/]+)$/, (name) => Promise.resolve(this.getDisk(name))],
    [
      'POST',
      /\/zones\/[^/]+\/disks\/([^/]+)\/setLabels$/,
      (name, body) => Promise.resolve(this.setDiskLabels(name, body)),
    ],
    [
      'GET',
      /\/global\/images\/family\/([^/]+)$/,
      (family) => Promise.resolve([200, this.imageOf(`${family}-v1`)]),
    ],
    ['GET', /\/global\/images\/([^/]+)$/, (name) => Promise.resolve(this.getImage(name))],
    ['POST', /\/global\/images$/, (_, body) => Promise.resolve(this.insertImage(body))],
    ['DELETE', /\/global\/images\/([^/]+)$/, (name) => Promise.resolve(this.deleteImage(name))],
  ];

  constructor(private readonly root: string) {
    this.server = createServer((request, response) => void this.handle(request, response));
  }

  async listen(): Promise<void> {
    await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', resolve));
    this.endpoint = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  instance(name: string): FakeInstance | undefined {
    return this.instances.get(name);
  }

  /** The names of the instances, in the order they were made. */
  instanceNames(): string[] {
    return [...this.instances.keys()];
  }

  /** The port of the agent of the running instance `name`. */
  agentPort(name: string): number {
    return this.instances.get(name)?.port ?? 0;
  }

  /** Where the disk of the instance `name` lives: `home/` and `workspace/` in it. */
  diskOf(name: string): string {
    return join(this.root, 'disks', name);
  }

  async dispose(): Promise<void> {
    await Promise.all([...this.instances.values()].map((instance) => this.halt(instance)));
    this.server.closeAllConnections();
    await new Promise((resolve) => this.server.close(resolve));
  }

  private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const { pathname: path, searchParams } = new URL(request.url ?? '/', 'http://compute');
    this.calls.push(`${request.method} ${path}`);
    const route = this.routes.find(
      ([method, pattern]) => method === request.method && pattern.test(path),
    );
    const [status, body] =
      route === undefined
        ? [404, { error: { message: `no fake for ${path}` } }]
        : await route[2](route[1].exec(path)?.[1] ?? '', await readBody(request), searchParams);
    response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
  }

  private operation(): Answer {
    const name = `operation-${++this.operations}`;
    return [200, { name, status: 'DONE', selfLink: `${this.endpoint}/operations/${name}` }];
  }

  /**
   * The instances holding every label of the query's `filter`, as Compute Engine reads
   * `labels.<key> = "<value>"`, one expression or several in parentheses: every instance without.
   */
  private list(query: URLSearchParams): Answer {
    const wanted = [...(query.get('filter') ?? '').matchAll(/labels\.([\w-]+) = "([^"]*)"/g)];
    const items = [...this.instances.values()]
      .filter(({ labels }) => wanted.every(([, key = '', value]) => labels[key] === value))
      .map(({ name }) => this.get(name)[1]);
    return [200, { items }];
  }

  private get(name: string): Answer {
    const instance = this.instances.get(name);
    if (instance === undefined) return NOT_FOUND;
    return [
      200,
      {
        name: instance.name,
        status: instance.status,
        labels: instance.labels,
        labelFingerprint: instance.labelFingerprint,
        networkInterfaces: [{ networkIP: '127.0.0.1' }],
        metadata: instance.metadata,
        creationTimestamp: instance.creationTimestamp,
        lastStartTimestamp: instance.lastStartTimestamp,
        lastStopTimestamp: instance.lastStopTimestamp,
        machineType: instance.body['machineType'],
        scheduling: instance.body['scheduling'],
        disks: [
          {
            boot: true,
            source: `zones/${this.zone}/disks/${instance.name}`,
            diskSizeGb: diskSizeOf(instance.body),
          },
        ],
      },
    ];
  }

  private async insert(body: Json): Promise<Answer> {
    const name = String(body['name']);
    if (this.instances.has(name)) return [409, { error: { message: `${name} already exists` } }];
    const disk = this.diskOf(name);
    const image = this.images.get(sourceImageOf(body));
    rmSync(disk, { recursive: true, force: true });
    if (image === undefined) {
      mkdirSync(disk, { recursive: true });
      // A disk made from an image of the service says which, beside the home: `image.txt`.
      writeFileSync(join(disk, 'image.txt'), sourceImageOf(body));
    } else cpSync(image, disk, { recursive: true });
    const instance: FakeInstance = {
      name,
      status: 'STAGING',
      labels: (body['labels'] ?? {}) as Record<string, string>,
      labelFingerprint: `l${++this.operations}`,
      disk,
      metadata: { fingerprint: 'f0', items: [], ...(body['metadata'] as Partial<Metadata>) },
      body,
      creationTimestamp: new Date().toISOString(),
    };
    this.instances.set(name, instance);
    const [bootDisk] = (body['disks'] ?? []) as {
      initializeParams?: { labels?: Record<string, string> };
    }[];
    this.disks.set(name, {
      labels: { ...bootDisk?.initializeParams?.labels },
      labelFingerprint: `d${++this.operations}`,
    });
    await this.boot(instance);
    return this.operation();
  }

  private async stop(name: string): Promise<Answer> {
    const instance = this.instances.get(name);
    if (instance === undefined) return NOT_FOUND;
    await this.halt(instance);
    return this.operation();
  }

  private async start(name: string): Promise<Answer> {
    const instance = this.instances.get(name);
    if (instance === undefined) return NOT_FOUND;
    if (instance.status !== 'RUNNING') await this.boot(instance);
    return this.operation();
  }

  /** Replaces the metadata of `name`, unless it changed since its `fingerprint` was read. */
  private setMetadata(name: string, body: Json): Answer {
    const instance = this.instances.get(name);
    if (instance === undefined) return NOT_FOUND;
    if (body['fingerprint'] !== instance.metadata.fingerprint) {
      return [412, { error: { message: 'Supplied fingerprint does not match current metadata' } }];
    }
    const items = (body['items'] ?? []) as Metadata['items'];
    instance.metadata = { fingerprint: `f${++this.operations}`, items };
    return this.operation();
  }

  /** Replaces the labels of `name`, unless they changed since their `labelFingerprint` was read. */
  private setLabels(name: string, body: Json): Answer {
    const instance = this.instances.get(name);
    if (instance === undefined) return NOT_FOUND;
    if (body['labelFingerprint'] !== instance.labelFingerprint) {
      return [
        412,
        { error: { message: 'Labels fingerprint either invalid or resource labels have changed' } },
      ];
    }
    instance.labels = (body['labels'] ?? {}) as Record<string, string>;
    instance.labelFingerprint = `l${++this.operations}`;
    return this.operation();
  }

  private getDisk(name: string): Answer {
    const disk = this.disks.get(name);
    return disk === undefined ? NOT_FOUND : [200, { name, ...disk }];
  }

  /** Replaces the labels of the disk `name`, unless they changed since their fingerprint was read. */
  private setDiskLabels(name: string, body: Json): Answer {
    const disk = this.disks.get(name);
    if (disk === undefined) return NOT_FOUND;
    if (body['labelFingerprint'] !== disk.labelFingerprint) {
      return [412, { error: { message: 'Labels fingerprint either invalid or labels changed' } }];
    }
    disk.labels = (body['labels'] ?? {}) as Record<string, string>;
    disk.labelFingerprint = `d${++this.operations}`;
    return this.operation();
  }

  private async remove(name: string): Promise<Answer> {
    const instance = this.instances.get(name);
    if (instance === undefined) return NOT_FOUND;
    await this.halt(instance);
    this.instances.delete(name);
    this.disks.delete(name);
    rmSync(instance.disk, { recursive: true, force: true });
    return this.operation();
  }

  private imageOf(name: string): Json {
    return {
      name,
      status: 'READY',
      selfLink: `${this.endpoint}/projects/${this.project}/global/images/${name}`,
    };
  }

  private getImage(name: string): Answer {
    return this.images.has(name) ? [200, this.imageOf(name)] : NOT_FOUND;
  }

  private insertImage(body: Json): Answer {
    const name = String(body['name']);
    if (this.images.has(name)) return [409, { error: { message: `${name} already exists` } }];
    const instance = this.instances.get(String(body['sourceDisk']).split('/').at(-1) ?? '');
    if (instance?.status !== 'TERMINATED')
      return [400, { error: { message: 'the disk is in use' } }];
    const copy = join(this.root, 'images', name);
    cpSync(instance.disk, copy, { recursive: true });
    this.images.set(name, copy);
    return this.operation();
  }

  private deleteImage(name: string): Answer {
    const copy = this.images.get(name);
    if (copy === undefined) return NOT_FOUND;
    this.images.delete(name);
    rmSync(copy, { recursive: true, force: true });
    return this.operation();
  }

  /**
   * Boots the machine: its agent, as a process of this host, as the user running the tests. The
   * port free when picked may be taken by another test file before the agent listens on it: an
   * agent that exits before it listens boots again on another, a few times, before the operation
   * ends, since the service reads the machine's address once.
   */
  private async boot(instance: FakeInstance): Promise<void> {
    for (let attempt = 1; ; attempt++) {
      const port = await freePort();
      const agent = this.spawnAgent(instance, port);
      const listens = await listening(agent);
      if (listens || attempt === 3) {
        instance.agent = agent;
        instance.port = port;
        instance.status = 'RUNNING';
        instance.lastStartTimestamp = new Date().toISOString();
        return;
      }
    }
  }

  private spawnAgent({ metadata, disk }: FakeInstance, port: number): ChildProcess {
    const path = process.env['PATH'] ?? '/usr/bin:/bin';
    return spawn(process.execPath, [join(TEST_BUILD, 'cli.js'), 'agent'], {
      env: {
        PATH: path,
        HOST: '127.0.0.1',
        LOG_FORMAT: 'text',
        SANDBOX_AGENT_PORT: String(port),
        SANDBOX_AGENT_TOKEN: tokenOf(metadata),
        SANDBOX_USER: userInfo().username,
        SANDBOX_HOME: join(disk, 'home'),
        SANDBOX_WORKDIR: join(disk, 'workspace'),
        SANDBOX_STATE_DIR: join(disk, 'state'),
        SANDBOX_PATH: path,
        SANDBOX_CONFIGURE_DOCKER: 'false',
      },
      stdio: ['ignore', 'pipe', 'inherit'],
    });
  }

  /** Stops the machine: its agent, and the processes it started with it. */
  private async halt(instance: FakeInstance): Promise<void> {
    const { agent } = instance;
    instance.agent = undefined;
    instance.port = undefined;
    if (instance.status === 'RUNNING') instance.lastStopTimestamp = new Date().toISOString();
    instance.status = 'TERMINATED';
    // A signal ends a process without an exit code: one a test killed has exited all the same.
    if (agent?.exitCode === null && agent.signalCode === null) {
      const exited = new Promise((resolve) => agent.once('exit', resolve));
      agent.kill('SIGTERM');
      await exited;
    }
  }
}

/** Starts a fake Compute Engine API, its state in `root`. */
export async function startFakeCompute(root: string): Promise<FakeCompute> {
  const compute = new FakeCompute(root);
  await compute.listen();
  return compute;
}
