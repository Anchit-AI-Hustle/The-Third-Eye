-- The three Task Tracker columns the app writes on every create and completion.
--
-- They were added by supabase-schema-tasks-ui.sql, which moved to
-- docs/archive/supabase-schema/ when the canonical schema path became
-- supabase/migrations/. The build's file list (frontend/scripts/migrate.mjs)
-- only reads supabase-schema*.sql at the repository root plus
-- supabase/migrations/*.sql, so that file stopped being applied — while the row
-- it had written into public.app_migrations still said it was. Then
-- 20261109000000_restore_core_tables.sql recreated `tasks` from a definition
-- that never had these columns, and they were gone for good:
--
--   ERROR: column "assignee" of relation "tasks" does not exist   (SQLSTATE 42703)
--
-- Because the insert carries all three (lib/whatsapp.ts, lib/nativeClient.ts,
-- hooks/useLocalTasks.ts), a task created with an assignee was rejected whole,
-- and marking any task done (which stamps completed_at) never persisted.
--
-- Idempotent, and identical to the archived definition.
alter table public.tasks add column if not exists assignee     text;
alter table public.tasks add column if not exists start_date   text;
alter table public.tasks add column if not exists completed_at text;
