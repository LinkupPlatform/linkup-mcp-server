import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { SearchDepth } from 'linkup-sdk';
import { z } from 'zod';
import {
  type AuthMode,
  executeKeylessLinkupSearch,
  type RequestContext,
  type SearchRequestParams,
  safeExecuteLinkupMethod,
} from '../client.js';

export const SEARCH_TOOL_NAME = 'linkup-search';

const KEYLESS_MAX_RESULTS_CAP = 8;

const searchInputSchemaShape = {
  depth: z
    .enum(['flash', 'fast', 'standard', 'deep'])
    .default('fast')
    .describe(
      'Search depth. "flash": lowest latency (~hundreds of ms). "fast": higher-quality one-shot retrieval (~1s, recommended default). "standard": single-pass agentic search for multi-topic queries. "deep": multi-iteration search for maximum coverage and multi-hop workflows.',
    ),
  excludeDomains: z
    .array(z.string())
    .optional()
    .describe(
      'A list of domains to exclude from search results, e.g. ["reddit.com", "quora.com"]. Results from these domains will be filtered out.',
    ),
  fromDate: z.iso
    .date()
    .optional()
    .describe(
      'Filter results to only include content published on or after this date. Format: YYYY-MM-DD.',
    ),
  includeDomains: z
    .array(z.string())
    .optional()
    .describe(
      'A list of domains to restrict search results to, e.g. ["bbc.com", "reuters.com"]. Only results from these domains will be returned. Max 100 domains.',
    ),
  includeImages: z
    .boolean()
    .default(false)
    .describe(
      'Allows you to receive image results alongside text results in your search responses. When set to true, Linkup will return relevant images related to your query, each with a URL and metadata.',
    ),
  maxResults: z
    .number()
    .int()
    .positive()
    .optional()
    .describe('Maximum number of results to return.'),
  query: z
    .string()
    .describe(
      'Natural language search query. Full questions work best, e.g., "How does the new EU AI Act affect startups?"',
    ),
  toDate: z.iso
    .date()
    .optional()
    .describe(
      'Filter results to only include content published on or before this date. Format: YYYY-MM-DD.',
    ),
};

export const searchInputObjectSchema = z.object(searchInputSchemaShape);

type SearchToolInput = z.infer<typeof searchInputObjectSchema>;

function resolveSearchParams(input: SearchToolInput, mode: AuthMode): SearchRequestParams {
  const isKeyless = mode === 'keyless';
  const depth: SearchDepth = isKeyless ? (input.depth === 'flash' ? 'flash' : 'fast') : input.depth;
  const includeImages = isKeyless ? false : input.includeImages;
  const maxResults = isKeyless
    ? Math.min(input.maxResults ?? KEYLESS_MAX_RESULTS_CAP, KEYLESS_MAX_RESULTS_CAP)
    : input.maxResults;

  return {
    depth,
    excludeDomains: input.excludeDomains,
    fromDate: input.fromDate ? new Date(input.fromDate) : undefined,
    includeDomains: input.includeDomains,
    includeImages,
    maxResults,
    outputType: 'searchResults',
    query: input.query,
    toDate: input.toDate ? new Date(input.toDate) : undefined,
  };
}

export async function runSearchTool(
  apiKey: string,
  input: SearchToolInput,
  context: RequestContext,
) {
  const params = resolveSearchParams(input, context.mode);

  if (context.mode === 'keyless') {
    const results = await executeKeylessLinkupSearch(apiKey, params, context);

    if ('isError' in results) {
      return results;
    }

    return {
      content: [
        {
          text: JSON.stringify(results, null, 2),
          type: 'text' as const,
        },
      ],
    };
  }

  return safeExecuteLinkupMethod(
    apiKey,
    async client => {
      const results = await client.search(params);

      return {
        content: [
          {
            text: JSON.stringify(results, null, 2),
            type: 'text' as const,
          },
        ],
      };
    },
    context.apiBaseUrl,
  );
}

export function registerSearchTool(server: McpServer, apiKey: string, context: RequestContext) {
  server.registerTool(
    SEARCH_TOOL_NAME,
    {
      description:
        'Search the web in real time using Linkup to retrieve current information, facts, and news from trusted sources. Use this tool for: real-time data (weather, stocks, sports scores, events), breaking news, current events, recent research, product information, up-to-date prices, schedules, and any information not available in your knowledge base. Returns comprehensive content from the most relevant sources.',
      inputSchema: searchInputSchemaShape,
      title: 'Linkup web search',
    },
    async input => runSearchTool(apiKey, input, context),
  );
}
