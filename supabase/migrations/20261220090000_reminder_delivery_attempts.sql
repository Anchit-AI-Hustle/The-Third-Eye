-- A reminder that could not be delivered used to be indistinguishable from one
-- that was never due: every failed cron claim pushed fire_at forward by the same
-- ten minutes, so it slid forever and nothing said it had tried. These two
-- columns let the row carry what actually happened, so the app can tell the
-- person instead of pretending the reminder is on its way.

alter table reminders add column if not exists attempts integer not null default 0;
alter table reminders add column if not exists last_error text;

comment on column reminders.attempts is 'Failed delivery attempts since the last success; drives the retry backoff.';
comment on column reminders.last_error is 'Why the last delivery attempt reached nobody, in the words of the layer that refused.';
