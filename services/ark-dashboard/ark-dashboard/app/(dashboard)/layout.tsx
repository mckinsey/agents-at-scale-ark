'use client';

import { AppSidebar } from '@/components/app-sidebar';
import ChatManager from '@/components/chat-manager';
import { MarketplaceInstallWatcher } from '@/components/marketplace/marketplace-install-watcher';
import { OnboardingManager } from '@/components/onboarding/onboarding-manager';
import { SidebarInset, SidebarProvider } from '@/components/ui/sidebar';
import { Spinner } from '@/components/ui/spinner';
import { NavigationGuardProvider } from '@/lib/hooks/use-navigation-guard';
import { useNamespace } from '@/providers/NamespaceProvider';

import './layout.css';

export default function DashboardLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  const { isNamespaceResolved } = useNamespace();

  if (!isNamespaceResolved) {
    return (
      <div className="flex h-screen w-screen flex-col items-center justify-center gap-2">
        <Spinner className="mr-2" />
        <div className="muted text-lg font-semibold">
          Loading Ark Dashboard...
        </div>
      </div>
    );
  }

  return (
    <>
      <SidebarProvider
        style={
          {
            '--sidebar-width-icon': '5rem',
          } as React.CSSProperties
        }>
        <NavigationGuardProvider>
          <AppSidebar />
          <SidebarInset className="h-screen min-w-0 overflow-x-hidden overflow-y-auto px-12 pt-10 pb-5 transition-[width,margin,padding] duration-500 ease-[cubic-bezier(0.34,1.56,0.64,1)]">
            {children}
          </SidebarInset>
          <MarketplaceInstallWatcher />
        </NavigationGuardProvider>
        <ChatManager />
      </SidebarProvider>
      <OnboardingManager />
    </>
  );
}
