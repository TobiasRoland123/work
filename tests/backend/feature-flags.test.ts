import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocked = vi.hoisted(() => ({
  requireUserId: vi.fn(),
  requirePageUserId: vi.fn(),
  getUserRole: vi.fn(),
  dbSelect: vi.fn(),
  cookies: vi.fn(),
}));

vi.mock('@/lib/auth/require-user', () => ({
  requireUserId: mocked.requireUserId,
  requirePageUserId: mocked.requirePageUserId,
}));
vi.mock('@/lib/auth/roles', () => ({
  getUserRole: mocked.getUserRole,
  isAdmin: async (userId: string) => (await mocked.getUserRole(userId)) === 'ADMIN',
  requireAdmin: vi.fn(),
  activeWorkspaceMember: vi.fn(),
}));
vi.mock('@/db', () => ({
  db: { select: mocked.dbSelect },
}));
vi.mock('next/headers', () => ({
  cookies: mocked.cookies,
}));
vi.mock('next/navigation', () => ({
  usePathname: () => '/today',
  redirect: (path: string) => {
    throw new Error(`REDIRECT:${path}`);
  },
  notFound: () => {
    throw new Error('NOT_FOUND');
  },
}));
vi.mock('next/link', () => ({
  default: ({ href, children }: { href: string; children: React.ReactNode }) =>
    React.createElement('a', { href }, children),
}));
vi.mock('@/components/layout/shell.css', () => ({}));
vi.mock('@/components/ui/sonner', () => ({ Toaster: () => null }));

import { isFeatureEnabled } from '@/lib/feature-flags';
import { canViewPersonalStats, requirePersonalStatsViewer } from '@/lib/auth/personal-stats';
import AuthenticatedLayout from '@/components/layout/AuthenticatedLayout';

beforeEach(() => {
  vi.unstubAllEnvs();
  delete process.env.FEATURE_MY_STATS;
  mocked.requireUserId.mockReset().mockResolvedValue('user-1');
  mocked.requirePageUserId.mockReset().mockResolvedValue('user-1');
  mocked.getUserRole.mockReset().mockResolvedValue('EMPLOYEE');
  mocked.cookies.mockReset().mockResolvedValue({ get: () => undefined });
  mocked.dbSelect.mockReset().mockImplementation(() => {
    const builder = {
      from: () => builder,
      where: () => builder,
      limit: async () => [{ firstName: 'Alf', phoneInviteDismissedAt: new Date() }],
    };
    return builder;
  });
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('feature flags', () => {
  it('defaults myStats to off when unset, including in production', () => {
    delete process.env.FEATURE_MY_STATS;
    expect(isFeatureEnabled('myStats')).toBe(false);
    vi.stubEnv('NODE_ENV', 'production');
    expect(isFeatureEnabled('myStats')).toBe(false);
  });

  it.each(['', 'false', '0', 'off', 'no', 'yes', 'enabled', 'treu'])(
    'fails closed for unrecognized or false value %j',
    (value) => {
      vi.stubEnv('FEATURE_MY_STATS', value);
      expect(isFeatureEnabled('myStats')).toBe(false);
    }
  );

  it.each(['true', 'TRUE', ' true ', '1', ' 1 '])('enables myStats for explicit %j', (value) => {
    vi.stubEnv('FEATURE_MY_STATS', value);
    expect(isFeatureEnabled('myStats')).toBe(true);
  });
});

describe('personal stats access policy', () => {
  it('hides personal stats from employees and managers when the flag is off', async () => {
    for (const role of ['EMPLOYEE', 'MANAGER'] as const) {
      mocked.getUserRole.mockResolvedValueOnce(role);
      expect(await canViewPersonalStats('user-1')).toBe(false);
      mocked.getUserRole.mockResolvedValueOnce(role);
      await expect(requirePersonalStatsViewer()).rejects.toThrow('REDIRECT:/permission-denied');
    }
  });

  it('keeps personal stats available to admins even when the flag is off', async () => {
    mocked.getUserRole.mockResolvedValue('ADMIN');
    expect(await canViewPersonalStats('user-1')).toBe(true);
    await expect(requirePersonalStatsViewer()).resolves.toBe('user-1');
  });

  it('allows employees, managers, and admins when FEATURE_MY_STATS is on', async () => {
    vi.stubEnv('FEATURE_MY_STATS', 'true');
    for (const role of ['EMPLOYEE', 'MANAGER', 'ADMIN'] as const) {
      mocked.getUserRole.mockResolvedValueOnce(role);
      expect(await canViewPersonalStats('user-1')).toBe(true);
      mocked.getUserRole.mockResolvedValueOnce(role);
      await expect(requirePersonalStatsViewer()).resolves.toBe('user-1');
    }
  });

  it('still rejects unmapped or deactivated accounts when FEATURE_MY_STATS is on', async () => {
    vi.stubEnv('FEATURE_MY_STATS', 'true');
    mocked.getUserRole.mockResolvedValue(null);
    expect(await canViewPersonalStats('user-1')).toBe(false);
    await expect(requirePersonalStatsViewer()).rejects.toThrow('REDIRECT:/permission-denied');
  });

  it('rejects unauthenticated requests before reading roles', async () => {
    mocked.requireUserId.mockRejectedValueOnce(new Error('Unauthorized'));
    await expect(requirePersonalStatsViewer()).rejects.toThrow('NOT_FOUND');
    expect(mocked.getUserRole).not.toHaveBeenCalled();
  });
});

describe('AuthenticatedLayout navigation gating across both flag states', () => {
  const renderLayout = async () =>
    renderToStaticMarkup(
      await AuthenticatedLayout({ children: React.createElement('main', null, 'OK') })
    );

  it('hides My stats for employees and managers while preserving released links when the flag is off', async () => {
    vi.stubEnv('NODE_ENV', 'production');

    mocked.getUserRole.mockResolvedValue('EMPLOYEE');
    const employeeHtml = await renderLayout();
    expect(employeeHtml).not.toContain('/my-stats');
    expect(employeeHtml).not.toContain('My stats');
    expect(employeeHtml).toContain('href="/today"');
    expect(employeeHtml).toContain('href="/contact"');
    expect(employeeHtml).toContain('href="/profile"');

    mocked.getUserRole.mockResolvedValue('MANAGER');
    const managerHtml = await renderLayout();
    expect(managerHtml).not.toContain('/my-stats');
    expect(managerHtml).not.toContain('My stats');
    expect(managerHtml).toContain('href="/employee-stats"');
    expect(managerHtml).toContain('href="/today"');
    expect(managerHtml).toContain('href="/contact"');
    expect(managerHtml).toContain('href="/profile"');
  });

  it('keeps My stats and all admin navigation links visible for admins when the flag is off', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    mocked.getUserRole.mockResolvedValue('ADMIN');
    const adminHtml = await renderLayout();
    expect(adminHtml).toContain('href="/my-stats"');
    expect(adminHtml).toContain('My stats');
    expect(adminHtml).toContain('href="/message-quality"');
    expect(adminHtml).toContain('href="/ai-cost"');
    expect(adminHtml).toContain('href="/employee-stats"');
    expect(adminHtml).toContain('href="/admin/roles"');
  });

  it('shows My stats to employees and managers when FEATURE_MY_STATS is enabled', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('FEATURE_MY_STATS', 'true');

    for (const role of ['EMPLOYEE', 'MANAGER'] as const) {
      mocked.getUserRole.mockResolvedValue(role);
      const html = await renderLayout();
      expect(html).toContain('href="/my-stats"');
      expect(html).toContain('My stats');
      expect(html).toContain('href="/today"');
      expect(html).toContain('href="/contact"');
      expect(html).toContain('href="/profile"');
    }
  });
});
