import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  requirePageUserId: vi.fn(),
  requirePersonalStatsViewer: vi.fn(),
  getPersonalStats: vi.fn(),
}));
vi.mock('@/lib/auth/require-user', () => ({ requirePageUserId: mocks.requirePageUserId }));
vi.mock('@/lib/auth/personal-stats', () => ({
  requirePersonalStatsViewer: mocks.requirePersonalStatsViewer,
}));
vi.mock('@/lib/personal-stats/service', () => ({ getPersonalStats: mocks.getPersonalStats }));
vi.mock('@/components/personal-stats/PersonalStatsDashboard', () => ({
  PersonalStatsDashboard: () => null,
}));

import MyStatsPage from '@/app/(authenticated)/my-stats/page';

beforeEach(() => {
  mocks.requirePageUserId.mockReset().mockResolvedValue('viewer-user');
  mocks.requirePersonalStatsViewer.mockReset().mockResolvedValue('viewer-user');
  mocks.getPersonalStats.mockReset().mockResolvedValue({});
});

describe('personal dashboard route', () => {
  it('does not check access or load stats without a session', async () => {
    mocks.requirePageUserId.mockRejectedValueOnce(new Error('REDIRECT:/login'));
    await expect(MyStatsPage({ searchParams: Promise.resolve({}) })).rejects.toThrow(
      'REDIRECT:/login'
    );
    expect(mocks.requirePersonalStatsViewer).not.toHaveBeenCalled();
    expect(mocks.getPersonalStats).not.toHaveBeenCalled();
  });

  it('blocks direct URL access before loading stats when the feature flag or role denies access', async () => {
    mocks.requirePersonalStatsViewer.mockRejectedValueOnce(
      new Error('REDIRECT:/permission-denied')
    );
    await expect(MyStatsPage({ searchParams: Promise.resolve({}) })).rejects.toThrow(
      'REDIRECT:/permission-denied'
    );
    expect(mocks.getPersonalStats).not.toHaveBeenCalled();
  });

  it('passes only period and comparison preferences to the authenticated service', async () => {
    await MyStatsPage({
      searchParams: Promise.resolve({ range: '90', comparison: 'off', userId: 'someone-else' }),
    });
    expect(mocks.getPersonalStats).toHaveBeenCalledExactlyOnceWith({ days: '90', compare: 'off' });
  });

  it('ignores repeated parameters so the service applies its defaults', async () => {
    await MyStatsPage({
      searchParams: Promise.resolve({ range: ['7', '365'], comparison: ['off', 'on'] }),
    });
    expect(mocks.getPersonalStats).toHaveBeenCalledExactlyOnceWith({
      days: undefined,
      compare: undefined,
    });
  });

  it('does not render a dashboard when the service denies access', async () => {
    mocks.getPersonalStats.mockRejectedValue(new Error('REDIRECT:/permission-denied'));
    await expect(MyStatsPage({ searchParams: Promise.resolve({}) })).rejects.toThrow(
      'REDIRECT:/permission-denied'
    );
  });
});
