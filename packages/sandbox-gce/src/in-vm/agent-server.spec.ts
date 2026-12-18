import type { AddressInfo } from 'node:net';
import type { Duplex } from 'node:stream';

import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, request } from 'node:http';
import { tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { AgentServer } from './agent-server.js';

import { silentLogger } from '../common/logger.js';
import { createAgentServer } from './agent-server.js';

describe('the agent of a machine booted ahead of a sandbox', () => {
  const agents: AgentServer[] = [];
  const roots: string[] = [];

  afterEach(async () => {
    await Promise.all(agents.splice(0).map((agent) => agent.close()));
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  /** An agent listening on the loopback, which powers off with `powerOff` after `afterMs`. */
  async function agentOf(powerOff: () => void, afterMs: number): Promise<string> {
    const root = mkdtempSync(join(tmpdir(), 'gce-agent-'));
    roots.push(root);
    const agent = createAgentServer({
      token: 'token-of-the-machine',
      user: userInfo().username,
      home: root,
      workingDirectory: root,
      path: process.env['PATH'] ?? '/usr/bin:/bin',
      stateDirectory: join(root, 'state'),
      configureDocker: false,
      idlePowerOff: { afterMs, runDirectory: join(root, 'run'), powerOff, uptimeMs: () => 0 },
      logger: silentLogger,
    });
    agents.push(agent);
    await new Promise<void>((resolve) => agent.server.listen(0, '127.0.0.1', resolve));
    return `http://127.0.0.1:${(agent.server.address() as AddressInfo).port}`;
  }

  it('powers it off unless the service configures it first, for the sandbox that takes it', async () => {
    const idle = vi.fn();
    const taken = vi.fn();
    await agentOf(idle, 300);
    const url = await agentOf(taken, 300);

    const response = await fetch(`${url}/v1/config`, {
      method: 'PUT',
      headers: { 'x-ai-sdk-sandbox-agent-token': 'token-of-the-machine' },
      body: JSON.stringify({ proxy: 'http://10.8.16.2:3128', baseUrls: {} }),
    });
    expect(response.status).toBe(200);
    await sleep(600);

    expect(idle).toHaveBeenCalledOnce();
    expect(taken).not.toHaveBeenCalled();
  });

  it('is not stopped from powering off by a call without its token', async () => {
    const powerOff = vi.fn();
    const url = await agentOf(powerOff, 300);

    const response = await fetch(`${url}/v1/config`, {
      method: 'PUT',
      body: JSON.stringify({ proxy: 'http://10.8.16.2:3128', baseUrls: {} }),
    });
    expect(response.status).toBe(401);
    await sleep(600);

    expect(powerOff).toHaveBeenCalledOnce();
  });
});

describe('the agent of a sandbox nobody uses', () => {
  const agents: AgentServer[] = [];
  const roots: string[] = [];
  const token = 'token-of-the-machine';

  afterEach(async () => {
    await Promise.all(agents.splice(0).map((agent) => agent.close()));
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  /** An agent configured to power off after `minutes` without use, a minute lasting 100 ms. */
  async function configuredAgent(powerOff: () => void, minutes: number): Promise<string> {
    const root = mkdtempSync(join(tmpdir(), 'gce-agent-'));
    roots.push(root);
    const agent = createAgentServer({
      token,
      user: userInfo().username,
      home: root,
      workingDirectory: root,
      path: process.env['PATH'] ?? '/usr/bin:/bin',
      stateDirectory: join(root, 'state'),
      configureDocker: false,
      idleStop: { powerOff, minuteMs: 100 },
      logger: silentLogger,
    });
    agents.push(agent);
    await new Promise<void>((resolve) => agent.server.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${(agent.server.address() as AddressInfo).port}`;
    const response = await fetch(`${url}/v1/config`, {
      method: 'PUT',
      headers: { 'x-ai-sdk-sandbox-agent-token': token },
      body: JSON.stringify({
        proxy: 'http://10.8.16.2:3128',
        baseUrls: {},
        idleStopMinutes: minutes,
      }),
    });
    expect(response.status).toBe(200);
    return url;
  }

  it('powers the machine off once the service stopped calling it', async () => {
    const powerOff = vi.fn();
    await configuredAgent(powerOff, 2);

    await sleep(100);
    expect(powerOff).not.toHaveBeenCalled();
    await sleep(300);
    expect(powerOff).toHaveBeenCalledOnce();
  });

  it('keeps it on while a command streams to its caller, not once the caller is gone', async () => {
    const powerOff = vi.fn();
    const url = await configuredAgent(powerOff, 2);
    const caller = new AbortController();

    const streaming = fetch(`${url}/v1/exec`, {
      method: 'POST',
      headers: { 'x-ai-sdk-sandbox-agent-token': token },
      body: `${JSON.stringify({ command: 'sleep 5' })}\n`,
      signal: caller.signal,
    });
    const response = await streaming;
    expect(response.status).toBe(200);
    await sleep(500);
    expect(powerOff).not.toHaveBeenCalled();

    // The command runs on: its caller went away without stopping the sandbox.
    caller.abort();
    await sleep(400);
    expect(powerOff).toHaveBeenCalledOnce();
  });

  it("keeps it on while a connection to one of its ports is open, a harness bridge's", async () => {
    const powerOff = vi.fn();
    const url = await configuredAgent(powerOff, 2);
    // What listens in the machine: a server that answers the upgrade and holds the connection.
    const bridge = createServer();
    const held: Duplex[] = [];
    bridge.on('upgrade', (_request, socket: Duplex) => {
      held.push(socket);
      socket.write(
        'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n',
      );
    });
    await new Promise<void>((resolve) => bridge.listen(0, '127.0.0.1', resolve));
    const port = (bridge.address() as AddressInfo).port;

    const tunnel = await new Promise<Duplex>((resolve, reject) => {
      const upgrading = request(`${url}/v1/ports/${port}/`, {
        headers: {
          'x-ai-sdk-sandbox-agent-token': token,
          Connection: 'Upgrade',
          Upgrade: 'websocket',
        },
      });
      upgrading.on('upgrade', (_response, socket) => resolve(socket));
      upgrading.on('error', reject);
      upgrading.end();
    });
    await sleep(500);
    expect(powerOff).not.toHaveBeenCalled();

    tunnel.destroy();
    await sleep(400);
    expect(powerOff).toHaveBeenCalledOnce();
    for (const socket of held) socket.destroy();
    await new Promise<void>((resolve) => bridge.close(() => resolve()));
  });

  it('refuses minutes that are not a positive integer', async () => {
    const root = mkdtempSync(join(tmpdir(), 'gce-agent-'));
    roots.push(root);
    const agent = createAgentServer({
      token,
      user: userInfo().username,
      home: root,
      workingDirectory: root,
      path: process.env['PATH'] ?? '/usr/bin:/bin',
      stateDirectory: join(root, 'state'),
      configureDocker: false,
      logger: silentLogger,
    });
    agents.push(agent);
    await new Promise<void>((resolve) => agent.server.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${(agent.server.address() as AddressInfo).port}`;

    const response = await fetch(`${url}/v1/config`, {
      method: 'PUT',
      headers: { 'x-ai-sdk-sandbox-agent-token': token },
      body: JSON.stringify({ proxy: 'http://10.8.16.2:3128', baseUrls: {}, idleStopMinutes: 0 }),
    });
    expect(response.status).toBe(400);
  });
});
