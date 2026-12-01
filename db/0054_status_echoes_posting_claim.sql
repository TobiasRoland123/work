-- Additive claim columns for two-phase Echo posting and nonce-based Slack reconciliation.
ALTER TABLE "status_echoes" ADD COLUMN "claimed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "status_echoes" ADD COLUMN "post_nonce" text;--> statement-breakpoint
ALTER TABLE "status_echoes" ADD COLUMN "claimed_text" text;
