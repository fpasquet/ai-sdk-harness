import type { HarnessV1RequestTransformation } from '@ai-sdk/harness';

import { createHash, randomBytes } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';

import type { Logger } from '../../common/logger.js';
import type {
  CapacityRefusal,
  PoolMachineInfo,
  SandboxDescription,
  SandboxEgressUsage,
  SandboxInfo,
  SandboxList,
  SandboxMetrics,
  SandboxNetwork,
  SandboxReport,
  SandboxTimings,
} from '../../protocol/api.js';
import type { ComputeApi, Instance } from '../compute/compute-api.js';
import type { AgentEndpoint } from './agent-client.js';
import type { ProxyAdmin } from './proxy-admin.js';

import { HttpError } from '../../common/http-error.js';
import { PACKAGE_VERSION } from '../../common/package-version.js';
import { AGENT_TOKEN_METADATA_KEY, IDLE_POWER_OFF_METADATA_KEY } from '../../protocol/agent.js';
import { SANDBOX_MAX_RUNNING } from '../../protocol/api.js';
import { labelsProblem, RESERVED_LABEL_PREFIX } from '../../protocol/labels.js';
import { PROTOCOL_VERSION } from '../../protocol/version.js';
import { ComputeError } from '../compute/compute-error.js';
import { AgentClient, agentToken } from './agent-client.js';
import { PROXY_UNREACHABLE } from './proxy-admin.js';

/** What every sandbox's machine is made of: the service's to give. */
export interface MachineSettings {
  /** `e2-standard-4`, or a custom type: `e2-custom-4-8192`. */
  machineType: string;
  /**
   * The images the machines boot from, by the name callers pick them with, `default` the one they
   * get without: one per toolchain, say. Each relative to the API's root:
   * `projects/<project>/global/images/<name>`, or `…/images/family/<family>` for the latest.
   */
  images: Readonly<Record<string, string>>;
  diskSizeGb: number;
  /** `pd-balanced`, `pd-ssd`… */
  diskType: string;
  /** The VPC network and subnetwork of the machines; the project's default network without them. */
  network?: string;
  subnetwork?: string;
  /** Network tags: what the VPC firewall rules of the sandboxes apply to. */
  tags: readonly string[];
  /** Spot machines, stopped (not deleted) when Compute Engine takes them back. */
  spot: boolean;
  /**
   * When the zone has no Spot capacity left, create or start the machine as a standard one rather
   * than fail: it stays standard, billed as such, until deleted. On unless `false`.
   */
  spotFallback?: boolean;
  /**
   * The longest a machine runs at a time, in seconds: Compute Engine stops it then, whatever the
   * service or the application do, its disk kept. No limit without it.
   */
  maxRunSeconds?: number;
  /**
   * The minutes a machine may go without a call nor a connection to one of its ports before its
   * agent powers it off, disk kept: a sandbox its application left running. Never without it.
   */
  idleStopMinutes?: number;
}

/** How the sandboxes are made: the service's to give. */
export interface SandboxesOptions {
  compute: ComputeApi;
  proxy: ProxyAdmin;
  logger: Logger;
  zone: string;
  machine: MachineSettings;
  /** Put before a sandbox's name to make its instance's: `sbx-`. */
  instancePrefix: string;
  /** What the agents' tokens are derived from. */
  agentSecret: string;
  /** The port the agents listen on. */
  agentPort: number;
  /** Where the agent of a machine is reached: its internal address by default. Tests only. */
  agentAddress?: (instance: Instance) => { host: string; port: number };
  /** The egress proxy, as the machines reach it: `http://10.0.0.2:3128`. */
  proxyUrl: string;
  /**
   * What every sandbox may reach, before what the caller adds; whether its commands get
   * `NODE_USE_ENV_PROXY`, when the caller does not say.
   */
  network: Pick<SandboxNetwork, 'nodeUseEnvProxy'> &
    Required<Omit<SandboxNetwork, 'nodeUseEnvProxy'>>;
  /** How long a machine has to boot and its agent to answer. */
  startTimeoutMs: number;
  /**
   * The instance of the egress proxy, in the sandboxes' zone, when the service starts and stops it:
   * started with the first sandbox that runs, stopped once none does. Always on without it.
   */
  proxyInstance?: string;
  /**
   * The most sandboxes running at once: a creation or a resume beyond it is refused with a 429.
   * Counted from Compute Engine at each call, so two calls at the same instant may both pass.
   * No limit without it.
   */
  maxRunning?: number;
  /**
   * How many machines are kept booted from each template in use, for the next creations from it to
   * take at once rather than boot one: billed while they run, all the time, and deleted once they
   * waited a day. Created in the request of a creation, never waited for. None without it.
   */
  warmPool?: number;
  /**
   * Never stops the proxy's machine of {@link proxyInstance} once no sandbox runs: a sandbox never
   * waits for it to boot, and it is billed all the time. Stopped when idle without it.
   */
  proxyAlwaysOn?: boolean;
}

/** The label of the service's machines and images, and what each is. */
const LABEL = 'ai-sdk-sandbox';

/** The label naming the image a machine or a template was made on. */
const IMAGE_LABEL = 'ai-sdk-sandbox-image';

/**
 * The label naming the sandbox a machine holds when its instance is not named after it: a machine
 * of the warm pool, which Compute Engine cannot rename once taken.
 */
const NAME_LABEL = 'ai-sdk-sandbox-name';

/** The label of a machine of the warm pool naming the template image it booted from. */
const POOL_TEMPLATE_LABEL = 'ai-sdk-sandbox-template';

/** The label of a machine of the warm pool on its way out: no creation takes it any more. */
const RETIRED_LABEL = 'ai-sdk-sandbox-retired';

/**
 * The label of a machine of the warm pool booted by {@link Sandboxes.prepare} for a sandbox likely
 * to come, rather than kept by `SANDBOX_WARM_POOL`.
 */
const PREPARED_LABEL = 'ai-sdk-sandbox-prepared';

/** A machine and its disk as the service makes them: their source, and the caller's labels. */
interface MachineSource {
  /** The service's name of the image the machine is made on. */
  image: string;
  /** What its disk is made from: the image, or a template's. */
  sourceImage: string;
  /** The caller's labels, put on the machine and on its disk beside the service's. */
  callerLabels?: Readonly<Record<string, string>>;
}

/** What a machine is created with: its source, and the labels of the machine and of its disk. */
interface MachineBody {
  image: string;
  sourceImage: string;
  labels: Record<string, string>;
  diskLabels: Record<string, string>;
  metadata?: readonly { key: string; value: string }[];
  standard?: boolean;
}

/** The labels of the disk of the sandbox `name`: the caller's, and the service's. */
const sandboxDiskLabels = (
  name: string,
  callerLabels: Readonly<Record<string, string>>,
): Record<string, string> => ({ ...callerLabels, [LABEL]: 'sandbox', [NAME_LABEL]: name });

/** A sandbox ready for commands, and how long its machine took to boot and its agent the rest. */
interface Readied {
  description: SandboxDescription;
  bootMs: number;
  agentMs: number;
}

/** How long `work` takes, in milliseconds, once done: counted from before it starts. */
async function timed(work: () => Promise<unknown>): Promise<number> {
  const start = Date.now();
  await work();
  return Date.now() - start;
}

/** How `instance` is billed: Spot, or standard, which Compute Engine says by saying nothing. */
const provisioningModelOf = ({ scheduling }: Instance): 'SPOT' | 'STANDARD' =>
  scheduling?.provisioningModel === 'SPOT' || scheduling?.preemptible === true
    ? 'SPOT'
    : 'STANDARD';

/** The name of the boot disk of `instance`: the instance's own, as the service makes it. */
const bootDiskOf = (instance: Instance): string =>
  instance.disks
    ?.find(({ boot }) => boot === true)
    ?.source?.split('/')
    .at(-1) ?? instance.name;

/** A name of a sandbox or a template: what an instance or image name and a URL path all take. */
const NAME = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;

/** Statuses of a machine that runs, or is about to: what {@link SandboxesOptions.maxRunning} counts. */
const RUNNING = new Set(['PROVISIONING', 'REPAIRING', 'RUNNING', 'STAGING']);

/** Statuses a machine moves on from by itself. */
const TRANSIENT = new Set(['PROVISIONING', 'REPAIRING', 'STAGING', 'STOPPING', 'SUSPENDING']);

/** How long the address of a running machine is trusted before it is read again. */
const ADDRESS_KEPT_MS = 5000;

/** How a machine runs when it is not Spot. */
const STANDARD_SCHEDULING = { automaticRestart: true, onHostMaintenance: 'MIGRATE' };

/**
 * How long the instance found holding a sandbox is remembered, checked at each use: the machine of
 * a sandbox taken from the warm pool is only found by its label otherwise.
 */
const MACHINE_KEPT_MS = 10 * 60_000;

/**
 * How long a caller refused for {@link SandboxesOptions.maxRunning} is told to wait: the service
 * cannot know when a sandbox stops, and a stop takes some seconds.
 */
const CAPACITY_RETRY_SECONDS = 30;

/** How long the agent has to answer the samples of its machine. */
const AGENT_READ_MS = 10_000;

/** How long the agent has to answer its last samples, as its machine stops or goes. */
const FINAL_READ_MS = 5000;

/** What a suspension or a deletion reads last: the samples after `metricsSince`, in milliseconds. */
export interface FinalReads {
  metricsSince?: number;
}

/** How long a resolved base image is trusted: a family moves on when a new image is built. */
const IMAGE_KEPT_MS = 5 * 60_000;

/** The image a sandbox gets when its caller names none. */
export const DEFAULT_IMAGE = 'default';

/** The instance metadata key of the run of a machine of an earlier version, see {@link agentToken}. */
const AGENT_RUN_METADATA_KEY = 'ai-sdk-sandbox-agent-run';

/** The run the machine's agent token covers: none but on a machine of an earlier version. */
const runOf = (instance: Instance): string | undefined =>
  instance.metadata?.items?.find(({ key }) => key === AGENT_RUN_METADATA_KEY)?.value;

/** When the machine `instance` was made, in milliseconds: now when Compute Engine does not say. */
function createdAt(instance: Instance): number {
  const created = Date.parse(instance.creationTimestamp ?? '');
  return Number.isNaN(created) ? Date.now() : created;
}

/** The name of an image from its path: what a label of the pool's machines holds. */
const labelOfImage = (path: string): string => path.split('/').at(-1) ?? '';

/**
 * How long a machine of the warm pool waits for a creation before the next creation that meets it
 * deletes it, whatever its template: what a template no longer used costs, at most.
 */
const POOL_WAIT_MS = 24 * 3_600_000;

/**
 * How long a machine booted by {@link Sandboxes.prepare} waits for its sandbox before the next
 * creation or preparation that meets it deletes it: the sandbox comes within a minute or two, or
 * not at all.
 */
const PREPARED_WAIT_MS = 15 * 60_000;

/**
 * The minutes after its boot the agent of a prepared machine powers it off, unless a sandbox took
 * it: a minute past {@link PREPARED_WAIT_MS}, which the service counts from the machine's creation,
 * earlier, so that a creation never takes a machine about to power off. Applied by the agent
 * itself, whether a creation comes or not, from images of this version on.
 */
const PREPARED_POWER_OFF_MINUTES = PREPARED_WAIT_MS / 60_000 + 1;

/** Why a creation is refused: the name is taken. */
const alreadyExists = (name: string): HttpError =>
  new HttpError(409, `A sandbox named "${name}" already exists.`);

/** Refuses labels Compute Engine would refuse, or that the service keeps for its own. */
function assertLabels(labels: Readonly<Record<string, string>>): void {
  const problem = labelsProblem(labels);
  if (problem !== undefined) throw new HttpError(400, problem);
}

/** Compute Engine's names are 63 characters at most. */
const MAX_NAME = 63;

function assertName(name: string, what: string, room: number): void {
  if (!NAME.test(name) || name.length > room) {
    throw new HttpError(
      400,
      `Invalid ${what} name "${name}": lowercase letters, digits and dashes, starting and ending with a letter or a digit, ${room} at most.`,
    );
  }
}

/**
 * The sandboxes, each a Compute Engine machine of its own, named after it, or labelled with its
 * name when taken from the warm pool. The service keeps nothing of them: what a machine is, Compute
 * Engine says; what it may reach and its credentials, the egress proxy holds; its processes, its
 * agent runs. Any instance of the service, on any Cloud Run instance, serves any sandbox.
 */
export class Sandboxes {
  private readonly endpoints = new Map<string, { endpoint: AgentEndpoint; until: number }>();
  private readonly machines = new Map<string, { instance: string; until: number }>();
  private readonly bases = new Map<string, { namespace: string; until: number }>();

  constructor(private readonly options: SandboxesOptions) {
    if (options.machine.images[DEFAULT_IMAGE] === undefined) {
      throw new Error(`The sandboxes need a "${DEFAULT_IMAGE}" image.`);
    }
    if (!/^[a-z][a-z0-9-]{0,7}$/.test(options.instancePrefix)) {
      throw new Error(
        `The instance prefix "${options.instancePrefix}" must start with a letter and hold 8 lowercase letters, digits or dashes at most.`,
      );
    }
  }

  /** The agent of the running sandbox `name`. */
  async agent(name: string): Promise<AgentClient> {
    this.assertSandboxName(name);
    const cached = this.endpoints.get(name);
    if (cached !== undefined && Date.now() < cached.until) return new AgentClient(cached.endpoint);
    const instance = await this.instanceOf(name);
    if (instance?.status !== 'RUNNING') {
      throw new HttpError(404, `No sandbox "${name}" is running.`);
    }
    return new AgentClient(this.remember(name, instance));
  }

  /**
   * Creates the sandbox `name` on the image `image`, from its template `template` when given: on a
   * machine of the warm pool booted from it when one runs, a new machine otherwise. Never resumes
   * one. The caller's `labels` go on its machine and on its disk, beside the service's.
   */
  async create(
    name: string,
    {
      template,
      image = DEFAULT_IMAGE,
      labels = {},
      ...network
    }: SandboxNetwork & {
      image?: string;
      labels?: Readonly<Record<string, string>>;
      template?: string;
    },
  ): Promise<SandboxDescription> {
    const startedAt = Date.now();
    this.assertSandboxName(name);
    assertLabels(labels);
    const base = this.imagePathOf(image);
    if (!(await this.nameIsFree(name))) throw alreadyExists(name);
    const sourceImage = template === undefined ? base : await this.templateImage(template, image);
    await this.assertRoom();
    // The proxy boots meanwhile, when it was stopped: ready() waits for it.
    // Failing, it fails ready() too.
    const proxyUp = timed(() => this.proxyUp()).catch(() => 0);
    const inserting = Date.now();
    const source: MachineSource = { sourceImage, image, callerLabels: labels };
    const pool = template === undefined ? undefined : await this.fromPool(name, source);
    try {
      return await this.make(name, network, {
        taken: pool?.taken,
        source,
        template,
        clock: { startedAt, inserting, proxyUp },
      });
    } finally {
      // Before answering: Cloud Run throttles the instance's CPU once it has answered.
      await pool?.upkeep;
    }
  }

  /**
   * Makes the sandbox `name` on the machine of the warm pool `taken`, or a new one from `source`,
   * and logs it with how long each step took, from the times of `clock`.
   */
  private async make(
    name: string,
    network: SandboxNetwork,
    {
      taken,
      source,
      template,
      clock,
    }: {
      taken: Instance | undefined;
      source: MachineSource;
      template?: string;
      clock: { startedAt: number; inserting: number; proxyUp: Promise<number> };
    },
  ): Promise<SandboxDescription> {
    const instance = taken?.name ?? (await this.insertSandbox(name, source));
    const insertMs = Date.now() - clock.inserting;
    const { description, bootMs, agentMs } = await this.settle(name, network, taken ?? instance);
    const timings: SandboxTimings = {
      fromPool: taken !== undefined,
      proxyMs: await clock.proxyUp,
      insertMs,
      bootMs,
      agentMs,
      totalMs: Date.now() - clock.startedAt,
    };
    const from = taken === undefined ? '' : ` on ${instance} of the warm pool`;
    this.options.logger.event({
      event: 'create',
      sandbox: name,
      message: `${name} created in ${timings.totalMs} ms${from}`,
      instance,
      image: source.image,
      template,
      labels: source.callerLabels,
      timings,
    });
    return { ...description, timings };
  }

  /**
   * The sandbox `name`, running, or its machine started again on its disk, the processes it ran
   * gone. Never creates one.
   */
  async resume(name: string, network: SandboxNetwork): Promise<SandboxDescription> {
    this.assertSandboxName(name);
    const startedAt = Date.now();
    const { instance, proxyUp } = await this.running(name);
    const startMs = Date.now() - startedAt;
    const { description, bootMs, agentMs } = await this.ready(name, network, instance);
    const timings: SandboxTimings = {
      fromPool: false,
      proxyMs: (await proxyUp) ?? 0,
      insertMs: startMs,
      bootMs,
      agentMs,
      totalMs: Date.now() - startedAt,
    };
    this.options.logger.event({
      event: 'resume',
      sandbox: name,
      message: `${name} resumed in ${timings.totalMs} ms`,
      instance: instance.name,
      timings,
    });
    return { ...description, timings };
  }

  /**
   * The machine of the sandbox `name` once it runs: started again when stopped, waited for when on
   * its way, within `startTimeoutMs`. The proxy is started meanwhile, when the machine is: how long
   * it took, once it answers.
   */
  private async running(name: string): Promise<{ instance: Instance; proxyUp?: Promise<number> }> {
    const deadline = Date.now() + this.options.startTimeoutMs;
    let proxyUp: Promise<number> | undefined;
    for (;;) {
      const current = await this.instanceOf(name);
      if (current === undefined) {
        throw new HttpError(404, `No sandbox "${name}": it was never created, or it was deleted.`);
      }
      if (current.status === 'RUNNING') return { instance: current, proxyUp };
      if (current.status === 'TERMINATED' || current.status === 'SUSPENDED') {
        await this.assertRoom();
        // Failing, it fails ready() too.
        proxyUp ??= timed(() => this.proxyUp()).catch(() => 0);
        await (current.status === 'TERMINATED'
          ? this.start(current.name)
          : this.options.compute.resumeInstance(current.name));
      } else if (TRANSIENT.has(current.status) && Date.now() < deadline) {
        await sleep(2000);
      } else {
        throw new HttpError(503, `The machine of "${name}" is ${current.status}: try again later.`);
      }
    }
  }

  /**
   * Stops the sandbox's machine, its disk kept: the proxy forgets its credentials first, answering
   * what the sandbox's connections carried, which the report holds. Nothing runs, nothing is billed
   * but the disk, until a resume. Returns once the machine left `RUNNING`, the guest off within
   * seconds, not when Compute Engine is done some 50 s later: a resume meanwhile waits for it.
   * Idempotent.
   */
  async suspend(name: string, { metricsSince }: FinalReads = {}): Promise<SandboxReport> {
    this.assertSandboxName(name);
    const report: SandboxReport = { name, event: 'suspend', at: new Date().toISOString() };
    const instance = await this.instanceOf(name);
    if (instance === undefined) return report;
    const [metrics, egress] = await Promise.all([
      this.finalMetrics(name, instance, metricsSince),
      this.forget(name),
    ]);
    let stopped: Instance | undefined = instance;
    if (instance.status !== 'TERMINATED') {
      await this.options.compute.stopInstance(instance.name, { wait: false });
      stopped = await this.leftRunning(instance.name);
    }
    this.logStop({ ...report, egress, metrics }, instance);
    await this.dropPowerOff(stopped);
    await this.proxyDownWhenIdle();
    return { ...report, egress, metrics };
  }

  /**
   * Deletes the sandbox's machine and its disk, the proxy made to forget it first, answering what
   * its connections carried, which the report holds. Returns once the machine left `RUNNING`, not
   * when Compute Engine is done some 50 s later: a sandbox created meanwhile under the same name
   * waits for it. Idempotent.
   */
  async delete(name: string, { metricsSince }: FinalReads = {}): Promise<SandboxReport> {
    this.assertSandboxName(name);
    const report: SandboxReport = { name, event: 'delete', at: new Date().toISOString() };
    const instance = await this.instanceOf(name);
    const metrics =
      instance === undefined ? undefined : await this.finalMetrics(name, instance, metricsSince);
    const egress = await this.removeMachine(name, instance?.name);
    if (instance !== undefined) this.logStop({ ...report, egress, metrics }, instance);
    return { ...report, egress, metrics };
  }

  /** Logs the suspension or the deletion of `report`, of the machine `instance`. */
  private logStop(
    { name, event, egress, metrics }: SandboxReport,
    { name: instance, status }: Instance,
  ): void {
    const verb = event === 'suspend' ? 'stopping' : 'deleting';
    this.options.logger.event({
      event,
      sandbox: name,
      message: `${name} ${verb}`,
      instance,
      status,
      egress,
      samples: metrics?.samples.length,
    });
  }

  /**
   * The samples the agent of the running sandbox `name` took of its machine after `since`,
   * milliseconds since the epoch, every one it keeps without it. Refused with a 501 by an agent of
   * an earlier version.
   */
  async metrics(name: string, since?: number): Promise<SandboxMetrics> {
    const metrics = await (await this.agent(name)).metrics({ since, timeoutMs: AGENT_READ_MS });
    if (metrics === undefined) {
      throw new HttpError(
        501,
        `The agent of "${name}" samples nothing: its image was built with a version of ai-sdk-sandbox-gce before the metrics. Build it again.`,
      );
    }
    return metrics;
  }

  /**
   * The last samples of the machine `instance` of `name`, read before it stops or goes, a sample
   * taken first: those after `since`, or since the machine last started. `undefined` when it does
   * not run, or its agent cannot answer in time, which is logged: the stop goes on all the same.
   */
  private async finalMetrics(
    name: string,
    instance: Instance,
    since?: number,
  ): Promise<SandboxMetrics | undefined> {
    if (instance.status !== 'RUNNING') return undefined;
    const started = Date.parse(instance.lastStartTimestamp ?? '');
    try {
      return await new AgentClient(this.endpointOf(instance)).metrics({
        since: since ?? (Number.isNaN(started) ? undefined : started),
        fresh: true,
        timeoutMs: FINAL_READ_MS,
      });
    } catch (error) {
      this.options.logger.warn(`The last metrics of ${name} could not be read: ${String(error)}`);
      return undefined;
    }
  }

  /**
   * What the connections of the running sandbox `name` carried through the egress proxy since its
   * creation or its last resume. Refused with a 404 when the proxy does not know it: stopped, its
   * last count was answered by its suspension.
   */
  async usage(name: string): Promise<SandboxEgressUsage> {
    this.assertSandboxName(name);
    try {
      return await this.options.proxy.usage(name);
    } catch (error) {
      if (!(error instanceof HttpError && error.status === 404)) throw error;
      throw new HttpError(
        404,
        `The proxy counts nothing for "${name}": it does not run, and its suspension answered its last count, or the proxy is of an earlier version.`,
      );
    }
  }

  /**
   * The machine of the sandbox `name`, running or stopped, as Compute Engine describes it: when it
   * ran, how it is billed, what it is made of. Refused with a 404 when there is none.
   */
  async describe(name: string): Promise<SandboxInfo> {
    this.assertSandboxName(name);
    const instance = await this.instanceOf(name);
    if (instance === undefined) throw new HttpError(404, `No sandbox "${name}".`);
    return this.infoOf(name, instance);
  }

  /**
   * The sandboxes of the service, running or stopped, by name, each as {@link describe} describes
   * it, and the machines of its warm pool no sandbox took, oldest first. With `labels`, only the
   * sandboxes holding each of them, which Compute Engine filters, and no machine of the pool, which
   * holds no caller's label until taken. A machine is the service's when it holds the package's
   * label and is named after the service's prefix: the egress proxy's machine and those of a
   * service of another prefix are left out. A template's builder is a sandbox while it builds.
   */
  async list({
    labels = {},
  }: { labels?: Readonly<Record<string, string>> } = {}): Promise<SandboxList> {
    assertLabels(labels);
    const filtered = Object.keys(labels).length > 0;
    const [machines, pool] = await Promise.all([
      this.options.compute.listInstances(LABEL, 'sandbox', labels),
      filtered ? Promise.resolve([]) : this.poolMachines(),
    ]);
    const sandboxes = machines.flatMap((instance) => {
      const name = this.sandboxOf(instance);
      const wanted =
        name !== undefined &&
        instance.name.startsWith(this.options.instancePrefix) &&
        this.holds(instance, name) &&
        Object.entries(labels).every(([key, value]) => instance.labels?.[key] === value);
      return wanted ? [this.infoOf(name, instance)] : [];
    });
    return {
      sandboxes: sandboxes.sort((a, b) => a.name.localeCompare(b.name)),
      pool: pool
        .sort((a, b) => createdAt(a) - createdAt(b))
        .map((machine) => this.poolInfoOf(machine)),
    };
  }

  /** The machine `instance` of the sandbox `name`, as Compute Engine describes it. */
  private infoOf(name: string, instance: Instance): SandboxInfo {
    const model = provisioningModelOf(instance);
    const diskSizeGb = Number(instance.disks?.find(({ boot }) => boot === true)?.diskSizeGb);
    const labels = instance.labels ?? {};
    return {
      name,
      instance: instance.name,
      zone: this.options.zone,
      status: instance.status,
      creationTimestamp: instance.creationTimestamp,
      lastStartTimestamp: instance.lastStartTimestamp,
      lastStopTimestamp: instance.lastStopTimestamp,
      provisioningModel: model,
      spotFallback: this.options.machine.spot && model === 'STANDARD',
      machineType: instance.machineType?.split('/').at(-1) ?? this.options.machine.machineType,
      diskSizeGb: Number.isFinite(diskSizeGb) ? diskSizeGb : undefined,
      image: labels[IMAGE_LABEL],
      fromPool: instance.name !== this.instanceName(name),
      labels: Object.fromEntries(
        Object.entries(labels).filter(([key]) => !key.startsWith(RESERVED_LABEL_PREFIX)),
      ),
    };
  }

  /** The machine `machine` of the warm pool, no sandbox's yet, as Compute Engine describes it. */
  private poolInfoOf(machine: Instance): PoolMachineInfo {
    const labels = machine.labels ?? {};
    return {
      instance: machine.name,
      zone: this.options.zone,
      status: machine.status,
      creationTimestamp: machine.creationTimestamp,
      lastStartTimestamp: machine.lastStartTimestamp,
      provisioningModel: provisioningModelOf(machine),
      machineType: machine.machineType?.split('/').at(-1) ?? this.options.machine.machineType,
      image: labels[IMAGE_LABEL],
      template: labels[POOL_TEMPLATE_LABEL],
      prepared: labels[PREPARED_LABEL] !== undefined,
      retired: labels[RETIRED_LABEL] !== undefined,
    };
  }

  /** Replaces the hosts the running sandbox `name` may reach, the service's own aside. */
  async setAllowedHosts(name: string, allowedHosts: readonly string[]): Promise<void> {
    this.assertSandboxName(name);
    await this.options.proxy.setAllowedHosts(name, this.allowedHosts(allowedHosts));
  }

  async addTransformations(
    name: string,
    transformations: readonly HarnessV1RequestTransformation[],
  ): Promise<void> {
    this.assertSandboxName(name);
    await this.options.proxy.addTransformations(name, transformations);
  }

  async setTransformations(
    name: string,
    transformations: readonly HarnessV1RequestTransformation[],
  ): Promise<void> {
    this.assertSandboxName(name);
    await this.options.proxy.setTransformations(name, transformations);
  }

  /**
   * Refuses a command that would carry into the sandbox one of the credentials the proxy holds for
   * it, on its command line or in its variables: they belong outside the sandbox, where the agent
   * cannot read them. A harness never does that; a mistake would.
   */
  async assertNoSecret(name: string, texts: readonly string[]): Promise<void> {
    if (await this.options.proxy.holdsSecret(name, texts)) {
      throw new HttpError(
        400,
        'A credential the proxy holds for this sandbox was about to enter it: refused. Credentials stay outside the sandbox.',
      );
    }
  }

  /**
   * Saves the disk of the sandbox `name` as the template `id`, which new sandboxes boot from. The
   * machine is stopped first, for a disk at rest: the caller deletes it once the image is made.
   */
  async saveTemplate(name: string, id: string): Promise<void> {
    this.assertSandboxName(name);
    const instance = await this.instanceOf(name);
    if (instance === undefined) throw new HttpError(404, `No sandbox "${name}".`);
    // The template is made on the image the builder booted from.
    const base = instance.labels?.[IMAGE_LABEL] ?? DEFAULT_IMAGE;
    const image = await this.templateImageName(id, base);
    await this.forget(name);
    await this.options.compute.stopInstance(instance.name);
    try {
      await this.options.compute.insertImage(image, instance.name, {
        [LABEL]: 'template',
        [IMAGE_LABEL]: base,
        [`${LABEL}-base`]: await this.namespace(base),
      });
    } catch (error) {
      // Another process saved the same template meanwhile: it is as good.
      if (!(error instanceof ComputeError && error.status === 409)) throw error;
    }
    this.options.logger.info(`${name} saved as the template ${id}`);
  }

  /** Whether the template `id` exists, made on the image `image`. */
  async templateExists(id: string, image = DEFAULT_IMAGE): Promise<boolean> {
    const name = await this.templateImageName(id, image);
    const found = await this.options.compute.getImage(this.options.compute.imagePath(name));
    return found !== undefined && (found.status === undefined || found.status === 'READY');
  }

  async deleteTemplate(id: string, image = DEFAULT_IMAGE): Promise<void> {
    const name = await this.templateImageName(id, image);
    await this.options.compute.deleteImage(name);
  }

  /**
   * Boots what a sandbox likely to come soon will need, without waiting for it: the proxy's machine
   * when the service drives it and it is stopped, and, given the `template` the sandbox will be made
   * from, a machine of the warm pool booted from it when its pool holds none, whatever
   * `SANDBOX_WARM_POOL`. The creation that follows takes it, rather than boot one. Nothing when the
   * template does not exist yet: building it is the creation's. The proxy stops with the next
   * sandbox that stops, or by itself when none comes; the machine is deleted by the next creation or
   * preparation that meets it unused after {@link PREPARED_WAIT_MS}.
   */
  async prepare({
    template,
    image = DEFAULT_IMAGE,
  }: { template?: string; image?: string } = {}): Promise<void> {
    await Promise.all([
      this.prepareProxy(),
      template === undefined ? undefined : this.prepareMachine(template, image),
    ]);
  }

  /**
   * Starts the proxy's machine when the service drives it and it is stopped, not waiting for it to
   * boot. One on its way down, the last sandbox just gone, is let stop first, within
   * `startTimeoutMs`: Compute Engine starts no machine that is stopping.
   */
  private async prepareProxy(): Promise<void> {
    const { proxyInstance, compute, logger, startTimeoutMs } = this.options;
    if (proxyInstance === undefined) return;
    const deadline = Date.now() + startTimeoutMs;
    let current = await compute.getInstance(proxyInstance);
    while (current?.status === 'STOPPING' && Date.now() < deadline) {
      await sleep(1000);
      current = await compute.getInstance(proxyInstance);
    }
    if (current?.status !== 'TERMINATED') return;
    logger.info(`Preparing: starting the egress proxy ${proxyInstance}`);
    await compute.startInstance(proxyInstance, { wait: false });
  }

  /**
   * Boots a machine of the warm pool from the template `id` of `image` when it exists and its pool
   * holds none usable, the machines no longer usable deleted meanwhile. One at a time: a
   * preparation that finds another one made meanwhile deletes its own.
   */
  private async prepareMachine(id: string, image: string): Promise<void> {
    if (!(await this.templateExists(id, image))) return;
    const sourceImage = this.options.compute.imagePath(await this.templateImageName(id, image));
    const templateLabel = labelOfImage(sourceImage);
    const machines = await this.poolMachines();
    const changes = machines
      .filter((machine) => !this.usable(machine))
      .map((machine) => this.retire(machine));
    if (!machines.some((machine) => this.usable(machine, templateLabel))) {
      changes.push(this.addPrepared({ image, sourceImage }, templateLabel));
    }
    await this.settled(changes);
  }

  /**
   * Creates a machine of the warm pool labelled prepared, without waiting for it, then deletes it
   * when another usable one of the template shows up meanwhile: of two preparations at once, the
   * one that sees the other's machine gives way, so that one at most is left, none at worst.
   */
  private async addPrepared(
    template: { image: string; sourceImage: string },
    templateLabel: string,
  ): Promise<void> {
    const instance = await this.addToPool(template, templateLabel, { prepared: true });
    const pool = await this.poolMachines();
    const others = pool.filter(
      (machine) => machine.name !== instance && this.usable(machine, templateLabel),
    );
    if (others.length === 0) return;
    const own = pool.find((machine) => machine.name === instance);
    if (own === undefined) await this.options.compute.deleteInstance(instance, { wait: false });
    else await this.retire(own);
  }

  /** Waits for every change of the pool, logging those that failed rather than failing. */
  private async settled(changes: readonly Promise<unknown>[]): Promise<void> {
    for (const result of await Promise.allSettled(changes)) {
      if (result.status === 'rejected') {
        this.options.logger.warn(`The warm pool could not be kept: ${String(result.reason)}`);
      }
    }
  }

  /** The machines of the service's warm pool, taken or not. */
  private async poolMachines(): Promise<Instance[]> {
    const machines = await this.options.compute.listInstances(LABEL, 'pool');
    return machines.filter(
      ({ name, labels }) => labels?.[LABEL] === 'pool' && name.startsWith(this.poolPrefix),
    );
  }

  /**
   * Whether the machine `machine` of the warm pool may be taken, of the template `templateLabel`
   * when given: not retired, running or booting, and not waiting for too long, a prepared one
   * {@link PREPARED_WAIT_MS}, any other {@link POOL_WAIT_MS}.
   */
  private usable(machine: Instance, templateLabel?: string): boolean {
    const waited = Date.now() - createdAt(machine);
    const labels = machine.labels ?? {};
    return (
      labels[RETIRED_LABEL] === undefined &&
      RUNNING.has(machine.status) &&
      waited < (labels[PREPARED_LABEL] === undefined ? POOL_WAIT_MS : PREPARED_WAIT_MS) &&
      (templateLabel === undefined || labels[POOL_TEMPLATE_LABEL] === templateLabel)
    );
  }

  /**
   * Takes for the sandbox `name` a machine of the warm pool of its template, `sourceImage`, and sees
   * to the pool: the template's machines missing created, and any machine no longer running (a Spot
   * machine taken back, one at its run limit) or waiting for more than a day deleted, whatever its
   * template. `upkeep` does so without waiting for Compute Engine, never failing: the caller awaits
   * it before answering. A machine of the pool never ran an agent, as fresh as one made from the
   * template; once taken, it never goes back to the pool.
   */
  private async fromPool(
    name: string,
    { callerLabels = {}, ...template }: MachineSource,
  ): Promise<{ taken?: Instance; upkeep: Promise<void> }> {
    const { logger, warmPool = 0 } = this.options;
    const templateLabel = labelOfImage(template.sourceImage);
    const machines = await this.poolMachines();
    const dropped = machines.filter((machine) => !this.usable(machine));
    // A running machine first, then the one booting longest: the soonest ready.
    const kept = machines
      .filter((machine) => this.usable(machine, templateLabel))
      .sort(
        (a, b) =>
          Number(b.status === 'RUNNING') - Number(a.status === 'RUNNING') ||
          createdAt(a) - createdAt(b),
      );
    let taken: Instance | undefined;
    const tried = new Set<string>();
    try {
      for (const machine of kept) {
        tried.add(machine.name);
        taken = await this.take(machine, name, callerLabels);
        if (taken !== undefined) break;
      }
    } catch (error) {
      // Left alone rather than grown: a pool whose machines cannot be taken would only cost.
      logger.warn(`The warm pool is left alone: ${String(error)}`);
      return { upkeep: Promise.resolve() };
    }
    const left = kept.filter((machine) => !tried.has(machine.name));
    dropped.push(...left.slice(warmPool));
    // A machine lost to another creation is refilled by that creation: both refilling it, the
    // pool would grow past its size until the next creation.
    const lostRace = taken === undefined && tried.size > 0;
    const missing = lostRace ? 0 : Math.max(0, warmPool - left.length);
    const changes = [
      ...dropped.map((machine) => this.retire(machine)),
      ...Array.from({ length: missing }, () => this.addToPool(template, templateLabel)),
    ];
    return { taken, upkeep: this.settled(changes) };
  }

  /**
   * Takes the machine `machine` of the warm pool for the sandbox `name`, by its labels, the caller's
   * `callerLabels` among them: of two creations taking it at once, Compute Engine lets one change
   * them only. Its disk is labelled the sandbox's too, without waiting. The machine as it is then,
   * running or still booting, `undefined` when another creation took it, or it no longer runs.
   * Fails when Compute Engine refuses the change for another reason.
   */
  private async take(
    machine: Instance,
    name: string,
    callerLabels: Readonly<Record<string, string>>,
  ): Promise<Instance | undefined> {
    const { compute, logger } = this.options;
    try {
      await compute.setLabels(
        machine.name,
        { ...machine.labels, ...callerLabels, [LABEL]: 'sandbox', [NAME_LABEL]: name },
        machine.labelFingerprint,
      );
    } catch (error) {
      if (error instanceof ComputeError && (error.status === 412 || error.status === 404)) {
        return undefined;
      }
      throw error;
    }
    const taken = await compute.getInstance(machine.name);
    if (taken === undefined || !this.holds(taken, name)) return undefined;
    if (!RUNNING.has(taken.status)) {
      // Stopped meanwhile, and the sandbox's now: deleted rather than left to block its name.
      await compute.deleteInstance(taken.name, { wait: false });
      return undefined;
    }
    logger.info(`${name} takes ${taken.name} from the warm pool`);
    await this.labelDisk(taken, sandboxDiskLabels(name, callerLabels));
    return taken;
  }

  /**
   * Labels the boot disk of `instance` with `labels`, without waiting for Compute Engine: what a
   * billing export groups the disk's cost by. Failing, the sandbox goes on, its disk unlabelled,
   * which is logged.
   */
  private async labelDisk(instance: Instance, labels: Record<string, string>): Promise<void> {
    const { compute, logger } = this.options;
    const disk = bootDiskOf(instance);
    try {
      const found = await compute.getDisk(disk);
      if (found === undefined) throw new Error(`no disk ${disk}`);
      await compute.setDiskLabels(disk, labels, found.labelFingerprint);
    } catch (error) {
      logger.warn(`The disk of ${instance.name} keeps its labels: ${String(error)}`);
    }
  }

  /**
   * Deletes the machine `machine` of the warm pool, once labelled retired: a creation that read it
   * before can no longer take it, nor this one take it from under a creation that did.
   */
  private async retire(machine: Instance): Promise<void> {
    const { compute, logger } = this.options;
    if (machine.labels?.[RETIRED_LABEL] === undefined) {
      try {
        await compute.setLabels(
          machine.name,
          { ...machine.labels, [RETIRED_LABEL]: 'true' },
          machine.labelFingerprint,
        );
      } catch (error) {
        if (error instanceof ComputeError && (error.status === 412 || error.status === 404)) return;
        throw error;
      }
    }
    logger.info(`Deleting ${machine.name} of the warm pool (${machine.status})`);
    await compute.deleteInstance(machine.name, { wait: false });
  }

  /**
   * Creates a machine of the warm pool booted from `template`, prepared for a sandbox likely to
   * come when told so, without waiting for it. Answers its name.
   */
  private async addToPool(
    template: MachineSource,
    templateLabel: string,
    { prepared = false }: { prepared?: boolean } = {},
  ): Promise<string> {
    const instance = `${this.poolPrefix}${randomBytes(4).toString('hex')}`;
    const why = prepared ? 'prepared for a sandbox' : 'for the warm pool';
    this.options.logger.info(`Creating ${instance} ${why}, from ${templateLabel}`);
    const labels = {
      [LABEL]: 'pool',
      [IMAGE_LABEL]: template.image,
      [POOL_TEMPLATE_LABEL]: templateLabel,
      ...(prepared ? { [PREPARED_LABEL]: 'true' } : {}),
    };
    const metadata = prepared
      ? [{ key: IDLE_POWER_OFF_METADATA_KEY, value: String(PREPARED_POWER_OFF_MINUTES) }]
      : [];
    await this.insert(
      instance,
      { ...template, labels, diskLabels: { [LABEL]: 'pool' }, metadata },
      { wait: false },
    );
    return instance;
  }

  /** What the machines of the warm pool are named after: the service's prefix, then `pool-`. */
  private get poolPrefix(): string {
    return `${this.options.instancePrefix}pool-`;
  }

  /**
   * Starts the proxy's machine when the service drives it and it is stopped, and waits until the
   * proxy answers. Stopping, it is first let stop: its registrations go with it, and the sandboxes
   * that start register again.
   */
  private async proxyUp(): Promise<void> {
    const { proxyInstance, compute, proxy, startTimeoutMs } = this.options;
    if (proxyInstance === undefined) return;
    const deadline = Date.now() + startTimeoutMs;
    for (;;) {
      const current = await compute.getInstance(proxyInstance);
      if (current === undefined) {
        throw new HttpError(500, `The egress proxy's machine ${proxyInstance} does not exist.`);
      }
      if (current.status === 'RUNNING' && (await proxy.healthy())) return;
      if (Date.now() > deadline) {
        throw new HttpError(
          504,
          `The egress proxy did not answer within ${startTimeoutMs / 1000} s.`,
        );
      }
      if (current.status === 'TERMINATED') {
        this.options.logger.info(`Starting the egress proxy ${proxyInstance}`);
        await compute.startInstance(proxyInstance);
      } else {
        await sleep(1000);
      }
    }
  }

  /**
   * Stops the proxy's machine, when the service drives it and does not keep it running, once no
   * sandbox runs, nor a prepared machine waits for one: a sandbox is about to take it, which would
   * then wait for the proxy to boot again. The other machines of the warm pool need no proxy until
   * taken; once the prepared one is taken or gone, the next stop applies the rule, and the proxy's
   * own idle exit bounds it meanwhile.
   */
  private async proxyDownWhenIdle(): Promise<void> {
    const { proxyInstance, proxyAlwaysOn, compute } = this.options;
    if (proxyInstance === undefined || proxyAlwaysOn === true) return;
    const machines = await compute.listInstances(LABEL, 'sandbox');
    if (machines.some(({ status }) => RUNNING.has(status))) return;
    const pool = await this.poolMachines();
    if (
      pool.some((machine) => machine.labels?.[PREPARED_LABEL] !== undefined && this.usable(machine))
    )
      return;
    const current = await compute.getInstance(proxyInstance);
    if (current?.status !== 'RUNNING') return;
    this.options.logger.info(`No sandbox runs: stopping the egress proxy ${proxyInstance}`);
    await compute.stopInstance(proxyInstance, { wait: false });
  }

  /** Refuses one more running sandbox beyond {@link SandboxesOptions.maxRunning}. */
  private async assertRoom(): Promise<void> {
    const { maxRunning } = this.options;
    if (maxRunning === undefined) return;
    const machines = await this.options.compute.listInstances(LABEL, 'sandbox');
    const running = machines.filter(({ status }) => RUNNING.has(status)).length;
    if (running >= maxRunning) {
      const refusal: Omit<CapacityRefusal, 'error'> = {
        code: SANDBOX_MAX_RUNNING,
        running,
        max: maxRunning,
        retryAfterSeconds: CAPACITY_RETRY_SECONDS,
      };
      throw new HttpError(
        429,
        `${running} ${running === 1 ? 'sandbox runs' : 'sandboxes run'} already, the most this service runs at once (SANDBOX_MAX_RUNNING=${maxRunning}): stop or delete one, or try again later.`,
        {
          code: SANDBOX_MAX_RUNNING,
          fields: refusal,
          headers: { 'retry-after': String(CAPACITY_RETRY_SECONDS) },
        },
      );
    }
  }

  /**
   * Stopped, a machine prepared ahead of a sandbox is the sandbox's, which no longer waits for one:
   * its power-off goes. A stop racing this one that changed the metadata first has done so already.
   * Failing, the stop goes on.
   */
  private async dropPowerOff(instance: Instance | undefined): Promise<void> {
    const items = instance?.metadata?.items ?? [];
    if (instance === undefined || !items.some(({ key }) => key === IDLE_POWER_OFF_METADATA_KEY)) {
      return;
    }
    try {
      await this.options.compute.setMetadata(instance.name, {
        fingerprint: instance.metadata?.fingerprint,
        items: items.filter(({ key }) => key !== IDLE_POWER_OFF_METADATA_KEY),
      });
    } catch (error) {
      if (error instanceof ComputeError && error.status === 412) return;
      this.options.logger.warn(`${instance.name} keeps its power-off: ${String(error)}`);
    }
  }

  /**
   * Waits until the machine `instance`, told to stop or go, is no longer `RUNNING`: Compute Engine
   * may still say so for a moment, and a resume would then take it for a machine that runs. The
   * machine as it is then, `undefined` once gone.
   */
  private async leftRunning(instance: string): Promise<Instance | undefined> {
    const deadline = Date.now() + this.options.startTimeoutMs;
    for (;;) {
      const current = await this.options.compute.getInstance(instance);
      if (current?.status !== 'RUNNING') return current;
      if (Date.now() > deadline) {
        throw new HttpError(504, `The machine ${instance} did not stop.`);
      }
      await sleep(1000);
    }
  }

  /**
   * The machine `instance` once it runs: a machine of the warm pool taken while it boots, which
   * Compute Engine says is `RUNNING` some seconds later. As it is when it is not on its way.
   */
  private async booted(instance: Instance | undefined): Promise<Instance | undefined> {
    const deadline = Date.now() + this.options.startTimeoutMs;
    let current = instance;
    while (
      current !== undefined &&
      current.status !== 'RUNNING' &&
      RUNNING.has(current.status) &&
      Date.now() < deadline
    ) {
      await sleep(1000);
      current = await this.options.compute.getInstance(current.name);
    }
    return current;
  }

  /**
   * Whether no instance is named after the sandbox `name`, nor holds it under its label, once those
   * going away are gone: a machine stopping may be on its way to deletion, which takes some 50 s
   * after the sandbox's own.
   */
  private async nameIsFree(name: string): Promise<boolean> {
    const { compute, startTimeoutMs } = this.options;
    const deadline = Date.now() + startTimeoutMs;
    for (;;) {
      const named = await compute.getInstance(this.instanceName(name));
      const holders = named === undefined ? await this.labelled(name) : [named];
      if (holders.length === 0) return true;
      if (holders.some(({ status }) => status !== 'STOPPING') || Date.now() > deadline) {
        return false;
      }
      await sleep(2000);
    }
  }

  /** Creates the machine named after the sandbox `name`, and answers its name. */
  private async insertSandbox(
    name: string,
    { callerLabels = {}, ...source }: MachineSource,
  ): Promise<string> {
    const instance = this.instanceName(name);
    try {
      await this.insert(instance, {
        ...source,
        labels: { ...callerLabels, [LABEL]: 'sandbox', [IMAGE_LABEL]: source.image },
        diskLabels: sandboxDiskLabels(name, callerLabels),
      });
    } catch (error) {
      if (error instanceof ComputeError && error.status === 409) throw alreadyExists(name);
      throw error;
    }
    return instance;
  }

  /**
   * Makes the new machine `made` the sandbox `name`'s, and ready: taken from the warm pool as it
   * is, or created under its name and read. Deleted when another machine holds the name too, or
   * anything fails: half-made, it would block a retry under the same name, and cost.
   */
  private async settle(
    name: string,
    network: SandboxNetwork,
    made: Instance | string,
  ): Promise<Readied> {
    const machine = typeof made === 'string' ? made : made.name;
    if (!(await this.soleHolder(name, machine))) {
      // Another creation of the same name took a machine meanwhile: the name is its.
      await this.options.compute.deleteInstance(machine, { wait: false });
      throw alreadyExists(name);
    }
    try {
      const instance =
        typeof made === 'string' ? await this.options.compute.getInstance(made) : made;
      const booting = Date.now();
      const booted = await this.booted(instance);
      const waited = Date.now() - booting;
      const readied = await this.ready(name, network, booted);
      return { ...readied, bootMs: readied.bootMs + waited };
    } catch (error) {
      await this.removeMachine(name, machine).catch(() => undefined);
      throw error;
    }
  }

  /**
   * Whether the machine `instance` is the only one holding the sandbox `name`: two creations of the
   * same name, one on a machine of the warm pool, are not stopped by Compute Engine as two machines
   * of the same name are. The one that finds the other's loses; both may.
   */
  private async soleHolder(name: string, instance: string): Promise<boolean> {
    const named = this.instanceName(name);
    const [direct, labelled] = await Promise.all([
      named === instance ? undefined : this.options.compute.getInstance(named),
      this.labelled(name),
    ]);
    const holders = [
      ...(direct !== undefined && this.holds(direct, name) ? [direct] : []),
      ...labelled,
    ];
    return holders.every((holder) => holder.name === instance);
  }

  /** The machines holding the sandbox `name` under its label: taken from the warm pool. */
  private async labelled(name: string): Promise<Instance[]> {
    const found = await this.options.compute.listInstances(NAME_LABEL, name);
    return found.filter(
      ({ labels }) => labels?.[LABEL] === 'sandbox' && labels[NAME_LABEL] === name,
    );
  }

  /**
   * Creates the machine `instance`, a standard one when the zone has no Spot capacity left: of the
   * sandbox it is named after, or of the warm pool with its `labels`. Not waited for with `wait`
   * false: a missing capacity then goes unseen, and the machine is not made.
   */
  private async insert(
    instance: string,
    source: MachineBody,
    { wait = true }: { wait?: boolean } = {},
  ): Promise<void> {
    const { compute, logger, zone } = this.options;
    try {
      await compute.insertInstance(this.instanceBody(instance, source), { wait });
    } catch (error) {
      if (!this.mayFallBack(error)) throw error;
      logger.warn(`No Spot capacity in ${zone}: ${instance} is created as a standard machine.`);
      await compute.insertInstance(this.instanceBody(instance, { ...source, standard: true }), {
        wait,
      });
    }
  }

  /** Starts the stopped machine `instance`, as a standard one when the zone has no Spot capacity. */
  private async start(instance: string): Promise<void> {
    try {
      await this.options.compute.startInstance(instance);
    } catch (error) {
      if (!this.mayFallBack(error)) throw error;
      this.options.logger.warn(
        `No Spot capacity in ${this.options.zone}: ${instance} is started as a standard machine.`,
      );
      // Compute Engine refuses the change unless `preemptible` and the termination action go too.
      await this.options.compute.setScheduling(instance, {
        ...STANDARD_SCHEDULING,
        provisioningModel: 'STANDARD',
        preemptible: false,
        instanceTerminationAction: null,
        ...this.runLimit(),
      });
      await this.options.compute.startInstance(instance);
    }
  }

  /** The run limit of the machines, which Compute Engine enforces by stopping them. */
  private runLimit(): Record<string, unknown> {
    const { maxRunSeconds } = this.options.machine;
    return maxRunSeconds === undefined
      ? {}
      : { maxRunDuration: { seconds: String(maxRunSeconds) }, instanceTerminationAction: 'STOP' };
  }

  private mayFallBack(error: unknown): boolean {
    const { spot, spotFallback } = this.options.machine;
    return spot && spotFallback !== false && error instanceof ComputeError && error.outOfCapacity;
  }

  /**
   * The instance of the sandbox `name`: `undefined` when there is none, or one not the service's.
   * The one named after it, or else the one holding it under its label, taken from the warm pool;
   * the one found last tried first.
   */
  private async instanceOf(name: string): Promise<Instance | undefined> {
    const { compute } = this.options;
    const named = this.instanceName(name);
    const cached = this.machines.get(name);
    if (cached !== undefined && Date.now() < cached.until && cached.instance !== named) {
      const instance = await compute.getInstance(cached.instance);
      if (instance !== undefined && this.holds(instance, name)) return instance;
    }
    const instance = await compute.getInstance(named);
    if (instance !== undefined && this.holds(instance, name)) return instance;
    const [labelled] = await this.labelled(name);
    if (labelled !== undefined) {
      this.machines.set(name, { instance: labelled.name, until: Date.now() + MACHINE_KEPT_MS });
    }
    return labelled;
  }

  /** The sandbox the machine `instance` holds: its label's, or the one it is named after. */
  private sandboxOf(instance: Instance): string | undefined {
    const labelled = instance.labels?.[NAME_LABEL];
    if (labelled !== undefined) return labelled;
    const { instancePrefix } = this.options;
    return instance.name.startsWith(instancePrefix)
      ? instance.name.slice(instancePrefix.length)
      : undefined;
  }

  /** Whether `instance` is a sandbox's machine of the service, holding `name`. */
  private holds(instance: Instance, name: string): boolean {
    return instance.labels?.[LABEL] === 'sandbox' && this.sandboxOf(instance) === name;
  }

  /**
   * Deletes the machine `instance` of the sandbox `name`, the proxy made to forget it first, and
   * returns once it left `RUNNING`. Only the proxy's registration without `instance`.
   */
  private async removeMachine(
    name: string,
    instance: string | undefined,
  ): Promise<SandboxEgressUsage | undefined> {
    this.machines.delete(name);
    const egress = await this.forget(name);
    if (instance !== undefined) {
      await this.options.compute.deleteInstance(instance, { wait: false });
      await this.leftRunning(instance);
    }
    await this.proxyDownWhenIdle();
    return egress;
  }

  /**
   * Makes the running machine `instance` of `name` ready for commands: registered with the egress
   * proxy under its address, its agent answering and configured. The proxy is waited for while the
   * guest boots. Says how long its agent took to answer, the guest booting, and how long the
   * registration and the configuration took, the wait for the proxy left out: `proxyMs` says it.
   */
  private async ready(
    name: string,
    network: SandboxNetwork,
    instance: Instance | undefined,
  ): Promise<Readied> {
    const address = instance?.networkInterfaces?.[0]?.networkIP;
    if (
      instance === undefined ||
      !this.holds(instance, name) ||
      instance.status !== 'RUNNING' ||
      address === undefined
    ) {
      throw new HttpError(503, `The machine of "${name}" did not start.`);
    }
    const agent = new AgentClient(this.remember(name, instance));
    const baseUrls = { ...this.options.network.baseUrls, ...network.baseUrls };
    const registered = async (): Promise<number> => {
      const deadline = Date.now() + this.options.startTimeoutMs;
      for (;;) {
        // Running already but for a race with the last sandbox stopping: then started again.
        await this.proxyUp();
        try {
          return await timed(() =>
            this.options.proxy.register(name, {
              address,
              allowedHosts: this.allowedHosts(network.allowedHosts ?? []),
              baseUrls,
            }),
          );
        } catch (error) {
          // The last sandbox stopped the proxy just before: Compute Engine still said it was
          // running, and it still answered its health. proxyUp() waits for it to stop, then
          // starts it again.
          const down = error instanceof HttpError && error.details.code === PROXY_UNREACHABLE;
          if (!down || Date.now() > deadline) throw error;
          this.options.logger.warn(
            `The egress proxy did not answer the registration of ${name}: waiting for it to start again.`,
          );
          await sleep(1000);
        }
      }
    };
    const waiting = Date.now();
    const [registerMs, bootMs] = await Promise.all([
      registered(),
      timed(() => this.waitForAgent(name, agent)),
    ]);
    // The registration runs alongside the boot: only what it took beyond it follows the boot.
    const registerAfterBootMs = Math.min(registerMs, Date.now() - waiting - bootMs);
    const configuring = Date.now();
    const { idleStopMinutes } = this.options.machine;
    const { home, workingDirectory } = await agent.configure({
      proxy: this.options.proxyUrl,
      baseUrls,
      nodeUseEnvProxy: network.nodeUseEnvProxy ?? this.options.network.nodeUseEnvProxy,
      ...(idleStopMinutes !== undefined && { idleStopMinutes }),
    });
    return {
      description: { name, home, workingDirectory },
      bootMs,
      agentMs: registerAfterBootMs + Date.now() - configuring,
    };
  }

  private async waitForAgent(name: string, agent: AgentClient): Promise<void> {
    const deadline = Date.now() + this.options.startTimeoutMs;
    for (;;) {
      const protocol = await agent.health();
      if (protocol === PROTOCOL_VERSION) return;
      if (protocol !== undefined) {
        throw new HttpError(
          502,
          `The agent of "${name}" speaks protocol ${protocol} of ai-sdk-sandbox-gce, this service ${PROTOCOL_VERSION} (version ${PACKAGE_VERSION}): build the sandbox image with the version of the package the service runs.`,
        );
      }
      if (Date.now() > deadline) {
        throw new HttpError(
          504,
          `The agent of "${name}" did not answer within ${this.options.startTimeoutMs / 1000} s: check that the image runs \`ai-sdk-sandbox-gce agent\` and that the firewall lets the service reach port ${this.options.agentPort}.`,
        );
      }
      await sleep(1000);
    }
  }

  /**
   * Has the proxy forget the sandbox `name`: what its connections carried until then, `undefined`
   * when the proxy knew none, or could not be reached, which is logged.
   */
  private async forget(name: string): Promise<SandboxEgressUsage | undefined> {
    this.endpoints.delete(name);
    return this.options.proxy.remove(name).catch((error: unknown) => {
      this.options.logger.warn(`The proxy could not forget ${name}: ${String(error)}`);
      return undefined;
    });
  }

  /** Where the agent of the running machine `instance` is reached, and its token. */
  private endpointOf(instance: Instance): AgentEndpoint {
    const { host, port } = this.options.agentAddress?.(instance) ?? {
      host: instance.networkInterfaces?.[0]?.networkIP ?? '',
      port: this.options.agentPort,
    };
    return {
      host,
      port,
      token: agentToken(this.options.agentSecret, instance.name, runOf(instance)),
    };
  }

  private remember(name: string, instance: Instance): AgentEndpoint {
    const endpoint = this.endpointOf(instance);
    this.endpoints.set(name, { endpoint, until: Date.now() + ADDRESS_KEPT_MS });
    if (instance.name !== this.instanceName(name)) {
      this.machines.set(name, { instance: instance.name, until: Date.now() + MACHINE_KEPT_MS });
    }
    return endpoint;
  }

  private allowedHosts(extra: readonly string[]): string[] {
    return [...new Set([...this.options.network.allowedHosts, ...extra])];
  }

  private instanceName(name: string): string {
    return `${this.options.instancePrefix}${name}`;
  }

  private assertSandboxName(name: string): void {
    assertName(name, 'sandbox', MAX_NAME - this.options.instancePrefix.length);
  }

  /** The path of the image callers name `image`: refused unless the service offers it. */
  private imagePathOf(image: string): string {
    const path = this.options.machine.images[image];
    if (path === undefined) {
      const offered = Object.keys(this.options.machine.images).join(', ');
      throw new HttpError(400, `No image "${image}" on this service. It offers: ${offered}.`);
    }
    return path;
  }

  /** The image a template boots from: its id, then what the templates are made on. */
  private async templateImageName(id: string, image: string): Promise<string> {
    assertName(id, 'template', MAX_NAME - 9);
    return `${id}-${await this.namespace(image)}`;
  }

  private async templateImage(id: string, image: string): Promise<string> {
    if (!(await this.templateExists(id, image))) {
      throw new HttpError(404, `No template "${id}" on the image "${image}".`);
    }
    return this.options.compute.imagePath(await this.templateImageName(id, image));
  }

  /**
   * What the templates of `image` are made on: this package and the image, a family resolved to its
   * latest image. A template is only ever used on the image it was made on: after a new image, the
   * first sandbox makes the template again.
   */
  private async namespace(image: string): Promise<string> {
    const cached = this.bases.get(image);
    if (cached !== undefined && Date.now() < cached.until) return cached.namespace;
    const path = this.imagePathOf(image);
    const resolved = await this.options.compute.getImage(path);
    if (resolved === undefined) throw new HttpError(500, `The image ${path} does not exist.`);
    const namespace = createHash('sha256')
      .update(JSON.stringify([PACKAGE_VERSION, resolved.selfLink]))
      .digest('hex')
      .slice(0, 8);
    this.bases.set(image, { namespace, until: Date.now() + IMAGE_KEPT_MS });
    return namespace;
  }

  private instanceBody(
    name: string,
    { sourceImage, labels, diskLabels, metadata = [], standard = false }: MachineBody,
  ): Record<string, unknown> {
    const { machine, zone } = this.options;
    return {
      name,
      machineType: `zones/${zone}/machineTypes/${machine.machineType}`,
      labels,
      tags: { items: machine.tags },
      disks: [
        {
          boot: true,
          autoDelete: true,
          initializeParams: {
            diskName: name,
            sourceImage,
            diskSizeGb: String(machine.diskSizeGb),
            diskType: `zones/${zone}/diskTypes/${machine.diskType}`,
            labels: diskLabels,
          },
        },
      ],
      // No access config: no external address. The machine only reaches the egress proxy.
      networkInterfaces: [
        {
          ...(machine.network === undefined ? {} : { network: machine.network }),
          ...(machine.subnetwork === undefined ? {} : { subnetwork: machine.subnetwork }),
        },
      ],
      metadata: {
        items: [
          { key: AGENT_TOKEN_METADATA_KEY, value: agentToken(this.options.agentSecret, name) },
          { key: 'block-project-ssh-keys', value: 'true' },
          { key: 'serial-port-enable', value: 'false' },
          ...metadata,
        ],
      },
      // No service account: nothing in the machine holds a Google credential.
      serviceAccounts: [],
      shieldedInstanceConfig: {
        enableSecureBoot: true,
        enableVtpm: true,
        enableIntegrityMonitoring: true,
      },
      scheduling: this.scheduling(standard),
    };
  }

  /** How a machine runs: Spot when the service's are, unless `standard`, its run limit either way. */
  private scheduling(standard: boolean): Record<string, unknown> {
    return this.options.machine.spot && !standard
      ? {
          provisioningModel: 'SPOT',
          instanceTerminationAction: 'STOP',
          automaticRestart: false,
          onHostMaintenance: 'TERMINATE',
          ...this.runLimit(),
        }
      : { ...STANDARD_SCHEDULING, ...this.runLimit() };
  }
}
