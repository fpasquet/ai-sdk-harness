import type { HarnessV1SandboxTemplate } from '@ai-sdk/harness';

import { randomBytes } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';

import type { GceAuth, GceNetworkSandboxSession } from '../src/index.js';

import { templateId } from '../src/client/lifecycle/sandbox-template.js';
import { identityToken } from '../src/client/transport/identity-token.js';
import { SandboxServiceClient } from '../src/client/transport/sandbox-service-client.js';
import {
  createGceNetworkSandboxSession,
  deleteGceSandboxTemplate,
  listGceSandboxes,
  resumeGceNetworkSandboxSession,
} from '../src/index.js';

/**
 * Against a sandbox service deployed on Google Cloud: set GCE_SANDBOX_URL to its URL, and have
 * gcloud signed in with an account granted roles/run.invoker on it (or set GCE_SANDBOX_AUTH to
 * `none` for a service run locally). Every machine and template it makes is removed at the end.
 */
const url = process.env['GCE_SANDBOX_URL'];
const auth = (process.env['GCE_SANDBOX_AUTH'] ?? 'gcloud') as GceAuth;
const run = randomBytes(3).toString('hex');
const sessions: GceNetworkSandboxSession[] = [];
/** The labels of the first sandbox, which a listing filters on. */
const labels = { 'e2e-run': run };
/** The setup of a template of its own, deleted by the test that makes it. */
const setup = [`echo ${run} > "$HOME/setup.txt"`];
const template: HarnessV1SandboxTemplate = {
  identity: `e2e-${run}`,
  prepare: async ({ session }) => {
    const { exitCode, stderr } = await session.run({ command: 'echo baked > "$HOME/baked.txt"' });
    expect(exitCode, stderr).toBe(0);
  },
};

describe.skipIf(url === undefined)('a sandbox on Compute Engine', () => {
  const options = {
    url: url ?? '',
    auth,
    allowedHosts: ['registry.npmjs.org'],
    ports: [4000],
    serviceToken: process.env['GCE_SANDBOX_SERVICE_TOKEN'],
  };
  let session: GceNetworkSandboxSession;
  const client = new SandboxServiceClient(options.url, {
    token: identityToken(auth, options.url),
    serviceToken: options.serviceToken,
  });

  afterAll(async () => {
    await Promise.all(sessions.map((created) => created.destroy().catch(() => undefined)));
    await client.deleteTemplate(templateId({ template, setup: [] })).catch(() => undefined);
    await client.deleteTemplate(templateId({ template, setup })).catch(() => undefined);
  });

  it('boots a machine of its own, and runs commands as its user', async () => {
    session = await createGceNetworkSandboxSession({ ...options, sandboxId: `e2e-${run}`, labels });
    sessions.push(session);

    const { stdout, stderr, exitCode } = await session.run({
      command: 'id -un; pwd; sudo -n true && echo sudo',
    });

    // What the command printed on its error stream, when it fails.
    expect(exitCode, stderr).toBe(0);
    expect(stdout).toBe(`agent\n${session.defaultWorkingDirectory}\nsudo\n`);
  });

  it('stats, lists and deletes files, links never followed by a listing or a deletion', async () => {
    await session.writeTextFile({ path: 'e2e-list/five.txt', content: 'hello' });
    const { exitCode } = await session.run({
      command:
        'mkdir -p e2e-list/sub && touch "e2e-list/sub/.a hidden" && ln -s five.txt e2e-list/link',
    });
    expect(exitCode).toBe(0);

    expect(await session.stat({ path: 'e2e-list/five.txt' })).toEqual({ type: 'file', size: 5 });
    expect(await session.stat({ path: 'e2e-list/link' })).toEqual({ type: 'file', size: 5 });
    expect(await session.stat({ path: 'e2e-list/sub' })).toMatchObject({ type: 'directory' });
    expect(await session.stat({ path: 'e2e-list/missing' })).toBeNull();
    expect(
      (await session.listDirectory({ path: 'e2e-list' }))?.toSorted((a, b) =>
        a.name.localeCompare(b.name),
      ),
    ).toEqual([
      { name: 'five.txt', type: 'file' },
      { name: 'link', type: 'symlink' },
      { name: 'sub', type: 'directory' },
    ]);
    expect(await session.listDirectory({ path: 'e2e-list/sub' })).toEqual([
      { name: '.a hidden', type: 'file' },
    ]);
    expect(await session.listDirectory({ path: 'e2e-list/missing' })).toBeNull();
    await expect(session.listDirectory({ path: 'e2e-list/five.txt' })).rejects.toMatchObject({
      code: 'ENOTDIR',
    });

    expect(await session.deleteFile({ path: 'e2e-list/link' })).toBe(true);
    expect(await session.deleteFile({ path: 'e2e-list/link' })).toBe(false);
    expect(await session.readTextFile({ path: 'e2e-list/five.txt' })).toBe('hello');
    await expect(session.deleteFile({ path: 'e2e-list/sub' })).rejects.toMatchObject({
      code: 'EISDIR',
    });
  });

  it('writes to the stdin of a process, its close the end of the input', async () => {
    const spawned = await session.spawn({ command: 'cat; echo " (end)"', stdin: true });
    const writer = spawned.stdin.getWriter();
    for (const word of ['one ', 'two ', 'three'])
      await writer.write(new TextEncoder().encode(word));
    await writer.close();

    expect(await new Response(spawned.stdout).text()).toBe('one two three (end)\n');
    expect(await spawned.wait()).toEqual({ exitCode: 0 });
  });

  it('reaches the allowed hosts through the proxy, and nothing else', async () => {
    const { stdout } = await session.run({
      command:
        'curl -sS -o /dev/null -w "%{http_code}\\n" https://registry.npmjs.org/ai; ' +
        'curl -sS -o /dev/null -w "%{http_code}\\n" https://example.com/ || true; ' +
        'curl -sS --noproxy "*" --max-time 5 https://registry.npmjs.org/ai >/dev/null 2>&1 || echo direct-refused; ' +
        'curl -sS --noproxy "*" --max-time 5 -H "Metadata-Flavor: Google" http://169.254.169.254/computeMetadata/v1/instance/service-accounts/ || echo no-account',
    });

    expect(stdout).toMatch(/^200\n(403|000)\n/);
    expect(stdout).toContain('direct-refused');
    expect(stdout).not.toContain('default/');
  });

  it('fetches with git over HTTPS through a route of the proxy, which reads its requests', async () => {
    await session.setNetworkPolicy({
      mode: 'custom',
      allowedHosts: ['registry.npmjs.org', 'github.com'],
    });

    const { stdout, stderr, exitCode } = await session.run({
      command:
        'GIT_TRACE_CURL=1 git ls-remote https://github.com/fpasquet/ai-sdk-harness HEAD 2>trace.txt; ' +
        'grep -c "/https/github.com/fpasquet/ai-sdk-harness" trace.txt',
    });

    expect(exitCode, stderr).toBe(0);
    expect(stdout).toMatch(/^[0-9a-f]{40}\tHEAD\n[1-9]\d*\n$/);
  });

  it('runs Docker, its images pulled through the proxy', async () => {
    await session.setNetworkPolicy({
      mode: 'custom',
      // Docker Hub serves layers from either CDN.
      allowedHosts: [
        'registry-1.docker.io',
        'auth.docker.io',
        'production.cloudflare.docker.com',
        'production.cloudfront.docker.com',
      ],
    });

    const { stdout, stderr, exitCode } = await session.run({
      command: 'docker run --rm hello-world',
    });

    expect(exitCode, stderr).toBe(0);
    expect(stdout).toContain('Hello from Docker!');
  });

  it('lists the sandboxes of the service, and those holding a label only', async () => {
    const { sandboxes } = await listGceSandboxes({ ...options, labels });
    const all = await listGceSandboxes(options);

    expect(sandboxes.map(({ name }) => name)).toEqual([session.id]);
    expect(sandboxes[0]?.status).toBe('RUNNING');
    expect(sandboxes[0]?.labels).toMatchObject(labels);
    expect(sandboxes[0]?.lastStartTimestamp).toBeDefined();
    expect(all.sandboxes.map(({ name }) => name)).toContain(session.id);
  });

  it('is stopped with its disk, listed stopped, and resumed on it', async () => {
    await session.writeTextFile({ path: 'kept.txt', content: 'kept' });
    await session.stop();

    // Compute Engine may still be stopping it when stop() returns: listed as it is, never running.
    const { sandboxes } = await listGceSandboxes({ ...options, labels });
    expect(sandboxes.map(({ name }) => name)).toEqual([session.id]);
    expect(['STOPPING', 'TERMINATED']).toContain(sandboxes[0]?.status);

    const resumed = await resumeGceNetworkSandboxSession({ ...options, sandboxId: session.id });

    const kept = await resumed.readTextFile({ path: 'kept.txt' });

    expect(kept).toBe('kept');
  });

  it('boots every later sandbox from a template, made once', async () => {
    const first = await createGceNetworkSandboxSession({
      ...options,
      sandboxId: `e2e-${run}-t`,
      template,
    });
    sessions.push(first);

    const { stdout } = await first.run({ command: 'cat "$HOME/baked.txt"' });

    expect(stdout).toBe('baked\n');
  });

  it('deletes the template of a setup, and the next sandbox from it builds it again', async () => {
    const id = templateId({ template, setup });
    sessions.push(
      await createGceNetworkSandboxSession({
        ...options,
        sandboxId: `e2e-${run}-d1`,
        template,
        setup,
      }),
    );
    const built = await client.templateExists(id);

    await deleteGceSandboxTemplate({ ...options, template, setup });
    const deleted = await client.templateExists(id);
    const again = await createGceNetworkSandboxSession({
      ...options,
      sandboxId: `e2e-${run}-d2`,
      template,
      setup,
    });
    sessions.push(again);
    const rebuilt = await client.templateExists(id);
    const { stdout } = await again.run({ command: 'cat "$HOME/baked.txt" "$HOME/setup.txt"' });

    expect([built, deleted, rebuilt]).toEqual([true, false, true]);
    expect(stdout).toBe(`baked\n${run}\n`);
  });

  it('deletes a template that does not exist without error', async () => {
    await expect(
      deleteGceSandboxTemplate({ ...options, template, setup: [`echo never-built-${run}`] }),
    ).resolves.toBeUndefined();
  });
});
