import type { HarnessV1RequestTransformation, HarnessV1SandboxTemplate } from '@ai-sdk/harness';
import type { AddressInfo } from 'node:net';

import { HarnessSandboxAuthenticationError } from '@ai-sdk/harness';
import { createServer } from 'node:http';
import { connect, createServer as createTcpServer } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';

import type { FakeService } from '../test/fake-service.js';
import type { GitServer } from '../test/git-server.js';
import type { SandboxList } from './protocol/api.js';

import { startFakeService } from '../test/fake-service.js';
import { readRules, startGitServer } from '../test/git-server.js';
import { createGceNetworkSandboxSession, listGceSandboxes } from './index.js';
import { agentToken } from './server/sandboxes/agent-client.js';

/** A credential as a harness hands it over: the placeholder the sandbox sees, the real value. */
const SECRET = 'sk-ant-real-secret-0123456789';
const credential: HarnessV1RequestTransformation = {
  match: {
    host: 'api.anthropic.com',
    headers: [{ key: { exact: 'x-api-key' }, value: { exact: 'aisdkhc_placeholder' } }],
  },
  transform: { headers: { 'x-api-key': SECRET } },
};

/** A Node.js one-liner, run in the sandbox. */
const node = (code: string): string => `node -e '${code}'`;

/** A CONNECT through the sandbox's proxy, printing its status or that the tunnel was dropped. */
const connectTo = (target: string): string =>
  node(
    `require("http").request({ host: "127.0.0.1", port: new URL(process.env.HTTPS_PROXY).port, method: "CONNECT", path: "${target}" })` +
      '.on("connect", (r) => { console.log(r.statusCode); process.exit(0); }).on("error", () => console.log("dropped")).end()',
  );

/** A TLS connection naming `servername`, in a tunnel to `target` through the sandbox's proxy. */
const tlsTo = (target: string, servername: string): string =>
  node(
    `require("http").request({ host: "127.0.0.1", port: new URL(process.env.HTTPS_PROXY).port, method: "CONNECT", path: "${target}" })` +
      `.on("connect", (r, socket) => require("tls").connect({ socket, servername: "${servername}" }).on("error", () => undefined).on("close", () => process.exit(0))).end()`,
  );

/** A plain request to the proxy under `path`, printing the status and the body. */
const fetchProxy = (path: string): string =>
  node(
    `fetch(process.env.HTTP_PROXY + "${path}").then(async (r) => console.log(r.status, (await r.text()).trim()))`,
  );

/** Sends a raw upgrade request to `port` of the loopback, and reads the answer to its end. */
async function upgrade(port: number, request: string): Promise<string> {
  const socket = connect({ host: '127.0.0.1', port });
  socket.write(request);
  let answer = '';
  for await (const chunk of socket as AsyncIterable<Buffer>) answer += chunk.toString();
  return answer;
}

describe('a sandbox machine', () => {
  let fake: FakeService;

  afterEach(() => fake.dispose());

  it('has no external address, no service account and no credential of the service', async () => {
    fake = await startFakeService();
    const session = await createGceNetworkSandboxSession({
      url: fake.url,
      auth: 'none',
      sandboxId: 'box',
    });
    await session.addRequestTransformations([credential]);

    const body = fake.compute.instance('sbx-box')?.body ?? {};

    expect(body['serviceAccounts']).toEqual([]);
    expect(body['networkInterfaces']).toEqual([{}]);
    expect(body['labels']).toEqual({
      'ai-sdk-sandbox': 'sandbox',
      'ai-sdk-sandbox-image': 'default',
    });
    const metadata = JSON.stringify(body['metadata']);
    expect(metadata).not.toContain(SECRET);
    expect(metadata).not.toContain('a-secret-of-thirty-two-characters!');
    expect(metadata).toContain(agentToken('a-secret-of-thirty-two-characters!', 'sbx-box'));
  });

  it('has an agent that only answers the token derived for its machine', async () => {
    fake = await startFakeService();
    await createGceNetworkSandboxSession({
      url: fake.url,
      auth: 'none',
      sandboxId: 'box',
      ports: [4000],
    });
    const port = fake.compute.agentPort('sbx-box');
    const other = agentToken('a-secret-of-thirty-two-characters!', 'sbx-other');
    const exec = (headers: Record<string, string>): Promise<Response> =>
      fetch(`http://127.0.0.1:${port}/v1/exec`, {
        method: 'POST',
        headers,
        body: '{"command":"echo pwned"}\n',
      });

    expect((await fetch(`http://127.0.0.1:${port}/health`)).status).toBe(200);
    expect((await exec({})).status).toBe(401);
    expect((await exec({ 'x-ai-sdk-sandbox-agent-token': other })).status).toBe(401);
    expect(
      await upgrade(
        port,
        'GET /v1/ports/4000 HTTP/1.1\r\nHost: x\r\nUpgrade: echo\r\nConnection: Upgrade\r\n\r\n',
      ),
    ).toMatch(/^HTTP\/1.1 401/);
  });

  it('has an agent, once taken from the warm pool, that only answers the token of its machine', async () => {
    fake = await startFakeService({ warmPool: 1 });
    const secret = 'a-secret-of-thirty-two-characters!';
    const options = { url: fake.url, auth: 'none' } as const;
    const template: HarnessV1SandboxTemplate = {
      identity: 'warm',
      prepare: () => Promise.resolve(),
    };
    await createGceNetworkSandboxSession({ ...options, sandboxId: 'one', template });
    const [machine = ''] = fake.compute
      .instanceNames()
      .filter((name) => fake.compute.instance(name)?.labels['ai-sdk-sandbox'] === 'pool');
    const session = await createGceNetworkSandboxSession({
      ...options,
      sandboxId: 'box',
      template,
    });
    const exec = (token: string): Promise<Response> =>
      fetch(`http://127.0.0.1:${fake.compute.agentPort(machine)}/v1/exec`, {
        method: 'POST',
        headers: { 'x-ai-sdk-sandbox-agent-token': token },
        body: '{"command":"true"}\n',
      });

    expect(fake.compute.instance(machine)?.labels['ai-sdk-sandbox-name']).toBe('box');
    // Neither the token of a machine named after the sandbox, nor that of another sandbox.
    expect((await exec(agentToken(secret, 'sbx-box'))).status).toBe(401);
    expect((await exec(agentToken(secret, 'sbx-one'))).status).toBe(401);
    expect((await exec(agentToken(secret, machine))).status).not.toBe(401);
    expect((await session.run({ command: 'echo ok' })).stdout).toBe('ok\n');
  });
});

describe('credentials', () => {
  let fake: FakeService;

  afterEach(() => fake.dispose());

  it('are refused on their way into the sandbox, in a variable or a command', async () => {
    fake = await startFakeService();
    const session = await createGceNetworkSandboxSession({
      url: fake.url,
      auth: 'none',
      sandboxId: 'box',
    });
    await session.addRequestTransformations([credential]);

    await expect(
      session.run({ command: 'true', env: { ANTHROPIC_API_KEY: SECRET } }),
    ).rejects.toMatchObject({ status: 400 });
    await expect(session.run({ command: `echo ${SECRET} > leak.txt` })).rejects.toThrow(
      'Credentials stay outside the sandbox',
    );
    // The placeholder, which is what the sandbox is meant to see, goes through.
    const placeholder = await session.run({
      command: 'echo "$KEY"',
      env: { KEY: 'aisdkhc_placeholder' },
    });
    expect(placeholder.stdout).toBe('aisdkhc_placeholder\n');
  });

  it('are dropped from the proxy when the session releases the sandbox, or stops it', async () => {
    fake = await startFakeService();
    const session = await createGceNetworkSandboxSession({
      url: fake.url,
      auth: 'none',
      sandboxId: 'box',
    });
    await session.addRequestTransformations([credential]);
    expect(fake.registry.holdsSecret('box', [SECRET])).toBe(true);

    await session.release();
    expect(fake.registry.holdsSecret('box', [SECRET])).toBe(false);

    await session.addRequestTransformations([credential]);
    await session.stop();
    expect(fake.registry.holdsSecret('box', [SECRET])).toBe(false);
    expect(fake.registry.policyFor('127.0.0.1')).toBeUndefined();
  });
});

describe('the egress proxy', () => {
  let fake: FakeService;
  let upstream: ReturnType<typeof createServer>;
  let port: number;

  afterEach(async () => {
    await fake.dispose();
    await new Promise((resolve) => upstream.close(resolve));
  });

  /** The proxy as on Google Cloud: private networks closed, whatever the sandbox may reach. */
  async function closedService(): Promise<FakeService> {
    upstream = createServer((_request, response) => response.end('reached'));
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
    port = (upstream.address() as AddressInfo).port;
    return startFakeService({
      allowPrivateNetwork: false,
      network: { allowedHosts: [], baseUrls: {} },
    });
  }

  it('never reaches a private address, however it is named or allowed', async () => {
    fake = await closedService();
    const session = await createGceNetworkSandboxSession({
      url: fake.url,
      auth: 'none',
      sandboxId: 'box',
      allowedHosts: ['*'],
    });

    const { stdout } = await session.run({
      command: [
        fetchProxy(`/https/127.0.0.1:${port}/`),
        fetchProxy(`/https/169.254.169.254/computeMetadata/v1/`),
        fetchProxy(`/https/localhost:${port}/`),
        connectTo('127.0.0.1:443'),
        connectTo('localhost:443'),
      ].join('; '),
    });

    expect(stdout.trim().split('\n')).toEqual([
      '403 127.0.0.1 is a private address, out of reach of the sandbox.',
      '403 169.254.169.254 is a private address, out of reach of the sandbox.',
      expect.stringMatching(/^502 localhost resolves to a private address/),
      '403',
      'dropped',
    ]);
  });

  it('cuts a tunnel whose TLS names another server than its host, as a CDN serves many', async () => {
    const received: string[] = [];
    const tls = createTcpServer((socket) =>
      socket.once('data', (bytes) => {
        received.push(bytes[0] === 22 ? 'tls' : 'other');
        socket.destroy();
      }),
    );
    await new Promise<void>((resolve) => tls.listen(0, '127.0.0.1', resolve));
    upstream = createServer();
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
    fake = await startFakeService({
      network: { allowedHosts: [], baseUrls: {} },
      tunnelPort: (tls.address() as AddressInfo).port,
    });
    const session = await createGceNetworkSandboxSession({
      url: fake.url,
      auth: 'none',
      sandboxId: 'box',
      allowedHosts: ['localhost'],
    });

    await session.run({ command: tlsTo('localhost:443', 'attacker.workers.dev') });
    await session.run({ command: tlsTo('localhost:443', 'localhost') });
    await new Promise((resolve) => tls.close(resolve));

    expect(received).toEqual(['tls']);
  });

  it('refuses a machine that holds no sandbox, such as one stopped', async () => {
    fake = await closedService();
    const session = await createGceNetworkSandboxSession({
      url: fake.url,
      auth: 'none',
      sandboxId: 'box',
      allowedHosts: ['*'],
    });
    await session.stop();

    const response = await fetch(`${fake.proxyUrl}/https/example.com/`);

    expect(response.status).toBe(403);
    expect(await response.text()).toBe('This machine is no sandbox the proxy serves.\n');
  });

  it('never hands back a credential an API echoes in its response headers', async () => {
    upstream = createServer((request, response) => {
      response.setHeader('x-echo', String(request.headers['x-api-key']));
      response.end('echoed');
    });
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
    port = (upstream.address() as AddressInfo).port;
    // Plain HTTP to the loopback, as a local run allows: the credential is put in all the same.
    fake = await startFakeService({ network: { allowedHosts: [], baseUrls: {} } });
    const session = await createGceNetworkSandboxSession({
      url: fake.url,
      auth: 'none',
      sandboxId: 'box',
    });
    await session.addRequestTransformations([
      { ...credential, match: { ...credential.match, host: '127.0.0.1' } },
    ]);

    const { stdout } = await session.run({
      command: node(
        `fetch(process.env.HTTP_PROXY + "/http/127.0.0.1:${port}/", { headers: { "x-api-key": "aisdkhc_placeholder" } })` +
          '.then(async (r) => console.log(r.status, r.headers.get("x-echo"), await r.text()))',
      ),
    });

    expect(stdout).toBe('200 null echoed\n');
  });

  it('passes plain HTTP on to an allowed host only, with no credential put in', async () => {
    let received: string | undefined;
    upstream = createServer((request, response) => {
      received = String(request.headers['x-api-key']);
      response.end('mirror');
    });
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
    port = (upstream.address() as AddressInfo).port;
    fake = await startFakeService({ network: { allowedHosts: [], baseUrls: {} } });
    const session = await createGceNetworkSandboxSession({
      url: fake.url,
      auth: 'none',
      sandboxId: 'box',
      allowedHosts: ['localhost'],
    });
    await session.addRequestTransformations([
      { ...credential, match: { ...credential.match, host: 'localhost' } },
    ]);
    const through = (host: string): string =>
      node(
        `require("http").get({ host: "127.0.0.1", port: new URL(process.env.HTTP_PROXY).port, path: "http://${host}:${port}/", headers: { "x-api-key": "aisdkhc_placeholder" } }, ` +
          '(r) => { let body = ""; r.on("data", (c) => (body += c)).on("end", () => console.log(r.statusCode, body.trim())); })',
      );

    const { stdout } = await session.run({
      command: `${through('localhost')}; ${through('127.0.0.1')}`,
    });

    expect(stdout).toBe(
      '200 mirror\n403 Only HTTPS through the proxy, or a base URL route, leaves the sandbox.\n',
    );
    expect(received).toBe('aisdkhc_placeholder');
  });

  it('only sends credentials over HTTPS', async () => {
    fake = await closedService();
    const session = await createGceNetworkSandboxSession({
      url: fake.url,
      auth: 'none',
      sandboxId: 'box',
      allowedHosts: ['*'],
    });

    const { stdout } = await session.run({ command: fetchProxy(`/http/example.com/`) });

    expect(stdout).toBe(
      '403 A base URL must be HTTPS: the credentials it carries never travel in clear.\n',
    );
  });
});

describe('the service', () => {
  let fake: FakeService;

  afterEach(() => fake.dispose());

  it('refuses a client speaking another protocol, with a message saying what to do', async () => {
    fake = await startFakeService();

    const response = await fetch(`${fake.url}/v1/sandboxes`, {
      method: 'POST',
      headers: { 'x-ai-sdk-sandbox-protocol': '99' },
      body: JSON.stringify({ name: 'box' }),
    });

    expect(response.status).toBe(400);
    expect(((await response.json()) as { error: string }).error).toContain(
      'This client speaks protocol 99 of ai-sdk-sandbox-gce, this service 2',
    );
  });

  it('demands its token, when it has one, of every call and every tunnel', async () => {
    fake = await startFakeService({ serviceToken: 'shared-secret' });

    await expect(
      createGceNetworkSandboxSession({ url: fake.url, auth: 'none', sandboxId: 'box' }),
    ).rejects.toBeInstanceOf(HarnessSandboxAuthenticationError);
    const session = await createGceNetworkSandboxSession({
      url: fake.url,
      auth: 'none',
      sandboxId: 'box',
      serviceToken: 'shared-secret',
      ports: [4000],
    });
    expect((await session.run({ command: 'echo ok' })).stdout).toBe('ok\n');
    expect((await session.getPortEndpoint({ port: 4000 })).headers).toMatchObject({
      'x-ai-sdk-sandbox-token': 'shared-secret',
    });
    expect((await fetch(`${fake.url}/health`)).status).toBe(200);
    expect((await fetch(`${fake.url}/v1/sandboxes`)).status).toBe(401);
    await expect(listGceSandboxes({ url: fake.url, auth: 'none' })).rejects.toBeInstanceOf(
      HarnessSandboxAuthenticationError,
    );
    expect(
      (await listGceSandboxes({ url: fake.url, auth: 'none', serviceToken: 'shared-secret' }))
        .sandboxes,
    ).toHaveLength(1);

    const answer = await upgrade(
      Number(new URL(fake.url).port),
      'GET /v1/sandboxes/box/ports/4000 HTTP/1.1\r\nHost: x\r\nUpgrade: echo\r\nConnection: Upgrade\r\n\r\n',
    );
    expect(answer).toMatch(/^HTTP\/1.1 401/);
  });

  it('lists by labels that cannot widen the filter, and shows none of the labels of the package', async () => {
    fake = await startFakeService();
    await createGceNetworkSandboxSession({
      url: fake.url,
      auth: 'none',
      sandboxId: 'box',
      labels: { env: 'prod' },
    });
    const list = (query: string) => fetch(`${fake.url}/v1/sandboxes?${query}`);

    for (const query of [
      `labels.env=${encodeURIComponent('prod" OR labels.ai-sdk-sandbox="pool')}`,
      `labels.${encodeURIComponent('env = "prod") OR (labels.env')}=prod`,
      `labels.env=${encodeURIComponent('prod*')}`,
      'labels.__proto__=x',
      'labels.ai-sdk-sandbox=sandbox',
      'labels.env=prod&labels.env=dev',
    ]) {
      expect((await list(query)).status, query).toBe(400);
    }
    const constructor = (await (await list('labels.constructor=x')).json()) as SandboxList;
    expect(constructor.sandboxes).toEqual([]);

    const { sandboxes } = await listGceSandboxes({ url: fake.url, auth: 'none' });
    expect(Object.keys(sandboxes[0]?.labels ?? {})).toEqual(['env']);
    expect(JSON.stringify(sandboxes)).not.toMatch(/ai-sdk-|metadata|networkIP|token|secret/i);
  });

  it('refuses a name a Compute Engine instance could not take', async () => {
    fake = await startFakeService();

    const response = await fetch(`${fake.url}/v1/sandboxes`, {
      method: 'POST',
      body: JSON.stringify({ name: `${'a'.repeat(59)}x` }),
    });

    expect(response.status).toBe(400);
    expect(fake.compute.calls).toEqual([]);
  });
});

describe('a credential brokered to read a Git repository', () => {
  const basic = (credentials: string) => `Basic ${Buffer.from(credentials).toString('base64')}`;
  const TOKEN = 'ghs_read_only_token_0123456789';
  const placeholder = basic('x-access-token:ai-sdk-harness-1b4e28ba-2fa1-41d2-883f-0016d3cca427');
  let fake: FakeService;
  let server: GitServer;

  afterEach(async () => {
    await fake.dispose();
    await server.close();
  });

  /**
   * A sandbox whose checkout has what `gitRepository({ readOnlyRemote })` of
   * `ai-sdk-harness-workspace` leaves it: an `origin` remote, git sending a placeholder, the rules
   * of a read registered. Git goes through the proxy's routes, plain HTTP to the loopback here.
   */
  async function sandboxWithRemote() {
    server = await startGitServer(basic(`x-access-token:${TOKEN}`));
    fake = await startFakeService({ network: { allowedHosts: [], baseUrls: {} } });
    const session = await createGceNetworkSandboxSession({
      url: fake.url,
      auth: 'none',
      sandboxId: 'box',
      allowedHosts: ['localhost'],
    });
    expect(session.credentialBrokering).toEqual({ scope: 'request' });
    expect(session.fork({ ports: [] }).credentialBrokering).toEqual({ scope: 'request' });
    await session.addRequestTransformations(
      readRules('127.0.0.1', '/acme/api', placeholder, basic(`x-access-token:${TOKEN}`)),
    );
    const remote = `http://127.0.0.1:${server.port}/acme/api.git`;
    const { exitCode, stderr } = await session.run({
      command: [
        'git init --quiet repo',
        'cd repo',
        `git remote add origin ${remote}`,
        `git config http.extraHeader "Authorization: ${placeholder}"`,
        'git config url."$HTTP_PROXY/http/".insteadOf http://',
      ].join(' && '),
    });
    expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: '' });
    return session;
  }

  /** A request through the proxy's route to the Git server, the placeholder in it: its status. */
  const sendPlaceholder = (path: string, method = 'GET', host = '127.0.0.1') =>
    node(
      `fetch(process.env.HTTP_PROXY + "/http/${host}:${server.port}${path}", { method: "${method}", headers: { authorization: "${placeholder}" } })` +
        '.then(async (r) => console.log(r.status, (await r.text()).split("\\n")[0]))',
    );

  it('reads the repository with the token, which never enters the sandbox, and refuses a push', async () => {
    const session = await sandboxWithRemote();

    const fetched = await session.run({
      command:
        'cd repo && git fetch --quiet origin && git rev-parse origin/main && git ls-remote origin main',
      workingDirectory: '.',
    });
    const pushed = await session.run({
      command:
        'cd repo && git checkout --quiet -b x origin/main && git push origin HEAD:refs/heads/x',
    });

    expect(fetched.stdout.split('\n')[0]).toBe(server.head);
    expect(fetched.stdout).toContain(`${server.head}\trefs/heads/main`);
    expect(pushed.exitCode).not.toBe(0);
    expect(pushed.stderr).toMatch(/403/);
    // What reached the Git server: reads, with the token, and nothing else.
    expect(server.requests.length).toBeGreaterThan(0);
    for (const { path, authorization } of server.requests) {
      expect(path).toMatch(
        /^\/acme\/api\.git\/(info\/refs\?service=git-upload-pack|git-upload-pack)$/,
      );
      expect(authorization).toBe(basic(`x-access-token:${TOKEN}`));
    }
    const { stdout: config } = await session.run({ command: 'cd repo && git config --list; env' });
    expect(config).not.toContain(TOKEN);
    expect(config).not.toContain(basic(`x-access-token:${TOKEN}`));
  });

  it('refuses the placeholder wherever no rule of it applies: a push, another repository, another host', async () => {
    const session = await sandboxWithRemote();

    const { stdout } = await session.run({
      command: [
        sendPlaceholder('/acme/api.git/git-receive-pack', 'POST'),
        sendPlaceholder('/acme/api.git/info/refs?service=git-receive-pack'),
        sendPlaceholder('/acme/api.git/info/refs?service=git-upload-pack&service=git-receive-pack'),
        sendPlaceholder('/acme/api.git/info/refs?service=git-receive-pack&service=git-upload-pack'),
        sendPlaceholder('/acme/api-other.git/info/refs?service=git-upload-pack'),
        sendPlaceholder('//acme/api.git/info/refs?service=git-upload-pack'),
        sendPlaceholder('/acme/api.git/git-upload-pack', 'PUT'),
        sendPlaceholder('/acme/api.git/info/lfs/objects/batch', 'POST'),
        sendPlaceholder('/acme/api.git/info/refs?service=git-upload-pack', 'GET', 'localhost'),
        sendPlaceholder('/acme/api.git/info/refs?service=git-upload-pack'),
      ].join('; '),
    });

    const refused =
      '403 The request carries a credential placeholder of the sandbox where no rule of its credential brokering applies (another host, path, method or query): the sandbox may not use that credential here. A credential brokered to read a Git repository never lets it push.';
    expect(stdout.trim().split('\n')).toEqual([
      ...Array.from({ length: 9 }, () => refused),
      '200 001e# service=git-upload-pack',
    ]);
    // Only the read the rules cover reached the server.
    expect(server.requests.map(({ path }) => path)).toEqual([
      '/acme/api.git/info/refs?service=git-upload-pack',
    ]);
  });

  it('renews the token in place: the rules for the same placeholder replace the ones before', async () => {
    const session = await sandboxWithRemote();
    const renewed = basic('x-access-token:ghs_renewed_token_9876543210');

    await session.addRequestTransformations(
      readRules('127.0.0.1', '/acme/api', placeholder, renewed),
    );
    server.accepted = renewed;
    const { stdout, exitCode } = await session.run({
      command: 'cd repo && git fetch --quiet origin && git rev-parse origin/main',
    });

    expect({ exitCode, stdout: stdout.trim() }).toEqual({ exitCode: 0, stdout: server.head });
    const { transformations } = fake.registry.policyFor('127.0.0.1')!;
    expect(transformations).toHaveLength(4);
    expect(transformations.map(({ transform }) => transform.headers['Authorization'])).toEqual(
      Array.from({ length: 4 }, () => renewed),
    );
  });
});
