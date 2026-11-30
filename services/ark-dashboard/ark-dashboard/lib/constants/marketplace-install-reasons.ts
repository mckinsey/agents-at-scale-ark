import type { MarketplaceInstallCapabilityReason } from '@/lib/services/marketplace-installs';

export const CAPABILITY_REASON_MESSAGES: Readonly<
  Record<MarketplaceInstallCapabilityReason, string>
> = {
  'read-only': 'This namespace is read-only.',
  'api-key-not-supported': 'Installs need a signed-in user, not an API key.',
  'impersonation-disabled':
    'Installs need user impersonation, which is turned off.',
  'namespace-not-enabled': 'Installs are not enabled in this namespace.',
  'policy-missing':
    'The install policy for this namespace is missing. Contact the platform team.',
  'not-permitted': 'You do not have permission to install in this namespace.',
};

export const CAPABILITY_UNKNOWN_MESSAGE =
  'Could not check whether installs are available in this namespace.';

export const NOT_INSTALLABLE_MESSAGE =
  "This item can't be installed from the dashboard.";
