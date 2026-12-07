// Solid Gold Systems Tracker - live bank feed through Stripe Financial Connections (read-only).
// SGS links its Chase accounts once (Finance > Statements > Connect Chase); Stripe then reads, never moves money:
//   - balances (refreshed once a day, or on "Sync now")
//   - every transaction on the account, pending and posted (Stripe pulls new ones daily; this function
//     copies them into public.bank_txns every 3 hours, deduped by Stripe's transaction id)
// Amounts use the statement sign: money out / card charges negative, deposits / card payments positive.
// Actions: config, session, link {session_id}, sync {force}, map {fc_account_id, account_id}, disconnect {fc_account_id}.
// Auth: x-cron-secret (Vault meta_sync_secret, sync only) or a signed-in team member with Finance
// (changes need edit rights).
// Secrets: STRIPE_FC_KEY (restricted key: Financial Connections write, Customers write) and
// STRIPE_PUBLISHABLE_KEY (pk_live_..., used by the browser to open Stripe's bank login).
import { createClient } from "npm:@supabase/supabase-js@2";

const ALLOWED_ORIGINS = ["https://tracker.solidgoldsystems.com", "https://solidgoldtracker.netlify.app"];
const BALANCE_EVERY_H = 20;          // automatic balance refresh at most about once a day
const FIRST_PULL_DAYS = 180;         // Stripe keeps up to 180 days
const REPULL_DAYS = 21;              // later runs re-read 3 weeks so pending -> posted/void changes land

const url = Deno.env.get("SUPABASE_URL")!;
function serviceKey(): string {
  try { const k = JSON.parse(Deno.env.get("SUPABASE_SECRET_KEYS") || "{}"); if (k.default) return k.default; } catch (_) { /* legacy */ }
  return Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
}
const db = createClient(url, serviceKey(), { auth: { persistSession: false, autoRefreshToken: false } });

function cors(req: Request) {
  const origin = req.headers.get("origin") || "";
  return {
    "Access-Control-Allow-Origin": ALLOWED_ORIGINS.includes(origin) ? origin : ALLOWED_ORIGINS[0],
    "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-cron-secret",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Vary": "Origin",
  };
}
function json(req: Request, status: number, body: unknown) {
  return new Response(JSON.stringify(body), { status, headers: { ...cors(req), "Content-Type": "application/json" } });
}
// What the signed-in user may do: { see: finance tab, write: edit rights }.
async function access(token: string): Promise<{ see: boolean; write: boolean }> {
  if (!token) return { see: false, write: false };
  const user = createClient(url, Deno.env.get("SUPABASE_ANON_KEY") || "", { auth: { persistSession: false }, global: { headers: { Authorization: "Bearer " + token } } });
  const [team, see, write] = await Promise.all([user.rpc("is_team"), user.rpc("can_see", { tab: "finance" }), user.rpc("can_write")]);
  const ok = !team.error && team.data === true && !see.error && see.data === true;
  return { see: ok, write: ok && !write.error && write.data === true };
}

const key = () => Deno.env.get("STRIPE_FC_KEY") || "";
async function stripe(method: "GET" | "POST", path: string, params: [string, string][] = []) {
  const qs = new URLSearchParams(params).toString();
  const res = await fetch("https://api.stripe.com/v1" + path + (method === "GET" && qs ? "?" + qs : ""), {
    method,
    headers: { Authorization: "Bearer " + key(), ...(method === "POST" ? { "Content-Type": "application/x-www-form-urlencoded" } : {}) },
    body: method === "POST" ? qs : undefined,
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(((body.error && body.error.message) || "Stripe error " + res.status) + " [" + path + "]");
  return body;
}
async function stripeAll(path: string, params: [string, string][]) {
  const out: any[] = [];
  let after = "";
  for (let i = 0; i < 200; i++) {
    const r = await stripe("GET", path, [...params, ["limit", "100"], ...(after ? [["starting_after", after]] as [string, string][] : [])]);
    out.push(...(r.data || []));
    if (!r.has_more || !r.data.length) return out;
    after = r.data[r.data.length - 1].id;
  }
  return out;
}
function nyDate(unix: number) {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(unix * 1000));
}
const iso = (unix?: number | null) => unix ? new Date(unix * 1000).toISOString() : null;
const usd = (o: any) => (o && typeof o.usd === "number") ? o.usd / 100 : null;

async function customerId(): Promise<string> {
  const { data } = await db.from("bank_feed_settings").select("stripe_customer").eq("id", 1).single();
  if (data?.stripe_customer) return data.stripe_customer;
  const c = await stripe("POST", "/customers", [["name", "Solid Gold Systems (Tracker bank feed)"], ["metadata[tracker]", "bank_feed"]]);
  await db.from("bank_feed_settings").upsert({ id: 1, stripe_customer: c.id, updated_at: new Date().toISOString() });
  return c.id;
}

// Save what Stripe knows about one linked account (name, balance, refresh states).
async function saveAccount(a: any, extra: Record<string, unknown> = {}) {
  const bal = a.balance || null;
  const row: Record<string, unknown> = {
    fc_account_id: a.id,
    institution: a.institution_name || "",
    display_name: a.display_name || "",
    last4: a.last4 || "",
    category: a.category || "",
    subcategory: a.subcategory || "",
    status: a.status || "active",
    txn_refresh_status: a.transaction_refresh?.status || "",
    txn_refreshed_at: iso(a.transaction_refresh?.last_attempted_at),
    ...extra,
  };
  if (bal) {
    row.balance_current = usd(bal.current);
    row.balance_available = bal.type === "cash" ? usd(bal.cash?.available) : null;
    row.balance_as_of = iso(bal.as_of);
  }
  if (a.balance_refresh?.status === "succeeded" && !row.balance_refreshed_at) row.balance_refreshed_at = iso(a.balance_refresh.last_attempted_at);
  const { error } = await db.from("bank_links").upsert(row, { onConflict: "fc_account_id" });
  if (error) throw error;
}

async function pullTxns(link: any) {
  // Full history until Stripe's first transaction pull has finished, then only recent weeks.
  const first = !link.synced_at || link.txn_refresh_status !== "succeeded";
  const since = Math.floor(Date.now() / 1000) - (first ? FIRST_PULL_DAYS : REPULL_DAYS) * 86400;
  const list = await stripeAll("/financial_connections/transactions", [["account", link.fc_account_id], ["transacted_at[gte]", String(since)]]);
  const rows = list.map((t: any) => ({
    id: t.id, fc_account_id: link.fc_account_id, account_id: link.account_id,
    txn_date: nyDate(t.transacted_at), description: t.description || "", amount: t.amount / 100,
    status: t.status || "posted", updated_at: new Date().toISOString(),
  }));
  // Labels set in Tracker stay (they aren't in these rows, so upsert leaves them alone).
  for (let i = 0; i < rows.length; i += 500) {
    const { error } = await db.from("bank_txns").upsert(rows.slice(i, i + 500), { onConflict: "id" });
    if (error) throw error;
  }
  return rows.length;
}

async function sync(force: boolean) {
  const { data: links, error } = await db.from("bank_links").select("*").neq("status", "disconnected");
  if (error) throw error;
  const out: any[] = [];
  for (const link of links || []) {
    try {
      let a = await stripe("GET", "/financial_connections/accounts/" + link.fc_account_id);
      const now = Date.now() / 1000;
      const can = (r: any) => !r || !r.next_refresh_available_at || r.next_refresh_available_at <= now;
      // Last balance refresh that finished: Stripe's record wins (the refresh call below answers "pending",
      // so the row saved after it can't record the success itself).
      const okBal = a.balance_refresh?.status === "succeeded" ? a.balance_refresh.last_attempted_at || 0 : 0;
      const lastBal = Math.max(link.balance_refreshed_at ? new Date(link.balance_refreshed_at).getTime() / 1000 : 0, okBal);
      const feats: [string, string][] = [];
      if (a.status === "active" && can(a.balance_refresh) && a.balance_refresh?.status !== "pending" && (force || now - lastBal > BALANCE_EVERY_H * 3600)) feats.push(["features[]", "balance"]);
      if (a.status === "active" && force && can(a.transaction_refresh) && a.transaction_refresh?.status !== "pending") feats.push(["features[]", "transactions"]);
      if (feats.length) {
        try { a = await stripe("POST", "/financial_connections/accounts/" + a.id + "/refresh", feats); } catch (_) { /* refresh not available yet: keep last data */ }
      }
      // Make sure the daily transaction subscription is on (linking turns it on; this keeps it on).
      if (a.status === "active" && !(a.subscriptions || []).includes("transactions")) {
        try { await stripe("POST", "/financial_connections/accounts/" + a.id + "/subscribe", [["features[]", "transactions"]]); } catch (_) { /* retried next run */ }
      }
      const n = await pullTxns(link);
      await saveAccount(a, { synced_at: new Date().toISOString(), last_error: "", ...(lastBal ? { balance_refreshed_at: iso(lastBal) } : {}) });
      out.push({ account: link.fc_account_id, txns: n, refreshing: feats.map((f) => f[1]) });
    } catch (e) {
      const msg = String((e as Error).message || e).slice(0, 500);
      await db.from("bank_links").update({ last_error: msg }).eq("fc_account_id", link.fc_account_id);
      out.push({ account: link.fc_account_id, error: msg });
    }
  }
  return { ok: out.every((o) => !o.error), accounts: out };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors(req) });
  if (req.method !== "POST") return json(req, 405, { error: "Method not allowed" });
  let body: any = {};
  try { body = await req.json(); } catch (_) { /* empty */ }
  let fromCron = false;
  const sent = req.headers.get("x-cron-secret") || "";
  if (sent) { const { data: secret } = await db.rpc("meta_sync_secret"); fromCron = !!secret && sent === secret; }
  const who = fromCron ? { see: true, write: false } : await access((req.headers.get("authorization") || "").replace(/^Bearer\s+/i, ""));
  if (!who.see) return json(req, 403, { error: "Not allowed" });
  const configured = !!key() && !!Deno.env.get("STRIPE_PUBLISHABLE_KEY");
  const action = String(body.action || "sync");
  try {
    if (action === "config") {
      return json(req, 200, { ok: true, configured });
    }
    if (!configured) return json(req, 200, { ok: false, configured: false, error: "The bank feed isn't set up yet (Stripe keys missing in Supabase)." });
    if (action === "sync") {
      if (!fromCron && !who.write && body.force) return json(req, 403, { error: "View-only access" });
      return json(req, 200, await sync(!fromCron && !!body.force));
    }
    if (fromCron || !who.write) return json(req, 403, { error: "View-only access" });

    if (action === "session") {
      const s = await stripe("POST", "/financial_connections/sessions", [
        ["account_holder[type]", "customer"], ["account_holder[customer]", await customerId()],
        ["permissions[]", "balances"], ["permissions[]", "transactions"],
        ["prefetch[]", "balances"], ["prefetch[]", "transactions"],
        ["filters[countries][]", "US"],
      ]);
      return json(req, 200, { ok: true, client_secret: s.client_secret, publishable_key: Deno.env.get("STRIPE_PUBLISHABLE_KEY") });
    }
    if (action === "link") {
      if (!/^fcsess_/.test(String(body.session_id || ""))) return json(req, 400, { error: "Missing session" });
      const s = await stripe("GET", "/financial_connections/sessions/" + body.session_id);
      const accounts = s.accounts?.data || [];
      const { data: fin } = await db.from("fin_accounts").select("id,kind,last4");
      const { data: existing } = await db.from("bank_links").select("fc_account_id,account_id");
      for (const a of accounts) {
        const had = (existing || []).find((x: any) => x.fc_account_id === a.id);
        const match = (fin || []).find((f: any) => f.last4 && f.last4 === a.last4) || null;
        await saveAccount(a, { account_id: had?.account_id || match?.id || null, status: a.status || "active" });
        try { await stripe("POST", "/financial_connections/accounts/" + a.id + "/subscribe", [["features[]", "transactions"]]); } catch (_) { /* sync retries */ }
      }
      const r = await sync(false);
      return json(req, 200, { ok: true, linked: accounts.length, sync: r });
    }
    if (action === "map") {
      const id = String(body.fc_account_id || "");
      const acct = body.account_id ? String(body.account_id) : null;
      const { error: e1 } = await db.from("bank_links").update({ account_id: acct }).eq("fc_account_id", id);
      if (e1) throw e1;
      const { error: e2 } = await db.from("bank_txns").update({ account_id: acct }).eq("fc_account_id", id);
      if (e2) throw e2;
      return json(req, 200, { ok: true });
    }
    if (action === "disconnect") {
      const id = String(body.fc_account_id || "");
      if (!/^fca_/.test(id)) return json(req, 400, { error: "Missing account" });
      try { await stripe("POST", "/financial_connections/accounts/" + id + "/disconnect"); } catch (e) { if (!/disconnected|inactive/i.test(String((e as Error).message))) throw e; }
      await db.from("bank_links").update({ status: "disconnected" }).eq("fc_account_id", id);
      return json(req, 200, { ok: true });
    }
    return json(req, 400, { error: "Unknown action" });
  } catch (e) {
    return json(req, 200, { ok: false, error: String((e as Error).message || e).slice(0, 500) });
  }
});
