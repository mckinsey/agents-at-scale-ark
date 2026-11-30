import { beforeEach, describe, expect, it, vi } from 'vitest';

import { apiClient } from '@/lib/api/client';
import { APIError } from '@/lib/api/errors';
import {
  installErrorOf,
  marketplaceInstallsService,
} from '@/lib/services/marketplace-installs';

vi.mock('@/lib/api/client', () => ({
  apiClient: { get: vi.fn(), post: vi.fn() },
}));

const NS = 'team-a';
const BASE = `/api/v1/namespaces/${NS}/marketplace-installs`;
const DIGEST = `sha256:${'a'.repeat(64)}`;

describe('marketplaceInstallsService', () => {
  beforeEach(() => vi.clearAllMocks());

  it('reads the capability of the namespace', async () => {
    vi.mocked(apiClient.get).mockResolvedValueOnce({ enabled: true });
    expect(await marketplaceInstallsService.getCapability(NS)).toEqual({
      enabled: true,
    });
    expect(apiClient.get).toHaveBeenCalledWith(`${BASE}/capability`);
  });

  it('lists the install records of the namespace', async () => {
    vi.mocked(apiClient.get).mockResolvedValueOnce({
      items: [{ release: 'phoenix', state: 'installed', events: [] }],
    });
    const records = await marketplaceInstallsService.list(NS);
    expect(apiClient.get).toHaveBeenCalledWith(BASE);
    expect(records).toEqual([
      { release: 'phoenix', state: 'installed', events: [] },
    ]);
  });

  it('reads one record by catalogue name and source', async () => {
    vi.mocked(apiClient.get).mockResolvedValueOnce({
      release: 'kyc',
      state: 'failed',
      events: [],
    });
    await marketplaceInstallsService.get(NS, 'KYC Agent', 'internal');
    expect(apiClient.get).toHaveBeenCalledWith(`${BASE}/KYC%20Agent`, {
      params: { source: 'internal' },
    });
  });

  it('asks for a preview with the source', async () => {
    vi.mocked(apiClient.post).mockResolvedValueOnce({});
    await marketplaceInstallsService.preview(NS, 'phoenix', 'official');
    expect(apiClient.post).toHaveBeenCalledWith(`${BASE}/phoenix/preview`, {
      source: 'official',
    });
  });

  it('starts an install with the digest of the preview', async () => {
    vi.mocked(apiClient.post).mockResolvedValueOnce({});
    await marketplaceInstallsService.start(NS, 'phoenix', 'official', DIGEST);
    expect(apiClient.post).toHaveBeenCalledWith(`${BASE}/phoenix`, {
      source: 'official',
      digest: DIGEST,
    });
  });

  it('keeps the namespace in the path', async () => {
    vi.mocked(apiClient.get).mockResolvedValueOnce({ items: [] });
    await marketplaceInstallsService.list('other-ns');
    expect(apiClient.get).toHaveBeenCalledWith(
      '/api/v1/namespaces/other-ns/marketplace-installs',
    );
  });
});

describe('installErrorOf', () => {
  it('reads code, message and record from the error body', () => {
    const record = { release: 'phoenix', state: 'installed', events: [] };
    const error = new APIError('conflict', 409, {
      detail: {
        code: 'already-installed',
        message: 'phoenix is installed',
        record,
      },
    });
    expect(installErrorOf(error)).toEqual({
      code: 'already-installed',
      message: 'phoenix is installed',
      status: 409,
      record,
    });
  });

  it('leaves the record out when the server sends null', () => {
    const error = new APIError('busy', 503, {
      detail: { code: 'busy', message: 'try again', record: null },
    });
    expect(installErrorOf(error)).toEqual({
      code: 'busy',
      message: 'try again',
      status: 503,
      record: undefined,
    });
  });

  it('turns a FastAPI validation body into a message without a code', () => {
    const error = new APIError('Unprocessable', 422, {
      detail: [{ loc: ['body', 'digest'], msg: 'String should match pattern' }],
    });
    expect(installErrorOf(error)).toEqual({
      message: 'String should match pattern',
      status: 422,
    });
  });

  it('falls back to the error message for other bodies', () => {
    expect(installErrorOf(new APIError('Bad gateway', 502, '<html>'))).toEqual({
      message: 'Bad gateway',
      status: 502,
    });
  });

  it('handles network errors and unknown values', () => {
    expect(installErrorOf(new Error('Failed to fetch'))).toEqual({
      message: 'Failed to fetch',
    });
    expect(installErrorOf('boom')).toEqual({
      message: 'An unexpected error occurred',
    });
  });
});
