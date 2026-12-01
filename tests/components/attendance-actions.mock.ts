import { vi } from 'vitest';

// Browser component tests never call the database or post to Slack.
export const planStatusAction = vi.fn();
export const planColleagueStatusAction = vi.fn();
export const getMyUpcomingStatusesAction = vi.fn();
export const getWeekOverviewAction = vi.fn();
export const pinColleagueAction = vi.fn();
export const unpinColleagueAction = vi.fn();
export const correctImportedStatusAction = vi.fn();
export const deleteStatusByIdAction = vi.fn();
