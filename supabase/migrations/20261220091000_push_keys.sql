-- Web push needs a VAPID key pair, and the pair is generated rather than issued.
-- Keeping it in the database means a deployment does not lose push because two
-- dashboard variables were never carried over from the previous host. The
-- private half is stored encrypted with the app's own key.
create table if not exists push_keys (
  id text primary key,
  public_key text not null,
  private_key text not null,
  created_at timestamptz not null default now()
);
alter table push_keys enable row level security;
-- No policies: only the service role (the server) may read or write this.
