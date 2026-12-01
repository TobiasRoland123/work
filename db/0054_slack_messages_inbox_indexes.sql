CREATE INDEX IF NOT EXISTS "slack_messages_state_next_attempt_idx" ON "slack_messages" USING btree ("state","next_attempt_at");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "slack_messages_state_processed_idx" ON "slack_messages" USING btree ("state","processed_at");
