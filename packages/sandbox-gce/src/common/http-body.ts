import type { HarnessV1RequestTransformation } from '@ai-sdk/harness';
import type { IncomingMessage } from 'node:http';

import { HttpError } from './http-error.js';

/** A JSON body larger than this is refused: a command's input goes after it, unparsed. */
const MAX_JSON_BYTES = 1 << 20;

type Json = Record<string, unknown>;

const invalid = (message: string): HttpError => new HttpError(400, message);

/** The request's JSON body, an object; `{}` when it has none. */
export async function readJson(request: IncomingMessage): Promise<Json> {
  return parseObject((await readBytes(request, MAX_JSON_BYTES)).toString() || '{}');
}

/** The request's body as it came, `max` bytes at most. */
export async function readBytes(request: IncomingMessage, max: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > max) throw new HttpError(413, 'The request body is too large.');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

/** Where a write starts in the input of a process: the `offset` of the query. */
export function offsetOf(request: IncomingMessage): number {
  const offset = new URL(request.url ?? '/', 'http://service').searchParams.get('offset') ?? '';
  if (!/^\d+$/.test(offset) || !Number.isSafeInteger(Number(offset))) {
    throw invalid('`offset` must be a whole number of bytes.');
  }
  return Number(offset);
}

/** `text` as a JSON object. */
export function parseObject(text: string): Json {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw invalid('The request body is not JSON.');
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw invalid('The request body is not a JSON object.');
  }
  return value as Json;
}

export function optionalString(body: Json, field: string): string | undefined {
  const value = body[field];
  if (value === undefined) return undefined;
  if (typeof value !== 'string') throw invalid(`\`${field}\` must be a string.`);
  return value;
}

export function optionalBoolean(body: Json, field: string): boolean | undefined {
  const value = body[field];
  if (value === undefined) return undefined;
  if (typeof value !== 'boolean') throw invalid(`\`${field}\` must be a boolean.`);
  return value;
}

export function optionalPositiveInteger(body: Json, field: string): number | undefined {
  const value = body[field];
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
    throw invalid(`\`${field}\` must be a positive integer.`);
  }
  return value;
}

export function requiredString(body: Json, field: string): string {
  const value = optionalString(body, field);
  if (value === undefined) throw invalid(`\`${field}\` is required.`);
  return value;
}

export function stringList(body: Json, field: string): string[] | undefined {
  const value = body[field];
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || !value.every((item) => typeof item === 'string')) {
    throw invalid(`\`${field}\` must be an array of strings.`);
  }
  return value;
}

export function stringRecord(body: Json, field: string): Record<string, string> | undefined {
  const value = body[field];
  if (value === undefined) return undefined;
  const valid =
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    Object.values(value).every((item) => typeof item === 'string');
  if (!valid) throw invalid(`\`${field}\` must be an object of strings.`);
  return value as Record<string, string>;
}

/** The request transformations of the body: their host and the headers they set are checked. */
export function transformationList(body: Json): HarnessV1RequestTransformation[] {
  const value = body['transformations'];
  if (!Array.isArray(value)) throw invalid('`transformations` must be an array.');
  return value.map((item: unknown, index) => {
    const { match, transform } = (item ?? {}) as { match?: Json; transform?: Json };
    if (
      typeof match?.['host'] !== 'string' ||
      stringRecord(transform ?? {}, 'headers') === undefined
    ) {
      throw invalid(
        `\`transformations[${index}]\` needs a \`match.host\` and \`transform.headers\`.`,
      );
    }
    return item as HarnessV1RequestTransformation;
  });
}
