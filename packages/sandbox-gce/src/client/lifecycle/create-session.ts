import { randomBytes } from 'node:crypto';

import type { SandboxDescription } from '../../protocol/api.js';
import type {
  GceConnectionSettings,
  GceNetworkSandboxSessionCreateOptions,
  GceNetworkSandboxSessionResumeOptions,
  GcePrepareSettings,
  GceSandboxDeletionSettings,
  GceSandboxListSettings,
  GceSandboxLookupSettings,
  GceSandboxMetricsSettings,
  GceTemplateDeletionSettings,
  GceTemplateLookupSettings,
} from '../gce-settings.js';
import type {
  GceSandboxEgressUsage,
  GceSandboxInfo,
  GceSandboxList,
  GceSandboxMetrics,
} from '../gce-usage.js';

import { labelsProblem } from '../../protocol/labels.js';
import { GceSandboxNotFoundError } from '../errors/gce-sandbox-not-found-error.js';
import { GceNetworkSandboxSession, reportUsage } from '../session/gce-network-sandbox-session.js';
import { identityToken } from '../transport/identity-token.js';
import { SandboxServiceClient } from '../transport/sandbox-service-client.js';
import { abortReason } from '../utils/abort.js';
import { assertRequiredCommands, DEFAULT_REQUIRED_COMMANDS } from './required-commands.js';
import {
  forgetTemplate,
  type ReadyTemplate,
  runSetup,
  templateId,
  withTemplate,
} from './sandbox-template.js';

/**
 * What a Compute Engine instance name takes once the service's prefix is put before it, and a URL
 * path as it is: the instance name is at most 63 characters and never ends with a dash.
 */
const NAME = /^[a-z0-9](?:[a-z0-9-]{0,53}[a-z0-9])?$/;

function assertSandboxName(name: string): void {
  if (!NAME.test(name)) {
    throw new Error(
      `Invalid sandbox id "${name}": lowercase letters, digits and dashes, starting and ending with a letter or a digit, 55 at most.`,
    );
  }
}

/** Refuses labels the service would refuse, before anything is made. */
function assertLabels(labels: Readonly<Record<string, string>> | undefined): void {
  const problem = labels === undefined ? undefined : labelsProblem(labels);
  if (problem !== undefined) throw new Error(problem);
}

function clientOf({
  url,
  auth = 'gcloud',
  serviceToken,
}: GceConnectionSettings): SandboxServiceClient {
  return new SandboxServiceClient(url, { token: identityToken(auth, url), serviceToken });
}

function sessionOf(
  client: SandboxServiceClient,
  { name, workingDirectory, timings }: SandboxDescription,
  settings: GceConnectionSettings,
): GceNetworkSandboxSession {
  const { onUsageReport } = settings;
  return new GceNetworkSandboxSession(
    { client, name, workingDirectory, timings, onUsageReport, processes: new Set() },
    settings.ports ?? [],
  );
}

/** What a sandbox is created with, but its template. */
type CreateOptions = Omit<Parameters<SandboxServiceClient['create']>[1], 'template'>;

/** Creates the sandbox `name`, from `template` when given, its builder removed once it runs. */
async function createFrom(
  client: SandboxServiceClient,
  name: string,
  { template, ...options }: CreateOptions & { template: ReadyTemplate | undefined },
): Promise<SandboxDescription> {
  try {
    return await client.create(name, { ...options, template: template?.id });
  } finally {
    // Not before: with no sandbox running in between, the service would stop the egress proxy.
    await template?.releaseBuilder();
  }
}

/**
 * Creates a sandbox, a [Compute Engine](https://cloud.google.com/compute) virtual machine of its
 * own, through the sandbox service at `url`, and returns a network sandbox session on it, to hand
 * to `HarnessAgent.createSession({ sandboxSession })`.
 *
 * Creation never resumes: a sandbox already named `sandboxId`, running or stopped, is a conflict.
 * Persist the returned session's `id` and reattach with {@link resumeGceNetworkSandboxSession}.
 *
 * Pass `template: await agent.getSandboxTemplate()` to install the harness once: the first call
 * saves a prepared sandbox's disk as an image, and every later sandbox boots from it.
 *
 * The caller owns the sandbox: `stop()` stops the machine and keeps its disk, `destroy()` deletes
 * both.
 */
export async function createGceNetworkSandboxSession(
  options: GceNetworkSandboxSessionCreateOptions,
): Promise<GceNetworkSandboxSession> {
  const {
    abortSignal,
    template,
    setup = [],
    allowedHosts,
    baseUrls,
    nodeUseEnvProxy,
    image,
    labels,
  } = options;
  const requiredCommands = options.requiredCommands ?? DEFAULT_REQUIRED_COMMANDS;
  if (abortSignal?.aborted) throw abortReason(abortSignal);
  const name = options.sandboxId ?? `ai-sdk-${randomBytes(4).toString('hex')}`;
  assertSandboxName(name);
  assertLabels(labels);
  const client = clientOf(options);
  const network = { allowedHosts, baseUrls, nodeUseEnvProxy };
  const create = (ready?: ReadyTemplate): Promise<SandboxDescription> =>
    createFrom(client, name, { ...network, image, labels, template: ready, abortSignal });
  const description = await (template
    ? withTemplate(
        client,
        { template, setup, network, image, labels, requiredCommands, abortSignal },
        create,
      )
    : create());
  const session = sessionOf(client, description, options);
  try {
    // A template was checked and set up before it was saved.
    if (!template) {
      await runSetup(session, setup, abortSignal);
      await assertRequiredCommands(session, requiredCommands, abortSignal);
    }
    return session;
  } catch (error) {
    // Half-made, the sandbox would block a retry under the same id.
    await client.remove(name).catch(() => undefined);
    throw error;
  }
}

/**
 * Has the sandbox service at `url` boot what a sandbox needs, without waiting for it: its egress
 * proxy when the service starts and stops it, and, given the sandbox's `template` (with its `setup`
 * and `image`), a machine booted from it. Call it as soon as a sandbox is likely to be asked for,
 * the person who launches it still reading what will run, and the creation that follows finds them
 * up. A hint: do not await it, and ignore its errors, which change nothing for the sandboxes.
 *
 * It never builds the template: before the first sandbox made from it, only the proxy is booted.
 * Should no sandbox come, the proxy stops by itself, and the service deletes the machine as it
 * meets it, once it waited 15 minutes. A service of an earlier version boots the proxy only, or
 * nothing.
 */
export async function prepareGceSandboxService(options: GcePrepareSettings): Promise<void> {
  const { template, setup = [], image, abortSignal } = options;
  await clientOf(options).prepare({
    template: template === undefined ? undefined : templateId({ template, setup }),
    image,
    abortSignal,
  });
}

/**
 * Deletes the template that sandboxes created with `template`, `setup` and `image` boot from: the
 * image the service saved of a prepared sandbox, billed for its storage until it goes. Call it once
 * no sandbox is to be made from it any more, say when the setup it was made with changes.
 *
 * The sandboxes made from it keep their disk, and run, stop and resume as before. A sandbox created
 * from the same template afterwards, by this process or another one, builds it again. Deleting a
 * template that does not exist, or no longer does, is no error.
 */
export async function deleteGceSandboxTemplate(
  options: GceTemplateDeletionSettings,
): Promise<void> {
  const { template, setup = [], image, abortSignal } = options;
  if (abortSignal?.aborted) throw abortReason(abortSignal);
  const client = clientOf(options);
  const source = { template, setup, image };
  forgetTemplate(client, source);
  await client.deleteTemplate(templateId(source), image, abortSignal);
}

/**
 * Whether the template that sandboxes created with `template`, `setup` and `image` boot from is
 * saved on the service, ready to boot from. It is not once the service lost it, or never had it: a
 * new base image, a new version of the service, or a new `identity` of `template` (another harness
 * version) each name another template. The next sandbox created from it then builds it first, which
 * takes minutes: an application can build it ahead, by creating a sandbox from it and deleting it.
 */
export async function gceSandboxTemplateExists(
  options: GceTemplateLookupSettings,
): Promise<boolean> {
  const { template, setup = [], image, abortSignal } = options;
  if (abortSignal?.aborted) throw abortReason(abortSignal);
  return clientOf(options).templateExists(templateId({ template, setup }), image, abortSignal);
}

/**
 * Deletes the sandbox `sandboxId`, its machine and its disk, without starting it: a stopped sandbox,
 * which `destroy()` of a session would first have to resume, a minute of a billed machine for
 * nothing. Deleting a sandbox that does not exist, or no longer does, is no error. The
 * `remove` of `sandboxPerSession()` of `ai-sdk-harness-sessions`, for the sessions closed while
 * suspended. `onUsageReport` is handed the sandbox's last measures.
 */
export async function deleteGceSandbox(options: GceSandboxDeletionSettings): Promise<void> {
  const { sandboxId, abortSignal, onUsageReport } = options;
  if (abortSignal?.aborted) throw abortReason(abortSignal);
  assertSandboxName(sandboxId);
  await reportUsage(onUsageReport, await clientOf(options).remove(sandboxId, abortSignal));
}

/**
 * What the connections of the running sandbox `sandboxId` carried through the egress proxy since
 * its creation or its last resume, counted outside its machine: fit for billing, where what the
 * agent samples in the machine is only fit for sizing. The proxy keeps it in memory, and forgets it
 * with the sandbox: a suspension or a deletion answers the last count. Fails with
 * `GceSandboxServiceError` (404) while the sandbox is stopped.
 */
export async function getGceSandboxUsage(
  options: GceSandboxLookupSettings,
): Promise<GceSandboxEgressUsage> {
  const { sandboxId, abortSignal } = options;
  if (abortSignal?.aborted) throw abortReason(abortSignal);
  assertSandboxName(sandboxId);
  return clientOf(options).usage(sandboxId, abortSignal);
}

/**
 * The sandbox `sandboxId`'s machine, running or stopped, as Compute Engine describes it, without
 * starting it: when it was made, last started and last stopped, whether it is billed as Spot or
 * standard (a service of Spot machines falls back to standard ones when the zone has none left),
 * its machine type, the size of its disk and its labels. Throws `GceSandboxNotFoundError` when
 * there is none: some 50 s after a deletion returns, Compute Engine done, the machine answered
 * `STOPPING` meanwhile.
 */
export async function describeGceSandbox(
  options: GceSandboxLookupSettings,
): Promise<GceSandboxInfo> {
  const { sandboxId, abortSignal } = options;
  if (abortSignal?.aborted) throw abortReason(abortSignal);
  assertSandboxName(sandboxId);
  const info = await clientOf(options).describe(sandboxId, abortSignal);
  if (info === undefined) throw new GceSandboxNotFoundError(sandboxId);
  return info;
}

/**
 * The sandboxes of the service, running or stopped, without starting any, each as
 * {@link describeGceSandbox} describes it, by name, and the machines of its warm pool no sandbox
 * took, oldest first: what an application reads to find the sandboxes it no longer has a use for,
 * those whose machine has run for too long, or what the pool costs. With `labels`, only the
 * sandboxes holding each of them, and no machine of the pool. Read from Compute Engine at each
 * call: a sandbox being deleted is answered `STOPPING` for some 50 s, and a template's builder is
 * a sandbox while it builds. A service of an earlier version fails it with `GceSandboxServiceError`
 * (405).
 */
export async function listGceSandboxes(options: GceSandboxListSettings): Promise<GceSandboxList> {
  const { labels, abortSignal } = options;
  if (abortSignal?.aborted) throw abortReason(abortSignal);
  assertLabels(labels);
  return clientOf(options).list({ labels, abortSignal });
}

/**
 * What the agent of the running sandbox `sandboxId`'s machine sampled of it every 30 s, after
 * `since` when given: CPU, memory, their pressure, the processes the kernel killed for want of
 * memory. Read in the machine, where the sandbox's user has `sudo`: fit for sizing, never for
 * billing. The agent keeps the last day of samples on the disk, across stops; a stop or a deletion
 * answers those since the machine last started, to `onUsageReport`. Fails with
 * `GceSandboxServiceError` while the sandbox is stopped (404), or when its image predates the
 * metrics (501).
 */
export async function getGceSandboxMetrics(
  options: GceSandboxMetricsSettings,
): Promise<GceSandboxMetrics> {
  const { sandboxId, since, abortSignal } = options;
  if (abortSignal?.aborted) throw abortReason(abortSignal);
  assertSandboxName(sandboxId);
  return clientOf(options).metrics(sandboxId, { since, abortSignal });
}

/**
 * Reattaches to a sandbox made by {@link createGceNetworkSandboxSession}, from this process or
 * another one: a running sandbox as it is, a stopped one started again on its disk. Never creates
 * one: throws `GceSandboxNotFoundError` when no sandbox is named `sandboxId`.
 *
 * The service does not keep what a sandbox may reach across a suspension: pass the same `ports`,
 * `allowedHosts`, `baseUrls` and `nodeUseEnvProxy` the sandbox was created with.
 */
export async function resumeGceNetworkSandboxSession(
  options: GceNetworkSandboxSessionResumeOptions,
): Promise<GceNetworkSandboxSession> {
  const { abortSignal, sandboxId, allowedHosts, baseUrls, nodeUseEnvProxy } = options;
  if (abortSignal?.aborted) throw abortReason(abortSignal);
  assertSandboxName(sandboxId);
  const client = clientOf(options);
  const description = await client.resume(sandboxId, {
    allowedHosts,
    baseUrls,
    nodeUseEnvProxy,
    abortSignal,
  });
  if (description === undefined) throw new GceSandboxNotFoundError(sandboxId);
  return sessionOf(client, description, options);
}
