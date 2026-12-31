import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';
import { runMcpMiddlewareChain } from './chain';
import {
  buildOutpostErrorReply,
  serializeErrorForLog,
  type OutpostErrorReason
} from './errors';
import { expectsReply, messageId } from './message-guards';
import { formatSseFrame, parseSseStream, SSE_CONTENT_TYPE } from './sse';
import type {
  McpForward,
  McpMiddleware,
  McpMiddlewareChainOptions,
  McpMiddlewareContext
} from './types';

export type UpstreamPost = (message: JSONRPCMessage) => Promise<Response>;

export type RunStreamableHttpPostExchangeInput = {
  message: JSONRPCMessage;
  middleware: McpMiddleware[];
  ctx: McpMiddlewareContext;
  upstreamPost: UpstreamPost;
  options?: McpMiddlewareChainOptions;
};

let isEventStream = (contentType: string | null): boolean =>
  !!contentType && contentType.split(';')[0]!.trim() === SSE_CONTENT_TYPE;

let isJson = (contentType: string | null): boolean =>
  !!contentType && contentType.split(';')[0]!.trim() === 'application/json';

let RESPONSE_HEADERS_TO_RELAY = [
  'mcp-session-id',
  'mcp-protocol-version',
  'metorial-session-id',
  'metorial-connection-id',
  'metorial-connection-token'
];

let relayableHeaders = (headers: Headers): [string, string][] =>
  RESPONSE_HEADERS_TO_RELAY.flatMap(name => {
    let value = headers.get(name);
    return value == null ? [] : [[name, value] as [string, string]];
  });

let buildAuthChallenge = async (
  response: Response,
  relayedHeaders: [string, string][]
): Promise<Response> => {
  let headers = new Headers(relayedHeaders);
  for (let name of ['content-type', 'www-authenticate']) {
    let value = response.headers.get(name);
    if (value != null) headers.set(name, value);
  }

  return new Response(await response.text(), { status: response.status, headers });
};

class ExchangeFailure extends Error {
  constructor(
    readonly source: 'upstream' | 'protocol',
    readonly reason: OutpostErrorReason,
    cause?: unknown
  ) {
    super(`mcp exchange failed: ${reason}`, { cause });
  }
}

let exchangeErrorReply = (
  error: unknown,
  sendingMessage: JSONRPCMessage,
  ctx: McpMiddlewareContext
) => {
  let failure =
    error instanceof ExchangeFailure
      ? error
      : new ExchangeFailure('protocol', 'exception', error);

  ctx.logger.error('outpost mcp: exchange with upstream failed', {
    connectionId: ctx.connectionId,
    direction: ctx.direction,
    messageId: messageId(sendingMessage),
    source: failure.source,
    reason: failure.reason,
    error: serializeErrorForLog(failure.cause ?? failure)
  });

  if (!expectsReply(sendingMessage)) return null;

  let id = messageId(sendingMessage);
  if (id === undefined) return null;

  let { message: errorReply } = buildOutpostErrorReply({
    id,
    source: failure.source,
    reason: failure.reason,
    connectionId: ctx.connectionId,
    direction: ctx.direction,
    cause: failure.cause
  });

  return errorReply;
};

let readPostFrames = async function* (
  body: ReadableStream<Uint8Array>,
  expectedId: ReturnType<typeof messageId>
): AsyncGenerator<string, JSONRPCMessage | null> {
  for await (let frame of parseSseStream(body)) {
    let parsed = parseJsonMessage(frame.data);
    if (parsed && expectedId !== undefined && messageId(parsed) === expectedId) return parsed;
    yield frame.raw;
  }

  if (expectedId === undefined) return null;
  throw new ExchangeFailure('protocol', 'no_terminal_reply');
};

let streamDirectPost = async (
  body: ReadableStream<Uint8Array>,
  message: JSONRPCMessage,
  ctx: McpMiddlewareContext,
  headers: [string, string][]
): Promise<Response | JSONRPCMessage | null> => {
  let reader = body.getReader();
  let source = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        let chunk = await reader.read();
        if (chunk.done) controller.close();
        else controller.enqueue(chunk.value);
      }
    },
    { highWaterMark: 0 }
  );

  let frames = readPostFrames(source, messageId(message));
  let cancelled = false;
  let closing: Promise<void> | undefined;
  let stop = (reason?: unknown) => {
    if (!closing) {
      closing = reader.cancel(reason);
      reader.releaseLock();
    }
    return closing;
  };

  let next = async (): Promise<string | JSONRPCMessage | null> => {
    try {
      let frame = await frames.next();
      if (frame.done) void stop().catch(() => {});
      return frame.value;
    } catch (error) {
      void stop().catch(() => {});
      return cancelled ? null : exchangeErrorReply(error, message, ctx);
    }
  };

  let first = await next();
  if (typeof first !== 'string') return first;

  let encoder = new TextEncoder();
  let stream = new ReadableStream<Uint8Array>(
    {
      start(controller) {
        controller.enqueue(encoder.encode(first));
      },
      async pull(controller) {
        let frame = await next();
        if (cancelled) return;
        if (typeof frame === 'string') {
          controller.enqueue(encoder.encode(frame));
          return;
        }

        if (frame) controller.enqueue(encoder.encode(formatSseFrame(frame)));
        controller.close();
      },
      async cancel(reason) {
        cancelled = true;
        await Promise.all([stop(reason), frames.return(null)]);
      }
    },
    { highWaterMark: 0 }
  );

  return new Response(stream, {
    headers: [['content-type', SSE_CONTENT_TYPE], ...headers]
  });
};

export let runStreamableHttpPostExchange = async (
  input: RunStreamableHttpPostExchangeInput
): Promise<Response> => {
  let { message, middleware, ctx, upstreamPost, options } = input;
  let intermediateFrames: string[] = [];
  let direct = middleware.length === 0;
  let directResponse: Response | null = null;
  let relayedHeaders: [string, string][] = [];
  let authChallenge: Response | null = null;

  let send: McpForward = async (sendingMessage: JSONRPCMessage) => {
    authChallenge = null;

    try {
      let response: Response;
      try {
        response = await upstreamPost(sendingMessage);
      } catch (error) {
        throw new ExchangeFailure('upstream', 'unreachable', error);
      }

      relayedHeaders = relayableHeaders(response.headers);

      if (response.status === 401) {
        authChallenge = await buildAuthChallenge(response, relayedHeaders);

        let id = messageId(sendingMessage);
        if (id === undefined || !expectsReply(sendingMessage)) return null;

        return buildOutpostErrorReply({
          id,
          source: 'upstream',
          reason: 'unauthorized',
          connectionId: ctx.connectionId,
          direction: ctx.direction
        }).message;
      }

      if (response.status === 202) return null;

      let contentType = response.headers.get('content-type');

      if (isJson(contentType)) {
        let text = await response.text();
        let parsed = parseJsonMessage(text);
        if (!parsed) throw new ExchangeFailure('protocol', 'unparseable_response');
        return parsed;
      }

      if (isEventStream(contentType) && response.body) {
        if (direct) {
          let reply = await streamDirectPost(
            response.body,
            sendingMessage,
            ctx,
            relayedHeaders
          );
          if (!(reply instanceof Response)) return reply;
          directResponse = reply;
          return null;
        }

        let frames = readPostFrames(response.body, messageId(sendingMessage));
        while (true) {
          let frame = await frames.next();
          if (frame.done) return frame.value;
          intermediateFrames.push(frame.value);
        }
      }

      if (!response.ok) throw new ExchangeFailure('upstream', 'bad_status');

      throw new ExchangeFailure('protocol', 'unparseable_response');
    } catch (error) {
      return exchangeErrorReply(error, sendingMessage, ctx);
    }
  };

  let finalMessage = await runMcpMiddlewareChain({ middleware, message, ctx, send, options });

  if (authChallenge) return authChallenge;

  if (directResponse) return directResponse;

  if (intermediateFrames.length === 0) {
    if (finalMessage == null)
      return new Response(null, { status: 202, headers: relayedHeaders });
    return new Response(JSON.stringify(finalMessage), {
      headers: [['content-type', 'application/json'], ...relayedHeaders]
    });
  }

  let body = intermediateFrames.join('') + (finalMessage ? formatSseFrame(finalMessage) : '');
  return new Response(body, {
    headers: [['content-type', SSE_CONTENT_TYPE], ...relayedHeaders]
  });
};

let parseJsonMessage = (text: string): JSONRPCMessage | null => {
  if (!text.trim()) return null;
  try {
    return JSON.parse(text) as JSONRPCMessage;
  } catch {
    return null;
  }
};

export type RunBroadcastMessageInput = {
  message: JSONRPCMessage;
  middleware: McpMiddleware[];
  ctx: McpMiddlewareContext;
  writeToClient: (message: JSONRPCMessage) => void | Promise<void>;
  options?: McpMiddlewareChainOptions;
};

export let runBroadcastMessage = async (input: RunBroadcastMessageInput): Promise<void> => {
  let send: McpForward = async message => {
    await input.writeToClient(message);
    return null;
  };

  await runMcpMiddlewareChain({
    middleware: input.middleware,
    message: input.message,
    ctx: input.ctx,
    send,
    options: input.options
  });
};
