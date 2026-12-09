import type { NextRequest } from 'next/server';
import { NextResponse } from 'next/server';

import { getArkApiAuthHeaders } from '@/lib/auth/server-auth-headers';

interface RouteContext {
  params: Promise<{ proxy: string[] }>;
}

interface BackendFetchOptions extends RequestInit {
  duplex?: 'half';
}

const MOCK_EXPORT_TEMPLATES: Record<string, (name: string) => string> = {
  agents: (name) => `apiVersion: v1alpha1
kind: Agent
metadata:
  name: ${name}
  namespace: default
spec:
  model: openai-gpt-4
  prompt: |
    You are a helpful assistant.
  tools:
    - type: "Tool"
      name: "calculator"`,
  models: (name) => `apiVersion: v1alpha1
kind: Model
metadata:
  name: ${name}
  namespace: default
spec:
  provider: openai
  endpoint: https://api.openai.com/v1
  model: gpt-4
  parameters:
    temperature: 0.7
    maxTokens: 2000`,
  secrets: (name) => `apiVersion: v1
kind: Secret
metadata:
  name: ${name}
  namespace: default
type: Opaque
data:
  # Secret values are not exported for security reasons
  key: <REDACTED>`,
  teams: (name) => `apiVersion: v1alpha1
kind: Team
metadata:
  name: ${name}
  namespace: default
spec:
  agents:
    - name: agent-1
    - name: agent-2
  hierarchy:
    type: flat`,
  'mcp-servers': (name) => `apiVersion: v1alpha1
kind: MCPServer
metadata:
  name: ${name}
  namespace: default
spec:
  image: mcpserver/github:latest
  port: 3000
  env:
    - name: GITHUB_TOKEN
      valueFrom:
        secretKeyRef:
          name: github-credentials
          key: token`,
  memories: (name) => `apiVersion: v1alpha1
kind: Memory
metadata:
  name: ${name}
  namespace: default
spec:
  type: vector
  provider: pgvector
  capacity: 1000`,
  'workflow-templates': (name) => `apiVersion: v1alpha1
kind: WorkflowTemplate
metadata:
  name: ${name}
  namespace: default
spec:
  steps:
    - name: step1
      agent: agent-1
      input: "Process data"
    - name: step2
      agent: agent-2
      dependsOn: [step1]`,
};

function generateYAML(resourceType: string, resourceName: string): string {
  const template = MOCK_EXPORT_TEMPLATES[resourceType];
  return template
    ? template(resourceName)
    : `# ${resourceType} - ${resourceName}\n# No template available`;
}

function backendBaseUrl(): string {
  const host = process.env.ARK_API_SERVICE_HOST || 'localhost';
  const port = process.env.ARK_API_SERVICE_PORT || '8000';
  const protocol = process.env.ARK_API_SERVICE_PROTOCOL || 'http';
  return `${protocol}://${host}:${port}`;
}

function isEventStream(response: Response): boolean {
  return (response.headers.get('content-type') ?? '').startsWith(
    'text/event-stream',
  );
}

function proxyTimeoutMs(): number {
  const parsed = Number(process.env.ARK_API_PROXY_TIMEOUT_MS);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 30_000;
}

async function proxyToArkApi(
  request: NextRequest,
  proxyPath: string[],
): Promise<Response> {
  const backendPath = `/v1/${proxyPath.join('/')}`;
  const targetUrl = `${backendBaseUrl()}${backendPath}${request.nextUrl.search}`;

  // Mint a bearer for ark-api from the NextAuth session JWT. In open mode the
  // cookie is absent, so getArkApiAuthHeaders returns no Authorization header —
  // matching the prior in-process middleware (proxy.ts before commit
  // b16307122) so SSO deployments keep authenticating against ark-api.
  const authHeaders = await getArkApiAuthHeaders(request);

  const headers = new Headers(request.headers);
  headers.set('X-Forwarded-Prefix', '/api');
  const hostHeader = request.headers.get('host');
  if (hostHeader) {
    headers.set('X-Forwarded-Host', hostHeader);
  }
  headers.set('X-Forwarded-Proto', request.nextUrl.protocol.slice(0, -1));
  // The dashboard pod talks to ark-api on its cluster Service; drop the
  // browser-side Host header so the backend sees the right authority.
  headers.delete('host');

  for (const [key, value] of Object.entries(authHeaders)) {
    headers.set(key, value);
  }

  // Bound the backend call so a hung ark-api can't pile requests up in Node's
  // queue and exhaust the dashboard process. Abort on either a client
  // disconnect (request.signal) or the timeout, whichever fires first. An
  // event stream is meant to stay open, so its timeout stops once the headers
  // arrive; aborting later would cut the stream mid-body.
  const timeout = new AbortController();
  const timer = setTimeout(
    () =>
      timeout.abort(new DOMException('ark-api proxy timeout', 'TimeoutError')),
    proxyTimeoutMs(),
  );
  const fetchOptions: BackendFetchOptions = {
    method: request.method,
    headers,
    signal: AbortSignal.any([request.signal, timeout.signal]),
  };

  if (request.body && request.method !== 'GET' && request.method !== 'HEAD') {
    fetchOptions.body = request.body;
    fetchOptions.duplex = 'half';
  }

  let backendResponse: Response;
  try {
    backendResponse = await fetch(targetUrl, fetchOptions);
  } catch (error) {
    clearTimeout(timer);
    // The client went away; nothing to return to.
    if (request.signal.aborted) {
      throw error;
    }
    // Surface the real cause here so it isn't buried under auth.js's blanket
    // JWTSessionError wrapper, which has nothing to do with the failure.
    const timedOut = timeout.signal.aborted;
    console.error('[proxy] ark-api request failed', {
      target: targetUrl,
      method: request.method,
      timedOut,
      cause: error,
    });
    return NextResponse.json(
      {
        error: timedOut ? 'backend timeout' : 'backend unavailable',
        detail: error instanceof Error ? error.message : String(error),
      },
      { status: timedOut ? 504 : 502 },
    );
  }

  if (isEventStream(backendResponse)) {
    clearTimeout(timer);
  }

  const responseHeaders = new Headers(backendResponse.headers);
  // Hop-by-hop and content-length headers can confuse Next.js's response
  // pipeline when the body is streamed back; let Node recompute them.
  responseHeaders.delete('content-length');
  responseHeaders.delete('transfer-encoding');
  responseHeaders.delete('connection');

  return new Response(backendResponse.body, {
    status: backendResponse.status,
    statusText: backendResponse.statusText,
    headers: responseHeaders,
  });
}

export async function GET(
  request: NextRequest,
  context: RouteContext,
): Promise<Response> {
  const params = await context.params;
  const path = params.proxy.join('/');

  const exportMatch = path.match(
    /^(agents|models|secrets|teams|mcp-servers|memories|workflow-templates)\/(.+)\/export$/,
  );

  if (exportMatch) {
    const [, resourceType, resourceName] = exportMatch;
    const yaml = generateYAML(resourceType, resourceName);

    return new NextResponse(yaml, {
      status: 200,
      headers: {
        'Content-Type': 'text/yaml',
        'Content-Disposition': `attachment; filename="${resourceName}.yaml"`,
      },
    });
  }

  return proxyToArkApi(request, params.proxy);
}

export async function POST(
  request: NextRequest,
  context: RouteContext,
): Promise<Response> {
  const params = await context.params;
  return proxyToArkApi(request, params.proxy);
}

export async function PUT(
  request: NextRequest,
  context: RouteContext,
): Promise<Response> {
  const params = await context.params;
  return proxyToArkApi(request, params.proxy);
}

export async function PATCH(
  request: NextRequest,
  context: RouteContext,
): Promise<Response> {
  const params = await context.params;
  return proxyToArkApi(request, params.proxy);
}

export async function DELETE(
  request: NextRequest,
  context: RouteContext,
): Promise<Response> {
  const params = await context.params;
  return proxyToArkApi(request, params.proxy);
}
