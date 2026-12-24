import { JSONRPCMessageSchema, type JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';
import type { Context } from 'hono';

let NON_MCP_PATHS = [
  /^\/(\.well-known|oauth)(\/|$)/,
  /^\/connect\/(portal|plugin)\/[^/]+(\/[^/]+)?\/(oauth|\.well-known)\/./
];

let JSON_RPC_FIELDS = ['jsonrpc', 'id', 'method', 'params', 'result', 'error'];

export type RouteClassification =
  | { kind: 'passthrough' }
  | { kind: 'mcp_get' }
  | { kind: 'mcp_post'; message: JSONRPCMessage }
  | { kind: 'mcp_refused'; status: 400 | 415; code: number; reason: string };

// Passthrough runs no middleware, so only the known OAuth and discovery paths get it. Everything
// else counts as MCP, whatever credentials, encoding or path spelling it uses, because upstream
// may still execute it.
export let classifyRequest = async (c: Context): Promise<RouteClassification> => {
  let { pathname } = new URL(c.req.url);
  if (NON_MCP_PATHS.some(pattern => pattern.test(pathname))) return { kind: 'passthrough' };

  let method = c.req.method;
  if (method === 'GET') return { kind: 'mcp_get' };
  if (method !== 'POST') return { kind: 'passthrough' };

  let body = parseJson(new Uint8Array(await c.req.raw.clone().arrayBuffer()));
  if (body === undefined) {
    if (isCompressed(c.req.header('content-encoding'))) {
      return {
        kind: 'mcp_refused',
        status: 415,
        code: -32600,
        reason: 'compressed request bodies are not supported, send plain JSON'
      };
    }

    return {
      kind: 'mcp_refused',
      status: 400,
      code: -32700,
      reason: 'the request body is not valid JSON'
    };
  }

  if (Array.isArray(body)) {
    return {
      kind: 'mcp_refused',
      status: 400,
      code: -32600,
      reason: 'JSON-RPC batches are not supported, send one message per request'
    };
  }

  let message = toJsonRpcMessage(body);
  if (!message) {
    return {
      kind: 'mcp_refused',
      status: 400,
      code: -32600,
      reason: 'the request body is not a valid JSON-RPC 2.0 message'
    };
  }

  return { kind: 'mcp_post', message };
};

let parseJson = (bytes: Uint8Array): unknown => {
  try {
    return JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return undefined;
  }
};

// The guards middleware relies on (isJSONRPCRequest etc.) use strict schemas, so a message they
// don't recognize would skip a blocking middleware and still be forwarded. Unknown top-level
// fields are dropped, anything else the schema rejects is refused.
let toJsonRpcMessage = (body: unknown): JSONRPCMessage | null => {
  if (!body || typeof body !== 'object') return null;

  let message = Object.fromEntries(
    Object.entries(body).filter(([field]) => JSON_RPC_FIELDS.includes(field))
  );

  return JSONRPCMessageSchema.safeParse(message).success ? (message as JSONRPCMessage) : null;
};

let isCompressed = (contentEncoding: string | undefined): boolean =>
  (contentEncoding ?? '')
    .split(',')
    .some(encoding => !['', 'identity'].includes(encoding.trim().toLowerCase()));
