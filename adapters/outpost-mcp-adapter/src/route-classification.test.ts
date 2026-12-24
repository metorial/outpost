import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';
import { classifyRequest } from './route-classification';

let appWithClassifier = () => {
  let app = new Hono();
  app.all('/*', async c => {
    let classification = await classifyRequest(c);
    return c.json(
      classification.kind === 'mcp_post'
        ? { kind: classification.kind, message: classification.message }
        : { kind: classification.kind }
    );
  });
  return app;
};

let gzip = (text: string): Promise<ArrayBuffer> =>
  new Response(
    new Blob([text]).stream().pipeThrough(new CompressionStream('gzip'))
  ).arrayBuffer();

let toolCall = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'danger' } };

let classifyPost = async (
  path: string,
  body: BodyInit | undefined,
  headers: Record<string, string> = { authorization: 'Bearer key' }
) => {
  let res = await appWithClassifier().request(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body
  });
  return res.json();
};

describe('classifyRequest', () => {
  it('forwards discovery requests with no Authorization header', async () => {
    let app = appWithClassifier();
    let res = await app.request('/.well-known/oauth-authorization-server');
    expect(await res.json()).toEqual({ kind: 'passthrough' });
  });

  it.each([
    ['no credentials', '/connect/mcp/sess1'],
    ['a ?token= credential', '/connect/mcp/sess1?token=key'],
    ['a ?key= credential', '/connect/magic/server1?key=key'],
    ['a portal target', '/connect/portal/portal1/target1'],
    ['a portal target named like an OAuth route', '/connect/portal/oauth/token'],
    ['a percent-encoded path', '/%63onnect/mcp/sess1'],
    ['a trailing slash', '/connect/mcp/sess1/']
  ])('intercepts a POST with no Authorization header and %s', async (_name, path) => {
    expect(await classifyPost(path, JSON.stringify(toolCall), {})).toEqual({
      kind: 'mcp_post',
      message: toolCall
    });
  });

  it('intercepts GET on a connect endpoint with no Authorization header', async () => {
    let res = await appWithClassifier().request('/connect/mcp/sess1?token=key');
    expect(await res.json()).toEqual({ kind: 'mcp_get' });
  });

  it.each([
    '/oauth/token',
    '/connect/portal/portal1/oauth/token',
    '/connect/portal/portal1/target1/oauth/register',
    '/connect/plugin/plugin1/oauth/token'
  ])('forwards a compressed OAuth request to %s', async path => {
    expect(
      await classifyPost(path, await gzip('grant_type=client_credentials'), {
        authorization: 'Basic ' + btoa('client:secret'),
        'content-encoding': 'gzip'
      })
    ).toEqual({ kind: 'passthrough' });
  });

  it.each([
    ['a batch', JSON.stringify([toolCall])],
    ['an empty batch', '[]'],
    ['no jsonrpc version', JSON.stringify({ ...toolCall, jsonrpc: undefined })],
    ['a fractional id', JSON.stringify({ ...toolCall, id: 1.5 })],
    ['a null id', JSON.stringify({ ...toolCall, id: null })],
    ['a body that is not JSON', 'nope'],
    ['an empty body', undefined]
  ])('refuses %s on a connect endpoint', async (_name, body) => {
    expect(await classifyPost('/connect/mcp/sess1', body)).toEqual({ kind: 'mcp_refused' });
    expect(await classifyPost('/%63onnect/mcp/sess1', body)).toEqual({ kind: 'mcp_refused' });
  });

  it('refuses a compressed body on a connect endpoint', async () => {
    expect(
      await classifyPost('/connect/mcp/sess1', await gzip(JSON.stringify(toolCall)), {
        authorization: 'Bearer key',
        'content-encoding': 'gzip'
      })
    ).toEqual({ kind: 'mcp_refused' });
  });

  it('drops unknown top-level fields so the strict message guards still match', async () => {
    expect(
      await classifyPost('/connect/mcp/sess1', JSON.stringify({ ...toolCall, extra: 1 }))
    ).toEqual({ kind: 'mcp_post', message: toolCall });
  });

  it('intercepts GET when Authorization is present', async () => {
    let app = appWithClassifier();
    let res = await app.request('/connect/mcp/sess1', {
      headers: { authorization: 'Bearer key' }
    });
    expect(await res.json()).toEqual({ kind: 'mcp_get' });
  });

  it('intercepts a POST with a valid JSON-RPC body when Authorization is present', async () => {
    let app = appWithClassifier();
    let message = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: {} };
    let res = await app.request('/connect/mcp/sess1', {
      method: 'POST',
      headers: { authorization: 'Bearer key', 'content-type': 'application/json' },
      body: JSON.stringify(message)
    });
    expect(await res.json()).toEqual({ kind: 'mcp_post', message });
  });

  it('falls back to passthrough for a POST whose body is not JSON-RPC, even with Authorization set', async () => {
    // e.g. an /oauth/token exchange using client_secret_basic
    let app = appWithClassifier();
    let res = await app.request('/oauth/token', {
      method: 'POST',
      headers: {
        authorization: 'Basic ' + btoa('client:secret'),
        'content-type': 'application/x-www-form-urlencoded'
      },
      body: 'grant_type=authorization_code&code=abc'
    });
    expect(await res.json()).toEqual({ kind: 'passthrough' });
  });

  it('falls back to passthrough for a POST whose body is JSON but not JSON-RPC shaped', async () => {
    let app = appWithClassifier();
    let res = await app.request('/oauth/register', {
      method: 'POST',
      headers: { authorization: 'Bearer key', 'content-type': 'application/json' },
      body: JSON.stringify({ redirect_uris: ['https://example.com'] })
    });
    expect(await res.json()).toEqual({ kind: 'passthrough' });
  });

  it('forwards DELETE regardless of Authorization', async () => {
    let app = appWithClassifier();
    let res = await app.request('/connect/mcp/sess1', {
      method: 'DELETE',
      headers: { authorization: 'Bearer key' }
    });
    expect(await res.json()).toEqual({ kind: 'passthrough' });
  });
});
