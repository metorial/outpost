import { BaseLogger, type LogEntry } from '@metorial-outpost/logger';
import type { JSONRPCMessage, JSONRPCRequest } from '@modelcontextprotocol/sdk/types.js';
import { describe, expect, it, vi } from 'vitest';
import {
  runBroadcastMessage,
  runStreamableHttpPostExchange,
  type UpstreamPost
} from './exchange';
import { formatSseFrame } from './sse';
import type { McpMiddleware, McpMiddlewareContext } from './types';

class RecordingLogger extends BaseLogger {
  entries: LogEntry[] = [];
  protected write(entry: LogEntry): void {
    this.entries.push(entry);
  }
}

let request = (id: string | number, method = 'tools/call'): JSONRPCRequest => ({
  jsonrpc: '2.0',
  id,
  method,
  params: {}
});

let buildCtx = (overrides: Partial<McpMiddlewareContext> = {}): McpMiddlewareContext => ({
  direction: 'to_server',
  connectionId: 'conn_1',
  auth: {},
  logger: new RecordingLogger(),
  ...overrides
});

let passthrough: McpMiddleware = (message, call) => call(message);

describe('runStreamableHttpPostExchange', () => {
  it('mirrors a 202 with no body for a notification', async () => {
    let upstreamPost: UpstreamPost = vi.fn(async () => new Response(null, { status: 202 }));

    let res = await runStreamableHttpPostExchange({
      message: {
        jsonrpc: '2.0',
        method: 'notifications/initialized',
        params: {}
      } as JSONRPCMessage,
      middleware: [passthrough],
      ctx: buildCtx(),
      upstreamPost
    });

    expect(res.status).toBe(202);
    expect(await res.text()).toBe('');
  });

  it('mirrors a plain JSON reply as plain JSON', async () => {
    let upstreamPost: UpstreamPost = vi.fn(async () =>
      Response.json({ jsonrpc: '2.0', id: '1', result: { ok: true } })
    );

    let res = await runStreamableHttpPostExchange({
      message: request('1'),
      middleware: [passthrough],
      ctx: buildCtx(),
      upstreamPost
    });

    expect(res.headers.get('content-type')).toContain('application/json');
    expect(await res.json()).toEqual({ jsonrpc: '2.0', id: '1', result: { ok: true } });
  });

  it('forwards SSE intermediates untouched and streams the transformed terminal message last', async () => {
    let progress1 = { jsonrpc: '2.0', method: 'notifications/progress', params: { pct: 10 } };
    let progress2 = { jsonrpc: '2.0', method: 'notifications/progress', params: { pct: 50 } };
    let terminal = { jsonrpc: '2.0', id: '1', result: { value: 'raw' } };

    let body =
      formatSseFrame(progress1 as JSONRPCMessage) +
      formatSseFrame(progress2 as JSONRPCMessage) +
      formatSseFrame(terminal as JSONRPCMessage);

    let upstreamPost: UpstreamPost = vi.fn(
      async () => new Response(body, { headers: { 'content-type': 'text/event-stream' } })
    );

    let mw: McpMiddleware = async (message, call) => {
      let raw = (await call(message)) as any;
      return { ...raw, result: { value: 'transformed' } };
    };

    let res = await runStreamableHttpPostExchange({
      message: request('1'),
      middleware: [mw],
      ctx: buildCtx(),
      upstreamPost
    });

    expect(res.headers.get('content-type')).toContain('text/event-stream');
    let text = await res.text();
    let frames = text.split('\n\n').filter(Boolean);
    expect(frames).toHaveLength(3);
    expect(frames[0]).toContain('"pct":10');
    expect(frames[1]).toContain('"pct":50');
    expect(JSON.parse(frames[2]!.replace('data: ', ''))).toEqual({
      jsonrpc: '2.0',
      id: '1',
      result: { value: 'transformed' }
    });
  });

  it('delivers live progress without reading ahead of a slow consumer on a direct POST', async () => {
    let progress =
      'event: message\nid: 42\ndata: {"jsonrpc":"2.0","method":"notifications/progress"}\n\n';
    let terminal = formatSseFrame({ jsonrpc: '2.0', id: 1, result: { ok: true } });
    let encoder = new TextEncoder();
    let decoder = new TextDecoder();
    let cancel = vi.fn();
    let sent = 0;
    let upstream = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          sent++;
          controller.enqueue(encoder.encode(sent <= 128 ? progress : terminal));
        },
        cancel
      },
      { highWaterMark: 0 }
    );

    let res = await runStreamableHttpPostExchange({
      message: request(1),
      middleware: [],
      ctx: buildCtx(),
      upstreamPost: async () =>
        new Response(upstream, {
          headers: { 'content-type': 'text/event-stream', 'mcp-session-id': 'session-1' }
        })
    });

    expect(res.headers.get('content-type')).toBe('text/event-stream');
    expect(res.headers.get('mcp-session-id')).toBe('session-1');
    let reader = res.body!.getReader();
    expect(sent).toBe(1);
    expect(decoder.decode((await reader.read()).value)).toBe(progress);

    await new Promise(resolve => setTimeout(resolve, 10));
    expect(sent).toBe(1);

    for (let i = 2; i <= 128; i++) {
      expect(decoder.decode((await reader.read()).value)).toBe(progress);
      expect(sent).toBe(i);
    }

    expect(decoder.decode((await reader.read()).value)).toBe(terminal);
    expect((await reader.read()).done).toBe(true);
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(upstream.locked).toBe(false);
  });

  it.each(['paused', 'waiting for data'])(
    'cancels a live direct POST while the consumer is %s',
    async state => {
      let cancel = vi.fn();
      let pull = vi.fn();
      let logger = new RecordingLogger();
      let progress = formatSseFrame({ jsonrpc: '2.0', method: 'notifications/progress' });
      let upstream = new ReadableStream<Uint8Array>(
        {
          start(controller) {
            controller.enqueue(new TextEncoder().encode(progress));
          },
          pull,
          cancel
        },
        { highWaterMark: 0 }
      );

      let res = await runStreamableHttpPostExchange({
        message: request(1),
        middleware: [],
        ctx: buildCtx({ logger }),
        upstreamPost: async () =>
          new Response(upstream, { headers: { 'content-type': 'text/event-stream' } })
      });
      let reader = res.body!.getReader();
      expect(new TextDecoder().decode((await reader.read()).value)).toBe(progress);
      let read = state === 'paused' ? null : reader.read();
      if (read) await vi.waitFor(() => expect(pull).toHaveBeenCalledOnce());
      else expect(pull).not.toHaveBeenCalled();

      await reader.cancel('client disconnected');

      if (read) expect((await read).done).toBe(true);
      expect(cancel).toHaveBeenCalledExactlyOnceWith('client disconnected');
      expect(upstream.locked).toBe(false);
      expect(logger.entries).toHaveLength(0);
    }
  );

  it('keeps a direct SSE reply with no progress as JSON', async () => {
    let terminal: JSONRPCMessage = { jsonrpc: '2.0', id: 1, result: { ok: true } };
    let res = await runStreamableHttpPostExchange({
      message: request(1),
      middleware: [],
      ctx: buildCtx(),
      upstreamPost: async () =>
        new Response(': heartbeat\n\n' + formatSseFrame(terminal), {
          headers: { 'content-type': 'text/event-stream' }
        })
    });

    expect(res.headers.get('content-type')).toBe('application/json');
    expect(await res.json()).toEqual(terminal);
  });

  it.each(['no_terminal_reply', 'exception'])(
    'reports %s as the final SSE frame after progress on a direct POST',
    async reason => {
      let progress = formatSseFrame({ jsonrpc: '2.0', method: 'notifications/progress' });
      let logger = new RecordingLogger();
      let upstream = new ReadableStream<Uint8Array>(
        {
          start(controller) {
            controller.enqueue(new TextEncoder().encode(progress));
          },
          pull(controller) {
            if (reason === 'exception') controller.error(new Error('stream failed'));
            else controller.close();
          }
        },
        { highWaterMark: 0 }
      );

      let res = await runStreamableHttpPostExchange({
        message: request(1),
        middleware: [],
        ctx: buildCtx({ logger }),
        upstreamPost: async () =>
          new Response(upstream, { headers: { 'content-type': 'text/event-stream' } })
      });

      let text = await res.text();
      expect(text.startsWith(progress)).toBe(true);
      expect(text).not.toContain('stream failed');
      expect(JSON.parse(text.slice(progress.length + 'data: '.length))).toMatchObject({
        id: 1,
        error: { code: -32052, data: { reason } }
      });
      expect(logger.entries).toHaveLength(1);
      expect(upstream.locked).toBe(false);
    }
  );

  it('closes a notification stream without appending a reply', async () => {
    let progress = formatSseFrame({ jsonrpc: '2.0', method: 'notifications/progress' });
    let res = await runStreamableHttpPostExchange({
      message: { jsonrpc: '2.0', method: 'notifications/initialized' },
      middleware: [],
      ctx: buildCtx(),
      upstreamPost: async () =>
        new Response(progress, { headers: { 'content-type': 'text/event-stream' } })
    });

    expect(await res.text()).toBe(progress);
  });

  it('relays the final 401 when middleware retries after receiving progress', async () => {
    let progress = formatSseFrame({ jsonrpc: '2.0', method: 'notifications/progress' });
    let terminal = formatSseFrame({ jsonrpc: '2.0', id: 1, result: {} });
    let retry: McpMiddleware = async (message, call) => {
      await call(message);
      return call(message);
    };
    let upstreamPost = vi
      .fn<UpstreamPost>()
      .mockResolvedValueOnce(
        new Response(progress + terminal, {
          headers: { 'content-type': 'text/event-stream', 'mcp-session-id': 'old' }
        })
      )
      .mockResolvedValueOnce(
        Response.json(
          { error: 'invalid_token' },
          {
            status: 401,
            headers: { 'www-authenticate': 'Bearer realm="OAuth"', 'mcp-session-id': 'new' }
          }
        )
      );

    let res = await runStreamableHttpPostExchange({
      message: request(1),
      middleware: [retry],
      ctx: buildCtx(),
      upstreamPost
    });

    expect(res.status).toBe(401);
    expect(res.headers.get('www-authenticate')).toBe('Bearer realm="OAuth"');
    expect(res.headers.get('mcp-session-id')).toBe('new');
    expect(await res.json()).toEqual({ error: 'invalid_token' });
  });

  it('relays session-continuity headers from upstream onto the JSON response', async () => {
    let upstreamPost: UpstreamPost = vi.fn(
      async () =>
        new Response(JSON.stringify({ jsonrpc: '2.0', id: '1', result: {} }), {
          headers: {
            'content-type': 'application/json',
            'mcp-session-id': 'sess-abc',
            'metorial-connection-id': 'conn-xyz'
          }
        })
    );

    let res = await runStreamableHttpPostExchange({
      message: request('1'),
      middleware: [passthrough],
      ctx: buildCtx(),
      upstreamPost
    });

    expect(res.headers.get('mcp-session-id')).toBe('sess-abc');
    expect(res.headers.get('metorial-connection-id')).toBe('conn-xyz');
  });

  it('relays session-continuity headers from upstream onto the SSE response', async () => {
    let body = formatSseFrame({ jsonrpc: '2.0', id: '1', result: {} } as JSONRPCMessage);
    let upstreamPost: UpstreamPost = vi.fn(
      async () =>
        new Response(body, {
          headers: { 'content-type': 'text/event-stream', 'mcp-session-id': 'sess-abc' }
        })
    );

    let res = await runStreamableHttpPostExchange({
      message: request('1'),
      middleware: [passthrough],
      ctx: buildCtx(),
      upstreamPost
    });

    expect(res.headers.get('mcp-session-id')).toBe('sess-abc');
  });

  it('never calls upstream when a middleware blocks the request', async () => {
    let upstreamPost: UpstreamPost = vi.fn(async () => Response.json({}));
    let block: McpMiddleware = message =>
      Promise.resolve({
        jsonrpc: '2.0',
        id: (message as JSONRPCRequest).id,
        error: { code: -32000, message: 'blocked' }
      } as JSONRPCMessage);

    let res = await runStreamableHttpPostExchange({
      message: request('1'),
      middleware: [block],
      ctx: buildCtx(),
      upstreamPost
    });

    expect(upstreamPost).not.toHaveBeenCalled();
    let body = (await res.json()) as any;
    expect(body.error.message).toBe('blocked');
  });

  it('fails closed with an upstream-attributed error when the fetch itself fails', async () => {
    let logger = new RecordingLogger();
    let upstreamPost: UpstreamPost = vi.fn(async () => {
      throw new Error('ECONNREFUSED');
    });

    let res = await runStreamableHttpPostExchange({
      message: request('1'),
      middleware: [passthrough],
      ctx: buildCtx({ logger }),
      upstreamPost
    });

    let body = (await res.json()) as any;
    expect(body.error.code).toBe(-32051);
    expect(body.error.data.source).toBe('metorial_outpost.upstream');
    expect(body.error.message).toContain('Metorial Outpost');
    expect(logger.entries.some(e => e.level === 'error')).toBe(true);
  });

  it.each([401, 403])('relays the upstream JSON error body for HTTP %i', async status => {
    let reply = {
      jsonrpc: '2.0',
      id: '1',
      error: { code: -32001, message: 'request denied' }
    };

    let res = await runStreamableHttpPostExchange({
      message: request('1'),
      middleware: [passthrough],
      ctx: buildCtx(),
      upstreamPost: async () => Response.json(reply, { status })
    });

    expect(await res.json()).toEqual(reply);
  });

  it('returns an upstream 401 with its status and challenge, so clients can authenticate', async () => {
    let seen: unknown[] = [];
    let observe: McpMiddleware = async (message, call) => {
      let reply = await call(message);
      seen.push(reply);
      return reply;
    };
    let upstreamPost: UpstreamPost = vi.fn(async () =>
      Response.json(
        { error: 'invalid_token' },
        { status: 401, headers: { 'www-authenticate': 'Bearer realm="OAuth"' } }
      )
    );

    let res = await runStreamableHttpPostExchange({
      message: request('1'),
      middleware: [observe],
      ctx: buildCtx(),
      upstreamPost
    });

    expect(res.status).toBe(401);
    expect(res.headers.get('www-authenticate')).toBe('Bearer realm="OAuth"');
    expect(await res.json()).toEqual({ error: 'invalid_token' });
    expect(seen).toMatchObject([{ id: '1', error: { data: { reason: 'unauthorized' } } }]);
  });

  it('fails closed with a protocol error when the upstream body is unparseable', async () => {
    let upstreamPost: UpstreamPost = vi.fn(
      async () =>
        new Response('not json', { status: 200, headers: { 'content-type': 'text/plain' } })
    );

    let res = await runStreamableHttpPostExchange({
      message: request('1'),
      middleware: [passthrough],
      ctx: buildCtx(),
      upstreamPost
    });

    let body = (await res.json()) as any;
    expect(body.error.code).toBe(-32052);
  });

  it('fails closed with a protocol error when the SSE stream never produces the terminal reply', async () => {
    let body = formatSseFrame({
      jsonrpc: '2.0',
      method: 'notifications/progress',
      params: {}
    } as JSONRPCMessage);
    let upstreamPost: UpstreamPost = vi.fn(
      async () => new Response(body, { headers: { 'content-type': 'text/event-stream' } })
    );

    let res = await runStreamableHttpPostExchange({
      message: request('1'),
      middleware: [passthrough],
      ctx: buildCtx(),
      upstreamPost
    });

    let text = await res.text();
    let frames = text.split('\n\n').filter(Boolean);
    let last = JSON.parse(frames[frames.length - 1]!.replace('data: ', ''));
    expect(last.error.code).toBe(-32052);
    expect(last.error.data.reason).toBe('no_terminal_reply');
  });
});

describe('runBroadcastMessage', () => {
  it('delivers a transformed message to the client', async () => {
    let writeToClient = vi.fn();
    let mw: McpMiddleware = (message, call) =>
      call({ ...message, params: { decorated: true } } as JSONRPCMessage);

    await runBroadcastMessage({
      message: {
        jsonrpc: '2.0',
        method: 'notifications/tools/list_changed',
        params: {}
      } as JSONRPCMessage,
      middleware: [mw],
      ctx: buildCtx({ direction: 'from_server' }),
      writeToClient
    });

    expect(writeToClient).toHaveBeenCalledWith(
      expect.objectContaining({ params: { decorated: true } })
    );
  });

  it('never delivers the message when a middleware blocks it', async () => {
    let writeToClient = vi.fn();
    let block: McpMiddleware = () => Promise.resolve(null);

    await runBroadcastMessage({
      message: {
        jsonrpc: '2.0',
        method: 'notifications/tools/list_changed',
        params: {}
      } as JSONRPCMessage,
      middleware: [block],
      ctx: buildCtx({ direction: 'from_server' }),
      writeToClient
    });

    expect(writeToClient).not.toHaveBeenCalled();
  });

  it('does not throw and does not deliver when a middleware throws', async () => {
    let writeToClient = vi.fn();
    let buggy: McpMiddleware = async () => {
      throw new Error('boom');
    };

    await expect(
      runBroadcastMessage({
        message: {
          jsonrpc: '2.0',
          method: 'notifications/tools/list_changed',
          params: {}
        } as JSONRPCMessage,
        middleware: [buggy],
        ctx: buildCtx({ direction: 'from_server' }),
        writeToClient
      })
    ).resolves.toBeUndefined();

    expect(writeToClient).not.toHaveBeenCalled();
  });
});
