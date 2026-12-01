import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@/components/layout/shell.css', () => ({}));
vi.mock('next/navigation', () => ({ usePathname: () => '/today' }));
vi.mock('next/link', () => ({
  default: ({ href, children }: { href: string; children: React.ReactNode }) =>
    React.createElement('a', { href }, children),
}));

import { InstallAppProvider } from '@/components/pwa/InstallApp';
import { AppShell, isCurrentPath } from '@/components/layout/AppShell';

describe('employee stats navigation', () => {
  const renderShell = (
    props: {
      showPersonalStats?: boolean;
      showEmployeeStats?: boolean;
      showRoleManagement?: boolean;
    } = {}
  ) =>
    renderToStaticMarkup(
      React.createElement(
        InstallAppProvider,
        null,
        React.createElement(AppShell, props as React.ComponentProps<typeof AppShell>, 'Content')
      )
    );

  it('does not expose gated links to ordinary users by default', () => {
    const html = renderShell();
    expect(html).not.toContain('/employee-stats');
    expect(html).not.toContain('Roles');
    expect(html).not.toContain('/my-stats');
    expect(html).not.toContain('My stats');
    expect(html).toContain('href="/today"');
    expect(html).toContain('href="/contact"');
    expect(html).toContain('href="/profile"');
  });

  it('shows My stats when enabled by the server', () => {
    const html = renderShell({ showPersonalStats: true });
    expect(html).toContain('href="/my-stats"');
    expect(html).toContain('My stats');
    expect(html).not.toContain('/employee-stats');
  });

  it('shows the stats link to a manager without personal stats or access controls when flag is off', () => {
    const html = renderShell({ showEmployeeStats: true });
    expect(html).toContain('href="/employee-stats"');
    expect(html).not.toContain('/my-stats');
    expect(html).not.toContain('/admin/roles');
  });

  it('shows personal stats, employee stats, and access controls to the admin', () => {
    const html = renderShell({
      showPersonalStats: true,
      showEmployeeStats: true,
      showRoleManagement: true,
    });
    expect(html).toContain('href="/my-stats"');
    expect(html).toContain('href="/employee-stats"');
    expect(html).toContain('href="/admin/roles"');
  });
});

describe('highlighting the stats link', () => {
  it('stays on Stats for the overview and every employee page, but not for the access controls', () => {
    expect(isCurrentPath('/employee-stats', '/employee-stats')).toBe(true);
    expect(isCurrentPath('/employee-stats/people', '/employee-stats')).toBe(true);
    expect(isCurrentPath('/employee-stats/people/abc', '/employee-stats')).toBe(true);
    expect(isCurrentPath('/admin/roles', '/employee-stats')).toBe(false);
    expect(isCurrentPath('/admin/roles', '/admin/roles')).toBe(true);
    expect(isCurrentPath('/employee-stats/people', '/admin/roles')).toBe(false);
    expect(isCurrentPath('/today', '/employee-stats')).toBe(false);
    expect(isCurrentPath('/today', '/today?week=2026-11-23')).toBe(true);
    expect(isCurrentPath('/admin/roles', '/today?week=2026-11-23')).toBe(false);
    expect(isCurrentPath(null, '/employee-stats')).toBe(false);
    expect(isCurrentPath('/my-stats', '/my-stats')).toBe(true);
    expect(isCurrentPath('/my-stats', '/employee-stats')).toBe(false);
  });
});
