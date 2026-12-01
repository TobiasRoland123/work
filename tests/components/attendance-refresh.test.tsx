import { act, type ComponentProps } from 'react';
import type { WeekOverview } from '@/components/week/WeekOverview';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { WeekOverviewWrapper } from '@/app/(authenticated)/today/WeekOverviewWrapper';

import {
  getWeekOverviewAction as board,
  getMyUpcomingStatusesAction as plans,
} from './attendance-actions.mock';

const mocks = vi.hoisted(() => ({
  renderBoard: vi.fn<(props: ComponentProps<typeof WeekOverview>) => null>().mockReturnValue(null),
  on: vi.fn(),
  subscribe: vi.fn(),
  remove: vi.fn(),
}));

vi.mock('@/components/week/WeekOverview', () => ({ WeekOverview: mocks.renderBoard }));
vi.mock('@/lib/supabaseClient', () => ({
  supabase: {
    channel: () => ({
      on: mocks.on.mockReturnValue({ subscribe: mocks.subscribe.mockReturnValue({}) }),
    }),
    removeChannel: mocks.remove,
  },
}));

let root: Root;
const tick = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
const broadcast = (payload: unknown) => mocks.on.mock.lastCall![2]({ payload });
const connection = (state: string) => mocks.subscribe.mock.lastCall![0](state);

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('requestIdleCallback', () => 1);
  vi.stubGlobal('cancelIdleCallback', () => {});
  board.mockResolvedValue([]);
  plans.mockResolvedValue([]);
  root = createRoot(document.createElement('div'));
  act(() =>
    root.render(
      <WeekOverviewWrapper
        initialProfiles={[]}
        userId="viewer"
        weekStart="2026-11-30"
        days={['2026-12-01']}
        today="2026-12-01"
        initialPlans={[]}
        initialPinnedIds={[]}
      />
    )
  );
  connection('SUBSCRIBED');
});
afterEach(() => {
  act(() => root.unmount());
  Reflect.deleteProperty(document, 'visibilityState');
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it('bounds a burst and keeps a personal update that arrives during the board read', async () => {
  let finish!: () => void;
  board.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = () => resolve([]);
      })
  );
  broadcast({ affectedUserIds: ['other'] });
  await tick(100);
  broadcast({ affectedUserIds: ['other'] });
  await tick(50);
  expect(board).toHaveBeenCalledTimes(1);
  expect(plans).not.toHaveBeenCalled();
  broadcast({ affectedUserIds: ['other', 'viewer'] });
  broadcast({ affectedUserIds: ['other'] });
  await tick(500);
  expect(board).toHaveBeenCalledTimes(1);
  finish();
  await tick(151);
  expect(board).toHaveBeenCalledTimes(2);
  expect(plans).toHaveBeenCalledTimes(1);
});

it.each([{}, { affectedUserIds: [] }, { affectedUserIds: ['other', null] }])(
  'performs a full refresh for an unscoped event %j',
  async (payload) => {
    broadcast(payload);
    await tick(150);
    expect(board).toHaveBeenCalledOnce();
    expect(plans).toHaveBeenCalledOnce();
  }
);

it('catches up on visibility return, fallback polling and reconnect', async () => {
  Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
  broadcast({});
  await tick(150);
  expect(board).not.toHaveBeenCalled();
  Reflect.deleteProperty(document, 'visibilityState');
  act(() => {
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await tick(150);
  expect(plans).toHaveBeenCalledOnce();
  connection('CHANNEL_ERROR');
  await tick(15_000);
  expect(plans).toHaveBeenCalledTimes(2);
  connection('SUBSCRIBED');
  await tick(150);
  expect(plans).toHaveBeenCalledTimes(3);
  expect(board).toHaveBeenCalledTimes(3);
});

it('retries failed personal plans on the next refresh and clears the error', async () => {
  plans.mockRejectedValueOnce(new Error('offline'));
  broadcast({});
  await tick(150);
  expect(mocks.renderBoard.mock.lastCall?.[0]).toMatchObject({ syncError: true });
  broadcast({ affectedUserIds: ['other'] });
  await tick(150);
  expect(plans).toHaveBeenCalledTimes(2);
  expect(mocks.renderBoard.mock.lastCall?.[0]).toMatchObject({ syncError: false });
});

it('cancels a queued refresh when the board is removed', async () => {
  broadcast({});
  act(() => root.render(null));
  await tick(15_200);
  expect(mocks.remove).toHaveBeenCalledOnce();
  expect(board).not.toHaveBeenCalled();
  expect(plans).not.toHaveBeenCalled();
});

it('merges a local colleague save with its broadcast without reloading the admin’s plans', async () => {
  mocks.renderBoard.mock.lastCall![0].onStatusSaved('other');
  broadcast({ affectedUserIds: ['other'] });
  await tick(150);
  expect(board).toHaveBeenCalledOnce();
  expect(plans).not.toHaveBeenCalled();
});

it('refreshes the newly selected week after its in-flight navigation read', async () => {
  const originalHref = window.location.href;
  let finish!: () => void;
  board.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = () => resolve([]);
      })
  );
  try {
    act(() => mocks.renderBoard.mock.lastCall![0].onNavigate!('/today?week=2026-12-07'));
    broadcast({ affectedUserIds: ['viewer'] });
    await tick(150);
    expect(board).toHaveBeenCalledOnce();
    expect(plans).toHaveBeenCalledOnce();
    await act(async () => finish());
    expect(board).toHaveBeenCalledTimes(2);
    expect(board).toHaveBeenLastCalledWith('2026-12-07', undefined);
  } finally {
    window.history.replaceState(null, '', originalHref);
  }
});
