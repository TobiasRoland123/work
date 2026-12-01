import { notFound } from 'next/navigation';
import { getSandboxOverview } from '@/app/actions/sandboxActions';
import { AppShell } from '@/components/layout/AppShell';
import { canViewEmployeeStats } from '@/lib/auth/employee-stats';
import { canReviewMessages } from '@/lib/auth/message-review';
import { canViewPersonalStats } from '@/lib/auth/personal-stats';
import { isAdmin } from '@/lib/auth/roles';
import { isSandbox } from '@/lib/sandbox/enabled';
import { SAMPLE_MESSAGES, UNMAPPED_AUTHOR } from '@/lib/sandbox/profiles';
import { SandboxConsole } from './SandboxConsole';

export const dynamic = 'force-dynamic';

export default async function SandboxPage() {
  if (!isSandbox()) notFound();
  const overview = await getSandboxOverview();
  const [showPersonalStats, showMessageQuality, showEmployeeStats, showRoleManagement] =
    overview.signedIn
      ? await Promise.all([
          canViewPersonalStats(overview.signedIn.userId),
          canReviewMessages(overview.signedIn.userId),
          canViewEmployeeStats(overview.signedIn.userId),
          isAdmin(overview.signedIn.userId),
        ])
      : [false, false, false, false];
  return (
    <AppShell
      firstName={overview.signedIn?.firstName}
      showPersonalStats={showPersonalStats}
      showMessageQuality={showMessageQuality}
      showEmployeeStats={showEmployeeStats}
      showRoleManagement={showRoleManagement}
    >
      <main id="dashboard-main" className="sandbox-page">
        <SandboxConsole
          overview={overview}
          samples={SAMPLE_MESSAGES}
          unmappedAuthor={UNMAPPED_AUTHOR}
        />
      </main>
    </AppShell>
  );
}
