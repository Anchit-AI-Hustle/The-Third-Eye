-- The app's database role could insert into cron_runs but had no USAGE on the
-- sequence behind `id bigserial`, so every row failed with "permission denied
-- for sequence cron_runs_id_seq" - a recorder that recorded nothing. A uuid
-- default needs no sequence and no grant beyond the table itself.
alter table cron_runs drop column if exists id;
alter table cron_runs add column id uuid primary key default gen_random_uuid();
