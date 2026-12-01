-- 0053 created slack_import_runs and slack_import_items by hand, without a snapshot, so
-- drizzle-kit also emitted CREATE TABLE statements for them here. They are removed: 0053 already
-- creates those tables. This snapshot records them so later migrations do not repeat them.
--
-- No policies are added. The app reaches these tables only through Drizzle with the server role,
-- which owns them and bypasses RLS, so Supabase's anon and authenticated roles get no rows.
ALTER TABLE "business_phone_numbers" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "organisation_roles" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "organisations" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "users_business_phone_numbers" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "users_organisation_roles" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
-- Defence in depth: the app never uses PostgREST for data, so the Supabase API roles need no
-- privileges on these tables. Realtime broadcast uses no table grants. The roles exist only on
-- Supabase, so local and test databases skip this.
DO $$
DECLARE
  api_role text;
  tbl text;
BEGIN
  FOREACH api_role IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = api_role);
    FOREACH tbl IN ARRAY ARRAY[
      'organisations',
      'organisation_roles',
      'users_organisation_roles',
      'business_phone_numbers',
      'users_business_phone_numbers'
    ] LOOP
      EXECUTE format('REVOKE ALL ON TABLE public.%I FROM %I', tbl, api_role);
      EXECUTE format(
        'REVOKE ALL ON SEQUENCE %s FROM %I',
        pg_get_serial_sequence(format('public.%I', tbl), 'id'),
        api_role
      );
    END LOOP;
  END LOOP;
END
$$;
