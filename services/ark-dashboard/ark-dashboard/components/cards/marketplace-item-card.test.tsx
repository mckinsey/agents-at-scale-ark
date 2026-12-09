import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import copy from 'copy-to-clipboard';
import { Provider, createStore } from 'jotai';
import { describe, expect, it, vi, beforeEach } from 'vitest';

import { storedIsMarketplaceInstallEnabledAtom } from '@/atoms/experimental-features';
import { apiClient } from '@/lib/api/client';
import { APIError } from '@/lib/api/errors';
import type { MarketplaceItem } from '@/lib/api/generated/marketplace-types';
import type * as MarketplaceCommands from '@/lib/services/marketplace-commands';
import { buildInstallCommand } from '@/lib/services/marketplace-commands';

import { MarketplaceItemCard } from './marketplace-item-card';

vi.mock('@/lib/services/marketplace-commands', async importOriginal => {
  const actual = await importOriginal<typeof MarketplaceCommands>();
  return { ...actual, buildInstallCommand: vi.fn(actual.buildInstallCommand) };
});
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('@/lib/api/client', async () => ({
  APIError: (await import('@/lib/api/errors')).APIError,
  apiClient: { get: vi.fn(), post: vi.fn() },
}));
vi.mock('@/providers/NamespaceProvider', () => ({
  useNamespace: () => ({
    namespace: 'test-namespace',
    isNamespaceResolved: true,
    isPending: false,
    readOnlyMode: false,
  }),
}));
vi.mock('copy-to-clipboard');

const mockBuildInstallCommand = vi.mocked(buildInstallCommand);
const mockCopy = vi.mocked(copy);

function makeItem(overrides?: Partial<MarketplaceItem>): MarketplaceItem {
  return {
    id: 'test-item',
    name: 'Test Item',
    description: 'A test item',
    shortDescription: 'A test',
    category: 'tools',
    type: 'component',
    version: '1.0.0',
    author: 'Test',
    status: 'available',
    featured: false,
    downloads: 0,
    tags: [],
    createdAt: '2024-01-01',
    updatedAt: '2024-01-01',
    uis: undefined,
    catalog: {
      source: 'agents-at-scale-marketplace',
      sourceUrl:
        'https://raw.githubusercontent.com/mckinsey/agents-at-scale-marketplace/main/marketplace.json',
      name: 'test-item',
      type: 'service',
      chartPath: 'oci://ghcr.io/x/charts/test-item',
      helmReleaseName: 'test-item',
      namespace: 'tools',
      installArgs: ['--create-namespace'],
      installable: true,
    },
    ...overrides,
  };
}

function renderWithProviders(
  ui: React.ReactElement,
  { installFlag = false }: { installFlag?: boolean } = {},
) {
  const store = createStore();
  store.set(storedIsMarketplaceInstallEnabledAtom, installFlag);
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false },
      mutations: { retry: false },
    },
  });
  return render(
    <Provider store={store}>
      <QueryClientProvider client={queryClient}>{ui}</QueryClientProvider>
    </Provider>,
  );
}

function installRequests(): unknown[][] {
  return vi
    .mocked(apiClient.get)
    .mock.calls.filter(([url]) =>
      String(url).includes('/marketplace-installs'),
    );
}

describe('MarketplaceItemCard', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('renders item name and shortDescription', () => {
    renderWithProviders(
      <MarketplaceItemCard item={makeItem()} />,
    );

    expect(screen.getByText('Test Item')).toBeInTheDocument();
    expect(screen.getByText('A test')).toBeInTheDocument();
    expect(screen.getByText('Component')).toBeInTheDocument();
  });

  it('renders version', () => {
    renderWithProviders(
      <MarketplaceItemCard item={makeItem({ version: '2.3.1' })} />,
    );

    expect(screen.getByText('v2.3.1')).toBeInTheDocument();
  });

  it('renders service type badge with Server icon', () => {
    renderWithProviders(
      <MarketplaceItemCard item={makeItem({ type: 'service' })} />,
    );

    expect(screen.getByText('Service')).toBeInTheDocument();
  });

  it('renders Agent text for agents category', () => {
    renderWithProviders(
      <MarketplaceItemCard
        item={makeItem({ category: 'agents', type: 'component' })}
      />,
    );

    expect(screen.getByText('Agent')).toBeInTheDocument();
  });

  it('renders View button for demo items and opens repository URL', () => {
    const spy = vi.spyOn(window, 'open').mockImplementation(() => null);
    const demoUrl = 'https://github.com/example/demo';

    renderWithProviders(
      <MarketplaceItemCard
        item={makeItem({ type: 'demo', repository: demoUrl })}
      />,
    );

    const viewButton = screen.getByRole('button', { name: /view/i });
    expect(viewButton).toBeInTheDocument();
    expect(viewButton).not.toBeDisabled();

    fireEvent.click(viewButton);

    expect(spy).toHaveBeenCalledWith(demoUrl, '_blank', 'noopener,noreferrer');

    spy.mockRestore();
  });

  it('renders up to 3 tags', () => {
    renderWithProviders(
      <MarketplaceItemCard item={makeItem({ tags: ['a', 'b', 'c'] })} />,
    );

    expect(screen.getByText('a')).toBeInTheDocument();
    expect(screen.getByText('b')).toBeInTheDocument();
    expect(screen.getByText('c')).toBeInTheDocument();
  });

  it('shows overflow badge when more than 3 tags', () => {
    renderWithProviders(
      <MarketplaceItemCard
        item={makeItem({ tags: ['a', 'b', 'c', 'd', 'e', 'f'] })}
      />,
    );

    expect(screen.getByText('a')).toBeInTheDocument();
    expect(screen.getByText('c')).toBeInTheDocument();
    expect(screen.getByText('+3')).toBeInTheDocument();
    expect(screen.queryByText('d')).not.toBeInTheDocument();
    expect(screen.queryByText('f')).not.toBeInTheDocument();
  });

  it('opens the command dialog with the commands built from the catalogue', async () => {
    const user = userEvent.setup();
    const item = makeItem();

    renderWithProviders(<MarketplaceItemCard item={item} />);

    await user.click(screen.getByRole('button', { name: /get/i }));

    expect(mockBuildInstallCommand).toHaveBeenCalledWith(
      'test-item',
      item.catalog,
    );
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(screen.getByText('Install test-item')).toBeInTheDocument();
    expect(
      screen.getByText('ark install marketplace/services/test-item'),
    ).toBeInTheDocument();
    expect(
      screen.getByText(
        'helm upgrade --install test-item oci://ghcr.io/x/charts/test-item --namespace tools --create-namespace',
      ),
    ).toBeInTheDocument();
  });

  it('shows an error toast when the item has no install configuration', async () => {
    const user = userEvent.setup();
    const { toast } = await import('sonner');
    const item = makeItem();

    renderWithProviders(
      <MarketplaceItemCard
        item={{ ...item, catalog: { ...item.catalog!, chartPath: undefined } }}
      />,
    );

    await user.click(screen.getByRole('button', { name: /get/i }));

    expect(toast.error).toHaveBeenCalledWith('Failed to install Test Item', {
      description: 'Item does not have installation configuration',
      duration: 8000,
    });
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('shows the validation error of an invalid release name', async () => {
    const user = userEvent.setup();
    const { toast } = await import('sonner');
    const item = makeItem();

    renderWithProviders(
      <MarketplaceItemCard
        item={{
          ...item,
          catalog: { ...item.catalog!, helmReleaseName: 'Bad_Name' },
        }}
      />,
    );

    await user.click(screen.getByRole('button', { name: /get/i }));

    expect(toast.error).toHaveBeenCalledWith(
      'Failed to install Test Item',
      expect.objectContaining({
        description: expect.stringContaining('Validation failed'),
      }),
    );
  });

  it('shows an error toast when the item has no catalogue fields', async () => {
    const user = userEvent.setup();
    const { toast } = await import('sonner');

    renderWithProviders(
      <MarketplaceItemCard item={makeItem({ catalog: undefined })} />,
    );

    await user.click(screen.getByRole('button', { name: /get/i }));

    expect(mockBuildInstallCommand).not.toHaveBeenCalled();
    expect(toast.error).toHaveBeenCalledWith(
      'Failed to install Test Item',
      expect.objectContaining({
        description: 'Item does not have installation configuration',
      }),
    );
  });

  it('disables the button for an installed item', () => {
    renderWithProviders(
      <MarketplaceItemCard item={makeItem({ status: 'installed' })} />,
    );

    expect(screen.getByRole('button', { name: /installed/i })).toBeDisabled();
  });

  describe('with the marketplace install setting off', () => {
    it('sends no request to the install API', async () => {
      const user = userEvent.setup();
      renderWithProviders(<MarketplaceItemCard item={makeItem()} />);

      await user.click(screen.getByRole('button', { name: /get/i }));

      expect(screen.getByRole('dialog')).toBeInTheDocument();
      expect(installRequests()).toHaveLength(0);
      expect(
        screen.queryByText(/not enabled|permission|can't be installed/i),
      ).not.toBeInTheDocument();
    });
  });

  describe('with the marketplace install setting on', () => {
    function mockCapability(response: unknown, records: unknown[] = []) {
      vi.mocked(apiClient.get).mockImplementation(async (url: string) => {
        if (url.endsWith('/marketplace-installs/capability')) {
          if (response instanceof Error) throw response;
          return response;
        }
        if (url.endsWith('/marketplace-installs')) {
          return { items: records };
        }
        return { items: [] };
      });
    }

    function serverRecord(state: string, release = 'test-item') {
      return { release, state, events: [] };
    }

    it('asks for the capability of the namespace', async () => {
      mockCapability({ enabled: true });
      renderWithProviders(<MarketplaceItemCard item={makeItem()} />, {
        installFlag: true,
      });
      await screen.findByRole('button', { name: /install/i });
      expect(apiClient.get).toHaveBeenCalledWith(
        '/api/v1/namespaces/test-namespace/marketplace-installs/capability',
      );
    });

    it.each([
      ['read-only', 'This namespace is read-only.'],
      [
        'api-key-not-supported',
        'Installs need a signed-in user, not an API key.',
      ],
      [
        'impersonation-disabled',
        'Installs need user impersonation, which is turned off.',
      ],
      ['namespace-not-enabled', 'Installs are not enabled in this namespace.'],
      [
        'policy-missing',
        'The install policy for this namespace is missing. Contact the platform team.',
      ],
      [
        'not-permitted',
        'You do not have permission to install in this namespace.',
      ],
    ])('shows the command with the reason %s', async (reason, message) => {
      mockCapability({ enabled: false, reason });
      const user = userEvent.setup();
      renderWithProviders(<MarketplaceItemCard item={makeItem()} />, {
        installFlag: true,
      });
      const get = await screen.findByRole('button', { name: /get/i });
      await waitFor(() => expect(get).toBeEnabled());

      await user.click(get);

      expect(screen.getByText(message)).toBeInTheDocument();
      expect(
        screen.getByText(/helm upgrade --install test-item/),
      ).toBeInTheDocument();
    });

    it('shows a generic reason when the server gives none', async () => {
      mockCapability({ enabled: false });
      const user = userEvent.setup();
      renderWithProviders(<MarketplaceItemCard item={makeItem()} />, {
        installFlag: true,
      });
      const get = await screen.findByRole('button', { name: /get/i });
      await waitFor(() => expect(get).toBeEnabled());

      await user.click(get);

      expect(
        screen.getByText(
          'Could not check whether installs are available in this namespace.',
        ),
      ).toBeInTheDocument();
    });

    it('shows the command for an item not marked installable', async () => {
      mockCapability({ enabled: true });
      const user = userEvent.setup();
      const item = makeItem();
      renderWithProviders(
        <MarketplaceItemCard
          item={{ ...item, catalog: { ...item.catalog!, installable: false } }}
        />,
        { installFlag: true },
      );
      const get = await screen.findByRole('button', { name: /get/i });
      await waitFor(() => expect(get).toBeEnabled());

      await user.click(get);

      expect(
        screen.getByText("This item can't be installed from the dashboard."),
      ).toBeInTheDocument();
    });

    it('shows the command when the capability cannot be read', async () => {
      mockCapability(new Error('Failed to fetch'));
      const user = userEvent.setup();
      renderWithProviders(<MarketplaceItemCard item={makeItem()} />, {
        installFlag: true,
      });
      const get = await screen.findByRole('button', { name: /get/i });
      await waitFor(() => expect(get).toBeEnabled(), { timeout: 4000 });

      await user.click(get);

      expect(
        screen.getByText(
          'Could not check whether installs are available in this namespace.',
        ),
      ).toBeInTheDocument();
    });

    it('offers Install for an installable item', async () => {
      mockCapability({ enabled: true });
      renderWithProviders(<MarketplaceItemCard item={makeItem()} />, {
        installFlag: true,
      });
      expect(
        await screen.findByRole('button', { name: /install/i }),
      ).toBeInTheDocument();
      expect(
        screen.queryByRole('button', { name: /get/i }),
      ).not.toBeInTheDocument();
    });

    it('opens the install preview instead of the command', async () => {
      mockCapability({ enabled: true });
      vi.mocked(apiClient.post).mockResolvedValue({
        blocked: false,
        chartName: 'test-item',
        chartRef: 'oci://ghcr.io/x/charts/test-item',
        chartVersion: '1.0.0',
        digest: 'sha256:abc',
        expiresAt: '2026-11-30T12:00:00Z',
        itemName: 'test-item',
        namespace: 'test-namespace',
        releaseName: 'test-item',
        resources: [],
        source: 'agents-at-scale-marketplace',
      });
      const user = userEvent.setup();
      renderWithProviders(<MarketplaceItemCard item={makeItem()} />, {
        installFlag: true,
      });

      await user.click(await screen.findByRole('button', { name: /install/i }));

      expect(await screen.findByText('Install Test Item')).toBeInTheDocument();
      expect(apiClient.post).toHaveBeenCalledWith(
        '/api/v1/namespaces/test-namespace/marketplace-installs/test-item/preview',
        { source: 'agents-at-scale-marketplace' },
      );
      expect(mockBuildInstallCommand).not.toHaveBeenCalled();
    });

    it.each([
      ['installing', 'Installing…'],
      ['failed', 'Failed to install'],
      ['timed-out', 'Timed out'],
    ])('opens the install dialog from the %s status', async (state, label) => {
      mockCapability({ enabled: true }, [serverRecord(state)]);
      const user = userEvent.setup();
      renderWithProviders(<MarketplaceItemCard item={makeItem()} />, {
        installFlag: true,
      });

      await user.click(await screen.findByRole('button', { name: label }));

      expect(await screen.findByRole('dialog')).toBeInTheDocument();
    });

    it('lets the server state win over the badge of today', async () => {
      mockCapability({ enabled: true }, [serverRecord('installable')]);
      renderWithProviders(
        <MarketplaceItemCard item={makeItem({ status: 'installed' })} />,
        { installFlag: true },
      );
      expect(
        await screen.findByRole('button', { name: /^install$/i }),
      ).toBeInTheDocument();
      expect(
        screen.queryByRole('button', { name: /installed/i }),
      ).not.toBeInTheDocument();
    });

    it('keeps a non-installable item on the command even with a record', async () => {
      mockCapability({ enabled: true }, [serverRecord('failed')]);
      const item = makeItem();
      renderWithProviders(
        <MarketplaceItemCard
          item={{ ...item, catalog: { ...item.catalog!, installable: false } }}
        />,
        { installFlag: true },
      );
      expect(
        await screen.findByRole('button', { name: /get/i }),
      ).toBeInTheDocument();
      expect(screen.queryByText('Failed to install')).not.toBeInTheDocument();
    });

    it('shows a platform managed item installed, with its UIs', async () => {
      mockCapability({ enabled: true }, [serverRecord('platform-managed')]);
      const item = makeItem({
        uis: [{ url: 'https://ui.example.org', label: 'Open UI' }],
      });
      renderWithProviders(
        <MarketplaceItemCard
          item={{ ...item, catalog: { ...item.catalog!, installable: false } }}
        />,
        { installFlag: true },
      );
      expect(
        await screen.findByRole('button', { name: /installed/i }),
      ).toBeDisabled();
      expect(
        screen.getByRole('button', { name: /open ui/i }),
      ).toBeInTheDocument();
    });

    it('shows platform managed releases without an action', async () => {
      mockCapability({ enabled: true }, [serverRecord('platform-managed')]);
      renderWithProviders(<MarketplaceItemCard item={makeItem()} />, {
        installFlag: true,
      });
      expect(await screen.findByText('Platform managed')).toBeInTheDocument();
      expect(
        screen.queryByRole('button', { name: 'Platform managed' }),
      ).toBeNull();
      expect(
        screen.queryByRole('button', { name: /install/i }),
      ).not.toBeInTheDocument();
    });

    it('shows Installed from the server even when helm-releases does not', async () => {
      mockCapability({ enabled: true }, [serverRecord('installed')]);
      renderWithProviders(<MarketplaceItemCard item={makeItem()} />, {
        installFlag: true,
      });
      expect(
        await screen.findByRole('button', { name: /installed/i }),
      ).toBeDisabled();
    });

    it('disables Install while another item installs', async () => {
      mockCapability({ enabled: true }, [
        serverRecord('installing', 'other-item'),
      ]);
      renderWithProviders(<MarketplaceItemCard item={makeItem()} />, {
        installFlag: true,
      });
      const install = await screen.findByRole('button', { name: /install/i });
      await waitFor(() => expect(install).toBeDisabled());
    });

    it('falls back to the command when the preview fails', async () => {
      mockCapability({ enabled: true });
      vi.mocked(apiClient.post).mockRejectedValue(
        new APIError('unprocessable', 422, {
          detail: {
            code: 'registry-not-allowed',
            message: 'oci://ghcr.io/x is not in the allowlist',
          },
        }),
      );
      const user = userEvent.setup();
      renderWithProviders(<MarketplaceItemCard item={makeItem()} />, {
        installFlag: true,
      });

      await user.click(await screen.findByRole('button', { name: /install/i }));
      await user.click(
        await screen.findByRole('button', { name: 'Show the install command' }),
      );

      expect(
        await screen.findByText(
          'The dashboard could not prepare this install: oci://ghcr.io/x is not in the allowlist',
        ),
      ).toBeInTheDocument();
      expect(
        screen.getByText(/helm upgrade --install test-item/),
      ).toBeInTheDocument();
    });

    it('keeps View on demo items', async () => {
      mockCapability({ enabled: true });
      renderWithProviders(
        <MarketplaceItemCard
          item={makeItem({
            type: 'demo',
            repository: 'https://example.org/demo',
          })}
        />,
        { installFlag: true },
      );
      expect(screen.getByRole('button', { name: /view/i })).toBeInTheDocument();
      expect(
        screen.queryByRole('button', { name: /install/i }),
      ).not.toBeInTheDocument();
    });
  });

  it('does not open catalogue links that are not http(s)', () => {
    renderWithProviders(
      <MarketplaceItemCard
        item={makeItem({
          type: 'demo',
          repository: 'javascript:alert(document.cookie)',
        })}
      />,
    );
    expect(screen.getByRole('button', { name: /view/i })).toBeDisabled();
  });

  it('hides service links that are not http(s)', () => {
    renderWithProviders(
      <MarketplaceItemCard
        item={makeItem({
          status: 'installed',
          uis: [
            { url: 'javascript:alert(1)', label: 'Evil' },
            { url: 'https://ui.example.org', label: 'Good' },
          ],
        })}
      />,
    );
    expect(screen.queryByRole('button', { name: /evil/i })).toBeNull();
    expect(screen.getByRole('button', { name: /good/i })).toBeInTheDocument();
  });

  describe('UI buttons for installed items', () => {
    it('renders UI buttons when item is installed and has uis array', () => {
      const spy = vi.spyOn(window, 'open').mockImplementation(() => null);

      renderWithProviders(
        <MarketplaceItemCard
          item={makeItem({
            status: 'installed',
            uis: [
              { url: 'https://phoenix.example.com', label: 'Phoenix Dashboard' },
            ],
          })}
        />,
      );

      const uiButton = screen.getByRole('button', { name: /phoenix dashboard/i });
      expect(uiButton).toBeInTheDocument();

      fireEvent.click(uiButton);
      expect(spy).toHaveBeenCalledWith(
        'https://phoenix.example.com',
        '_blank',
        'noopener,noreferrer',
      );

      spy.mockRestore();
    });

    it('renders multiple UI buttons when item has multiple uis', () => {
      renderWithProviders(
        <MarketplaceItemCard
          item={makeItem({
            status: 'installed',
            uis: [
              { url: 'https://phoenix.example.com', label: 'Phoenix' },
              { url: 'https://minio.example.com', label: 'MinIO' },
            ],
          })}
        />,
      );

      expect(screen.getByRole('button', { name: /phoenix/i })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: /minio/i })).toBeInTheDocument();
    });

    it('does not render UI buttons when item is not installed', () => {
      renderWithProviders(
        <MarketplaceItemCard
          item={makeItem({
            status: 'available',
            uis: [
              { url: 'https://phoenix.example.com', label: 'Phoenix' },
            ],
          })}
        />,
      );

      expect(screen.queryByRole('button', { name: /phoenix/i })).not.toBeInTheDocument();
    });

    it('does not render UI buttons when uis array is empty', () => {
      renderWithProviders(
        <MarketplaceItemCard
          item={makeItem({
            status: 'installed',
            uis: [],
          })}
        />,
      );

      expect(screen.getByText('Installed')).toBeInTheDocument();
    });

    it('does not render UI buttons when uis is undefined', () => {
      renderWithProviders(
        <MarketplaceItemCard
          item={makeItem({
            status: 'installed',
          })}
        />,
      );

      expect(screen.getByText('Installed')).toBeInTheDocument();
    });

    it('opens URL in new tab when UI button is clicked', () => {
      const spy = vi.spyOn(window, 'open').mockImplementation(() => null);

      renderWithProviders(
        <MarketplaceItemCard
          item={makeItem({
            status: 'installed',
            uis: [
              { url: 'https://test.example.com', label: 'Test UI' },
            ],
          })}
        />,
      );

      const uiButton = screen.getByRole('button', { name: /test ui/i });
      fireEvent.click(uiButton);

      expect(spy).toHaveBeenCalledWith(
        'https://test.example.com',
        '_blank',
        'noopener,noreferrer',
      );
      spy.mockRestore();
    });
  });
});

describe('InstallCommandDialog', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  async function openDialogWithCommands(
    commands: { helmCommand?: string; arkCommand?: string },
  ) {
    const user = userEvent.setup();
    mockBuildInstallCommand.mockReturnValueOnce({
      command: { name: 'test-item', helmCommand: '', ...commands },
    });

    renderWithProviders(<MarketplaceItemCard item={makeItem()} />);
    await user.click(screen.getByRole('button', { name: /get/i }));

    const commandText = commands.arkCommand || commands.helmCommand!;
    await waitFor(() => {
      expect(screen.getByText(commandText)).toBeInTheDocument();
    });

    return user;
  }

  function getCopyButtonsInDialog(): HTMLElement[] {
    const dialog = screen.getByRole('dialog');
    const allButtons = Array.from(dialog.querySelectorAll('button')) as HTMLElement[];
    const closeBtn = dialog.querySelector('[data-slot="dialog-close"]');
    return allButtons.filter(b => b !== closeBtn);
  }

  it('copy to clipboard calls copy library and shows success toast', async () => {
    const { toast } = await import('sonner');

    mockCopy.mockReturnValue(true);

    await openDialogWithCommands({
      arkCommand: 'ark install test',
      helmCommand: 'helm install test',
    });

    const copyButtons = getCopyButtonsInDialog();
    expect(copyButtons.length).toBe(2);

    fireEvent.click(copyButtons[0]);

    await waitFor(() => {
      expect(mockCopy).toHaveBeenCalledWith('ark install test');
    });
    expect(toast.success).toHaveBeenCalledWith('Command copied to clipboard');
  });

  it('copy failure shows error toast', async () => {
    const { toast } = await import('sonner');

    mockCopy.mockReturnValue(false);

    await openDialogWithCommands({
      arkCommand: 'ark install test',
    });

    const copyButtons = getCopyButtonsInDialog();
    expect(copyButtons.length).toBe(1);
    fireEvent.click(copyButtons[0]);

    await waitFor(() => {
      expect(toast.error).toHaveBeenCalledWith('Failed to copy to clipboard');
    });
  });

  it('shows both helm and ark command sections', async () => {
    await openDialogWithCommands({
      helmCommand: 'helm install my-chart',
      arkCommand: 'ark marketplace install my-item',
    });

    expect(screen.getByText('Using Ark CLI (Recommended)')).toBeInTheDocument();
    expect(screen.getByText('Using Helm directly')).toBeInTheDocument();
    expect(screen.getByText('ark marketplace install my-item')).toBeInTheDocument();
    expect(screen.getByText('helm install my-chart')).toBeInTheDocument();
  });

  it('shows only the helm command without a recommended label when no ark command is returned', async () => {
    await openDialogWithCommands({ helmCommand: 'helm install my-chart' });

    expect(
      screen.queryByText('Using Ark CLI (Recommended)'),
    ).not.toBeInTheDocument();
    expect(screen.getByText('Using Helm directly')).toBeInTheDocument();
    expect(
      screen.getByText(/Run this command in your terminal to install/),
    ).toBeInTheDocument();
  });

  it('shows kubectl tip', async () => {
    await openDialogWithCommands({ arkCommand: 'ark install test' });

    expect(
      screen.getByText(/Make sure you have kubectl configured/),
    ).toBeInTheDocument();
  });
});
