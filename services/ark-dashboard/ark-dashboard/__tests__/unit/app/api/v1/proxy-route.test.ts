import type { NextRequest } from 'next/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { DELETE, GET, PATCH, POST, PUT } from '@/app/api/v1/[...proxy]/route';

vi.mock('next-auth/jwt', () => ({
  getToken: vi.fn().mockResolvedValue(null),
}));

vi.mock('@/lib/auth/auth-config', () => ({
  SESSION_COOKIE_NAME: 'authjs.session-token',
}));

vi.mock('@/lib/auth/refresh-coordinator', () => ({
  isAccessTokenExpiring: vi.fn(() => false),
  refreshAccessToken: vi.fn(),
}));

vi.mock('@/lib/auth/session-cookie', () => ({
  persistSessionToken: vi.fn(),
}));

const mockFetch = vi.fn();
globalThis.fetch = mockFetch;

function makeBackendResponse(init?: {
  status?: number;
  body?: BodyInit | null;
  headers?: HeadersInit;
}): Response {
  // Preserve explicit `body: null` (status 204 forbids a body per the spec).
  const body = init && 'body' in init ? init.body : '{}';
  return new Response(body ?? null, {
    status: init?.status ?? 200,
    statusText: 'OK',
    headers: new Headers(
      init?.headers ?? { 'content-type': 'application/json' },
    ),
  });
}

function makeRequest(
  pathname: string,
  options: {
    method?: string;
    search?: string;
    headers?: Record<string, string>;
    body?: ReadableStream | null;
  } = {},
): NextRequest {
  const search = options.search ?? '';
  const headers = new Headers({
    host: 'example.com',
    ...(options.headers ?? {}),
  });
  return {
    nextUrl: {
      pathname,
      search,
      protocol: 'https:',
    },
    method: options.method ?? 'GET',
    headers,
    body: options.body ?? null,
    signal: new AbortController().signal,
  } as unknown as NextRequest;
}

function makeContext(proxy: string[]) {
  return { params: Promise.resolve({ proxy }) };
}

describe('app/api/v1/[...proxy]/route', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.ARK_API_SERVICE_HOST = 'ark-api';
    process.env.ARK_API_SERVICE_PORT = '80';
    process.env.ARK_API_SERVICE_PROTOCOL = 'http';
    process.env.AUTH_SECRET = 'test-secret';
  });

  afterEach(() => {
    delete process.env.ARK_API_SERVICE_HOST;
    delete process.env.ARK_API_SERVICE_PORT;
    delete process.env.ARK_API_SERVICE_PROTOCOL;
    delete process.env.AUTH_SECRET;
  });

  describe('GET', () => {
    it('proxies to ark-api at /v1/<path> using the configured service env', async () => {
      mockFetch.mockResolvedValueOnce(makeBackendResponse());

      const request = makeRequest('/api/v1/agents', {
        search: '?namespace=default',
      });
      const response = await GET(request, makeContext(['agents']));

      expect(mockFetch).toHaveBeenCalledTimes(1);
      const [url, init] = mockFetch.mock.calls[0];
      expect(url).toBe('http://ark-api:80/v1/agents?namespace=default');
      expect((init as RequestInit).method).toBe('GET');
      expect(response.status).toBe(200);
    });

    it('honours ARK_API_SERVICE_PROTOCOL / HOST / PORT overrides', async () => {
      process.env.ARK_API_SERVICE_PROTOCOL = 'https';
      process.env.ARK_API_SERVICE_HOST = 'backend.internal';
      process.env.ARK_API_SERVICE_PORT = '8443';
      mockFetch.mockResolvedValueOnce(makeBackendResponse());

      await GET(makeRequest('/api/v1/queries'), makeContext(['queries']));

      const [url] = mockFetch.mock.calls[0];
      expect(url).toBe('https://backend.internal:8443/v1/queries');
    });

    it('sets X-Forwarded-* headers and drops the browser Host header', async () => {
      mockFetch.mockResolvedValueOnce(makeBackendResponse());

      await GET(
        makeRequest('/api/v1/agents', { headers: { host: 'mydomain.com' } }),
        makeContext(['agents']),
      );

      const [, init] = mockFetch.mock.calls[0];
      const headers = (init as RequestInit).headers as Headers;
      expect(headers.get('X-Forwarded-Prefix')).toBe('/api');
      expect(headers.get('X-Forwarded-Host')).toBe('mydomain.com');
      expect(headers.get('X-Forwarded-Proto')).toBe('https');
      expect(headers.get('host')).toBeNull();
    });

    it('mints Authorization: Bearer when getToken returns an access_token (SSO mode)', async () => {
      const { getToken } = await import('next-auth/jwt');
      vi.mocked(getToken).mockResolvedValueOnce({
        access_token: 'ya29.abc',
      } as unknown as Awaited<ReturnType<typeof getToken>>);
      mockFetch.mockResolvedValueOnce(makeBackendResponse());

      await GET(makeRequest('/api/v1/agents'), makeContext(['agents']));

      const [, init] = mockFetch.mock.calls[0];
      const headers = (init as RequestInit).headers as Headers;
      expect(headers.get('Authorization')).toBe('Bearer ya29.abc');
    });

    it('omits Authorization when getToken returns null (open mode)', async () => {
      const { getToken } = await import('next-auth/jwt');
      vi.mocked(getToken).mockResolvedValueOnce(null);
      mockFetch.mockResolvedValueOnce(makeBackendResponse());

      await GET(makeRequest('/api/v1/agents'), makeContext(['agents']));

      const [, init] = mockFetch.mock.calls[0];
      const headers = (init as RequestInit).headers as Headers;
      expect(headers.get('Authorization')).toBeNull();
    });

    it('omits Authorization when the token has no access_token', async () => {
      const { getToken } = await import('next-auth/jwt');
      vi.mocked(getToken).mockResolvedValueOnce({
        sub: 'user-123',
      } as unknown as Awaited<ReturnType<typeof getToken>>);
      mockFetch.mockResolvedValueOnce(makeBackendResponse());

      await GET(makeRequest('/api/v1/agents'), makeContext(['agents']));

      const [, init] = mockFetch.mock.calls[0];
      const headers = (init as RequestInit).headers as Headers;
      expect(headers.get('Authorization')).toBeNull();
    });

    it('reads the session cookie under SESSION_COOKIE_NAME (handles __Secure- prefix)', async () => {
      const { getToken } = await import('next-auth/jwt');
      vi.mocked(getToken).mockResolvedValueOnce(null);
      mockFetch.mockResolvedValueOnce(makeBackendResponse());

      await GET(makeRequest('/api/v1/agents'), makeContext(['agents']));

      expect(getToken).toHaveBeenCalledWith(
        expect.objectContaining({
          cookieName: 'authjs.session-token',
          secret: 'test-secret',
        }),
      );
    });

    it('strips hop-by-hop response headers (content-length, transfer-encoding, connection)', async () => {
      mockFetch.mockResolvedValueOnce(
        makeBackendResponse({
          headers: {
            'content-type': 'application/json',
            'content-length': '42',
            'transfer-encoding': 'chunked',
            connection: 'keep-alive',
            'x-custom': 'kept',
          },
        }),
      );

      const response = await GET(
        makeRequest('/api/v1/agents'),
        makeContext(['agents']),
      );

      expect(response.headers.get('content-length')).toBeNull();
      expect(response.headers.get('transfer-encoding')).toBeNull();
      expect(response.headers.get('connection')).toBeNull();
      expect(response.headers.get('content-type')).toBe('application/json');
      expect(response.headers.get('x-custom')).toBe('kept');
    });

    it('returns the YAML export mock for /agents/<name>/export without hitting ark-api', async () => {
      const response = await GET(
        makeRequest('/api/v1/agents/my-agent/export'),
        makeContext(['agents', 'my-agent', 'export']),
      );

      expect(mockFetch).not.toHaveBeenCalled();
      expect(response.status).toBe(200);
      expect(response.headers.get('Content-Type')).toBe('text/yaml');
      expect(response.headers.get('Content-Disposition')).toBe(
        'attachment; filename="my-agent.yaml"',
      );
      const body = await response.text();
      expect(body).toContain('kind: Agent');
      expect(body).toContain('name: my-agent');
    });

    it('returns the right YAML kind for each known resource type', async () => {
      const cases: Array<[string, string]> = [
        ['models', 'kind: Model'],
        ['secrets', 'kind: Secret'],
        ['teams', 'kind: Team'],
        ['mcp-servers', 'kind: MCPServer'],
        ['memories', 'kind: Memory'],
        ['workflow-templates', 'kind: WorkflowTemplate'],
      ];
      for (const [resource, expectedKind] of cases) {
        const response = await GET(
          makeRequest(`/api/v1/${resource}/sample/export`),
          makeContext([resource, 'sample', 'export']),
        );
        expect(response.status).toBe(200);
        expect(await response.text()).toContain(expectedKind);
      }
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it('proxies (does not YAML-mock) when the path does not match the export shape', async () => {
      mockFetch.mockResolvedValueOnce(makeBackendResponse());
      await GET(
        makeRequest('/api/v1/agents/export'),
        makeContext(['agents', 'export']),
      );
      expect(mockFetch).toHaveBeenCalledTimes(1);
      const [url] = mockFetch.mock.calls[0];
      expect(url).toBe('http://ark-api:80/v1/agents/export');
    });
  });

  describe('write methods', () => {
    it.each([
      ['POST', POST],
      ['PUT', PUT],
      ['PATCH', PATCH],
    ] as const)(
      'proxies %s with request body and duplex: half',
      async (method, handler) => {
        mockFetch.mockResolvedValueOnce(makeBackendResponse());
        const body = new ReadableStream();

        await handler(
          makeRequest('/api/v1/queries', { method, body }),
          makeContext(['queries']),
        );

        expect(mockFetch).toHaveBeenCalledTimes(1);
        const [url, init] = mockFetch.mock.calls[0];
        expect(url).toBe('http://ark-api:80/v1/queries');
        const fetchInit = init as RequestInit & { duplex?: 'half' };
        expect(fetchInit.method).toBe(method);
        expect(fetchInit.body).toBe(body);
        expect(fetchInit.duplex).toBe('half');
      },
    );

    it('DELETE proxies and does NOT attach a body or duplex flag', async () => {
      mockFetch.mockResolvedValueOnce(
        makeBackendResponse({ status: 204, body: null }),
      );

      const response = await DELETE(
        makeRequest('/api/v1/agents/foo', { method: 'DELETE' }),
        makeContext(['agents', 'foo']),
      );

      const [url, init] = mockFetch.mock.calls[0];
      expect(url).toBe('http://ark-api:80/v1/agents/foo');
      const fetchInit = init as RequestInit & { duplex?: string };
      expect(fetchInit.method).toBe('DELETE');
      expect(fetchInit.body).toBeUndefined();
      expect(fetchInit.duplex).toBeUndefined();
      expect(response.status).toBe(204);
    });

    it('GET never attaches a body even if request.body is non-null', async () => {
      mockFetch.mockResolvedValueOnce(makeBackendResponse());

      await GET(
        makeRequest('/api/v1/agents', {
          method: 'GET',
          body: new ReadableStream(),
        }),
        makeContext(['agents']),
      );

      const [, init] = mockFetch.mock.calls[0];
      const fetchInit = init as RequestInit & { duplex?: string };
      expect(fetchInit.body).toBeUndefined();
      expect(fetchInit.duplex).toBeUndefined();
    });
  });

  describe('backend failure handling', () => {
    it('returns a structured 502 when the backend fetch throws (e.g. ECONNREFUSED)', async () => {
      const consoleError = vi
        .spyOn(console, 'error')
        .mockImplementation(() => {});
      const cause = new TypeError('fetch failed');
      mockFetch.mockRejectedValueOnce(cause);

      const response = await GET(
        makeRequest('/api/v1/agents'),
        makeContext(['agents']),
      );

      expect(response.status).toBe(502);
      const body = await response.json();
      expect(body).toEqual({
        error: 'backend unavailable',
        detail: 'fetch failed',
      });
      expect(consoleError).toHaveBeenCalledWith(
        '[proxy] ark-api request failed',
        expect.objectContaining({
          target: 'http://ark-api:80/v1/agents',
          method: 'GET',
          timedOut: false,
          cause,
        }),
      );
      consoleError.mockRestore();
    });

    it('returns 504 when the request exceeds ARK_API_PROXY_TIMEOUT_MS', async () => {
      const consoleError = vi
        .spyOn(console, 'error')
        .mockImplementation(() => {});
      process.env.ARK_API_PROXY_TIMEOUT_MS = '1';
      // Never resolve on its own; reject only once the combined abort fires.
      mockFetch.mockImplementationOnce(
        (_url: string, init: RequestInit) =>
          new Promise((_resolve, reject) => {
            init.signal?.addEventListener('abort', () =>
              reject((init.signal as AbortSignal).reason),
            );
          }),
      );

      const response = await GET(
        makeRequest('/api/v1/agents'),
        makeContext(['agents']),
      );

      expect(response.status).toBe(504);
      const body = await response.json();
      expect(body.error).toBe('backend timeout');
      expect(consoleError).toHaveBeenCalledWith(
        '[proxy] ark-api request failed',
        expect.objectContaining({ timedOut: true }),
      );
      delete process.env.ARK_API_PROXY_TIMEOUT_MS;
      consoleError.mockRestore();
    });

    it('keeps an event stream open past ARK_API_PROXY_TIMEOUT_MS', async () => {
      process.env.ARK_API_PROXY_TIMEOUT_MS = '20';
      const encoder = new TextEncoder();
      let backendSignal: AbortSignal | undefined;
      mockFetch.mockImplementationOnce((_url: string, init: RequestInit) => {
        backendSignal = init.signal ?? undefined;
        const body = new ReadableStream<Uint8Array>({
          async start(controller) {
            controller.enqueue(encoder.encode('data: first\n\n'));
            await new Promise(resolve => setTimeout(resolve, 60));
            controller.enqueue(encoder.encode('data: second\n\n'));
            controller.close();
          },
        });
        return Promise.resolve(
          makeBackendResponse({
            body,
            headers: { 'content-type': 'text/event-stream' },
          }),
        );
      });

      const response = await GET(
        makeRequest('/api/v1/broker/chunks', { search: '?watch=true' }),
        makeContext(['broker', 'chunks']),
      );

      expect(await response.text()).toBe('data: first\n\ndata: second\n\n');
      expect(backendSignal?.aborted).toBe(false);
      delete process.env.ARK_API_PROXY_TIMEOUT_MS;
    });

    it('delivers a JSON body that streams past ARK_API_PROXY_TIMEOUT_MS', async () => {
      process.env.ARK_API_PROXY_TIMEOUT_MS = '20';
      const encoder = new TextEncoder();
      let backendSignal: AbortSignal | undefined;
      mockFetch.mockImplementationOnce((_url: string, init: RequestInit) => {
        backendSignal = init.signal ?? undefined;
        const body = new ReadableStream<Uint8Array>({
          async start(controller) {
            controller.enqueue(encoder.encode('{"items":['));
            await new Promise(resolve => setTimeout(resolve, 60));
            controller.enqueue(encoder.encode(']}'));
            controller.close();
          },
        });
        return Promise.resolve(makeBackendResponse({ body }));
      });

      const response = await GET(
        makeRequest('/api/v1/queries'),
        makeContext(['queries']),
      );

      expect(await response.text()).toBe('{"items":[]}');
      expect(backendSignal?.aborted).toBe(false);
      delete process.env.ARK_API_PROXY_TIMEOUT_MS;
    });

    it('closes the backend event stream when the client disconnects', async () => {
      const client = new AbortController();
      const request = makeRequest('/api/v1/broker/chunks', {
        search: '?watch=true',
      });
      Object.defineProperty(request, 'signal', { value: client.signal });
      let backendSignal: AbortSignal | undefined;
      mockFetch.mockImplementationOnce((_url: string, init: RequestInit) => {
        backendSignal = init.signal ?? undefined;
        return Promise.resolve(
          makeBackendResponse({
            body: new ReadableStream<Uint8Array>(),
            headers: { 'content-type': 'text/event-stream' },
          }),
        );
      });

      await GET(request, makeContext(['broker', 'chunks']));
      client.abort();

      expect(backendSignal?.aborted).toBe(true);
    });

    it('rethrows (does not return 502) when the client aborted the request', async () => {
      const controller = new AbortController();
      controller.abort();
      const request = makeRequest('/api/v1/agents');
      Object.defineProperty(request, 'signal', { value: controller.signal });
      const cause = new DOMException('aborted', 'AbortError');
      mockFetch.mockRejectedValueOnce(cause);

      await expect(GET(request, makeContext(['agents']))).rejects.toBe(cause);
    });
  });

  describe('response passthrough', () => {
    it('forwards the backend status code', async () => {
      mockFetch.mockResolvedValueOnce(makeBackendResponse({ status: 422 }));

      const response = await POST(
        makeRequest('/api/v1/queries', { method: 'POST' }),
        makeContext(['queries']),
      );

      expect(response.status).toBe(422);
    });

    it('forwards the backend response body', async () => {
      mockFetch.mockResolvedValueOnce(
        makeBackendResponse({ body: '{"items":[]}' }),
      );

      const response = await GET(
        makeRequest('/api/v1/agents'),
        makeContext(['agents']),
      );

      expect(await response.text()).toBe('{"items":[]}');
    });
  });

  describe('access token refresh', () => {
    const staleToken = {
      access_token: 'stale-access-token',
      refresh_token: 'refresh-token-a',
      expires_at: 1_700_000_000,
    };
    const refreshedToken = {
      access_token: 'fresh-access-token',
      refresh_token: 'refresh-token-b',
      expires_at: 1_700_000_300,
    };

    async function mockSession(token: unknown) {
      const { getToken } = await import('next-auth/jwt');
      vi.mocked(getToken).mockResolvedValueOnce(
        token as Awaited<ReturnType<typeof getToken>>,
      );
    }

    function authorizationOfLastCall(): string | null {
      const [, init] = mockFetch.mock.calls[0];
      return ((init as RequestInit).headers as Headers).get('Authorization');
    }

    it('refreshes and forwards the new bearer when the access token is expiring', async () => {
      const { isAccessTokenExpiring, refreshAccessToken } =
        await import('@/lib/auth/refresh-coordinator');
      await mockSession(staleToken);
      vi.mocked(isAccessTokenExpiring).mockReturnValueOnce(true);
      vi.mocked(refreshAccessToken).mockResolvedValueOnce(refreshedToken);
      mockFetch.mockResolvedValueOnce(makeBackendResponse());

      await GET(makeRequest('/api/v1/agents'), makeContext(['agents']));

      expect(refreshAccessToken).toHaveBeenCalledTimes(1);
      expect(authorizationOfLastCall()).toBe('Bearer fresh-access-token');
    });

    it('persists the refreshed session so the spent refresh token is not replayed', async () => {
      const { isAccessTokenExpiring, refreshAccessToken } =
        await import('@/lib/auth/refresh-coordinator');
      const { persistSessionToken } = await import('@/lib/auth/session-cookie');
      await mockSession(staleToken);
      vi.mocked(isAccessTokenExpiring).mockReturnValueOnce(true);
      vi.mocked(refreshAccessToken).mockResolvedValueOnce(refreshedToken);
      mockFetch.mockResolvedValueOnce(makeBackendResponse());

      await GET(makeRequest('/api/v1/agents'), makeContext(['agents']));

      expect(persistSessionToken).toHaveBeenCalledWith(refreshedToken);
    });

    it('does not refresh while the access token is still valid', async () => {
      const { isAccessTokenExpiring, refreshAccessToken } =
        await import('@/lib/auth/refresh-coordinator');
      const { persistSessionToken } = await import('@/lib/auth/session-cookie');
      await mockSession({ ...staleToken, access_token: 'still-valid' });
      vi.mocked(isAccessTokenExpiring).mockReturnValueOnce(false);
      mockFetch.mockResolvedValueOnce(makeBackendResponse());

      await GET(makeRequest('/api/v1/agents'), makeContext(['agents']));

      expect(refreshAccessToken).not.toHaveBeenCalled();
      expect(persistSessionToken).not.toHaveBeenCalled();
      expect(authorizationOfLastCall()).toBe('Bearer still-valid');
    });

    it('still proxies with the stale bearer when the refresh fails', async () => {
      const { isAccessTokenExpiring, refreshAccessToken } =
        await import('@/lib/auth/refresh-coordinator');
      const { persistSessionToken } = await import('@/lib/auth/session-cookie');
      const { TokenRefreshError } = await import('@/lib/auth/token-manager');
      const consoleError = vi
        .spyOn(console, 'error')
        .mockImplementation(() => {});
      await mockSession(staleToken);
      vi.mocked(isAccessTokenExpiring).mockReturnValueOnce(true);
      vi.mocked(refreshAccessToken).mockRejectedValueOnce(
        new TokenRefreshError('invalid_grant'),
      );
      mockFetch.mockResolvedValueOnce(makeBackendResponse());

      const response = await GET(
        makeRequest('/api/v1/agents'),
        makeContext(['agents']),
      );

      expect(response.status).toBe(200);
      expect(authorizationOfLastCall()).toBe('Bearer stale-access-token');
      expect(persistSessionToken).not.toHaveBeenCalled();
      expect(consoleError).toHaveBeenCalledWith(
        expect.stringContaining('invalid_grant'),
        expect.anything(),
      );
      consoleError.mockRestore();
    });

    it('does not attempt a refresh when there is no session (open mode)', async () => {
      const { isAccessTokenExpiring, refreshAccessToken } =
        await import('@/lib/auth/refresh-coordinator');
      await mockSession(null);
      mockFetch.mockResolvedValueOnce(makeBackendResponse());

      await GET(makeRequest('/api/v1/agents'), makeContext(['agents']));

      expect(isAccessTokenExpiring).not.toHaveBeenCalled();
      expect(refreshAccessToken).not.toHaveBeenCalled();
      expect(authorizationOfLastCall()).toBeNull();
    });
  });
});
