import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";

const migration = readFileSync(
  new URL("../supabase/migrations/20270108000000_business_record_recovery.sql", import.meta.url),
  "utf8",
);
const userId = "10000000-0000-4000-8000-000000000001";
const regionId = "20000000-0000-4000-8000-000000000001";
const orderId = "30000000-0000-4000-8000-000000000001";

async function fixture(t) {
  const db = new PGlite();
  t.after(() => db.close());
  await db.exec(`
    create role anon;
    create role authenticated;
    create role service_role;
    create schema auth;
    create function auth.uid() returns uuid language sql stable as $$
      select '${userId}'::uuid
    $$;
    create table public.profiles(id uuid primary key, full_name text, email text, region_id uuid);
    insert into public.profiles values ('${userId}', 'Test Admin', 'admin@example.test', '${regionId}');
    create function public.is_admin() returns boolean language sql stable as $$ select true $$;
    create table public.audit_logs (
      id uuid primary key default gen_random_uuid(),
      occurred_at timestamptz not null default clock_timestamp(),
      actor_id uuid,
      actor_name text not null,
      region_id uuid,
      table_name text not null,
      record_id uuid not null,
      record_label text not null,
      action text not null check (action in ('INSERT', 'UPDATE', 'DELETE')),
      before_data jsonb,
      after_data jsonb
    );
    create function public.audit_business_snapshot(p_data jsonb) returns jsonb
      language sql immutable as $$ select p_data - 'last_operation' - 'created_at' $$;
    create function public.record_business_audit() returns trigger
      language plpgsql as $$
      begin
        if tg_when = 'BEFORE' then
          new.last_operation := jsonb_build_object('actorId', auth.uid(), 'actorName', 'Test Admin',
            'at', clock_timestamp());
          return new;
        end if;
        if tg_op = 'DELETE' then return old; end if;
        return new;
      end;
      $$;
    create table public.orders (
      id uuid primary key, region_id uuid, customer text, driver text, finance_by_date jsonb,
      last_operation jsonb,
      created_at timestamptz not null default now()
    );
    create table public.admin_order_advance_items (
      id uuid primary key, order_id uuid not null references public.orders(id) on delete cascade,
      service_date date not null, category text, detail text, amount bigint,
      receipts jsonb not null default '[]'::jsonb, version bigint not null default 1,
      created_by uuid, created_at timestamptz not null default now()
    );
    create table public.admin_order_advance_events (
      id uuid primary key default gen_random_uuid(),
      order_id uuid not null references public.orders(id) on delete cascade,
      service_date date not null, occurred_at timestamptz not null default now(),
      actor_id uuid, actor_label text, driver_label text, before_snapshot jsonb, after_snapshot jsonb
    );
    create function public.record_admin_order_advance_event() returns trigger
      language plpgsql security definer as $$
      begin return case when tg_op='DELETE' then old else new end; end;
      $$;
    create trigger admin_order_advance_event after insert or update or delete
      on public.admin_order_advance_items for each row
      execute function public.record_admin_order_advance_event();
    create table public.drivers (
      id uuid primary key, region_id uuid, name text, phone text, last_operation jsonb,
      created_at timestamptz not null default now()
    );
    create table public.vehicles (
      id uuid primary key, region_id uuid, name text, last_operation jsonb,
      created_at timestamptz not null default now()
    );
    create table public.order_sources (
      id uuid primary key, region_id uuid, company_name text, last_operation jsonb,
      created_at timestamptz not null default now()
    );
    create table public.companies (
      id uuid primary key, region_id uuid, name text, company_id uuid, last_operation jsonb,
      created_at timestamptz not null default now()
    );
    create table public.vehicle_monthly_finances (
      id uuid primary key, region_id uuid, vehicle_id uuid, last_operation jsonb,
      created_at timestamptz not null default now()
    );
    create table public.balance_expense_items (
      id uuid primary key, region_id uuid, name text, last_operation jsonb,
      created_at timestamptz not null default now()
    );
    create table public.driver_wage_items (
      id uuid primary key, region_id uuid, name text, last_operation jsonb,
      created_at timestamptz not null default now()
    );
    create table public.invoice_numbers (
      id uuid primary key, region_id uuid, company_id uuid, serial_number integer,
      last_operation jsonb, created_at timestamptz not null default now()
    );
    create table public.driver_assignments(id uuid primary key, order_id uuid);
    create table public.driver_historical_finance_links(id uuid primary key, order_id uuid);
    create table public.driver_daily_reports(id uuid primary key, header jsonb);
    create table public.driver_report_events(id uuid primary key, report_id uuid);
    create table public.driver_daily_fuel(id uuid primary key, assignment_id uuid, receipts jsonb);
    create table public.driver_daily_fuel_events(id uuid primary key, fuel_id uuid);
    create table public.driver_finance_claims(
      claim_id uuid primary key, assignment_id uuid, historical_link_id uuid, expenses jsonb
    );
    create table public.driver_finance_events(
      id uuid primary key, assignment_id uuid, historical_link_id uuid
    );
    create table public.driver_assignment_events(id uuid primary key, assignment_id uuid);
    do $$
    declare table_name text;
    begin
      foreach table_name in array array[
        'orders', 'drivers', 'vehicles', 'order_sources', 'companies',
        'vehicle_monthly_finances', 'balance_expense_items', 'driver_wage_items',
        'invoice_numbers'
      ] loop
        execute format(
          'create trigger business_operation_stamp before insert or update on public.%I
           for each row execute function public.record_business_audit()', table_name
        );
        execute format(
          'create trigger business_audit after insert or update or delete on public.%I
           for each row execute function public.record_business_audit()', table_name
        );
      end loop;
    end
    $$;
  `);
  await db.exec(migration);
  return db;
}

async function latestDeleteLog(db, tableName, recordId) {
  return (await db.query(
    "select * from public.audit_logs where table_name=$1 and record_id=$2 and action='DELETE'",
    [tableName, recordId],
  )).rows[0];
}

test("directly deleted audited records restore from an immutable snapshot with linked audit events", async t => {
  const db = await fixture(t);
  const driverId = "40000000-0000-4000-8000-000000000001";
  await db.query("insert into public.drivers(id,region_id,name,phone) values($1,$2,$3,$4)",
    [driverId, regionId, "Driver A", "09000000000"]);
  await db.query("delete from public.drivers where id=$1", [driverId]);
  const deleted = await latestDeleteLog(db, "drivers", driverId);

  await db.query("select public.restore_business_record($1)", [deleted.id]);
  const restored = (await db.query("select * from public.drivers where id=$1", [driverId])).rows[0];
  assert.equal(restored.name, "Driver A");
  assert.equal(restored.phone, "09000000000");

  const logs = (await db.query(
    "select id, action, restored_from_log_id from public.audit_logs where record_id=$1 order by occurred_at",
    [driverId],
  )).rows;
  assert.deepEqual(logs.map(log => log.action), ["INSERT", "DELETE", "RESTORE"]);
  assert.equal(logs[1].id, deleted.id);
  assert.equal(logs[2].restored_from_log_id, deleted.id);
});

test("bulk deletes keep independent recovery snapshots for each audited row", async t => {
  const db = await fixture(t);
  const driverIds = [
    "40000000-0000-4000-8000-000000000010",
    "40000000-0000-4000-8000-000000000011",
  ];
  await db.query(
    "insert into public.drivers(id,region_id,name,created_at) values($1,$3,'Driver A',now()),($2,$3,'Driver B',now())",
    [...driverIds, regionId],
  );
  await db.query("delete from public.drivers where id=any($1::uuid[])", [driverIds]);
  const logs = (await db.query(
    "select * from public.audit_logs where table_name='drivers' and action='DELETE' order by record_id",
  )).rows;

  assert.equal(logs.length, 2);
  assert.notEqual(logs[0].recovery_id, logs[1].recovery_id);
  for (const log of logs) {
    const snapshot = (await db.query(
      "select payload from public.business_recovery_snapshots where recovery_id=$1",
      [log.recovery_id],
    )).rows[0];
    assert.ok(snapshot, JSON.stringify({ id: log.id, recoveryId: log.recovery_id }));
    assert.ok(snapshot.payload.rows.drivers[0].created_at);
    await db.query("select public.restore_business_record($1)", [log.id]);
  }
  const restored = (await db.query(
    "select id, name from public.drivers where id=any($1::uuid[]) order by id",
    [driverIds],
  )).rows;
  assert.deepEqual(restored.map(row => row.name), ["Driver A", "Driver B"]);
});

test("expired snapshots and conflicting existing rows are rejected without overwriting data", async t => {
  const db = await fixture(t);
  const expiredId = "40000000-0000-4000-8000-000000000002";
  await db.query("insert into public.drivers(id,region_id,name) values($1,$2,'Expired')", [expiredId, regionId]);
  await db.query("delete from public.drivers where id=$1", [expiredId]);
  const expiredLog = await latestDeleteLog(db, "drivers", expiredId);
  await db.query(
    "update public.business_recovery_snapshots set expires_at=clock_timestamp()-interval '1 second' where recovery_id=$1",
    [expiredLog.recovery_id],
  );
  await assert.rejects(
    db.query("select public.restore_business_record($1)", [expiredLog.id]),
    /Recovery snapshot is unavailable or expired/,
  );

  const conflictId = "40000000-0000-4000-8000-000000000003";
  await db.query("insert into public.drivers(id,region_id,name) values($1,$2,'Deleted')", [conflictId, regionId]);
  await db.query("delete from public.drivers where id=$1", [conflictId]);
  const conflictLog = await latestDeleteLog(db, "drivers", conflictId);
  await db.query("insert into public.drivers(id,region_id,name) values($1,$2,'New row')", [conflictId, regionId]);
  await assert.rejects(
    db.query("select public.restore_business_record($1)", [conflictLog.id]),
    /duplicate key value violates unique constraint/,
  );
  const current = (await db.query("select name from public.drivers where id=$1", [conflictId])).rows[0];
  assert.equal(current.name, "New row");
});

test("active receipt paths remain protected from expiry cleanup", async t => {
  const db = await fixture(t);
  const claimId = "40000000-0000-4000-8000-000000000020";
  const fuelId = "40000000-0000-4000-8000-000000000021";
  const adminOrderId = "30000000-0000-4000-8000-000000000002";
  const adminItemId = "40000000-0000-4000-8000-000000000022";
  await db.query("insert into public.orders(id,region_id,customer) values($1,$2,'Admin receipt order')",
    [adminOrderId, regionId]);
  await db.query(
    "insert into public.driver_finance_claims(claim_id,expenses) values($1,$2)",
    [claimId, JSON.stringify([{ receipts: ["finance/receipt.png"] }])],
  );
  await db.query(
    "insert into public.driver_daily_fuel(id,receipts) values($1,$2)",
    [fuelId, JSON.stringify(["fuel/receipt.png"])],
  );
  await db.query(
    "insert into public.admin_order_advance_items(id,order_id,service_date,receipts) values($1,$2,'2026-12-01',$3)",
    [adminItemId, adminOrderId, JSON.stringify(["admin/receipt.png"])],
  );

  const paths = (await db.query("select * from public.active_business_receipt_paths() order by bucket")).rows;
  assert.deepEqual(paths.map(({ bucket, path }) => [bucket, path]), [
    ["driver-finance-receipts", "finance/receipt.png"],
    ["driver-finance-receipts", "admin/receipt.png"],
    ["driver-fuel-receipts", "fuel/receipt.png"],
  ].sort(([leftBucket, leftPath], [rightBucket, rightPath]) =>
    leftBucket.localeCompare(rightBucket) || leftPath.localeCompare(rightPath)));
});

test("order recovery restores linked driver data and retains referenced receipt paths", async t => {
  const db = await fixture(t);
  const assignmentId = "50000000-0000-4000-8000-000000000001";
  const reportId = "50000000-0000-4000-8000-000000000002";
  const fuelId = "50000000-0000-4000-8000-000000000003";
  const claimId = "50000000-0000-4000-8000-000000000004";
  const eventIds = [
    "50000000-0000-4000-8000-000000000005",
    "50000000-0000-4000-8000-000000000006",
    "50000000-0000-4000-8000-000000000007",
    "50000000-0000-4000-8000-000000000008",
  ];
  const adminItemId = "50000000-0000-4000-8000-000000000009";
  const adminEventId = "50000000-0000-4000-8000-000000000010";
  await db.query("insert into public.orders(id,region_id,customer) values($1,$2,'Order A')", [orderId, regionId]);
  await db.query(
    "insert into public.admin_order_advance_items(id,order_id,service_date,category,detail,amount,receipts,created_by) values($1,$2,'2026-12-01','company','Parking',1200,$3,$4)",
    [adminItemId, orderId, JSON.stringify(["admin/order-receipt.png"]), userId],
  );
  await db.query(
    "insert into public.admin_order_advance_events(id,order_id,service_date,actor_id,actor_label,driver_label,after_snapshot) values($1,$2,'2026-12-01',$3,'Test Admin','Driver A',$4)",
    [adminEventId, orderId, userId, JSON.stringify({ itemId: adminItemId })],
  );
  await db.query("insert into public.driver_assignments values($1,$2)", [assignmentId, orderId]);
  await db.query("insert into public.driver_daily_reports values($1,$2)",
    [reportId, JSON.stringify({ assignmentId })]);
  await db.query("insert into public.driver_report_events values($1,$2)", [eventIds[0], reportId]);
  await db.query("insert into public.driver_daily_fuel values($1,$2,$3)",
    [fuelId, assignmentId, JSON.stringify(["receipt-fuel.png"])]);
  await db.query("insert into public.driver_daily_fuel_events values($1,$2)", [eventIds[1], fuelId]);
  await db.query("insert into public.driver_finance_claims values($1,$2,null,$3)",
    [claimId, assignmentId, JSON.stringify([{ receipts: ["receipt-finance.png"] }])]);
  await db.query("insert into public.driver_finance_events values($1,$2,null)", [eventIds[2], assignmentId]);
  await db.query("insert into public.driver_assignment_events values($1,$2)", [eventIds[3], assignmentId]);

  await assert.rejects(
    db.query("delete from public.orders where id=$1", [orderId]),
    /Delete orders through delete_orders_with_related_data/,
  );
  await db.query("select public.delete_orders_with_related_data(array[$1]::uuid[])", [orderId]);
  const deleted = await latestDeleteLog(db, "orders", orderId);
  const snapshot = (await db.query(
    "select payload, receipt_paths from public.business_recovery_snapshots where recovery_id=$1",
    [deleted.recovery_id],
  )).rows[0];
  assert.equal(snapshot.payload.driver_assignments.length, 1);
  assert.equal(snapshot.payload.admin_order_advance_items.length, 1);
  assert.equal(snapshot.payload.admin_order_advance_events.length, 2);
  assert.deepEqual(snapshot.receipt_paths.map(({ bucket, path }) => [bucket, path]).sort(), [
    ["driver-finance-receipts", "admin/order-receipt.png"],
    ["driver-finance-receipts", "receipt-finance.png"],
    ["driver-fuel-receipts", "receipt-fuel.png"],
  ]);
  assert.equal((await db.query("select count(*)::int as count from public.driver_assignments")).rows[0].count, 0);

  await db.query("select public.restore_business_record($1)", [deleted.id]);
  for (const [table, idColumn, id] of [
    ["orders", "id", orderId],
    ["admin_order_advance_items", "id", adminItemId],
    ["admin_order_advance_events", "id", adminEventId],
    ["driver_assignments", "id", assignmentId],
    ["driver_daily_reports", "id", reportId],
    ["driver_daily_fuel", "id", fuelId],
    ["driver_finance_claims", "claim_id", claimId],
    ["driver_report_events", "id", eventIds[0]],
    ["driver_daily_fuel_events", "id", eventIds[1]],
    ["driver_finance_events", "id", eventIds[2]],
    ["driver_assignment_events", "id", eventIds[3]],
  ]) {
    const result = await db.query(`select count(*)::int as count from public.${table} where ${idColumn}=$1`, [id]);
    assert.equal(result.rows[0].count, 1, `${table} record ${id} is restored`);
  }
  const restoreLog = (await db.query(
    "select action, restored_from_log_id from public.audit_logs where action='RESTORE' and restored_from_log_id=$1",
    [deleted.id],
  )).rows[0];
  assert.equal(restoreLog.action, "RESTORE");
  assert.equal(restoreLog.restored_from_log_id, deleted.id);
});
