-- Live bank feed (Stripe Financial Connections, read-only): Chase balances and transactions.
-- Applied as migration "bank_feed". Written only by the bank-sync Edge Function (service role);
-- finance users read, finance editors can set a label or which Tracker account a link maps to.

create table if not exists public.bank_feed_settings (
  id int primary key default 1 check (id = 1),
  stripe_customer text not null default '',
  updated_at timestamptz not null default now()
);
insert into public.bank_feed_settings (id) values (1) on conflict do nothing;

create table if not exists public.bank_links (
  fc_account_id text primary key,                 -- Stripe fca_...
  account_id uuid references public.fin_accounts(id) on delete set null,  -- Tracker account it feeds
  institution text not null default '',
  display_name text not null default '',
  last4 text not null default '',
  category text not null default '',              -- cash / credit
  subcategory text not null default '',           -- checking / credit_card ...
  status text not null default 'active',          -- active / inactive / disconnected
  balance_current numeric(14,2),
  balance_available numeric(14,2),
  balance_as_of timestamptz,
  balance_refreshed_at timestamptz,
  txn_refresh_status text not null default '',
  txn_refreshed_at timestamptz,
  synced_at timestamptz,
  last_error text not null default '',
  created_at timestamptz not null default now()
);

create table if not exists public.bank_txns (
  id text primary key,                            -- Stripe fctxn_...
  fc_account_id text not null references public.bank_links(fc_account_id) on delete cascade,
  account_id uuid references public.fin_accounts(id) on delete set null,
  txn_date date not null,                         -- New York date of transacted_at
  description text not null default '',
  amount numeric(14,2) not null,                  -- same sign as statement lines: money out / charges negative
  status text not null default 'posted',          -- pending / posted / void
  label text not null default '',
  updated_at timestamptz not null default now()
);
create index if not exists bank_txns_acct_date on public.bank_txns (account_id, txn_date);
create index if not exists bank_txns_fc on public.bank_txns (fc_account_id, txn_date);

alter table public.bank_feed_settings enable row level security;
alter table public.bank_links enable row level security;
alter table public.bank_txns enable row level security;

create policy "finance reads bank_links" on public.bank_links for select to authenticated using ((select public.can_see('finance')));
create policy "finance editors change bank_links" on public.bank_links for update to authenticated
  using ((select public.can_see('finance')) and (select public.can_write())) with check ((select public.can_see('finance')) and (select public.can_write()));
create policy "finance reads bank_txns" on public.bank_txns for select to authenticated using ((select public.can_see('finance')));
create policy "finance editors change bank_txns" on public.bank_txns for update to authenticated
  using ((select public.can_see('finance')) and (select public.can_write())) with check ((select public.can_see('finance')) and (select public.can_write()));
-- bank_feed_settings: no policies (service role only).

-- Pull new transactions every 3 hours; balances refresh once a day inside the function.
select cron.schedule('bank-sync', '50 */3 * * *', $$select net.http_post(url := 'https://hipuhixrfabjnbtwrldn.supabase.co/functions/v1/bank-sync', headers := jsonb_build_object('Content-Type','application/json','x-cron-secret', public.meta_sync_secret()), body := '{"action":"sync"}'::jsonb, timeout_milliseconds := 120000)$$);
