import { sql } from 'drizzle-orm';
import {
  pgTable,
  unique,
  serial,
  varchar,
  text,
  timestamp,
  pgEnum,
  integer,
  date,
  pgPolicy,
  jsonb,
  boolean,
  numeric,
  index,
  primaryKey,
  check,
} from 'drizzle-orm/pg-core';

export const systemRole = pgEnum('system_role', ['ADMIN', 'MANAGER', 'EMPLOYEE']);
export const userStatus = pgEnum('user_status', [
  'IN_OFFICE',
  'FROM_HOME',
  'AT_CLIENT',
  'SICK',
  'IN_LATE',
  'LEAVING_EARLY',
  'VACATION',
  'CHILD_SICK',
  'ON_LEAVE',
  'AWAY',
  'REMOTE',
]);

export const organisations = pgTable('organisations', {
  id: serial().primaryKey().notNull(),
  organisationName: varchar('organisation_name', { length: 255 }),
});

export const users = pgTable(
  'users',
  {
    id: serial().notNull(),
    userId: varchar('user_id', { length: 36 }).primaryKey().notNull(),
    firstName: varchar('first_name', { length: 60 }),
    lastName: varchar('last_name', { length: 255 }),
    email: varchar({ length: 100 }).notNull(),
    systemRole: systemRole('system_role').default('EMPLOYEE').notNull(),
    // Legacy data retained for migration history. Authorization uses systemRole only.
    canReviewMessages: boolean('can_review_messages').default(false).notNull(),
    createdAt: timestamp('created_at', { mode: 'string' }).defaultNow().notNull(),
    organisationId: integer('organisation_id').references(() => organisations.id, {
      onDelete: 'restrict',
    }),
    mobilePhone: varchar('mobile_phone', { length: 20 }),
    profilePicture: text('profile_picture'),
    slackUserId: varchar('slack_user_id', { length: 32 }),
    slackTeamId: varchar('slack_team_id', { length: 32 }),
    slackDeactivated: boolean('slack_deactivated').default(false).notNull(),
    // When the person closed the invitation to try WØRK on their phone. Null until then.
    phoneInviteDismissedAt: timestamp('phone_invite_dismissed_at', { withTimezone: true }),
  },
  (table) => [
    unique('users_email_unique').on(table.email),
    unique('users_slack_identity_unique').on(table.slackTeamId, table.slackUserId),
  ]
).enableRLS();

// Legacy stats grants retained for migration history. Migration 0048 turns these viewers into
// managers; runtime authorization uses users.systemRole and never consults this table.
// No public RLS policies: only the server database role may access this table.
export const employeeStatsAccess = pgTable('employee_stats_access', {
  userId: varchar('user_id', { length: 36 })
    .primaryKey()
    .notNull()
    .references(() => users.userId, { onDelete: 'cascade' }),
  grantedByUserId: varchar('granted_by_user_id', { length: 36 }).references(() => users.userId, {
    onDelete: 'set null',
  }),
  grantedAt: timestamp('granted_at', { withTimezone: true }).defaultNow().notNull(),
}).enableRLS();

export const organisation_roles = pgTable('organisation_roles', {
  id: serial().primaryKey().notNull(),
  role_name: varchar('role_name', { length: 255 }),
});

export const users_organisation_roles = pgTable('users_organisation_roles', {
  id: serial().primaryKey().notNull(),
  userId: varchar('user_id', { length: 36 })
    .notNull()
    .references(() => users.userId, { onDelete: 'cascade' }),
  organisationRoleId: integer('organisation_role_id')
    .notNull()
    .references(() => organisation_roles.id),
});

export const business_phone_numbers = pgTable('business_phone_numbers', {
  id: serial().primaryKey().notNull(),
  businessPhoneNumber: varchar('business_phone_numbers', { length: 20 }),
});

export const users_business_phone_numbers = pgTable('users_business_phone_numbers', {
  id: serial().primaryKey().notNull(),
  userId: varchar('user_id', { length: 36 })
    .notNull()
    .references(() => users.userId, { onDelete: 'cascade' }),
  businessPhoneNumberId: integer('business_phone_numbers_id')
    .notNull()
    .references(() => business_phone_numbers.id),
});

export const status = pgTable(
  'status',
  {
    id: serial().primaryKey().notNull(),
    userID: varchar('user_id', { length: 36 })
      .notNull()
      .references(() => users.userId, { onDelete: 'cascade' }),
    // Null allows a Slack description when no attendance status fits.
    status: userStatus('status').default('IN_OFFICE'),
    details: text('details'),
    emoji: text('emoji'),
    time: timestamp('time'),
    fromDate: date('from_date'),
    toDate: date('to_date'),
    sourceMessageKey: text('source_message_key'),
    startsAt: timestamp('starts_at', { withTimezone: true }),
    endsAt: timestamp('ends_at', { withTimezone: true }),
    startsAtApproximate: boolean('starts_at_approximate').default(false).notNull(),
    endsAtApproximate: boolean('ends_at_approximate').default(false).notNull(),
    announcedAt: timestamp('announced_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { mode: 'string' }).defaultNow().notNull(),
  },
  () => [
    pgPolicy('allow_service_role_select', {
      as: 'permissive',
      for: 'select',
      to: 'service_role',
      using: sql`true`,
    }),
  ]
).enableRLS();

// Reversible links: removing a correction restores its predecessors. Editing a source
// creates new row IDs, so a correction can never suppress an unseen source revision.
export const statusSupersessions = pgTable(
  'status_supersessions',
  {
    targetStatusId: integer('target_status_id')
      .notNull()
      .references(() => status.id, { onDelete: 'cascade' }),
    replacementStatusId: integer('replacement_status_id')
      .notNull()
      .references(() => status.id, { onDelete: 'cascade' }),
  },
  (table) => [
    primaryKey({ columns: [table.targetStatusId, table.replacementStatusId] }),
    index('status_supersessions_replacement_idx').on(table.replacementStatusId),
    check(
      'status_supersessions_not_self',
      sql`${table.targetStatusId} <> ${table.replacementStatusId}`
    ),
  ]
).enableRLS();

// A person's own shortlist of colleagues whose attendance they want to see at a glance.
// No public RLS policies: only the server database role may access this table.
export const pinnedColleagues = pgTable(
  'pinned_colleagues',
  {
    userId: varchar('user_id', { length: 36 })
      .notNull()
      .references(() => users.userId, { onDelete: 'cascade' }),
    colleagueUserId: varchar('colleague_user_id', { length: 36 })
      .notNull()
      .references(() => users.userId, { onDelete: 'cascade' }),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.userId, table.colleagueUserId] }),
    check('pinned_colleagues_not_self', sql`${table.userId} <> ${table.colleagueUserId}`),
  ]
).enableRLS();

// Durable inbox. Raw processing text is cleared at terminal outcomes; reviewText retains
// bounded input only when the latest revision did not create an attendance status.
// No public RLS policies: only the server database role may access this table.
export const slackMessages = pgTable('slack_messages', {
  messageKey: text('message_key').primaryKey(),
  teamId: text('team_id').notNull(),
  channelId: text('channel_id').notNull(),
  messageTs: text('message_ts').notNull(),
  revision: text('revision').notNull(),
  slackUserId: text('slack_user_id'),
  text: text('text'),
  reviewText: text('review_text'),
  state: text('state').notNull().default('pending'),
  attempts: integer('attempts').notNull().default(0),
  nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true }).defaultNow().notNull(),
  receivedAt: timestamp('received_at', { withTimezone: true }).defaultNow().notNull(),
  outcome: jsonb('outcome'),
  convertedToStatus: boolean('converted_to_status'),
  processedAt: timestamp('processed_at', { withTimezone: true }),
}).enableRLS();

// One row per attempted AI request. Keep it separate from Slack messages so
// edits, deletion, and inbox cleanup cannot erase costs already incurred.
export const slackAiUsage = pgTable(
  'slack_ai_usage',
  {
    id: text('id').primaryKey(),
    messageKey: text('message_key').notNull(),
    revision: text('revision').notNull(),
    teamId: text('team_id').notNull(),
    channelId: text('channel_id').notNull(),
    model: text('model').notNull(),
    startedAt: timestamp('started_at', { withTimezone: true }).defaultNow().notNull(),
    completedAt: timestamp('completed_at', { withTimezone: true }),
    costUsd: numeric('cost_usd', { precision: 20, scale: 12 }),
    inputTokens: integer('input_tokens'),
    outputTokens: integer('output_tokens'),
    responseId: text('response_id'),
    state: text('state').default('started').notNull(),
  },
  (table) => [
    index('slack_ai_usage_message_key_idx').on(table.messageKey),
    index('slack_ai_usage_team_channel_started_idx').on(
      table.teamId,
      table.channelId,
      table.startedAt
    ),
  ]
).enableRLS();

// One row per successfully handled Slack message, retained through edits/deletion.
// AI usage is also consulted by the dashboard for attempts after the first handling.
export const slackMessageProcessing = pgTable(
  'slack_message_processing',
  {
    messageKey: text('message_key').primaryKey(),
    teamId: text('team_id').notNull(),
    channelId: text('channel_id').notNull(),
    handledAt: timestamp('handled_at', { withTimezone: true }).defaultNow().notNull(),
    usedAi: boolean('used_ai').notNull(),
  },
  (table) => [
    index('slack_message_processing_team_channel_handled_idx').on(
      table.teamId,
      table.channelId,
      table.handledAt
    ),
  ]
).enableRLS();

// Human review labels an extraction result without changing the attendance status.
// Keep feedback bound to the exact Slack revision so edits cannot inherit stale labels.
export const slackMessageFeedback = pgTable(
  'slack_message_feedback',
  {
    messageKey: text('message_key')
      .notNull()
      .references(() => slackMessages.messageKey, { onDelete: 'cascade' }),
    revision: text('revision').notNull(),
    preferredStatus: userStatus('preferred_status').notNull(),
    note: varchar('note', { length: 2000 }),
    reviewerUserId: varchar('reviewer_user_id', { length: 36 }).references(() => users.userId, {
      onDelete: 'set null',
    }),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [unique('slack_message_feedback_revision_unique').on(table.messageKey, table.revision)]
).enableRLS();

// A person's own correction of an imported (AI-derived) Declaration. The original Declaration
// stays untouched; the correction is a newer user Declaration linked here, and this row keeps
// the error for quality review after either Declaration is removed or replaced.
// No public RLS policies: only the server database role may access this table.
export const statusCorrections = pgTable(
  'status_corrections',
  {
    id: serial().primaryKey().notNull(),
    userId: varchar('user_id', { length: 36 })
      .notNull()
      .references(() => users.userId, { onDelete: 'cascade' }),
    originalStatusId: integer('original_status_id').references(() => status.id, {
      onDelete: 'set null',
    }),
    correctionStatusId: integer('correction_status_id').references(() => status.id, {
      onDelete: 'set null',
    }),
    sourceMessageKey: text('source_message_key').notNull(),
    // Null when the inbox no longer identifies the revision that produced the Declaration.
    sourceRevision: text('source_revision'),
    originalStatus: userStatus('original_status'),
    originalDetails: text('original_details'),
    correctedStatus: userStatus('corrected_status').notNull(),
    fromDate: date('from_date').notNull(),
    toDate: date('to_date').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    unique('status_corrections_correction_unique')
      .on(
        table.userId,
        table.sourceMessageKey,
        table.sourceRevision,
        table.correctedStatus,
        table.fromDate,
        table.toDate
      )
      .nullsNotDistinct(),
    index('status_corrections_created_idx').on(table.createdAt),
  ]
).enableRLS();

// An Echo: the bot's message in the attendance channel announcing a Declaration a person made
// about themselves in the app. Its content is copied when it is scheduled, so it can still be
// shown crossed out after the Declaration is removed; removing the Declaration clears statusId,
// which cancels the Echo. channelId and ts identify the posted Slack message.
// No public RLS policies: only the server database role may access this table.
export const statusEchoes = pgTable(
  'status_echoes',
  {
    id: serial().primaryKey().notNull(),
    statusId: integer('status_id').references(() => status.id, { onDelete: 'set null' }),
    userId: varchar('user_id', { length: 36 })
      .notNull()
      .references(() => users.userId, { onDelete: 'cascade' }),
    // The Copenhagen weekday the Echo is posted on, from 07:00.
    postOn: date('post_on').notNull(),
    status: userStatus('status').notNull(),
    emoji: text('emoji'),
    details: text('details'),
    fromDate: date('from_date').notNull(),
    toDate: date('to_date').notNull(),
    timeNote: text('time_note'),
    // scheduled → posting → posted (or back to scheduled on definite failure), failed when its day
    // ended unposted or an in-flight post could not be verified, or withdrawn when nothing of it
    // still stood by then.
    state: text('state')
      .$type<'scheduled' | 'posting' | 'posted' | 'failed' | 'withdrawn'>()
      .notNull()
      .default('scheduled'),
    attempts: integer('attempts').notNull().default(0),
    nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true }).defaultNow().notNull(),
    lastError: text('last_error'),
    // Set when claiming a row before posting so a timeout or crash can reconcile by nonce in Slack.
    claimedAt: timestamp('claimed_at', { withTimezone: true }),
    postNonce: text('post_nonce'),
    // Rendered text at claim time so reconciliation knows what was posted if the response was lost.
    claimedText: text('claimed_text'),
    channelId: text('channel_id'),
    ts: text('ts'),
    // The text Slack currently shows, so edits are only sent when it changes.
    postedText: text('posted_text'),
    postedAt: timestamp('posted_at', { withTimezone: true }),
    // Deleted in Slack: never edited again, and its Declaration is unaffected.
    deletedInSlackAt: timestamp('deleted_in_slack_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    unique('status_echoes_status_unique').on(table.statusId),
    unique('status_echoes_message_unique').on(table.channelId, table.ts),
    index('status_echoes_state_post_on_idx').on(table.state, table.postOn),
    index('status_echoes_user_idx').on(table.userId),
  ]
).enableRLS();

/** A status shown on some of the days an admin overwrote, as it was just before the change. */
export type ReplacedAnnouncement = {
  statusId: number;
  status: (typeof userStatus.enumValues)[number] | null;
  details: string | null;
  /** Set when Slack import wrote the replaced status. */
  sourceMessageKey: string | null;
  /** Null when the inbox no longer identifies the revision that produced it. */
  sourceRevision: string | null;
  fromDay: string;
  toDay: string;
};

// A status an admin set on a colleague's behalf, with what the colleague's days showed before.
// Kept to spot recurring misreadings by Slack import. Rows are never updated.
// No public RLS policies: only the server database role may access this table.
export const adminStatusChanges = pgTable(
  'admin_status_changes',
  {
    id: serial().primaryKey().notNull(),
    // Null once the admin's account is removed; the change itself stays useful.
    adminUserId: varchar('admin_user_id', { length: 36 }).references(() => users.userId, {
      onDelete: 'set null',
    }),
    userId: varchar('user_id', { length: 36 })
      .notNull()
      .references(() => users.userId, { onDelete: 'cascade' }),
    statusId: integer('status_id').references(() => status.id, { onDelete: 'set null' }),
    status: userStatus('status').notNull(),
    details: text('details'),
    time: timestamp('time'),
    fromDate: date('from_date').notNull(),
    toDate: date('to_date').notNull(),
    replaced: jsonb('replaced').$type<ReplacedAnnouncement[]>().notNull(),
    /** Whether any replaced status came from Slack import. */
    overridesImport: boolean('overrides_import').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index('admin_status_changes_created_idx').on(table.createdAt),
    index('admin_status_changes_user_idx').on(table.userId),
  ]
).enableRLS();

/** Attendance read from a phrase, with dates as day offsets from the message's Copenhagen date. */
export type ShorthandTemplate = {
  intervals: {
    status: (typeof userStatus.enumValues)[number];
    fromOffset: number;
    toOffset: number;
    startTime: string | null;
    endTime: string | null;
    startApproximate: boolean;
    endApproximate: boolean;
    /** Case-folded verbatim excerpt; matched case-insensitively in each new message. */
    comment: string | null;
  }[];
};

// One row per learned phrase in a workspace channel. An active row answers matching messages
// without AI; a blocked row keeps a phrase whose readings conflicted or were corrected from
// being learned again. Rows are kept for investigation.
// No public RLS policies: only the server database role may access this table.
export const learnedShorthands = pgTable(
  'learned_shorthands',
  {
    id: serial().primaryKey().notNull(),
    teamId: text('team_id').notNull(),
    channelId: text('channel_id').notNull(),
    phrase: text('phrase').notNull(),
    template: jsonb('template').$type<ShorthandTemplate>().notNull(),
    state: text('state').$type<'active' | 'blocked'>().notNull(),
    // AI readings of the phrase that agreed with the template when it was promoted or blocked.
    occurrences: integer('occurrences').notNull(),
    promotedAt: timestamp('promoted_at', { withTimezone: true }),
    blockedAt: timestamp('blocked_at', { withTimezone: true }),
    blockedReason: text('blocked_reason').$type<'conflict' | 'correction'>(),
    blockedByCorrectionId: integer('blocked_by_correction_id').references(
      () => statusCorrections.id,
      { onDelete: 'set null' }
    ),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    unique('learned_shorthands_phrase_unique').on(table.teamId, table.channelId, table.phrase),
  ]
).enableRLS();

// Evidence for learned shorthands: how the latest processed revision of a Slack message was read
// when its whole text is a learnable phrase. Keyed by message, so retries, reprocessing and edits
// replace the evidence instead of adding to it.
// No public RLS policies: only the server database role may access this table.
export const shorthandObservations = pgTable(
  'shorthand_observations',
  {
    messageKey: text('message_key')
      .primaryKey()
      .references(() => slackMessages.messageKey, { onDelete: 'cascade' }),
    revision: text('revision').notNull(),
    teamId: text('team_id').notNull(),
    channelId: text('channel_id').notNull(),
    phrase: text('phrase').notNull(),
    template: jsonb('template').$type<ShorthandTemplate>().notNull(),
    source: text('source').$type<'model' | 'learned'>().notNull(),
    learnedShorthandId: integer('learned_shorthand_id').references(() => learnedShorthands.id, {
      onDelete: 'set null',
    }),
    correctedAt: timestamp('corrected_at', { withTimezone: true }),
    correctionId: integer('correction_id').references(() => statusCorrections.id, {
      onDelete: 'set null',
    }),
    observedAt: timestamp('observed_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index('shorthand_observations_phrase_idx').on(table.teamId, table.channelId, table.phrase),
  ]
).enableRLS();

// Private historical import staging and audit. No public access policies.
export const slackImportRuns = pgTable('slack_import_runs', {
  id: text('id').primaryKey(),
  config: jsonb('config').notNull(),
  cutoff: timestamp('cutoff', { withTimezone: true }).notNull(),
  coverage: jsonb('coverage').notNull(),
  months: jsonb('months').notNull(),
  monthIndex: integer('month_index').default(0).notNull(),
  paused: boolean('paused').default(false).notNull(),
  spent: numeric('spent').default('0').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
}).enableRLS();
export const slackImportItems = pgTable(
  'slack_import_items',
  {
    runId: text('run_id')
      .notNull()
      .references(() => slackImportRuns.id),
    month: text('month').notNull(),
    messageKey: text('message_key').notNull(),
    revision: text('revision').notNull(),
    messageTs: text('message_ts').notNull(),
    author: text('author'),
    source: jsonb('source'),
    outcome: text('outcome').default('fetched').notNull(),
    reason: text('reason'),
    proposal: jsonb('proposal'),
    beforeState: jsonb('before_state'),
    afterState: jsonb('after_state'),
    reservedUsd: numeric('reserved_usd').default('0').notNull(),
    attempts: integer('attempts').default(0).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.runId, table.messageKey] }),
    index('slack_import_items_month').on(table.runId, table.month, table.outcome),
  ]
).enableRLS();
