import { LinkupClient, type SearchDepth, type SearchResults } from 'linkup-sdk';

export type AuthMode = 'keyed' | 'keyless';

export type RateLimitInfo = {
  message: string;
  retryAfter?: string;
};

export type RequestContext = {
  apiBaseUrl?: string;
  clientIp?: string;
  mode: AuthMode;
  onRateLimit?: (info: RateLimitInfo) => void;
  userAgent?: string;
};

export type SearchRequestParams = {
  depth: SearchDepth;
  excludeDomains?: string[];
  fromDate?: Date;
  includeDomains?: string[];
  includeImages?: boolean;
  maxResults?: number;
  outputType: 'searchResults';
  query: string;
  toDate?: Date;
};

type ErrorResponse = {
  content: Array<{ text: string; type: 'text' }>;
  isError: true;
};

export const KEYLESS_RATE_LIMIT_MESSAGE =
  'Free keyless limit reached. Set LINKUP_API_KEY (free key at https://app.linkup.so) for higher limits.';

const DEFAULT_API_BASE_URL = 'https://api.linkup.so';
const DEFAULT_RETRY_AFTER_SECONDS = '60';

function normalizeApiBaseUrl(rawBaseUrl: string): string {
  const trimmed = rawBaseUrl.trim().replace(/\/+$/, '');

  return trimmed.endsWith('/v1') ? trimmed : `${trimmed}/v1`;
}

export function resolveApiBaseUrl(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.LINKUP_API_BASE_URL?.trim() || env.LINKUP_BASE_URL?.trim();

  return normalizeApiBaseUrl(configured || DEFAULT_API_BASE_URL);
}

export async function safeExecuteLinkupMethod<T>(
  apiKey: string,
  fn: (client: LinkupClient) => Promise<T>,
  apiBaseUrl?: string,
): Promise<T | ErrorResponse> {
  try {
    const client = getLinkupClient(apiKey, apiBaseUrl);

    return await fn(client);
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    return createErrorResponse(errorMessage);
  }
}

export async function executeLinkupSearch(
  apiKey: string,
  params: SearchRequestParams,
  context: RequestContext,
): Promise<SearchResults | ErrorResponse> {
  try {
    const baseUrl = context.apiBaseUrl
      ? normalizeApiBaseUrl(context.apiBaseUrl)
      : resolveApiBaseUrl();
    const headers: Record<string, string> = {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
    };

    if (context.mode === 'keyless') {
      if (context.clientIp) {
        headers['X-Linkup-Client-IP'] = context.clientIp;
      }
      if (context.userAgent) {
        headers['User-Agent'] = context.userAgent;
      }
    }

    const body: Record<string, unknown> = {
      depth: params.depth,
      outputType: params.outputType,
      q: params.query,
      ...(params.includeImages !== undefined && { includeImages: params.includeImages }),
      ...(params.includeDomains && { includeDomains: params.includeDomains }),
      ...(params.excludeDomains && { excludeDomains: params.excludeDomains }),
      ...(params.fromDate !== undefined && { fromDate: serializeDate(params.fromDate) }),
      ...(params.toDate !== undefined && { toDate: serializeDate(params.toDate) }),
      ...(params.maxResults !== undefined && { maxResults: params.maxResults }),
    };

    const response = await fetch(`${baseUrl}/search`, {
      body: JSON.stringify(body),
      headers,
      method: 'POST',
    });

    if (response.status === 429) {
      const retryAfter = response.headers.get('retry-after')?.trim() || undefined;

      if (context.mode === 'keyless') {
        context.onRateLimit?.({
          message: KEYLESS_RATE_LIMIT_MESSAGE,
          retryAfter: retryAfter ?? DEFAULT_RETRY_AFTER_SECONDS,
        });
        return createToolErrorResponse(KEYLESS_RATE_LIMIT_MESSAGE);
      }

      const errorMessage = await extractApiErrorMessage(response);

      if (retryAfter) {
        context.onRateLimit?.({
          message: errorMessage,
          retryAfter,
        });
      }

      return createErrorResponse(errorMessage);
    }

    if (!response.ok) {
      const errorMessage = await extractApiErrorMessage(response);
      return createErrorResponse(errorMessage);
    }

    return (await response.json()) as SearchResults;
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    return createErrorResponse(errorMessage);
  }
}

function getLinkupClient(apiKey: string, apiBaseUrl?: string) {
  return new LinkupClient({
    apiKey,
    baseUrl: apiBaseUrl ? normalizeApiBaseUrl(apiBaseUrl) : resolveApiBaseUrl(),
  });
}

function serializeDate(value: Date): string {
  return value.toISOString().slice(0, 10);
}

async function extractApiErrorMessage(response: Response): Promise<string> {
  const text = await response.text().catch(() => '');

  if (text) {
    try {
      const parsed = JSON.parse(text) as {
        error?: { details?: Array<{ message?: string }>; message?: string };
        message?: string;
      };
      const baseMessage = parsed.error?.message ?? parsed.message;

      if (baseMessage) {
        const details = (parsed.error?.details ?? [])
          .map(detail => detail.message)
          .filter((message): message is string => Boolean(message));
        return [baseMessage, ...details].join(' ');
      }
    } catch {
      return text;
    }
  }

  return `HTTP ${response.status} ${response.statusText}`.trim();
}

function createErrorResponse(message: string): ErrorResponse {
  return createToolErrorResponse(`An error occurred while executing Linkup client: ${message}`);
}

function createToolErrorResponse(text: string): ErrorResponse {
  return {
    content: [
      {
        text,
        type: 'text',
      },
    ],
    isError: true,
  };
}
