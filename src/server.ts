import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import type { AuthMode, RateLimitInfo, RequestContext } from './client.js';
import { registerFetchTool } from './tools/fetch.js';
import { registerGetResearchTool, registerResearchTool } from './tools/research.js';
import {
  registerSearchTool,
  runSearchTool,
  SEARCH_TOOL_NAME,
  searchInputObjectSchema,
} from './tools/search.js';

type ServerOptions = {
  apiBaseUrl?: string;
  clientIp?: string;
  onRateLimit?: (info: RateLimitInfo) => void;
  userAgent?: string;
};

export const KEYLESS_GATED_TOOL_ERROR =
  'API key required for this tool. Get a free key at https://app.linkup.so';

export const getServer = (
  apiKey: string,
  mode: AuthMode = 'keyed',
  options: ServerOptions = {},
): McpServer => {
  const server = new McpServer(
    {
      name: 'linkup-mcp-server',
      title: 'Linkup',
      version: '1.0.0',
    },
    {
      capabilities: {},
      instructions: 'Use this server when you need to search the web for information',
    },
  );

  const context: RequestContext = {
    apiBaseUrl: options.apiBaseUrl,
    clientIp: options.clientIp,
    mode,
    onRateLimit: options.onRateLimit,
    userAgent: options.userAgent,
  };

  registerSearchTool(server, apiKey, context);

  if (mode === 'keyless') {
    server.server.setRequestHandler(CallToolRequestSchema, async request => {
      if (request.params.name !== SEARCH_TOOL_NAME) {
        return {
          content: [
            {
              text: KEYLESS_GATED_TOOL_ERROR,
              type: 'text' as const,
            },
          ],
          isError: true,
        };
      }

      const parsed = await searchInputObjectSchema.safeParseAsync(request.params.arguments ?? {});

      if (!parsed.success) {
        const message = parsed.error.issues
          .map(issue => {
            const path = issue.path.length > 0 ? `${issue.path.join('.')}: ` : '';
            return `${path}${issue.message}`;
          })
          .join('; ');

        return {
          content: [
            {
              text: `Input validation error: Invalid arguments for tool ${SEARCH_TOOL_NAME}: ${message}`,
              type: 'text' as const,
            },
          ],
          isError: true,
        };
      }

      return runSearchTool(apiKey, parsed.data, context);
    });

    return server;
  }

  registerResearchTool(server, apiKey, options.apiBaseUrl);
  registerGetResearchTool(server, apiKey, options.apiBaseUrl);
  registerFetchTool(server, apiKey, options.apiBaseUrl);
  return server;
};
