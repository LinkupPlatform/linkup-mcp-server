import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import express, { type Express, type Request, type Response } from 'express';
import type { AuthMode, RateLimitInfo } from './client.js';
import { getServer } from './server.js';

export type ApiKeyResolution =
  | { apiKey: string; errorMessage?: never; mode: AuthMode }
  | { apiKey?: never; errorMessage: string; mode?: never };

export type AppConfig = {
  apiBaseUrl?: string;
  keylessApiKey?: string;
  trustProxy?: string;
};

const PORT = Number(process.env.PORT ?? 2121);

function firstHeaderValue(value: string | string[] | undefined): string | undefined {
  const raw = Array.isArray(value) ? value[0] : value;
  const trimmed = raw?.trim();

  return trimmed && trimmed.length > 0 ? trimmed : undefined;
}

function normalizeIp(ip: string): string {
  const ipv4MappedMatch = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(ip);

  return ipv4MappedMatch ? ipv4MappedMatch[1] : ip;
}

export function parseTrustProxy(value: string | undefined): boolean | number | string {
  const trimmed = value?.trim();

  if (!trimmed) {
    return 1;
  }

  const lower = trimmed.toLowerCase();

  if (lower === 'true') {
    return true;
  }

  if (lower === 'false') {
    return false;
  }

  if (/^\d+$/.test(trimmed)) {
    return Number(trimmed);
  }

  return trimmed;
}

export function extractClientIp(req: Request): string | undefined {
  const xClientIp = firstHeaderValue(req.headers['x-client-ip']);

  if (xClientIp) {
    return normalizeIp(xClientIp);
  }

  const reqIp = req.ip?.trim();

  if (reqIp) {
    return normalizeIp(reqIp);
  }

  const remoteAddress = req.socket?.remoteAddress?.trim();

  return remoteAddress ? normalizeIp(remoteAddress) : undefined;
}

export function resolveApiKey(
  req: Request,
  keylessApiKey: string | undefined = process.env.LINKUP_KEYLESS_API_KEY,
): ApiKeyResolution {
  const authorization = req.headers.authorization?.trim();

  if (authorization) {
    const [scheme, token, ...rest] = authorization.split(/\s+/);

    if (scheme?.toLowerCase() !== 'bearer' || !token || rest.length > 0) {
      return {
        errorMessage: 'Authorization header must use the Bearer scheme.',
      };
    }

    return { apiKey: token, mode: 'keyed' };
  }

  const apiKey = req.query.apiKey;

  if (typeof apiKey === 'string' && apiKey.trim().length > 0) {
    return { apiKey: apiKey.trim(), mode: 'keyed' };
  }

  const normalizedKeylessKey = keylessApiKey?.trim();

  if (normalizedKeylessKey) {
    return { apiKey: normalizedKeylessKey, mode: 'keyless' };
  }

  return { errorMessage: 'API key is required.' };
}

async function handleTransportRequest(
  transport: StreamableHTTPServerTransport,
  req: Request,
  res: Response,
  getRateLimit: () => RateLimitInfo | undefined,
): Promise<void> {
  const originalWriteHead = res.writeHead.bind(res);
  const originalWrite = res.write.bind(res);
  const originalEnd = res.end.bind(res);
  const originalFlushHeaders = res.flushHeaders.bind(res);

  res.writeHead = ((...args: Parameters<Response['writeHead']>) => {
    if (getRateLimit()) {
      return res;
    }
    return originalWriteHead(...args);
  }) as Response['writeHead'];

  res.write = ((...args: Parameters<Response['write']>) => {
    if (getRateLimit()) {
      return true;
    }
    return originalWrite(...args);
  }) as Response['write'];

  res.end = ((...args: Parameters<Response['end']>) => {
    if (getRateLimit()) {
      return res;
    }
    return originalEnd(...args);
  }) as Response['end'];

  res.flushHeaders = (() => {
    if (getRateLimit()) {
      return;
    }
    originalFlushHeaders();
  }) as Response['flushHeaders'];

  try {
    await transport.handleRequest(req, res, req.body);
  } finally {
    res.writeHead = originalWriteHead;
    res.write = originalWrite;
    res.end = originalEnd;
    res.flushHeaders = originalFlushHeaders;
  }
}

export function createApp(config: AppConfig = {}): Express {
  const app = express();
  const trustProxy = 'trustProxy' in config ? config.trustProxy : process.env.TRUST_PROXY;

  app.set('trust proxy', parseTrustProxy(trustProxy));
  app.use(express.json());

  app.post('/mcp', async (req: Request, res: Response) => {
    try {
      const keylessApiKey =
        'keylessApiKey' in config ? config.keylessApiKey : process.env.LINKUP_KEYLESS_API_KEY;
      const apiKeyResolution = resolveApiKey(req, keylessApiKey);

      if (!apiKeyResolution.apiKey) {
        return res.status(401).json({
          error: {
            code: -32000,
            message: apiKeyResolution.errorMessage,
          },
          id: null,
          jsonrpc: '2.0',
        });
      }

      const isKeyless = apiKeyResolution.mode === 'keyless';
      const transport = new StreamableHTTPServerTransport(
        isKeyless
          ? {
              enableJsonResponse: true,
              sessionIdGenerator: undefined,
            }
          : {
              sessionIdGenerator: undefined,
            },
      );

      res.on('close', () => {
        void transport.close();
      });

      const apiBaseUrl = 'apiBaseUrl' in config ? config.apiBaseUrl : undefined;

      if (!isKeyless) {
        const server = getServer(apiKeyResolution.apiKey, 'keyed', { apiBaseUrl });

        await server.connect(transport);
        await transport.handleRequest(req, res, req.body);
        return;
      }

      let rateLimitInfo: RateLimitInfo | undefined;
      const server = getServer(apiKeyResolution.apiKey, 'keyless', {
        apiBaseUrl,
        clientIp: extractClientIp(req),
        onRateLimit: info => {
          rateLimitInfo = info;
        },
        userAgent: firstHeaderValue(req.headers['user-agent']),
      });

      await server.connect(transport);
      await handleTransportRequest(transport, req, res, () => rateLimitInfo);

      if (rateLimitInfo && !res.headersSent) {
        if (rateLimitInfo.retryAfter) {
          res.setHeader('Retry-After', rateLimitInfo.retryAfter);
        }

        return res.status(429).json({
          error: {
            code: -32000,
            message: rateLimitInfo.message,
          },
          id: null,
          jsonrpc: '2.0',
        });
      }
    } catch (error) {
      console.error('Error handling MCP request:', error);
      if (!res.headersSent) {
        res.status(500).json({
          error: {
            code: -32603,
            message: 'Internal server error',
          },
          id: null,
          jsonrpc: '2.0',
        });
      }
    }
  });

  app.get('/mcp', async (_req: Request, res: Response) => {
    res.writeHead(405).end(
      JSON.stringify({
        error: {
          code: -32000,
          message: 'Method not allowed.',
        },
        id: null,
        jsonrpc: '2.0',
      }),
    );
  });

  app.delete('/mcp', async (_req: Request, res: Response) => {
    res.writeHead(405).end(
      JSON.stringify({
        error: {
          code: -32000,
          message: 'Method not allowed.',
        },
        id: null,
        jsonrpc: '2.0',
      }),
    );
  });

  return app;
}

const isMainModule =
  process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMainModule) {
  const app = createApp();

  app.listen(PORT, error => {
    if (error) {
      console.error('Failed to start server:', error);
      process.exit(1);
    }
    console.log(`MCP Streamable HTTP Server listening on port ${PORT}`);
  });

  process.on('SIGINT', async () => {
    console.log('Server shutdown complete');
    process.exit(0);
  });
}
