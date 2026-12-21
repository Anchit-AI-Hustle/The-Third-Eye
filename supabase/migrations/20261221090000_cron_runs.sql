-- Every scheduled job should leave a row saying it ran. Without one, "the job
-- did not run" and "the job ran and nothing needed changing" look identical -
-- provider_health, for instance, only writes when a provider's state changes,
-- so a healthy probe is indistinguishable from a probe that never happened.
create table if not exists cron_runs (
  id bigserial primary key,
  job text not null,
  ran_at timestamptz not null default now(),
  ok boolean not null,
  ms integer,
  detail text
);
create index if not exists cron_runs_job_ran_at_idx on cron_runs(job, ran_at desc);
alter table cron_runs enable row level security;
-- No policies: only the server (service role) reads or writes this.
