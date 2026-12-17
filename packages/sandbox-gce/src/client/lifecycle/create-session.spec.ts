import type { HarnessV1RequestTransformation, HarnessV1SandboxTemplate } from '@ai-sdk/harness';
import type { IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';

import { HarnessCapabilityUnsupportedError } from '@ai-sdk/harness';
import { existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { connect, createServer as createNetServer } from 'node:net';
import { userInfo } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { FakeService } from '../../../test/fake-service.js';
import type { GceNetworkSandboxSession, GceSandboxReport } from '../../index.js';

import { startFakeService } from '../../../test/fake-service.js';
import {
  createGceNetworkSandboxSession,
  deleteGceSandbox,
  deleteGceSandboxTemplate,
  describeGceSandbox,
  GceSandboxCapacityError,
  GceSandboxImageError,
  GceSandboxNotFoundError,
  GceSandboxServiceError,
  gceSandboxTemplateExists,
  getGceSandboxMetrics,
  getGceSandboxUsage,
  listGceSandboxes,
  prepareGceSandboxService,
  resumeGceNetworkSandboxSession,
} from '../../index.js';
import { FrameType, readFrames } from '../../protocol/frames.js';
import { templateId } from './sandbox-template.js';

/** What a harness asks for to keep an Anthropic token out of the sandbox. */
const anthropicTransformation = (placeholder: string): HarnessV1RequestTransformation => ({
  match: {
    host: '127.0.0.1',
    headers: [{ key: { exact: 'authorization' }, value: { exact: `Bearer ${placeholder}` } }],
  },
  transform: { headers: { authorization: 'Bearer real-token' } },
});

/** A free port of the loopback, which the fake sandboxes share. */
async function freePort(): Promise<number> {
  const server = createNetServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

/** Resolves once a process has written its first output: it runs. */
async function started(process: { stdout: ReadableStream<Uint8Array> }): Promise<void> {
  const reader = process.stdout.getReader();
  await reader.read();
  reader.releaseLock();
}

/**
 * The processes the tests look for with `pgrep` sleep 41 to 45 s, as no other suite's do: `pgrep`
 * sees every process of the host, those of the suites run alongside included.
 */

/** A Node.js one-liner, run in the sandbox. */
const node = (code: string): string => `node -e '${code}'`;

describe('a Compute Engine sandbox', () => {
  let fake: FakeService;
  const options = (): { auth: 'none'; url: string } => ({ url: fake.url, auth: 'none' });

  beforeEach(async () => {
    fake = await startFakeService();
  });
  afterEach(() => fake.dispose());

  it('is created with a home and a working directory of its own', async () => {
    const session = await createGceNetworkSandboxSession({ ...options(), sandboxId: 'box' });

    const disk = fake.compute.diskOf('sbx-box');
    expect(session.id).toBe('box');
    expect(session.defaultWorkingDirectory).toBe(join(disk, 'workspace'));
    expect(fake.compute.calls).toContain('POST /projects/test-project/zones/test-zone/instances');
    const { stdout } = await session.run({ command: 'pwd; echo "$HOME"' });
    expect(stdout).toBe(`${session.defaultWorkingDirectory}\n${disk}/home\n`);
  });

  it('names the sandbox itself when no id is given, and refuses an invalid one', async () => {
    const session = await createGceNetworkSandboxSession(options());

    expect(session.id).toMatch(/^ai-sdk-[0-9a-f]{8}$/);
    await expect(
      createGceNetworkSandboxSession({ ...options(), sandboxId: 'Not_Valid' }),
    ).rejects.toThrow('Invalid sandbox id');
  });

  it("labels its machine and its disk with the caller's labels, and refuses invalid ones", async () => {
    await createGceNetworkSandboxSession({
      ...options(),
      sandboxId: 'box',
      labels: { team: 'studio', session: 's-1' },
    });

    expect(fake.compute.instance('sbx-box')?.labels).toEqual({
      team: 'studio',
      session: 's-1',
      'ai-sdk-sandbox': 'sandbox',
      'ai-sdk-sandbox-image': 'default',
    });
    expect(fake.compute.disks.get('sbx-box')?.labels).toEqual({
      team: 'studio',
      session: 's-1',
      'ai-sdk-sandbox': 'sandbox',
      'ai-sdk-sandbox-name': 'box',
    });
    await expect(
      createGceNetworkSandboxSession({ ...options(), labels: { 'ai-sdk-sandbox': 'x' } }),
    ).rejects.toThrow('which the package keeps for its own');
    const refused = await fetch(`${fake.url}/v1/sandboxes`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'other', labels: { Team: 'a' } }),
    });
    expect(refused.status).toBe(400);
    expect(fake.compute.instance('sbx-other')).toBeUndefined();
  });

  it('refuses to create a sandbox whose name is taken', async () => {
    await createGceNetworkSandboxSession({ ...options(), sandboxId: 'box' });

    const error = await createGceNetworkSandboxSession({
      ...options(),
      sandboxId: 'box',
    }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(GceSandboxServiceError);
    expect(error).toMatchObject({ status: 409 });
  });

  it('runs the setup commands once, and deletes the sandbox when one fails', async () => {
    const session = await createGceNetworkSandboxSession({
      ...options(),
      sandboxId: 'box',
      setup: ['echo one > setup.txt', 'echo two >> setup.txt'],
    });
    expect(await session.readTextFile({ path: 'setup.txt' })).toBe('one\ntwo\n');

    await expect(
      createGceNetworkSandboxSession({ ...options(), sandboxId: 'broken', setup: ['exit 3'] }),
    ).rejects.toThrow('Setup command `exit 3` exited with 3');
    expect(fake.compute.instance('sbx-broken')).toBeUndefined();
  });

  it('hands back the real exit code, output and variables of a command', async () => {
    const session = await createGceNetworkSandboxSession({ ...options(), sandboxId: 'box' });

    const result = await session.run({
      command: 'echo "out $GREETING"; echo err >&2; exit 42',
      env: { GREETING: 'hello' },
    });

    expect(result).toEqual({ exitCode: 42, stdout: 'out hello\n', stderr: 'err\n' });
    await expect(session.run({ command: 'true', env: { 'NOT-VALID': 'x' } })).rejects.toThrow(
      'Not an environment variable name',
    );
  });

  it('hands a writable stdin when asked, its end the end of the input', async () => {
    const session = await createGceNetworkSandboxSession({ ...options(), sandboxId: 'box' });

    const spawned = await session.spawn({ command: 'cat; echo " (end)"', stdin: true });
    const writer = spawned.stdin.getWriter();
    const lines = Array.from({ length: 200 }, (_, index) => `${index}\n`);
    for (const line of lines) await writer.write(new TextEncoder().encode(line));
    await writer.close();

    const [stdout, { exitCode }] = await Promise.all([
      new Response(spawned.stdout).text(),
      spawned.wait(),
    ]);
    expect(stdout).toBe(`${lines.join('')} (end)\n`);
    expect(exitCode).toBe(0);
  });

  it('closes stdin, with no stream to write to, unless asked', async () => {
    const session = await createGceNetworkSandboxSession({ ...options(), sandboxId: 'box' });

    const spawned = await session.spawn({ command: 'cat; echo done' });

    expect('stdin' in spawned).toBe(false);
    expect(await new Response(spawned.stdout).text()).toBe('done\n');
  });

  it('writes the input of a process by offset, nothing twice and with no gap', async () => {
    await createGceNetworkSandboxSession({ ...options(), sandboxId: 'box' });
    const call = (method: string, path: string, body?: string): Promise<Response> =>
      fetch(`${fake.url}${path}`, { method, body });
    const errorOf = async (response: Response): Promise<[number, string]> => [
      response.status,
      ((await response.json()) as { error: string }).error,
    ];
    const response = await call(
      'POST',
      '/v1/sandboxes/box/exec',
      `${JSON.stringify({ command: 'cat', stdin: true })}\n`,
    );
    const id = response.headers.get('x-process-id') ?? '';
    const stdin = `/v1/sandboxes/box/processes/${id}/stdin`;

    expect((await call('POST', `${stdin}?offset=0`, 'ab')).status).toBe(204);
    // Sent again, then again with more: only what is new is written.
    expect((await call('POST', `${stdin}?offset=0`, 'ab')).status).toBe(204);
    expect((await call('POST', `${stdin}?offset=1`, 'bc')).status).toBe(204);
    expect(await errorOf(await call('POST', `${stdin}?offset=5`, 'x'))).toEqual([
      409,
      'The input of the process is at byte 3, not 5: a write is missing.',
    ]);
    expect((await call('POST', stdin, 'x')).status).toBe(400);
    expect((await call('DELETE', stdin)).status).toBe(204);
    expect((await call('DELETE', stdin)).status).toBe(204);
    expect((await call('POST', `${stdin}?offset=3`, 'd')).status).toBe(409);
    const output = [];
    for await (const { type, payload } of readFrames(response.body ?? new Blob().stream())) {
      if (type === FrameType.Data) output.push(payload.toString());
    }
    expect(output.join('')).toBe('abc');

    const plain = await call('POST', '/v1/sandboxes/box/exec', '{"command":"sleep 1"}\n');
    const plainId = plain.headers.get('x-process-id') ?? '';
    expect(
      await errorOf(
        await call('POST', `/v1/sandboxes/box/processes/${plainId}/stdin?offset=0`, 'x'),
      ),
    ).toEqual([409, `The process ${plainId} was started without a writable standard input.`]);
    expect((await call('DELETE', '/v1/sandboxes/box/processes/unknown/stdin')).status).toBe(404);
    await plain.body?.cancel();
  });

  it('runs a command in a working directory relative to its own', async () => {
    const session = await createGceNetworkSandboxSession({ ...options(), sandboxId: 'box' });
    await session.run({ command: 'mkdir -p sub' });

    const { stdout } = await session.run({ command: 'pwd', workingDirectory: 'sub' });

    expect(stdout).toBe(`${session.defaultWorkingDirectory}/sub\n`);
  });

  it('keeps nothing of the service environment in a command', async () => {
    process.env['SERVICE_SECRET'] = 'leaked';
    const session = await createGceNetworkSandboxSession({ ...options(), sandboxId: 'box' });

    const { stdout } = await session.run({
      command: 'echo "[$SERVICE_SECRET]"; echo "$USER $LANG"',
    });

    expect(stdout).toBe(`[]\n${userInfo().username} C.UTF-8\n`);
    delete process.env['SERVICE_SECRET'];
  });

  it('reads and writes files, byte for byte', async () => {
    const session = await createGceNetworkSandboxSession({ ...options(), sandboxId: 'box' });
    const bytes = new Uint8Array([0, 1, 2, 255, 10, 13]);

    await session.writeBinaryFile({ path: 'deep/dir/data.bin', content: bytes });
    await session.writeTextFile({ path: 'lines.txt', content: 'a\nb\nc\n' });
    await session.writeFile({ path: 'stream.txt', content: new Blob(['streamed']).stream() });

    expect(await session.readBinaryFile({ path: 'deep/dir/data.bin' })).toEqual(bytes);
    expect(await session.readTextFile({ path: 'lines.txt', startLine: 2, endLine: 3 })).toBe(
      'b\nc',
    );
    expect(await new Response(await session.readFile({ path: 'stream.txt' })).text()).toBe(
      'streamed',
    );
    expect(await session.readFile({ path: 'missing.txt' })).toBeNull();
    expect(await session.readTextFile({ path: 'missing.txt' })).toBeNull();
    await expect(session.readBinaryFile({ path: 'deep' })).rejects.toMatchObject({
      code: 'EISDIR',
    });
  });

  // Root reads and writes whatever the permissions: the commands run as the test's user.
  it.skipIf(process.getuid?.() === 0)('reports a file it cannot read or write', async () => {
    const session = await createGceNetworkSandboxSession({ ...options(), sandboxId: 'box' });
    await session.writeTextFile({ path: 'locked/file.txt', content: 'x' });
    await session.run({ command: 'chmod 000 locked/file.txt && chmod 500 locked' });

    await expect(session.readTextFile({ path: 'locked/file.txt' })).rejects.toThrow(
      'Could not read',
    );
    await expect(session.writeTextFile({ path: 'locked/new.txt', content: 'x' })).rejects.toThrow(
      'Could not write',
    );
    await expect(session.deleteFile({ path: 'locked/file.txt' })).rejects.toThrow(
      'Could not delete',
    );
    await session.run({ command: 'chmod 000 locked' });
    await expect(session.listDirectory({ path: 'locked' })).rejects.toThrow('Could not list');
    await session.run({ command: 'chmod 700 locked' });
  });

  it('stats, lists and deletes files, links never followed by a listing or a deletion', async () => {
    const session = await createGceNetworkSandboxSession({ ...options(), sandboxId: 'box' });
    await session.writeTextFile({ path: 'list/five.txt', content: 'hello' });
    await session.run({
      command:
        'mkdir list/sub && touch "list/sub/.a hidden" && ln -s five.txt list/link && ln -s nowhere list/broken',
    });

    expect(await session.stat({ path: 'list/five.txt' })).toEqual({ type: 'file', size: 5 });
    expect(await session.stat({ path: 'list/link' })).toEqual({ type: 'file', size: 5 });
    expect(await session.stat({ path: 'list/sub' })).toMatchObject({ type: 'directory' });
    expect(await session.stat({ path: 'list/broken' })).toBeNull();
    expect(
      (await session.listDirectory({ path: 'list' }))?.toSorted((a, b) =>
        a.name.localeCompare(b.name),
      ),
    ).toEqual([
      { name: 'broken', type: 'symlink' },
      { name: 'five.txt', type: 'file' },
      { name: 'link', type: 'symlink' },
      { name: 'sub', type: 'directory' },
    ]);
    expect(await session.listDirectory({ path: 'list/sub' })).toEqual([
      { name: '.a hidden', type: 'file' },
    ]);
    expect(await session.listDirectory({ path: 'missing' })).toBeNull();
    await expect(session.listDirectory({ path: 'list/five.txt' })).rejects.toMatchObject({
      code: 'ENOTDIR',
    });

    expect(await session.deleteFile({ path: 'list/link' })).toBe(true);
    expect(await session.deleteFile({ path: 'list/link' })).toBe(false);
    expect(await session.stat({ path: 'list/five.txt' })).not.toBeNull();
    await expect(session.deleteFile({ path: 'list/sub' })).rejects.toMatchObject({
      code: 'EISDIR',
    });
  });

  it('streams the output of a spawned process, and kills it with what it started', async () => {
    const session = await createGceNetworkSandboxSession({ ...options(), sandboxId: 'box' });

    const spawned = await session.spawn({ command: 'echo started; sleep 41 & wait' });
    const reader = spawned.stdout.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toBe('started\n');
    await spawned.kill();

    const { exitCode } = await spawned.wait();
    expect(exitCode).not.toBe(0);
    const { stdout } = await session.run({ command: 'pgrep -f "slee[p] 41" || echo none' });
    expect(stdout).toBe('none\n');
  });

  it('aborts a process, and refuses to start one already aborted', async () => {
    const session = await createGceNetworkSandboxSession({ ...options(), sandboxId: 'box' });
    const controller = new AbortController();

    const spawned = await session.spawn({ command: 'sleep 41', abortSignal: controller.signal });
    controller.abort(new Error('stop'));

    await expect(spawned.wait()).rejects.toThrow('stop');
    await expect(session.run({ command: 'true', abortSignal: controller.signal })).rejects.toThrow(
      'stop',
    );
    await expect(
      session.readFile({ path: 'x', abortSignal: AbortSignal.abort() }),
    ).rejects.toThrow();
  });

  it('finds the exit code of a process whose stream broke off', async () => {
    const session = await createGceNetworkSandboxSession({ ...options(), sandboxId: 'box' });
    const spawned = await session.spawn({ command: 'sleep 1; exit 7' });
    // A reader that gives up does not stop the process.
    await spawned.stdout.cancel();
    await spawned.stderr.cancel();

    expect(await spawned.wait()).toEqual({ exitCode: 7 });
  });

  it('fails a process whose machine’s agent stopped mid-command, rather than wait on', async () => {
    const session = await createGceNetworkSandboxSession({ ...options(), sandboxId: 'box' });
    const spawned = await session.spawn({ command: 'echo $$; exec sleep 30' });
    const reader = spawned.stdout.getReader();
    const pid = Number(new TextDecoder().decode((await reader.read()).value));
    reader.releaseLock();

    // Killed outright, as a stopping machine would: no exit frame, and no process to wait for.
    fake.compute.instance('sbx-box')?.agent?.kill('SIGKILL');
    try {
      expect(await spawned.wait()).toEqual({ exitCode: 137 });
    } finally {
      // Out of a machine, the command outlives its agent.
      process.kill(pid);
    }
  });

  it('describes itself to the agent, and gives tools a restricted view', async () => {
    const session = await createGceNetworkSandboxSession({ ...options(), sandboxId: 'box' });

    expect(session.description).toContain('Compute Engine sandbox "box"');
    const restricted = session.restricted();
    expect(restricted).not.toHaveProperty('stop');
    expect((await restricted.run({ command: 'echo ok' })).stdout).toBe('ok\n');
  });
});

describe('the lifecycle of a Compute Engine sandbox', () => {
  let fake: FakeService;
  const options = (): { auth: 'none'; url: string } => ({ url: fake.url, auth: 'none' });

  beforeEach(async () => {
    fake = await startFakeService();
  });
  afterEach(() => fake.dispose());

  it('is stopped with its disk, and resumed on it with its files', async () => {
    const session = await createGceNetworkSandboxSession({ ...options(), sandboxId: 'box' });
    await session.writeTextFile({ path: 'work.txt', content: 'kept' });

    await session.stop();
    await session.stop();

    expect(fake.compute.instance('sbx-box')?.status).toBe('TERMINATED');
    await expect(session.run({ command: 'true' })).rejects.toMatchObject({ status: 404 });
    const resumed = await resumeGceNetworkSandboxSession({ ...options(), sandboxId: 'box' });
    expect(fake.compute.instance('sbx-box')?.status).toBe('RUNNING');
    expect(await resumed.readTextFile({ path: 'work.txt' })).toBe('kept');
  });

  it('sets NODE_USE_ENV_PROXY only for a sandbox that asks for it, again when it resumes', async () => {
    const variable = { command: 'echo "[$NODE_USE_ENV_PROXY]"' };
    const plain = await createGceNetworkSandboxSession({ ...options(), sandboxId: 'plain' });
    const session = await createGceNetworkSandboxSession({
      ...options(),
      sandboxId: 'box',
      nodeUseEnvProxy: true,
    });

    expect((await plain.run(variable)).stdout).toBe('[]\n');
    expect((await session.run(variable)).stdout).toBe('[1]\n');
    await session.stop();
    const resumed = await resumeGceNetworkSandboxSession({
      ...options(),
      sandboxId: 'box',
      nodeUseEnvProxy: true,
    });
    expect((await resumed.run(variable)).stdout).toBe('[1]\n');
    const forgotten = await resumeGceNetworkSandboxSession({ ...options(), sandboxId: 'box' });
    expect((await forgotten.run(variable)).stdout).toBe('[]\n');
  });

  it('runs a command in a working directory that does not exist, and says so', async () => {
    const session = await createGceNetworkSandboxSession({ ...options(), sandboxId: 'box' });

    const result = await session.run({ command: 'true', workingDirectory: 'missing' });

    expect(result).toMatchObject({
      exitCode: 2,
      stderr: expect.stringContaining('missing') as unknown,
    });
  });

  it('says how long its creation and its resume took, step by step', async () => {
    const created = await createGceNetworkSandboxSession({ ...options(), sandboxId: 'box' });
    expect(created.timings).toEqual({
      fromPool: false,
      proxyMs: expect.any(Number) as unknown,
      insertMs: expect.any(Number) as unknown,
      bootMs: expect.any(Number) as unknown,
      agentMs: expect.any(Number) as unknown,
      totalMs: expect.any(Number) as unknown,
    });
    const { insertMs = 0, bootMs = 0, agentMs = 0, totalMs = 0 } = created.timings ?? {};
    expect(insertMs + bootMs + agentMs).toBeLessThanOrEqual(totalMs);

    await created.stop();
    const resumed = await resumeGceNetworkSandboxSession({ ...options(), sandboxId: 'box' });
    expect(resumed.timings).toMatchObject({ fromPool: false });
    expect(resumed.timings?.insertMs).toBeGreaterThan(0);
  });

  it('resumes a running sandbox as it is', async () => {
    await createGceNetworkSandboxSession({ ...options(), sandboxId: 'box', ports: [4000] });

    const resumed = await resumeGceNetworkSandboxSession({
      ...options(),
      sandboxId: 'box',
      ports: [4000],
    });

    expect(resumed.ports).toEqual([4000]);
    expect((await resumed.run({ command: 'echo ok' })).stdout).toBe('ok\n');
  });

  it('is deleted stopped without being started, and a sandbox already gone is no error', async () => {
    const session = await createGceNetworkSandboxSession({ ...options(), sandboxId: 'box' });
    await session.stop();
    const calls = fake.compute.calls.length;

    await deleteGceSandbox({ ...options(), sandboxId: 'box' });

    const made = fake.compute.calls.slice(calls);
    expect(made.some((call) => call.includes('/start'))).toBe(false);
    expect(made.some((call) => call.startsWith('DELETE') && call.includes('sbx-box'))).toBe(true);
    await expect(
      resumeGceNetworkSandboxSession({ ...options(), sandboxId: 'box' }),
    ).rejects.toBeInstanceOf(GceSandboxNotFoundError);
    const reports: unknown[] = [];
    await deleteGceSandbox({
      ...options(),
      sandboxId: 'box',
      onUsageReport: (report) => void reports.push(report),
    });
    expect(reports).toEqual([{ name: 'box', event: 'delete', at: expect.any(String) as unknown }]);
    await expect(deleteGceSandbox({ ...options(), sandboxId: 'Bad_Name' })).rejects.toThrow(
      'Invalid sandbox id',
    );
  });

  it('is described as its machine is, when it started and stopped, running or not', async () => {
    const sandbox = await createGceNetworkSandboxSession({
      ...options(),
      sandboxId: 'box',
      labels: { team: 'studio' },
    });

    const running = await sandbox.describe();
    expect(running).toMatchObject({
      name: 'box',
      instance: 'sbx-box',
      zone: 'test-zone',
      status: 'RUNNING',
      provisioningModel: 'STANDARD',
      spotFallback: false,
      machineType: 'e2-standard-4',
      diskSizeGb: 20,
      image: 'default',
      fromPool: false,
      labels: { team: 'studio' },
    });
    expect(Date.parse(running.creationTimestamp ?? '')).not.toBeNaN();
    expect(running.lastStartTimestamp).toBeDefined();
    expect(running.lastStopTimestamp).toBeUndefined();

    await sandbox.stop();
    const stopped = await describeGceSandbox({ ...options(), sandboxId: 'box' });
    expect(stopped.status).toBe('TERMINATED');
    expect(Date.parse(stopped.lastStopTimestamp ?? '')).toBeGreaterThanOrEqual(
      Date.parse(running.lastStartTimestamp ?? ''),
    );

    await sandbox.destroy();
    await expect(sandbox.describe()).rejects.toBeInstanceOf(GceSandboxNotFoundError);
    await expect(describeGceSandbox({ ...options(), sandboxId: 'box' })).rejects.toBeInstanceOf(
      GceSandboxNotFoundError,
    );
  });

  it('is listed among the sandboxes of the service, by its labels too, running or stopped', async () => {
    const kept = await createGceNetworkSandboxSession({
      ...options(),
      sandboxId: 'kept',
      labels: { env: 'prod', owner: 'u-1' },
    });
    await createGceNetworkSandboxSession({
      ...options(),
      sandboxId: 'other',
      labels: { env: 'dev' },
    });
    await kept.stop();

    const { sandboxes, pool } = await listGceSandboxes(options());
    expect(sandboxes.map(({ name, status }) => [name, status])).toEqual([
      ['kept', 'TERMINATED'],
      ['other', 'RUNNING'],
    ]);
    expect(sandboxes[0]).toEqual(await describeGceSandbox({ ...options(), sandboxId: 'kept' }));
    expect(pool).toEqual([]);

    const prod = await listGceSandboxes({ ...options(), labels: { env: 'prod' } });
    expect(prod.sandboxes.map(({ name, labels }) => [name, labels])).toEqual([
      ['kept', { env: 'prod', owner: 'u-1' }],
    ]);
    expect(
      (await listGceSandboxes({ ...options(), labels: { env: 'prod', owner: 'u-2' } })).sandboxes,
    ).toEqual([]);

    await expect(listGceSandboxes({ ...options(), labels: { Env: 'prod' } })).rejects.toThrow(
      'Invalid label key "Env"',
    );
    const refused = await fetch(`${fake.url}/v1/sandboxes?labels.ai-sdk-sandbox=pool`);
    expect(refused.status).toBe(400);
  });

  it('is refused with a capacity error beyond the most sandboxes the service runs', async () => {
    await fake.dispose();
    fake = await startFakeService({ maxRunning: 1 });
    const first = await createGceNetworkSandboxSession({ ...options(), sandboxId: 'one' });

    const error = await createGceNetworkSandboxSession({ ...options(), sandboxId: 'two' }).catch(
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(GceSandboxCapacityError);
    expect(error).toMatchObject({ status: 429, running: 1, max: 1, retryAfterSeconds: 30 });
    expect(fake.compute.instance('sbx-two')).toBeUndefined();

    await first.stop();
    await expect(
      createGceNetworkSandboxSession({ ...options(), sandboxId: 'two' }),
    ).resolves.toMatchObject({ id: 'two' });
    await expect(
      resumeGceNetworkSandboxSession({ ...options(), sandboxId: 'one' }),
    ).rejects.toBeInstanceOf(GceSandboxCapacityError);
  });

  it('samples its machine, keeps the samples across a stop, and reports the last ones', async () => {
    const reports: GceSandboxReport[] = [];
    const settings = {
      ...options(),
      sandboxId: 'box',
      onUsageReport: (report: GceSandboxReport) => void reports.push(report),
    };
    const samplesOf = (report: number) => reports[report]?.metrics?.samples ?? [];
    const sandbox = await createGceNetworkSandboxSession(settings);
    // Every 30 s: none yet.
    await expect(sandbox.metrics()).resolves.toEqual({ intervalSeconds: 30, samples: [] });

    await sandbox.stop();
    expect(samplesOf(0)).toHaveLength(1);
    const [before = { at: '' }] = samplesOf(0);
    expect(Date.parse(before.at)).not.toBeNaN();
    await expect(sandbox.metrics()).rejects.toMatchObject({ status: 404 });

    const resumed = await resumeGceNetworkSandboxSession(settings);
    await expect(resumed.metrics()).resolves.toMatchObject({ samples: [before] });
    await expect(resumed.metrics({ since: before.at })).resolves.toMatchObject({ samples: [] });
    await expect(
      getGceSandboxMetrics({ ...options(), sandboxId: 'box', since: new Date(0) }),
    ).resolves.toMatchObject({ samples: [before] });
    const invalid = await fetch(`${fake.url}/v1/sandboxes/box/metrics?since=yesterday`);
    expect(invalid.status).toBe(400);

    // Those since the machine last started: the one before its stop left out.
    await resumed.destroy();
    expect(samplesOf(1)).toHaveLength(1);
    expect(samplesOf(1)[0]).not.toEqual(before);
  });

  it('cannot resume a sandbox that does not exist', async () => {
    await expect(
      resumeGceNetworkSandboxSession({ ...options(), sandboxId: 'ghost' }),
    ).rejects.toBeInstanceOf(GceSandboxNotFoundError);
    await expect(
      resumeGceNetworkSandboxSession({ ...options(), sandboxId: 'Bad Name' }),
    ).rejects.toThrow('Invalid sandbox id');
    await expect(
      resumeGceNetworkSandboxSession({
        ...options(),
        sandboxId: 'ghost',
        abortSignal: AbortSignal.abort(),
      }),
    ).rejects.toThrow();
  });

  it('is destroyed with its disk, running or stopped', async () => {
    const running = await createGceNetworkSandboxSession({ ...options(), sandboxId: 'one' });
    const suspended = await createGceNetworkSandboxSession({ ...options(), sandboxId: 'two' });
    await suspended.stop();

    await running.destroy();
    await suspended.destroy();

    expect(existsSync(fake.compute.diskOf('sbx-two'))).toBe(false);
    await expect(
      resumeGceNetworkSandboxSession({ ...options(), sandboxId: 'one' }),
    ).rejects.toBeInstanceOf(GceSandboxNotFoundError);
  });

  it('stops the processes of every session, those of a previous run included', async () => {
    const first = await createGceNetworkSandboxSession({ ...options(), sandboxId: 'box' });
    await started(await first.spawn({ command: 'echo started; sleep 42' }));
    const second = await resumeGceNetworkSandboxSession({ ...options(), sandboxId: 'box' });

    await second.killAllProcesses();

    const { stdout } = await second.run({ command: 'pgrep -f "slee[p] 42" || echo none' });
    expect(stdout).toBe('none\n');
  });

  it('releases what a view made by fork started, and nothing of the other views', async () => {
    const session = await createGceNetworkSandboxSession({ ...options(), sandboxId: 'box' });
    const view = session.fork({ ports: [4001] });
    await started(await session.spawn({ command: 'echo started; sleep 44' }));
    await started(await view.spawn({ command: 'echo started; sleep 45' }));

    await view.release();

    const { stdout } = await session.run({
      // A killed process may take a moment to go.
      command:
        'for i in 1 2 3 4 5; do pgrep -f "slee[p] 45" >/dev/null || break; sleep 0.2; done; ' +
        'pgrep -f "slee[p] 44" >/dev/null && echo kept; pgrep -f "slee[p] 45" || echo gone',
    });
    expect(stdout).toBe('kept\ngone\n');
    await session.release();
  });

  it('releases what a session holds, and keeps the sandbox running', async () => {
    const session = await createGceNetworkSandboxSession({ ...options(), sandboxId: 'box' });
    await started(await session.spawn({ command: 'echo started; sleep 43' }));

    await session.release();

    const { stdout } = await session.run({ command: 'pgrep -f "slee[p] 43" || echo none' });
    expect(stdout).toBe('none\n');
  });
});

describe('the image of a Compute Engine sandbox', () => {
  let fake: FakeService;
  const options = (): { auth: 'none'; url: string } => ({ url: fake.url, auth: 'none' });

  beforeEach(async () => {
    fake = await startFakeService();
  });
  afterEach(() => fake.dispose());

  /** The image a sandbox's machine booted from, as the fake writes it on its disk. */
  const bootedFrom = async (session: { run: GceNetworkSandboxSession['run'] }): Promise<string> =>
    (await session.run({ command: 'cat "$HOME/../image.txt"' })).stdout;

  it('is the service default, or one it offers by name', async () => {
    const plain = await createGceNetworkSandboxSession({ ...options(), sandboxId: 'plain' });
    const python = await createGceNetworkSandboxSession({
      ...options(),
      sandboxId: 'python',
      image: 'python',
    });

    expect(await bootedFrom(plain)).toBe('sandbox');
    expect(await bootedFrom(python)).toBe('python');
    expect(fake.compute.instance('sbx-python')?.labels).toMatchObject({
      'ai-sdk-sandbox-image': 'python',
    });
  });

  it('is refused when the service does not offer it, and no machine is made', async () => {
    const error = await createGceNetworkSandboxSession({
      ...options(),
      sandboxId: 'box',
      image: 'cobol',
    }).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(GceSandboxServiceError);
    expect(String(error)).toContain(
      'No image "cobol" on this service. It offers: default, python.',
    );
    expect(fake.compute.instance('sbx-box')).toBeUndefined();
  });

  it('must have what a harness needs, or the sandbox is deleted', async () => {
    const error = await createGceNetworkSandboxSession({
      ...options(),
      sandboxId: 'box',
      requiredCommands: ['node', 'no-such-command'],
    }).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(GceSandboxImageError);
    expect(error).toMatchObject({ sandboxId: 'box', missing: ['no-such-command'] });
    expect(fake.compute.instance('sbx-box')).toBeUndefined();
  });

  it('gets a template of its own, made on it', async () => {
    const template: HarnessV1SandboxTemplate = {
      identity: 'harness@1',
      prepare: async ({ session }) => {
        await session.run({ command: 'printf baked > "$HOME/baked.txt"' });
      },
    };

    const python = await createGceNetworkSandboxSession({
      ...options(),
      sandboxId: 'python',
      image: 'python',
      template,
    });
    const plain = await createGceNetworkSandboxSession({
      ...options(),
      sandboxId: 'plain',
      template,
    });

    expect(fake.compute.images.size).toBe(2);
    expect(await bootedFrom(python)).toBe('python');
    expect(await bootedFrom(plain)).toBe('sandbox');
    expect((await python.run({ command: 'cat "$HOME/baked.txt"' })).stdout).toBe('baked');
  });
});

describe('a template', () => {
  let fake: FakeService;
  const options = (): { auth: 'none'; url: string } => ({ url: fake.url, auth: 'none' });

  beforeEach(async () => {
    fake = await startFakeService();
  });
  afterEach(() => fake.dispose());

  it('is built again, once, when the service lost it while this process remembered it', async () => {
    const prepare = vi.fn<HarnessV1SandboxTemplate['prepare']>(async ({ session }) => {
      await session.run({ command: 'printf baked > "$HOME/baked.txt"' });
    });
    const template: HarnessV1SandboxTemplate = { identity: 'lost@1', prepare };
    await createGceNetworkSandboxSession({ ...options(), sandboxId: 'one', template });
    const id = templateId({ template, setup: [] });
    const removed = await fetch(`${fake.url}/v1/templates/${id}`, { method: 'DELETE' });
    expect(removed.ok).toBe(true);

    const [two, three] = await Promise.all([
      createGceNetworkSandboxSession({ ...options(), sandboxId: 'two', template }),
      createGceNetworkSandboxSession({ ...options(), sandboxId: 'three', template }),
    ]);

    expect(prepare).toHaveBeenCalledTimes(2);
    expect((await two.run({ command: 'cat "$HOME/baked.txt"' })).stdout).toBe('baked');
    expect((await three.run({ command: 'cat "$HOME/baked.txt"' })).stdout).toBe('baked');
  });

  it('is prepared once, after the setup, and every later sandbox starts from it', async () => {
    const prepare = vi.fn<HarnessV1SandboxTemplate['prepare']>(async ({ session }) => {
      await session.run({ command: 'printf baked > "$HOME/baked.txt"' });
    });
    const template: HarnessV1SandboxTemplate = { identity: 'harness@1', prepare };
    const setup = ['echo set-up > "$HOME/setup.txt"'];

    const [first, second] = await Promise.all([
      createGceNetworkSandboxSession({ ...options(), sandboxId: 'one', template, setup }),
      createGceNetworkSandboxSession({ ...options(), sandboxId: 'two', template, setup }),
    ]);

    expect(prepare).toHaveBeenCalledOnce();
    const id = templateId({ template, setup });
    expect([...fake.compute.images.keys()]).toEqual([expect.stringMatching(`^${id}-[0-9a-f]{8}$`)]);
    for (const session of [first, second]) {
      const { stdout } = await session.run({ command: 'cat "$HOME/baked.txt" "$HOME/setup.txt"' });
      expect(stdout).toBe('bakedset-up\n');
    }
    const inserts = fake.compute.calls.filter(
      (call) => call.startsWith('POST ') && call.endsWith('/zones/test-zone/instances'),
    );
    expect(inserts).toHaveLength(3);
  });

  it('keeps its builder until the sandbox made from it runs, for the proxy to stay up', async () => {
    const template: HarnessV1SandboxTemplate = {
      identity: 'kept',
      prepare: () => Promise.resolve(),
    };

    await createGceNetworkSandboxSession({ ...options(), sandboxId: 'one', template });

    const changes = fake.compute.calls.filter((call) =>
      /^(POST|DELETE) .*\/instances(\/[^/]+)?$/.test(call),
    );
    expect(changes).toEqual([
      expect.stringMatching(/^POST .*\/instances$/),
      expect.stringMatching(/^POST .*\/instances$/),
      expect.stringMatching(/^DELETE .*\/instances\/sbx-ai-sdk-harness-template-/),
    ]);
  });

  it('gets an id of its own for each harness version and setup', () => {
    const template = (identity: string): HarnessV1SandboxTemplate => ({
      identity,
      prepare: () => Promise.resolve(),
    });

    const id = templateId({ template: template('a'), setup: [] });

    expect(id).toMatch(/^ai-sdk-harness-template-[0-9a-f]{24}$/);
    expect(templateId({ template: template('b'), setup: [] })).not.toBe(id);
    expect(templateId({ template: template('a'), setup: ['x'] })).not.toBe(id);
  });

  it('is deleted alone, and built again by the next sandbox made from it', async () => {
    const prepare = vi.fn<HarnessV1SandboxTemplate['prepare']>(() => Promise.resolve());
    const template: HarnessV1SandboxTemplate = { identity: 'deleted@1', prepare };
    const setup = ['echo set-up > "$HOME/setup.txt"'];
    await createGceNetworkSandboxSession({ ...options(), sandboxId: 'one', template, setup });
    await createGceNetworkSandboxSession({ ...options(), sandboxId: 'other', template });
    await createGceNetworkSandboxSession({
      ...options(),
      sandboxId: 'py',
      template,
      setup,
      image: 'python',
    });
    const id = templateId({ template, setup });
    const images = (): string[] => [...fake.compute.images.keys()];
    const own = images().filter((name) => name.startsWith(`${id}-`));
    expect(own).toHaveLength(2);

    await deleteGceSandboxTemplate({ ...options(), template, setup });

    expect(images()).toHaveLength(2);
    expect(images().filter((name) => own.includes(name))).toHaveLength(1);
    const two = await createGceNetworkSandboxSession({
      ...options(),
      sandboxId: 'two',
      template,
      setup,
    });
    expect(prepare).toHaveBeenCalledTimes(4);
    expect((await two.run({ command: 'cat "$HOME/setup.txt"' })).stdout).toBe('set-up\n');
  });

  it('says whether it is saved: once built, no longer once deleted, nor on another image', async () => {
    const template: HarnessV1SandboxTemplate = {
      identity: 'looked-up@1',
      prepare: () => Promise.resolve(),
    };
    const setup = ['echo set-up'];
    expect(await gceSandboxTemplateExists({ ...options(), template, setup })).toBe(false);

    await createGceNetworkSandboxSession({ ...options(), sandboxId: 'one', template, setup });

    expect(await gceSandboxTemplateExists({ ...options(), template, setup })).toBe(true);
    // Another harness version, other commands, another image: other templates, not built.
    expect(
      await gceSandboxTemplateExists({
        ...options(),
        template: { ...template, identity: 'looked-up@2' },
        setup,
      }),
    ).toBe(false);
    expect(await gceSandboxTemplateExists({ ...options(), template })).toBe(false);
    expect(await gceSandboxTemplateExists({ ...options(), template, setup, image: 'python' })).toBe(
      false,
    );

    await deleteGceSandboxTemplate({ ...options(), template, setup });
    expect(await gceSandboxTemplateExists({ ...options(), template, setup })).toBe(false);
  });

  it('is deleted without error when it does not exist', async () => {
    const template: HarnessV1SandboxTemplate = {
      identity: 'never-built@1',
      prepare: () => Promise.resolve(),
    };

    await expect(deleteGceSandboxTemplate({ ...options(), template })).resolves.toBeUndefined();
  });

  it('is built again when the first build failed', async () => {
    let attempts = 0;
    const template: HarnessV1SandboxTemplate = {
      identity: 'flaky',
      prepare: () => (++attempts === 1 ? Promise.reject(new Error('flaky')) : Promise.resolve()),
    };

    await expect(
      createGceNetworkSandboxSession({ ...options(), sandboxId: 'one', template }),
    ).rejects.toThrow('flaky');
    await createGceNetworkSandboxSession({ ...options(), sandboxId: 'one', template });

    expect(attempts).toBe(2);
  });
});

describe('a sandbox from the warm pool', () => {
  let fake: FakeService;

  afterEach(() => fake.dispose());

  /** The machines of the warm pool, booted from the template and waiting for a sandbox. */
  const pool = (): string[] =>
    fake.compute
      .instanceNames()
      .filter((name) => fake.compute.instance(name)?.labels['ai-sdk-sandbox'] === 'pool');

  it('runs on a machine booted from the template ahead of it, which it never gives back', async () => {
    fake = await startFakeService({ warmPool: 1 });
    const options = { url: fake.url, auth: 'none' } as const;
    const template: HarnessV1SandboxTemplate = {
      identity: 'warm',
      prepare: async ({ session }) => {
        await session.run({ command: 'printf baked > "$HOME/baked.txt"' });
      },
    };

    await createGceNetworkSandboxSession({ ...options, sandboxId: 'one', template });
    const [ahead = ''] = pool();
    expect(ahead).toMatch(/^sbx-pool-[0-9a-f]{8}$/);
    expect(fake.compute.disks.get(ahead)?.labels).toEqual({ 'ai-sdk-sandbox': 'pool' });

    const two = await createGceNetworkSandboxSession({
      ...options,
      sandboxId: 'two',
      template,
      labels: { team: 'studio' },
    });
    expect(fake.compute.instance('sbx-two')).toBeUndefined();
    expect(fake.compute.instance(ahead)?.labels).toMatchObject({
      team: 'studio',
      'ai-sdk-sandbox': 'sandbox',
      'ai-sdk-sandbox-name': 'two',
    });
    expect(fake.compute.disks.get(ahead)?.labels).toEqual({
      team: 'studio',
      'ai-sdk-sandbox': 'sandbox',
      'ai-sdk-sandbox-name': 'two',
    });
    expect((await two.run({ command: 'cat "$HOME/baked.txt"' })).stdout).toBe('baked');
    expect(pool()).toEqual([expect.not.stringMatching(ahead)]);

    await two.stop();
    const resumed = await resumeGceNetworkSandboxSession({ ...options, sandboxId: 'two' });
    expect((await resumed.run({ command: 'echo back' })).stdout).toBe('back\n');
    await resumed.destroy();
    expect(fake.compute.instance(ahead)).toBeUndefined();
    await expect(
      resumeGceNetworkSandboxSession({ ...options, sandboxId: 'two' }),
    ).rejects.toBeInstanceOf(GceSandboxNotFoundError);
  });
  it('runs on a machine booted ahead of it by a preparation, with no warm pool kept', async () => {
    fake = await startFakeService();
    const options = { url: fake.url, auth: 'none' } as const;
    const template: HarnessV1SandboxTemplate = {
      identity: 'prepared',
      prepare: () => Promise.resolve(),
    };

    // Not built by a preparation: the first sandbox builds it.
    await prepareGceSandboxService({ ...options, template });
    expect(pool()).toEqual([]);
    await createGceNetworkSandboxSession({ ...options, sandboxId: 'one', template });
    expect(pool()).toEqual([]);

    await Promise.all([
      prepareGceSandboxService({ ...options, template }),
      prepareGceSandboxService({ ...options, template }),
    ]);
    await prepareGceSandboxService({ ...options, template });
    const [prepared = ''] = pool();
    expect(pool()).toHaveLength(1);
    expect(fake.compute.instance(prepared)?.labels['ai-sdk-sandbox-prepared']).toBe('true');

    const two = await createGceNetworkSandboxSession({ ...options, sandboxId: 'two', template });
    expect(fake.compute.instance('sbx-two')).toBeUndefined();
    expect(fake.compute.instance(prepared)?.labels['ai-sdk-sandbox-name']).toBe('two');
    expect((await two.run({ command: 'echo ok' })).stdout).toBe('ok\n');
    // The cost profile keeps nothing booted.
    expect(pool()).toEqual([]);
  });
});

describe('the network of a Compute Engine sandbox', () => {
  let fake: FakeService;
  let upstream: ReturnType<typeof createServer>;
  let received: { headers: IncomingHttpHeaders; url: string }[];
  let upstreamUrl: string;

  beforeEach(async () => {
    received = [];
    upstream = createServer((request, response) => {
      received.push({ url: request.url ?? '', headers: request.headers });
      response.end('from upstream');
    });
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
    upstreamUrl = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}/api`;
    fake = await startFakeService({
      network: { allowedHosts: [], baseUrls: { MODEL_BASE_URL: upstreamUrl } },
    });
  });
  afterEach(async () => {
    await fake.dispose();
    await new Promise((resolve) => upstream.close(resolve));
  });

  /** Fetches `$<variable>/<path>` in the sandbox, with `authorization`, and prints the answer. */
  const fetchFrom = (variable: string, path: string): string =>
    node(
      `fetch(process.env.${variable} + "${path}", { headers: { authorization: "Bearer placeholder" } })` +
        '.then(async (r) => console.log(r.status, await r.text()))',
    );

  it('counts the bytes its connections carry through the proxy, until its stop reports the last', async () => {
    const reports: unknown[] = [];
    const onUsageReport = (report: unknown): void => {
      reports.push(report);
      throw new Error('ignored');
    };
    const session = await createGceNetworkSandboxSession({
      url: fake.url,
      auth: 'none',
      sandboxId: 'box',
      onUsageReport,
    });
    await expect(session.usage()).resolves.toMatchObject({ bytesRead: 0, connections: 0 });

    const { stdout } = await session.run({ command: fetchFrom('MODEL_BASE_URL', '/v1/messages') });
    expect(stdout).toBe('200 from upstream\n');

    const usage = await getGceSandboxUsage({ url: fake.url, auth: 'none', sandboxId: 'box' });
    expect(usage.connections).toBeGreaterThanOrEqual(1);
    expect(usage.bytesRead).toBeGreaterThan(100);
    expect(usage.bytesWritten).toBeGreaterThan(100);

    await session.stop();
    expect(reports).toEqual([
      {
        name: 'box',
        event: 'suspend',
        at: expect.any(String) as unknown,
        egress: expect.objectContaining({
          bytesRead: usage.bytesRead,
          bytesWritten: usage.bytesWritten,
        }) as unknown,
        metrics: expect.objectContaining({ intervalSeconds: 30 }) as unknown,
      },
    ]);
    expect(session.lastReport).toEqual(reports[0]);
    await expect(session.usage()).rejects.toMatchObject({ status: 404 });
    // Counted anew from its resume.
    const resumed = await resumeGceNetworkSandboxSession({
      url: fake.url,
      auth: 'none',
      sandboxId: 'box',
    });
    await expect(resumed.usage()).resolves.toMatchObject({ bytesRead: 0 });
    await deleteGceSandbox({ url: fake.url, auth: 'none', sandboxId: 'box', onUsageReport });
    expect(reports.at(-1)).toMatchObject({ event: 'delete', egress: { bytesRead: 0 } });
  });

  it('routes the base URLs through the proxy, and swaps the placeholder for the credential', async () => {
    const session = await createGceNetworkSandboxSession({
      url: fake.url,
      auth: 'none',
      sandboxId: 'box',
    });
    await session.addRequestTransformations?.([anthropicTransformation('placeholder')]);

    const { stdout } = await session.run({
      command: `echo $MODEL_BASE_URL; ${fetchFrom('MODEL_BASE_URL', '/v1/messages?beta=1')}`,
    });

    const [routed, answer] = stdout.trim().split('\n');
    expect(routed).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/http\/127\.0\.0\.1:\d+\/api$/);
    expect(answer).toBe('200 from upstream');
    expect(received).toEqual([
      expect.objectContaining({
        url: '/api/v1/messages?beta=1',
        headers: expect.objectContaining({ authorization: 'Bearer real-token' }) as unknown,
      }),
    ]);
  });

  it('routes a base URL a command sets itself, and replaces the credentials when asked', async () => {
    const session = await createGceNetworkSandboxSession({
      url: fake.url,
      auth: 'none',
      sandboxId: 'box',
    });
    await session.addRequestTransformations?.([anthropicTransformation('placeholder')]);
    await session.setRequestTransformations?.([]);

    const { stdout } = await session.run({
      command: fetchFrom('MODEL_BASE_URL', '/x'),
      env: { MODEL_BASE_URL: upstreamUrl },
    });

    expect(stdout).toBe('200 from upstream\n');
    expect(received[0]?.headers['authorization']).toBe('Bearer placeholder');
  });

  it('keeps the credentials of the other views when a view made by fork is released', async () => {
    const session = await createGceNetworkSandboxSession({
      url: fake.url,
      auth: 'none',
      sandboxId: 'box',
    });
    const view = session.fork({ ports: [4001] });
    await session.addRequestTransformations?.([anthropicTransformation('placeholder')]);
    await view.addRequestTransformations?.([anthropicTransformation('other')]);

    await view.release();
    const { stdout } = await view.run({ command: fetchFrom('MODEL_BASE_URL', '/z') });

    expect(view.ports).toEqual([4001]);
    expect(stdout).toBe('200 from upstream\n');
    expect(received[0]?.headers['authorization']).toBe('Bearer real-token');
  });

  it('takes base URLs from the caller, on top of the service', async () => {
    const session = await createGceNetworkSandboxSession({
      url: fake.url,
      auth: 'none',
      sandboxId: 'box',
      baseUrls: { OTHER_BASE_URL: upstreamUrl },
    });

    const { stdout } = await session.run({ command: fetchFrom('OTHER_BASE_URL', '/y') });

    expect(stdout).toBe('200 from upstream\n');
  });

  it('refuses a host that is neither allowed nor a base URL', async () => {
    const session = await createGceNetworkSandboxSession({
      url: fake.url,
      auth: 'none',
      sandboxId: 'box',
    });
    const port = (upstream.address() as AddressInfo).port;

    const { stdout } = await session.run({
      command: `${fetchFrom('HTTP_PROXY', `/http/localhost:${port}/`)}; ${node(
        'require("http").request({ host: "127.0.0.1", port: new URL(process.env.HTTPS_PROXY).port, method: "CONNECT", path: "github.com:443" })' +
          '.on("connect", (r) => { console.log(r.statusCode); process.exit(0); }).end()',
      )}; ${fetchFrom('HTTP_PROXY', '/not-a-route')}`,
    });

    expect(stdout).toBe(
      '403 localhost is not reachable from the sandbox.\n\n403\n' +
        '403 Only HTTPS through the proxy, or a base URL route, leaves the sandbox.\n\n',
    );
    expect(received).toEqual([]);
  });

  it('lets a network policy open more hosts, or none', async () => {
    const session = await createGceNetworkSandboxSession({
      url: fake.url,
      auth: 'none',
      sandboxId: 'box',
    });
    const port = (upstream.address() as AddressInfo).port;
    const toLocalhost = fetchFrom('HTTP_PROXY', `/http/localhost:${port}/z`);

    await session.setNetworkPolicy({ mode: 'custom', allowedHosts: ['localhost'] });
    expect((await session.run({ command: toLocalhost })).stdout).toBe('200 from upstream\n');
    await session.setNetworkPolicy({ mode: 'deny-all' });
    expect((await session.run({ command: toLocalhost })).stdout).toMatch(/^403/);
    await session.setNetworkPolicy({ mode: 'allow-all' });
    expect((await session.run({ command: toLocalhost })).stdout).toBe('200 from upstream\n');
    await expect(
      session.setNetworkPolicy({ mode: 'custom', allowedCIDRs: ['10.0.0.0/8'] }),
    ).rejects.toBeInstanceOf(HarnessCapabilityUnsupportedError);
  });

  it('answers 502 when a base URL cannot be reached, and drops a tunnel that cannot open', async () => {
    const session = await createGceNetworkSandboxSession({
      url: fake.url,
      auth: 'none',
      sandboxId: 'box',
      allowedHosts: ['localhost'],
      baseUrls: { DEAD_BASE_URL: `http://127.0.0.1:${await freePort()}` },
    });
    const connect =
      'require("http").request({ host: "127.0.0.1", port: new URL(process.env.HTTPS_PROXY).port, method: "CONNECT", path: "localhost:443" })' +
      '.on("connect", (r) => console.log(r.statusCode)).on("error", () => console.log("dropped")).end()';

    const { stdout } = await session.run({
      command: `${fetchFrom('DEAD_BASE_URL', '/')}; ${node(connect)}`,
    });

    expect(stdout).toMatch(/^502 connect ECONNREFUSED 127\.0\.0\.1:\d+\n\ndropped\n$/);
  });

  it('always brokers the credentials: a harness never forwards one into the sandbox', async () => {
    const session = await createGceNetworkSandboxSession({
      url: fake.url,
      auth: 'none',
      sandboxId: 'box',
    });

    expect(session.addRequestTransformations).toBeTypeOf('function');
    expect(session.setRequestTransformations).toBeTypeOf('function');
  });
});

describe('the ports of a Compute Engine sandbox', () => {
  let fake: FakeService;

  beforeEach(async () => {
    fake = await startFakeService();
  });
  afterEach(() => fake.dispose());

  /** Sends an upgrade request through the tunnel and reads what comes back, up to `until`. */
  async function upgrade(url: string, until: RegExp): Promise<string> {
    const { port, pathname } = new URL(url);
    const socket = connect({ host: '127.0.0.1', port: Number(port) });
    socket.write(
      `GET ${pathname}/path?q=1 HTTP/1.1\r\nHost: service\r\nUpgrade: echo\r\nConnection: Upgrade\r\nAuthorization: Bearer secret\r\n\r\nping`,
    );
    let answer = '';
    for await (const chunk of socket as AsyncIterable<Buffer>) {
      answer += chunk.toString();
      if (until.test(answer)) break;
    }
    socket.destroy();
    return answer;
  }

  it('reaches a port of the sandbox through the service, without the caller credentials', async () => {
    const port = await freePort();
    const session = await createGceNetworkSandboxSession({
      url: fake.url,
      auth: 'none',
      sandboxId: 'box',
      ports: [port],
    });
    await session.spawn({
      command: node(
        'require("http").createServer().on("upgrade", (req, socket, head) => {' +
          'socket.write("HTTP/1.1 101 Switching Protocols\\r\\nUpgrade: echo\\r\\nConnection: Upgrade\\r\\n\\r\\n");' +
          'socket.write(JSON.stringify({ url: req.url, authorization: req.headers.authorization ?? null }) + "\\n");' +
          'socket.write(head); socket.pipe(socket); })' +
          `.listen(${port}, "127.0.0.1", () => console.log("listening"))`,
      ),
    });
    await vi.waitFor(async () => {
      expect(
        (
          await session.run({
            command: `node -e 'require("net").connect(${port}).on("connect", () => process.exit(0)).on("error", () => process.exit(1))'`,
          })
        ).exitCode,
      ).toBe(0);
    });

    const endpoint = await session.getPortEndpoint({ port, protocol: 'ws' });
    const answer = await upgrade(endpoint.url, /ping/);

    expect(endpoint.url).toBe(`${fake.url.replace('http', 'ws')}/v1/sandboxes/box/ports/${port}`);
    expect(endpoint.headers).toEqual({ 'x-ai-sdk-sandbox-protocol': '2' });
    expect(answer).toContain('101 Switching Protocols');
    expect(answer).toContain(`{"url":"/path?q=1","authorization":null}`);
    expect(answer).toMatch(/ping$/);
    expect(await session.getPortUrl({ port })).toBe(`${fake.url}/v1/sandboxes/box/ports/${port}`);
  });

  it('refuses a port it does not expose, and one of a sandbox that does not run', async () => {
    const session = await createGceNetworkSandboxSession({
      url: fake.url,
      auth: 'none',
      sandboxId: 'box',
      ports: [4000],
    });

    await expect(session.getPortEndpoint({ port: 5000 })).rejects.toBeInstanceOf(
      HarnessCapabilityUnsupportedError,
    );
    await session.setPorts([5000]);
    expect(session.ports).toEqual([5000]);
    expect(await upgrade(`${fake.url}/v1/sandboxes/ghost/ports/4000`, /\r\n\r\n/)).toContain('404');
    expect(await upgrade(`${fake.url}/v1/sandboxes/box/ports/99999`, /\r\n\r\n/)).toContain('404');
  });
});

describe('a service that sets NODE_USE_ENV_PROXY', () => {
  let fake: FakeService;

  beforeEach(async () => {
    fake = await startFakeService({
      network: { allowedHosts: [], baseUrls: {}, nodeUseEnvProxy: true },
    });
  });
  afterEach(() => fake.dispose());

  it('sets it for every sandbox but one that turns it off', async () => {
    const options = { url: fake.url, auth: 'none' } as const;
    const variable = { command: 'echo "[$NODE_USE_ENV_PROXY]"' };
    const session = await createGceNetworkSandboxSession({ ...options, sandboxId: 'box' });
    const off = await createGceNetworkSandboxSession({
      ...options,
      sandboxId: 'off',
      nodeUseEnvProxy: false,
    });

    expect((await session.run(variable)).stdout).toBe('[1]\n');
    expect((await off.run(variable)).stdout).toBe('[]\n');
  });
});
