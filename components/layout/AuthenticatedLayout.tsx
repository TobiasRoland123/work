import { slackEchoWritesEnabled, IMPORT_STATUS_UNAVAILABLE } from '@/lib/slack/import-mode';
import { StatusWriteAvailabilityProvider } from './StatusWriteAvailability';
import React, { type ReactNode } from 'react';
import { cookies } from 'next/headers';
import { eq } from 'drizzle-orm';
import { db } from '@/db';
import { users } from '@/db/schema';
import { requirePageUserId } from '@/lib/auth/require-user';
import { canReviewMessages } from '@/lib/auth/message-review';
import { canViewEmployeeStats } from '@/lib/auth/employee-stats';
import { canViewPersonalStats } from '@/lib/auth/personal-stats';
import { isAdmin } from '@/lib/auth/roles';
import { WEEK_SCOPE_COOKIE, weekEntryHref, weekScope } from '@/components/week/scopePreference';
import { AppShell } from './AppShell';
import { Toaster } from '@/components/ui/sonner';

export default async function AuthenticatedLayout({ children }: { children: ReactNode }) {
  const userId = await requirePageUserId();
  const [
    [user],
    showPersonalStats,
    showMessageQuality,
    showEmployeeStats,
    showRoleManagement,
    cookieStore,
  ] = await Promise.all([
    db
      .select({ firstName: users.firstName, phoneInviteDismissedAt: users.phoneInviteDismissedAt })
      .from(users)
      .where(eq(users.userId, userId))
      .limit(1),
    canViewPersonalStats(userId),
    canReviewMessages(userId),
    canViewEmployeeStats(userId),
    isAdmin(userId),
    cookies(),
  ]);
  const initialWeekHref = weekEntryHref(weekScope(cookieStore.get(WEEK_SCOPE_COOKIE)?.value));
  return (
    <StatusWriteAvailabilityProvider enabled={slackEchoWritesEnabled()}>
      <AppShell
        showPhoneInvite={!!user && user.phoneInviteDismissedAt === null}
        firstName={user?.firstName}
        showPersonalStats={showPersonalStats}
        showMessageQuality={showMessageQuality}
        showEmployeeStats={showEmployeeStats}
        showRoleManagement={showRoleManagement}
        initialWeekHref={initialWeekHref}
      >
        {!slackEchoWritesEnabled() && <p role="status">{IMPORT_STATUS_UNAVAILABLE}</p>}
        {children}
        <Toaster />
      </AppShell>
    </StatusWriteAvailabilityProvider>
  );
}
