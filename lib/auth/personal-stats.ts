import { cache } from 'react';
import { notFound, redirect } from 'next/navigation';
import { isFeatureEnabled } from '@/lib/feature-flags';
import { requireUserId } from './require-user';
import { getUserRole } from './roles';

/**
 * Personal stats (/my-stats) remain available to active workspace admins in every environment.
 * Non-admin roles (employees and managers) only get access when FEATURE_MY_STATS is enabled.
 */
export const canViewPersonalStats = cache(async (userId: string): Promise<boolean> => {
  const role = await getUserRole(userId);
  if (!role) return false;
  if (role === 'ADMIN') return true;
  return isFeatureEnabled('myStats');
});

export async function requirePersonalStatsViewer(): Promise<string> {
  let userId: string;
  try {
    userId = await requireUserId();
  } catch {
    notFound();
  }
  if (!(await canViewPersonalStats(userId))) redirect('/permission-denied');
  return userId;
}
