import type { IncomingMessage, ServerResponse } from 'node:http';

import { pipeline } from 'node:stream/promises';

import type { Sandboxes } from '../sandboxes/sandboxes.js';

import { readCommandLine } from '../../common/command-line.js';
import { HttpError } from '../../common/http-error.js';

/** 55 minutes: under Cloud Run's longest request timeout, an hour. */
export const DEFAULT_STREAM_MAX_MS = 55 * 60_000;

/** The agent's error, as its JSON says it. */
async function errorOf(answer: IncomingMessage): Promise<HttpError> {
  const chunks: Buffer[] = [];
  for await (const chunk of answer as AsyncIterable<Buffer>) chunks.push(chunk);
  const text = Buffer.concat(chunks).toString();
  let message = text;
  try {
    message = (JSON.parse(text) as { error?: string }).error ?? text;
  } catch {
    // Not the agent's JSON.
  }
  return new HttpError(answer.statusCode ?? 502, message);
}

/**
 * `POST /v1/sandboxes/:name/exec`, passed on to the agent of the sandbox's machine once the proxy
 * found no credential of the sandbox in the command. The body is a line of JSON,
 * `{ command, workingDirectory?, env?, stdin? }`, then the command's standard input (with `stdin`,
 * the line alone: the input is written by requests of their own); the answer streams the
 * agent's frames, the process named in `X-Process-Id`. The process outlives the request: Cloud Run
 * cuts any request after its timeout, and the caller then waits for its exit by id.
 *
 * Cut by the relay itself after `maxMs` too. Cloud Run tells the service neither of a caller gone
 * nor of a request it cut: without it, the relay would hold the agent's stream as long as the
 * process runs, a harness bridge's for its whole session, and the machine would never seem idle.
 */
export async function execRelay(
  sandboxes: Sandboxes,
  name: string,
  {
    request,
    response,
    maxMs = DEFAULT_STREAM_MAX_MS,
  }: { request: IncomingMessage; response: ServerResponse; maxMs?: number },
): Promise<void> {
  const { command, line, rest } = await readCommandLine(request);
  const agent = await sandboxes.agent(name);
  await sandboxes.assertNoSecret(name, [
    command.command,
    command.workingDirectory ?? '',
    ...Object.values(command.env ?? {}),
  ]);
  const call = agent.exec();
  call.request.write(Buffer.concat([line, Buffer.from('\n'), rest]));
  request.pipe(call.request);
  request.resume();
  const answer = await call.response;
  if (answer.statusCode !== 200) throw await errorOf(answer);
  response.writeHead(200, {
    'content-type': 'application/octet-stream',
    'x-process-id': answer.headers['x-process-id'] ?? '',
  });
  // At once: the caller waits for the process's id, and a quiet command writes nothing for long.
  response.flushHeaders();
  // Either side gone, the other is let go. The agent stopping mid-command (restarted, its machine
  // stopping), the answer is cut rather than ended: the caller, its exit frame never coming, then
  // waits for the process by id. The caller gone, the process runs on, its exit kept by id.
  const cut = setTimeout(() => {
    response.destroy();
    answer.destroy();
    call.request.destroy();
  }, maxMs);
  cut.unref();
  try {
    await pipeline(answer, response).catch(() => undefined);
  } finally {
    clearTimeout(cut);
  }
}
