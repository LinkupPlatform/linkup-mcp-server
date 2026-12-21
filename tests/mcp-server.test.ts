import assert from 'node:assert/strict';
import http, { type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
import type { Request } from 'express';
import { KEYLESS_RATE_LIMIT_MESSAGE, resolveApiBaseUrl } from '../src/client.js';
import { createApp, extractClientIp, parseTrustProxy } from '../src/index.js';
import { KEYLESS_GATED_TOOL_ERROR } from '../src/server.js';

type RecordedUpstreamRequest = {
  body: Record<string, unknown>;
  headers: http.IncomingHttpHeaders;
  method: string | undefined;
  url: string | undefined;
};

type UpstreamHandler = (req: RecordedUpstreamRequest, res: ServerResponse<IncomingMessage>) => void;

type JsonRpcResponse = {
  error?: { code: number; message: string };
  id: number | string | null;
  jsonrpc: string;
  result?: {
    content?: Array<{ text: string; type: string }>;
    isError?: boolean;
    protocolVersion?: string;
    serverInfo?: { name: string };
    tools?: Array<{ name: string }>;
  };
};

const KEYLESS_API_KEY = 'keyless-upstream-key';
const USER_API_KEY = 'user-supplied-key';

async function startHttpServer(listener: http.RequestListener): Promise<{
  baseUrl: string;
  close: () => Promise<void>;
}> {
  const server: Server = http.createServer(listener);

  await new Promise<void>(resolve => {
    server.listen(0, '127.0.0.1', () => resolve());
  });

  const address = server.address() as AddressInfo;

  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close(error => {
          if (error) {
            reject(error);
            return;
          }
          resolve();
        });
      }),
  };
}

async function postMcp(
  mcpBaseUrl: string,
  payload: Record<string, unknown>,
  options: {
    headers?: Record<string, string>;
    query?: string;
  } = {},
): Promise<Response> {
  const suffix = options.query ? `?${options.query}` : '';

  return fetch(`${mcpBaseUrl}/mcp${suffix}`, {
    body: JSON.stringify(payload),
    headers: {
      Accept: 'application/json, text/event-stream',
      'Content-Type': 'application/json',
      ...options.headers,
    },
    method: 'POST',
  });
}

async function parseSseJsonRpc(response: Response): Promise<JsonRpcResponse> {
  assert.match(response.headers.get('content-type') ?? '', /text\/event-stream/);
  const raw = await response.text();
  const dataLine = raw
    .split('\n')
    .map(line => line.trim())
    .find(line => line.startsWith('data: '));

  assert.ok(dataLine, `Expected SSE data line in response body, got: ${raw}`);

  return JSON.parse(dataLine.slice('data: '.length)) as JsonRpcResponse;
}

describe('keyless and keyed MCP HTTP server', () => {
  let upstreamRequests: RecordedUpstreamRequest[] = [];
  let nextUpstreamHandler: UpstreamHandler | undefined;
  let upstreamServer: { baseUrl: string; close: () => Promise<void> };
  let mcpServer: { baseUrl: string; close: () => Promise<void> };
  let keyedOnlyMcpServer: { baseUrl: string; close: () => Promise<void> };

  before(async () => {
    upstreamServer = await startHttpServer((req, res) => {
      const chunks: Buffer[] = [];

      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        const rawBody = Buffer.concat(chunks).toString('utf8');
        const parsedBody = rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : {};
        const recorded: RecordedUpstreamRequest = {
          body: parsedBody,
          headers: req.headers,
          method: req.method,
          url: req.url,
        };

        upstreamRequests.push(recorded);

        if (nextUpstreamHandler) {
          const handler = nextUpstreamHandler;
          nextUpstreamHandler = undefined;
          handler(recorded, res);
          return;
        }

        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            results: [
              {
                content: 'Mock search snippet',
                favicon: 'https://example.com/favicon.ico',
                name: 'Example result',
                type: 'text',
                url: 'https://example.com/article',
              },
            ],
          }),
        );
      });
    });

    const app = createApp({
      apiBaseUrl: upstreamServer.baseUrl,
      keylessApiKey: KEYLESS_API_KEY,
      trustProxy: '1',
    });
    mcpServer = await startHttpServer(app);

    const keyedOnlyApp = createApp({
      apiBaseUrl: upstreamServer.baseUrl,
      keylessApiKey: undefined,
      trustProxy: '1',
    });
    keyedOnlyMcpServer = await startHttpServer(keyedOnlyApp);
  });

  after(async () => {
    await Promise.all([mcpServer.close(), keyedOnlyMcpServer.close(), upstreamServer.close()]);
  });

  it('supports stateless keyless tools/call for linkup-search without initialize', async () => {
    upstreamRequests = [];

    const response = await postMcp(mcpServer.baseUrl, {
      id: 1,
      jsonrpc: '2.0',
      method: 'tools/call',
      params: {
        arguments: {
          query: 'latest TypeScript release',
        },
        name: 'linkup-search',
      },
    });

    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type') ?? '', /application\/json/);

    const body = (await response.json()) as JsonRpcResponse;
    assert.equal(body.id, 1);
    assert.equal(body.result?.isError, undefined);
    assert.equal(body.result?.content?.[0]?.type, 'text');
    assert.match(body.result?.content?.[0]?.text ?? '', /Mock search snippet/);

    assert.equal(upstreamRequests.length, 1);
    assert.equal(upstreamRequests[0]?.url, '/v1/search');
    assert.equal(upstreamRequests[0]?.headers.authorization, `Bearer ${KEYLESS_API_KEY}`);
    assert.deepEqual(upstreamRequests[0]?.body, {
      depth: 'fast',
      includeImages: false,
      maxResults: 8,
      outputType: 'searchResults',
      q: 'latest TypeScript release',
    });
  });

  it('passes keyed Authorization: Bearer requests through without keyless caps or X-Linkup-Client-IP', async () => {
    upstreamRequests = [];

    const response = await postMcp(
      mcpServer.baseUrl,
      {
        id: 2,
        jsonrpc: '2.0',
        method: 'tools/call',
        params: {
          arguments: {
            depth: 'deep',
            includeImages: true,
            maxResults: 20,
            query: 'EU AI Act timeline',
          },
          name: 'linkup-search',
        },
      },
      {
        headers: {
          Authorization: `Bearer ${USER_API_KEY}`,
          'User-Agent': 'CustomClient/1.0',
          'X-Client-IP': '198.51.100.42',
        },
      },
    );

    assert.equal(response.status, 200);
    const body = await parseSseJsonRpc(response);
    assert.equal(body.result?.isError, undefined);

    assert.equal(upstreamRequests.length, 1);
    assert.equal(upstreamRequests[0]?.headers.authorization, `Bearer ${USER_API_KEY}`);
    assert.equal(upstreamRequests[0]?.headers['x-linkup-client-ip'], undefined);
    assert.match(upstreamRequests[0]?.headers['user-agent'] ?? '', /^Linkup-JS-SDK\//);
    assert.deepEqual(upstreamRequests[0]?.body, {
      depth: 'deep',
      includeImages: true,
      maxResults: 20,
      outputType: 'searchResults',
      q: 'EU AI Act timeline',
    });
  });

  it('supports keyed requests via ?apiKey query parameter', async () => {
    upstreamRequests = [];

    const response = await postMcp(
      mcpServer.baseUrl,
      {
        id: 3,
        jsonrpc: '2.0',
        method: 'tools/call',
        params: {
          arguments: {
            depth: 'standard',
            maxResults: 12,
            query: 'query param auth test',
          },
          name: 'linkup-search',
        },
      },
      {
        query: `apiKey=${USER_API_KEY}`,
      },
    );

    assert.equal(response.status, 200);
    const body = await parseSseJsonRpc(response);
    assert.equal(body.result?.isError, undefined);
    assert.equal(upstreamRequests.length, 1);
    assert.equal(upstreamRequests[0]?.headers.authorization, `Bearer ${USER_API_KEY}`);
    assert.equal(upstreamRequests[0]?.body.depth, 'standard');
    assert.equal(upstreamRequests[0]?.body.maxResults, 12);
  });

  it('returns 401 when credentials are missing and keyless mode is disabled', async () => {
    const response = await postMcp(keyedOnlyMcpServer.baseUrl, {
      id: 4,
      jsonrpc: '2.0',
      method: 'tools/list',
      params: {},
    });

    assert.equal(response.status, 401);
    const body = (await response.json()) as JsonRpcResponse;
    assert.equal(body.error?.message, 'API key is required.');
  });

  it('exposes only linkup-search in keyless tools/list and all tools in keyed tools/list', async () => {
    const initResponse = await postMcp(mcpServer.baseUrl, {
      id: 10,
      jsonrpc: '2.0',
      method: 'initialize',
      params: {
        capabilities: {},
        clientInfo: { name: 'test-client', version: '1.0.0' },
        protocolVersion: '2025-03-26',
      },
    });
    assert.equal(initResponse.status, 200);
    const initBody = (await initResponse.json()) as JsonRpcResponse;
    assert.equal(initBody.result?.serverInfo?.name, 'linkup-mcp-server');

    const initializedNotification = await postMcp(mcpServer.baseUrl, {
      jsonrpc: '2.0',
      method: 'notifications/initialized',
    });
    assert.equal(initializedNotification.status, 202);

    const keylessListResponse = await postMcp(mcpServer.baseUrl, {
      id: 11,
      jsonrpc: '2.0',
      method: 'tools/list',
      params: {},
    });
    assert.equal(keylessListResponse.status, 200);
    assert.match(keylessListResponse.headers.get('content-type') ?? '', /application\/json/);
    const keylessListBody = (await keylessListResponse.json()) as JsonRpcResponse;
    assert.deepEqual(
      keylessListBody.result?.tools?.map(tool => tool.name),
      ['linkup-search'],
    );

    const keyedListResponse = await postMcp(
      mcpServer.baseUrl,
      {
        id: 12,
        jsonrpc: '2.0',
        method: 'tools/list',
        params: {},
      },
      {
        headers: {
          Authorization: `Bearer ${USER_API_KEY}`,
        },
      },
    );
    assert.equal(keyedListResponse.status, 200);
    const keyedListBody = await parseSseJsonRpc(keyedListResponse);
    assert.deepEqual(keyedListBody.result?.tools?.map(tool => tool.name).sort(), [
      'linkup-fetch',
      'linkup-get-research',
      'linkup-research',
      'linkup-search',
    ]);
  });

  it('returns HTTP 200 isError tool error when gated tools are called in keyless mode', async () => {
    upstreamRequests = [];

    for (const toolName of ['linkup-fetch', 'linkup-research', 'linkup-get-research']) {
      const response = await postMcp(mcpServer.baseUrl, {
        id: toolName,
        jsonrpc: '2.0',
        method: 'tools/call',
        params: {
          arguments: toolName === 'linkup-fetch' ? { url: 'https://example.com' } : {},
          name: toolName,
        },
      });

      assert.equal(response.status, 200);
      const body = (await response.json()) as JsonRpcResponse;
      assert.deepEqual(body.result, {
        content: [
          {
            text: KEYLESS_GATED_TOOL_ERROR,
            type: 'text',
          },
        ],
        isError: true,
      });
    }

    assert.equal(upstreamRequests.length, 0);
  });

  it('clamps keyless linkup-search parameters (depth, outputType, includeImages, maxResults)', async () => {
    const cases: Array<{
      args: Record<string, unknown>;
      expected: { depth: string; includeImages: boolean; maxResults: number; outputType: string };
    }> = [
      {
        args: { query: 'default depth and maxResults' },
        expected: {
          depth: 'fast',
          includeImages: false,
          maxResults: 8,
          outputType: 'searchResults',
        },
      },
      {
        args: { depth: 'flash', maxResults: 5, query: 'explicit flash depth' },
        expected: {
          depth: 'flash',
          includeImages: false,
          maxResults: 5,
          outputType: 'searchResults',
        },
      },
      {
        args: {
          depth: 'standard',
          includeImages: true,
          maxResults: 25,
          outputType: 'sourcedAnswer',
          query: 'clamped standard depth',
        },
        expected: {
          depth: 'fast',
          includeImages: false,
          maxResults: 8,
          outputType: 'searchResults',
        },
      },
      {
        args: {
          depth: 'deep',
          includeImages: true,
          maxResults: 99,
          outputType: 'structured',
          query: 'clamped deep depth',
        },
        expected: {
          depth: 'fast',
          includeImages: false,
          maxResults: 8,
          outputType: 'searchResults',
        },
      },
    ];

    for (const testCase of cases) {
      upstreamRequests = [];

      const response = await postMcp(mcpServer.baseUrl, {
        id: 20,
        jsonrpc: '2.0',
        method: 'tools/call',
        params: {
          arguments: testCase.args,
          name: 'linkup-search',
        },
      });

      assert.equal(response.status, 200);
      assert.equal(upstreamRequests.length, 1);
      assert.equal(upstreamRequests[0]?.body.depth, testCase.expected.depth);
      assert.equal(upstreamRequests[0]?.body.outputType, testCase.expected.outputType);
      assert.equal(upstreamRequests[0]?.body.includeImages, testCase.expected.includeImages);
      assert.equal(upstreamRequests[0]?.body.maxResults, testCase.expected.maxResults);
    }
  });

  it('forwards X-Linkup-Client-IP (x-client-ip > req.ip / socket.remoteAddress) and User-Agent on keyless calls', async () => {
    upstreamRequests = [];

    const gcpLbResponse = await postMcp(
      mcpServer.baseUrl,
      {
        id: 30,
        jsonrpc: '2.0',
        method: 'tools/call',
        params: {
          arguments: { query: 'gcp x-client-ip header test' },
          name: 'linkup-search',
        },
      },
      {
        headers: {
          'CF-Connecting-IP': '198.51.100.10',
          'User-Agent': 'OpenCode/1.2.3',
          'X-Client-IP': ' 203.0.113.42 ',
          'X-Forwarded-For': '192.0.2.99, 10.0.0.1',
        },
      },
    );
    assert.equal(gcpLbResponse.status, 200);
    assert.equal(upstreamRequests[0]?.headers['x-linkup-client-ip'], '203.0.113.42');
    assert.equal(upstreamRequests[0]?.headers['user-agent'], 'OpenCode/1.2.3');

    upstreamRequests = [];

    const spoofedHeadersResponse = await postMcp(
      mcpServer.baseUrl,
      {
        id: 31,
        jsonrpc: '2.0',
        method: 'tools/call',
        params: {
          arguments: { query: 'ignores spoofed cf and leftmost xff headers' },
          name: 'linkup-search',
        },
      },
      {
        headers: {
          'CF-Connecting-IP': '198.51.100.10',
          'User-Agent': 'OpenCode/2.0.0',
          'X-Forwarded-For': '203.0.113.99, 10.0.0.2',
        },
      },
    );
    assert.equal(spoofedHeadersResponse.status, 200);
    assert.equal(upstreamRequests[0]?.headers['x-linkup-client-ip'], '10.0.0.2');
    assert.equal(upstreamRequests[0]?.headers['user-agent'], 'OpenCode/2.0.0');

    upstreamRequests = [];

    const directResponse = await postMcp(
      mcpServer.baseUrl,
      {
        id: 32,
        jsonrpc: '2.0',
        method: 'tools/call',
        params: {
          arguments: { query: 'direct ip fallback test' },
          name: 'linkup-search',
        },
      },
      {
        headers: {
          'User-Agent': 'DirectAgent/0.1',
        },
      },
    );
    assert.equal(directResponse.status, 200);
    assert.equal(upstreamRequests[0]?.headers['x-linkup-client-ip'], '127.0.0.1');
    assert.equal(upstreamRequests[0]?.headers['user-agent'], 'DirectAgent/0.1');
  });

  it('passes through real HTTP 429 and Retry-After with upgrade message when upstream returns 429', async () => {
    nextUpstreamHandler = (_req, res) => {
      res.writeHead(429, {
        'Content-Type': 'application/json',
        'Retry-After': '45',
      });
      res.end(
        JSON.stringify({
          error: {
            code: 'TOO_MANY_REQUESTS',
            message: 'Rate limit exceeded',
          },
          statusCode: 429,
        }),
      );
    };

    const response = await postMcp(mcpServer.baseUrl, {
      id: 40,
      jsonrpc: '2.0',
      method: 'tools/call',
      params: {
        arguments: { query: 'rate limited query' },
        name: 'linkup-search',
      },
    });

    assert.equal(response.status, 429);
    assert.equal(response.headers.get('retry-after'), '45');

    const body = (await response.json()) as JsonRpcResponse;
    assert.equal(body.error?.message, KEYLESS_RATE_LIMIT_MESSAGE);
  });

  it('returns HTTP 429 with default Retry-After when upstream 429 omits Retry-After', async () => {
    nextUpstreamHandler = (_req, res) => {
      res.writeHead(429, {
        'Content-Type': 'application/json',
      });
      res.end(JSON.stringify({ error: { code: 'TOO_MANY_REQUESTS', message: 'Limited' } }));
    };

    const response = await postMcp(mcpServer.baseUrl, {
      id: 41,
      jsonrpc: '2.0',
      method: 'tools/call',
      params: {
        arguments: { query: 'rate limited without header' },
        name: 'linkup-search',
      },
    });

    assert.equal(response.status, 429);
    assert.equal(response.headers.get('retry-after'), '60');
    const body = (await response.json()) as JsonRpcResponse;
    assert.equal(body.error?.message, KEYLESS_RATE_LIMIT_MESSAGE);
  });

  it('returns 401 for malformed Authorization headers even when keyless mode is enabled', async () => {
    const response = await postMcp(
      mcpServer.baseUrl,
      {
        id: 42,
        jsonrpc: '2.0',
        method: 'tools/list',
        params: {},
      },
      {
        headers: {
          Authorization: 'Basic dXNlcjpwYXNz',
        },
      },
    );

    assert.equal(response.status, 401);
    const body = (await response.json()) as JsonRpcResponse;
    assert.equal(body.error?.message, 'Authorization header must use the Bearer scheme.');
  });

  it('returns HTTP 200 MCP tool validation error when keyless linkup-search arguments are invalid', async () => {
    upstreamRequests = [];

    const response = await postMcp(mcpServer.baseUrl, {
      id: 43,
      jsonrpc: '2.0',
      method: 'tools/call',
      params: {
        arguments: {},
        name: 'linkup-search',
      },
    });

    assert.equal(response.status, 200);
    const body = (await response.json()) as JsonRpcResponse;
    assert.equal(body.result?.isError, true);
    assert.match(body.result?.content?.[0]?.text ?? '', /Input validation error/);
    assert.equal(upstreamRequests.length, 0);
  });

  it('preserves main behavior on keyed 429 (SSE HTTP 200 MCP tool error via LinkupClient)', async () => {
    nextUpstreamHandler = (_req, res) => {
      res.writeHead(429, {
        'Content-Type': 'application/json',
        'Retry-After': '15',
      });
      res.end(
        JSON.stringify({
          error: {
            code: 'TOO_MANY_REQUESTS',
            message: 'Keyed rate limit exceeded',
          },
          statusCode: 429,
        }),
      );
    };

    const rateLimitedResponse = await postMcp(
      mcpServer.baseUrl,
      {
        id: 44,
        jsonrpc: '2.0',
        method: 'tools/call',
        params: {
          arguments: { query: 'keyed rate limited' },
          name: 'linkup-search',
        },
      },
      {
        headers: {
          Authorization: `Bearer ${USER_API_KEY}`,
        },
      },
    );

    assert.equal(rateLimitedResponse.status, 200);
    assert.equal(rateLimitedResponse.headers.get('retry-after'), null);
    const rateLimitedBody = await parseSseJsonRpc(rateLimitedResponse);
    assert.equal(rateLimitedBody.result?.isError, true);
    assert.match(rateLimitedBody.result?.content?.[0]?.text ?? '', /Keyed rate limit exceeded/);

    nextUpstreamHandler = (_req, res) => {
      res.writeHead(429, {
        'Content-Type': 'application/json',
      });
      res.end(
        JSON.stringify({
          error: {
            code: 'INSUFFICIENT_FUNDS_CREDITS',
            message: 'You do not have enough credit',
          },
          statusCode: 429,
        }),
      );
    };

    const creditErrorResponse = await postMcp(
      mcpServer.baseUrl,
      {
        id: 45,
        jsonrpc: '2.0',
        method: 'tools/call',
        params: {
          arguments: { query: 'keyed insufficient credits' },
          name: 'linkup-search',
        },
      },
      {
        headers: {
          Authorization: `Bearer ${USER_API_KEY}`,
        },
      },
    );

    assert.equal(creditErrorResponse.status, 200);
    const creditErrorBody = await parseSseJsonRpc(creditErrorResponse);
    assert.equal(creditErrorBody.result?.isError, true);
    assert.match(creditErrorBody.result?.content?.[0]?.text ?? '', /You do not have enough credit/);
  });
});

describe('configuration helpers', () => {
  it('resolves upstream API base URL with /v1 normalization and sensible default', () => {
    assert.equal(resolveApiBaseUrl({}), 'https://api.linkup.so/v1');
    assert.equal(
      resolveApiBaseUrl({ LINKUP_API_BASE_URL: 'https://api.staging.linkup.so' }),
      'https://api.staging.linkup.so/v1',
    );
    assert.equal(
      resolveApiBaseUrl({ LINKUP_API_BASE_URL: 'https://api.staging.linkup.so/v1/' }),
      'https://api.staging.linkup.so/v1',
    );
    assert.equal(
      resolveApiBaseUrl({ LINKUP_BASE_URL: 'https://legacy.linkup.so/v1' }),
      'https://legacy.linkup.so/v1',
    );
  });

  it('parses TRUST_PROXY env values cleanly', () => {
    assert.equal(parseTrustProxy(undefined), 1);
    assert.equal(parseTrustProxy(''), 1);
    assert.equal(parseTrustProxy('true'), true);
    assert.equal(parseTrustProxy('FALSE'), false);
    assert.equal(parseTrustProxy('2'), 2);
    assert.equal(parseTrustProxy('loopback, uniquelocal'), 'loopback, uniquelocal');
  });

  it('extracts client IP from x-client-ip first, then req.ip, then req.socket.remoteAddress', () => {
    const withXClientIp = {
      headers: {
        'cf-connecting-ip': '198.51.100.1',
        'x-client-ip': ' 203.0.113.7 ',
        'x-forwarded-for': '192.0.2.50, 10.0.0.1',
      },
      ip: '10.0.0.1',
      socket: { remoteAddress: '::ffff:127.0.0.1' },
    } as unknown as Request;
    assert.equal(extractClientIp(withXClientIp), '203.0.113.7');

    const withReqIpFallback = {
      headers: {
        'cf-connecting-ip': '198.51.100.1',
        'x-forwarded-for': '192.0.2.50, 10.0.0.1',
      },
      ip: '::ffff:10.0.0.1',
      socket: { remoteAddress: '127.0.0.1' },
    } as unknown as Request;
    assert.equal(extractClientIp(withReqIpFallback), '10.0.0.1');

    const withSocketFallback = {
      headers: {
        'cf-connecting-ip': '198.51.100.1',
        'x-forwarded-for': '192.0.2.50',
      },
      ip: undefined,
      socket: { remoteAddress: '::ffff:198.51.100.25' },
    } as unknown as Request;
    assert.equal(extractClientIp(withSocketFallback), '198.51.100.25');
  });
});
