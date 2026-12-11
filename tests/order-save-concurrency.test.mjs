import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";

const migration = readFileSync(new URL("../supabase/migrations/20270104000000_order_save_version_guard.sql", import.meta.url), "utf8");
const monotonicMigration = readFileSync(new URL("../supabase/migrations/20270105000000_order_version_monotonic.sql", import.meta.url), "utf8");
const rangeMigration = readFileSync(new URL("../supabase/migrations/20270117000000_driver_history_order_finance.sql", import.meta.url), "utf8");
const ids = ["00000000-0000-4000-8000-000000000001", "00000000-0000-4000-8000-000000000002"];
const region = "60000000-0000-4000-8000-000000000001";

async function fixture(t) {
  const db = new PGlite();
  t.after(() => db.close());
  await db.exec(`
    create role anon; create role authenticated;
    create table public.orders (
      id uuid primary key, region_id uuid, import_batch_id uuid, import_batch_index integer,
      split_group_id uuid, vehicle text, vehicle_plate text, date date, end_date date,
      off_dates date[], customer text, phone text, pickup text, destination text, flight_number text,
      time text, status text, notes text, driver text, order_source text, company text,
      sales_rep text, order_price numeric, accounting_status text, invoice_status text,
      invoice_sent_date date, deposit_method text, deposit_date date, accounting_assignee text,
      finance_note text, finance_by_date jsonb, last_operation jsonb
    );
    create sequence public.version_sequence;
    create function public.stamp_order() returns trigger language plpgsql as $$
    begin new.last_operation := jsonb_build_object('version',nextval('public.version_sequence')); return new; end $$;
    create trigger stamp before insert or update on public.orders for each row execute function public.stamp_order();
    grant select,insert,update on public.orders to authenticated;
    grant usage on sequence public.version_sequence to authenticated;
  `);
  await db.exec(migration);
  await db.exec("set role authenticated");
  const row = id => ({ id, region_id: region, date: "2026-12-01", end_date: "2026-12-01",
    off_dates: [], finance_by_date: { "2026-12-01": { fuelCost: 0 } }, customer: "Test" });
  const save = async entries => (await db.query("select public.save_orders_if_unchanged($1::jsonb) as result",
    [JSON.stringify(entries)])).rows[0].result;
  const get = async id => (await db.query("select to_jsonb(o) as row from public.orders o where id=$1", [id])).rows[0]?.row;
  return { db, row, save, get };
}

test("stale order snapshots cannot overwrite fuel and new rows cannot replace existing orders", async t => {
  const { db, row, save, get } = await fixture(t);
  const [created] = await save([{ row: row(ids[0]), exists: false, version: null }]);
  const stale = await get(ids[0]);
  await db.query("update public.orders set finance_by_date=$2 where id=$1",
    [ids[0], JSON.stringify({ "2026-12-01": { fuelCost: 6000 } })]);
  await assert.rejects(save([{ row: { ...stale, customer: "Outdated" }, exists: true,
    version: created.last_operation }]), /Order changed since editing/);
  const after = await get(ids[0]);
  assert.equal(after.customer, "Test");
  assert.equal(after.finance_by_date["2026-12-01"].fuelCost, 6000);
  await assert.rejects(save([{ row: row(ids[0]), exists: false, version: null }]), /already exists/);
  const [saved] = await save([{ row: { ...after, customer: "Current" }, exists: true,
    version: after.last_operation }]);
  assert.notDeepEqual(saved.last_operation, created.last_operation);
  assert.equal((await get(ids[0])).customer, "Current");
});

test("a stale member rejects the whole batch and deleted orders are not resurrected", async t => {
  const { db, row, save, get } = await fixture(t);
  await save(ids.map(id => ({ row: row(id), exists: false, version: null })));
  const first = await get(ids[0]), second = await get(ids[1]);
  await db.query("update public.orders set customer='Other session' where id=$1", [ids[1]]);
  await assert.rejects(save([
    { row: { ...first, customer: "Batch write" }, exists: true, version: first.last_operation },
    { row: second, exists: true, version: second.last_operation },
  ]), /Order changed since editing/);
  assert.equal((await get(ids[0])).customer, "Test");
  assert.equal((await get(ids[1])).customer, "Other session");
  await db.exec("reset role");
  await db.query("delete from public.orders where id=$1", [ids[0]]);
  await db.exec("set role authenticated");
  await assert.rejects(save([{ row: first, exists: true, version: first.last_operation }]), /Order changed since editing/);
  assert.equal(await get(ids[0]), undefined);
});

test("the guarded save respects caller row-level permissions", async t => {
  const { db, row, save, get } = await fixture(t);
  const [created] = await save([{ row: row(ids[0]), exists: false, version: null }]);
  const existing = await get(ids[0]);
  await db.exec(`reset role;
    alter table public.orders enable row level security;
    create policy region_access on public.orders to authenticated
      using (region_id::text = current_setting('test.region', true))
      with check (region_id::text = current_setting('test.region', true));
    set role authenticated;
    set test.region = '60000000-0000-4000-8000-000000000002';`);
  await assert.rejects(save([{ row: existing, exists: true, version: created.last_operation }]),
    /Order changed since editing/);
  await assert.rejects(save([{ row: row(ids[1]), exists: false, version: null }]), /row-level security/);
  await db.exec("reset role");
  assert.equal((await get(ids[0])).customer, "Test");
  assert.equal(await get(ids[1]), undefined);
});

test("changed orders receive a strictly increasing version even when the clock repeats", async t => {
  const db = new PGlite();
  t.after(() => db.close());
  await db.exec(`
    create role anon; create role authenticated; create schema auth;
    create function auth.uid() returns uuid language sql as $$select null::uuid$$;
    create table public.profiles(id uuid,full_name text,email text);
    create table public.orders(id uuid primary key, customer text, last_operation jsonb);
    create function public.audit_business_snapshot(value jsonb) returns jsonb
      language sql immutable as $$select value - 'last_operation'$$;
  `);
  await db.exec(monotonicMigration);
  await db.query("insert into public.orders values($1,'Before',$2)", [ids[0],
    JSON.stringify({ actorId: null, actorName: "System", at: "2030-01-01T00:00:00Z" })]);
  await db.query("update public.orders set customer='Before' where id=$1", [ids[0]]);
  const same = (await db.query("select last_operation from public.orders where id=$1", [ids[0]])).rows[0].last_operation;
  assert.equal(same.at, "2030-01-01T00:00:00Z");
  await db.query("update public.orders set customer='After' where id=$1", [ids[0]]);
  const changed = (await db.query("select last_operation from public.orders where id=$1", [ids[0]])).rows[0].last_operation;
  assert.notEqual(changed.at, same.at);
  assert.equal(changed.at, "2030-01-01T00:00:00.000001+00:00");
  await db.query("update public.orders set customer='Again' where id=$1", [ids[0]]);
  const again = (await db.query("select last_operation from public.orders where id=$1", [ids[0]])).rows[0].last_operation;
  assert.equal(again.at, "2030-01-01T00:00:00.000002+00:00");
});

test("date-range saves reject excluded linked finance while ordinary calendar saves remain unchanged", async t => {
  const { db, row, save, get } = await fixture(t);
  const [created] = await save([{ row: { ...row(ids[0]), end_date: "2026-12-03" }, exists: false, version: null }]);
  await db.exec(`reset role;
    create schema auth;
    create function auth.uid() returns uuid language sql as $$select '${ids[0]}'::uuid$$;
    create function public.is_staff() returns boolean language sql as $$select true$$;
    create function public.is_admin() returns boolean language sql as $$select true$$;
    create table public.profiles(id uuid,region_id uuid);
    create table public.driver_assignments(id uuid,order_id uuid,service_date date,status text);
    create table public.driver_assignment_events(assignment_id uuid,event_type text);
    create table public.driver_historical_finance_links(id uuid,order_id uuid,service_date date);
    create table public.driver_finance_claims(assignment_id uuid,historical_link_id uuid);
    create table public.driver_daily_fuel(assignment_id uuid,historical_link_id uuid);
    create table public.admin_order_advance_items(order_id uuid,service_date date);
    create table public.order_advance_manual_amounts(order_id uuid,service_date text);
    create table public.order_fuel_manual_amounts(order_id uuid,service_date text);
    create function public.driver_finance_data_v2(target_month text) returns jsonb language plpgsql as $$
    begin return (select jsonb_build_object('assignmentId',a.id,'date',a.service_date,'orderName',o.customer)
      || jsonb_build_object('date',a.service_date,'base',0)
      from public.driver_assignments a join public.orders o on o.id=a.order_id limit 1); end $$;
    create function public.driver_historical_finance_data_v2(target_month text) returns jsonb language plpgsql as $$
    begin return (select jsonb_build_object('assignmentId',l.id,'historical',true,'date',l.service_date)
      from public.driver_historical_finance_links l limit 1); end $$;
    insert into public.driver_historical_finance_links values ('${ids[1]}','${ids[0]}','2026-12-01');
    insert into public.driver_finance_claims values (null,'${ids[1]}');
  `);
  await db.exec(rangeMigration);
  await db.exec("set role authenticated");
  const original = await get(ids[0]);
  const protectedSave = entries => db.query("select public.save_orders_if_unchanged_v2($1::jsonb)",
    [JSON.stringify(entries)]);
  await assert.rejects(protectedSave([{ row: { ...original, date: "2026-12-02" },
    exists: true, version: created.last_operation }]), /ORDER_RANGE_HAS_RECORDS/);
  assert.equal((await get(ids[0])).date, "2026-12-01");
  await protectedSave([{ row: { ...original, customer: "Same range" }, exists: true,
    version: created.last_operation }]);
  const updated = await get(ids[0]);
  await save([{ row: { ...updated, date: "2026-12-02", end_date: "2026-12-04" },
    exists: true, version: updated.last_operation }]);
  assert.equal((await get(ids[0])).date, "2026-12-02");
});
