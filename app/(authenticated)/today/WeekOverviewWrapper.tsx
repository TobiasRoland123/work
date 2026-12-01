'use client';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { UserWithExtras } from '@/db/types';
import { getWeekOverviewAction } from '@/app/actions/userActions';
import { getMyUpcomingStatusesAction } from '@/app/actions/statusActions';
import { pinColleagueAction, unpinColleagueAction } from '@/app/actions/pinActions';
import { toast } from 'sonner';
import { supabase } from '@/lib/supabaseClient';
import { createAttendanceRefresh, readAffectedUserIds } from '@/lib/status/refresh';
import { copenhagenDate } from '@/lib/status/active';
import {
  adjacentWeekday,
  resolveWeekView,
  shiftWorkWeek,
  workWeekDayIndex,
  workWeekDays,
  workWeekStart,
} from '@/lib/status/week';
import type { UpcomingStatus } from '@/lib/status/plan';
import { WeekOverview } from '@/components/week/WeekOverview';
import { isInOffice, personName } from '@/components/week/presence';
import { useLastSeen } from '@/components/week/lastSeen';
import type { WeekLayout } from '@/components/week/layoutPreference';
import { rememberWeekScope } from '@/components/week/scopePreference';
import { setTodayReturn } from '@/components/week/todayReturn';

/** `week` is a work week's Monday; without it the view is one day, and no day means today. */
type View = { week?: string; day?: string };

/** How often attendance is refetched without a live broadcast channel. */
const FALLBACK_POLL_MS = 15_000;
/** How often attendance is refetched while broadcasts are arriving. */
const LIVE_POLL_MS = 3 * 60_000;

const sameView = (a: View, b: View) => a.week === b.week && a.day === b.day;
const viewKey = (view: View, today: string) =>
  view.week ? `week:${view.week}` : `day:${view.day ?? today}`;

function viewFromHref(href: string): View | null {
  const url = new URL(href, window.location.origin);
  if (url.pathname !== '/today') return null;
  return resolveWeekView({
    week: url.searchParams.get('week'),
    day: url.searchParams.get('day'),
  });
}

export const WeekOverviewWrapper = ({
  initialProfiles,
  userId,
  weekStart,
  days,
  day,
  today: initialToday,
  initialPlans,
  initialPinnedIds,
  initialPanelOpen = true,
  initialLayout = 'grouped',
  canSetColleagueStatus = false,
}: {
  initialProfiles: UserWithExtras[];
  userId: string;
  weekStart: string;
  days: string[];
  day?: string;
  today: string;
  initialPlans: UpcomingStatus[];
  initialPinnedIds: string[];
  initialPanelOpen?: boolean;
  initialLayout?: WeekLayout;
  canSetColleagueStatus?: boolean;
}) => {
  const [initialView] = useState<View>(() => ({
    week: days.length === 1 ? undefined : weekStart,
    day,
  }));
  const [view, setView] = useState(initialView);
  const [loadedKey, setLoadedKey] = useState(() => viewKey(initialView, initialToday));
  const [panelOpen, setPanelOpen] = useState(initialPanelOpen);
  const [layout, setLayout] = useState(initialLayout);
  const [rememberedWeekday, setRememberedWeekday] = useState<number | null>(() =>
    initialView.week ? null : workWeekDayIndex(initialView.day ?? initialToday)
  );
  const [profiles, setProfiles] = useState(initialProfiles);
  const [plans, setPlans] = useState(initialPlans);
  const [pinnedIds, setPinnedIds] = useState(initialPinnedIds);
  const [today, setToday] = useState(initialToday);
  const [arrival, setArrival] = useState<string | null>(null);
  const [syncError, setSyncError] = useState(false);
  const viewRef = useRef(initialView);
  const todayRef = useRef(initialToday);
  // Attendance already fetched per view, so revisiting one shows it before the refresh lands.
  const cache = useRef(new Map([[viewKey(initialView, initialToday), initialProfiles]]));
  const inflight = useRef(new Map<string, Promise<UserWithExtras[] | undefined>>());
  const previous = useRef(initialProfiles);
  const refreshQueue = useRef<ReturnType<typeof createAttendanceRefresh> | null>(null);
  const mounted = useRef(false);
  const arrivalTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const { seenSince, markSeen } = useLastSeen(userId);
  const updateToday = useCallback((date: string) => {
    todayRef.current = date;
    setToday(date);
  }, []);

  const fetchView = useCallback((target: View) => {
    const key = viewKey(target, todayRef.current);
    let request = inflight.current.get(key);
    if (!request) {
      request = getWeekOverviewAction(target.week, target.day)
        .then((users) => {
          // The server resolved "today" itself, so file it under the date it is now.
          if (users) cache.current.set(viewKey(target, copenhagenDate()), users);
          return users;
        })
        .finally(() => inflight.current.delete(key));
      inflight.current.set(key, request);
    }
    return request;
  }, []);

  // Switching day or week updates the page at once. Cached attendance is shown immediately and
  // refreshed; otherwise placeholders stand in until the server answers.
  const show = useCallback(
    (next: View, fallbackHref: string) => {
      const previousView = viewRef.current;
      viewRef.current = next;
      setView(next);
      if (!next.week) {
        setRememberedWeekday(workWeekDayIndex(next.day ?? todayRef.current));
      } else if (
        previousView.week &&
        previousView.week !== next.week &&
        next.week === workWeekStart(todayRef.current)
      ) {
        // Jumping back to the current week from another week should highlight today.
        setRememberedWeekday(null);
      }
      const key = viewKey(next, todayRef.current);
      const apply = (users: UserWithExtras[]) => {
        if (!mounted.current || !sameView(viewRef.current, next)) return;
        previous.current = users;
        setProfiles(users);
        setLoadedKey(key);
        setSyncError(false);
      };
      const cached = cache.current.get(key);
      if (cached) apply(cached);
      fetchView(next)
        .then((users) => users && apply(users))
        .catch(() => {
          if (!mounted.current || !sameView(viewRef.current, next)) return;
          if (cached) setSyncError(true);
          else window.location.assign(fallbackHref);
        });
    },
    [fetchView]
  );

  const navigate = useCallback(
    (href: string) => {
      const next = viewFromHref(href);
      if (!next) return window.location.assign(href);
      if (href !== window.location.pathname + window.location.search) {
        window.history.pushState(null, '', href);
      }
      show(next, href);
    },
    [show]
  );

  const prefetchView = useCallback(
    (next: View) => {
      if (cache.current.has(viewKey(next, todayRef.current))) return Promise.resolve();
      return fetchView(next).then(
        () => undefined,
        () => undefined
      );
    },
    [fetchView]
  );

  const prefetch = useCallback(
    (href: string) => {
      const next = viewFromHref(href);
      if (next) void prefetchView(next);
    },
    [prefetchView]
  );

  // Pins change instantly and roll back when the server refuses them. They are not polled, so
  // the list cannot flicker back to an older state while a change is on its way.
  const changePin = useCallback(async (colleagueUserId: string, pinned: boolean) => {
    const add = (ids: string[]) =>
      ids.includes(colleagueUserId) ? ids : [...ids, colleagueUserId];
    const remove = (ids: string[]) => ids.filter((id) => id !== colleagueUserId);
    setPinnedIds(pinned ? add : remove);
    try {
      const result = await (pinned ? pinColleagueAction : unpinColleagueAction)(colleagueUserId);
      if (!result.ok) throw new Error(result.error);
    } catch (error) {
      setPinnedIds(pinned ? remove : add);
      toast(error instanceof Error ? error.message : 'Could not update your pinned colleagues 🚫');
    }
  }, []);

  // Synchronize server attendance with broadcasts, the clock, and browser visibility.
  useEffect(() => {
    mounted.current = true;
    let active = true;
    let lastFullRefresh = Date.now();
    let retryPlans = false;
    const queue = createAttendanceRefresh(async (plansDirty) => {
      const includePlans = plansDirty || retryPlans;
      if (document.visibilityState !== 'visible') return;
      const target = viewRef.current;
      // A navigation or prefetch started before the event may return an older snapshot.
      const prior = inflight.current.get(viewKey(target, todayRef.current));
      const readBoard = async () => {
        if (prior) await prior.catch(() => undefined);
        if (active && sameView(viewRef.current, target)) return fetchView(target);
      };
      const [board, upcoming] = await Promise.allSettled([
        readBoard(),
        includePlans ? getMyUpcomingStatusesAction() : undefined,
      ]);
      if (!active) return;
      retryPlans = upcoming.status === 'rejected';
      if (upcoming.status === 'fulfilled' && upcoming.value) setPlans(upcoming.value);
      if (!sameView(viewRef.current, target)) return;
      if (board.status === 'rejected' || !board.value) {
        setSyncError(true);
        return;
      }
      const users = board.value;
      const before = new Set(previous.current.filter(isInOffice).map((person) => person.userId));
      const arrivals = users.filter((person) => isInOffice(person) && !before.has(person.userId));
      if (arrivals.length) {
        setArrival(
          arrivals.length === 1
            ? `${personName(arrivals[0])} is now in office`
            : `${arrivals.length} people are now in office`
        );
        if (arrivalTimer.current) clearTimeout(arrivalTimer.current);
        arrivalTimer.current = setTimeout(() => setArrival(null), 7000);
      }
      const now = copenhagenDate();
      previous.current = users;
      setProfiles(users);
      updateToday(now);
      setLoadedKey(viewKey(target, now));
      setSyncError(upcoming.status === 'rejected');
      if (includePlans && upcoming.status === 'fulfilled') lastFullRefresh = Date.now();
    });
    refreshQueue.current = queue;
    const refresh = () => {
      if (document.visibilityState === 'visible') queue.request(true);
    };
    // While broadcasts arrive, polling is only a safety net for missed events and the date
    // rolling over. Without a live channel (no Supabase, or it dropped), it is the only source.
    let live = false;
    let joined = false;
    const channel = supabase
      ?.channel('status-sync')
      .on('broadcast', { event: 'status_updated' }, ({ payload }) => {
        if (document.visibilityState === 'visible')
          queue.request(readAffectedUserIds(payload)?.includes(userId) ?? true);
      })
      .subscribe((state) => {
        live = state === 'SUBSCRIBED';
        if (!live) return;
        // Broadcasts sent while the channel was down are lost, so catch up after a rejoin.
        if (joined) refresh();
        joined = true;
      });
    const timer = window.setInterval(() => {
      if (!live || Date.now() - lastFullRefresh >= LIVE_POLL_MS) refresh();
    }, FALLBACK_POLL_MS);
    document.addEventListener('visibilitychange', refresh);
    const onPopState = () => {
      const next = viewFromHref(window.location.href);
      if (next && !sameView(next, viewRef.current)) show(next, window.location.href);
    };
    window.addEventListener('popstate', onPopState);
    return () => {
      window.removeEventListener('popstate', onPopState);
      active = false;
      refreshQueue.current = null;
      queue.dispose();
      mounted.current = false;
      clearInterval(timer);
      if (arrivalTimer.current) clearTimeout(arrivalTimer.current);
      document.removeEventListener('visibilitychange', refresh);
      if (channel) void supabase?.removeChannel(channel);
    };
  }, [fetchView, show, updateToday, userId]);

  // Remember whether a day or a week was last on screen, so the next plain visit opens it again.
  useEffect(() => rememberWeekScope(view.week ? 'week' : 'day'), [view.week]);

  // Publish off-today navigation state so the mobile bottom tab can offer a 1-tap return to today.
  useEffect(() => {
    const currentWeekStart = workWeekStart(today);
    if (view.week) {
      if (view.week === currentWeekStart) {
        setTodayReturn(null);
      } else {
        const href = `/today?week=${currentWeekStart}`;
        setTodayReturn({
          direction: view.week > currentWeekStart ? 'earlier' : 'later',
          href,
          jump: () => navigate(href),
        });
      }
    } else {
      const shownDay = view.day ?? today;
      if (shownDay === today) {
        setTodayReturn(null);
      } else {
        setTodayReturn({
          direction: shownDay > today ? 'earlier' : 'later',
          href: '/today',
          jump: () => navigate('/today'),
        });
      }
    }
    return () => setTodayReturn(null);
  }, [view.week, view.day, today, navigate]);

  const viewDays = view.week ? workWeekDays(view.week) : [view.day ?? today];
  const initialSelectedDay =
    view.week && rememberedWeekday !== null ? viewDays[rememberedWeekday] : undefined;
  const loading = loadedKey !== viewKey(view, today);

  // Once the current view is on screen, quietly fetch every view its buttons lead to, one at a
  // time and only when the browser is idle, so the next click is usually answered from the cache.
  useEffect(() => {
    if (loading) return;
    const defaultWeekDay =
      initialSelectedDay ?? (viewDays.includes(todayRef.current) ? todayRef.current : view.week);
    const targets: View[] = view.week
      ? [
          { week: shiftWorkWeek(view.week, 1) },
          { week: shiftWorkWeek(view.week, -1) },
          ...(defaultWeekDay && defaultWeekDay !== todayRef.current
            ? [{ day: defaultWeekDay }]
            : []),
          {},
          { week: workWeekStart(todayRef.current) },
        ]
      : [
          { day: adjacentWeekday(viewDays[0], 1) },
          { day: adjacentWeekday(viewDays[0], -1) },
          { week: workWeekStart(viewDays[0]) },
          {},
        ];
    let cancelled = false;
    const run = async () => {
      for (const target of targets) {
        if (cancelled || document.visibilityState !== 'visible') return;
        await prefetchView(target);
      }
    };
    const idle =
      window.requestIdleCallback ?? ((callback: () => void) => window.setTimeout(callback, 200));
    const cancelIdle = window.cancelIdleCallback ?? window.clearTimeout;
    const handle = idle(() => void run());
    return () => {
      cancelled = true;
      cancelIdle(handle);
    };
    // viewDays follows the view and today, both already covered by these dependencies.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loading, view, today, initialSelectedDay, prefetchView]);
  return (
    <WeekOverview
      key={viewKey(view, today)}
      profiles={profiles}
      userId={userId}
      days={viewDays}
      today={today}
      weekStart={view.week ?? workWeekStart(viewDays[0])}
      currentWeekStart={workWeekStart(today)}
      arrival={arrival}
      syncError={syncError}
      loading={loading}
      plans={plans}
      pinnedIds={pinnedIds}
      initialPanelOpen={panelOpen}
      onPanelChange={setPanelOpen}
      initialLayout={layout}
      onLayoutChange={setLayout}
      initialSelectedDay={initialSelectedDay}
      onNavigate={navigate}
      onPrefetch={prefetch}
      onPinChange={(id, pinned) => void changePin(id, pinned)}
      onStatusSaved={(affectedId = userId) => refreshQueue.current?.request(affectedId === userId)}
      canSetColleagueStatus={canSetColleagueStatus}
      seenSince={seenSince}
      onMarkSeen={markSeen}
    />
  );
};
