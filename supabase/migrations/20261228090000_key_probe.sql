-- A value written at deploy and checked on every scan fire, so a key rotation
-- announces itself instead of showing up as clean zeros in the digest.
create table if not exists key_probe (
  id text primary key,
  cipher text not null,
  created_at timestamptz not null default now()
);
