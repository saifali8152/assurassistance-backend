// tests/integration/transferPolicies.integration.test.mjs
//
// scripts/transferPolicies.js — moving policies a sales rep sold under his own
// login to the travel agency they belong to. Checks the selection matches the
// Reconciliation screen, that a wrong count changes nothing, that the move is
// all-or-nothing and reversible, and that only cases.created_by changes.
//
// OPT-IN: set IT_DB_NAME to a throwaway database that has been migrated.
//
import test from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";

const { initializePool, getPool } = await import("../../utils/db.js");
const { issuePolicy } = await import("../../models/policyIssuance.js");
const { getMonthlyReconciliation } = await import("../../models/salesModel.js");
const { selectPolicies, applyTransfer, undoTransfer, findAccounts } = await import("../../scripts/transferPolicies.js");

const CONFIGURED = Boolean(process.env.IT_DB_NAME);
const skip = CONFIGURED ? false : "set IT_DB_NAME to run integration tests";
const RUN = Date.now().toString().slice(-6);
const BACKUPS = fs.mkdtempSync(path.join(os.tmpdir(), "transfers-"));
let rep, agency, other, plan, moved = [], keep = [], otherMonth, backup;
let seq = 0;

if (CONFIGURED) {
  initializePool({
    DB_HOST: process.env.IT_DB_HOST || "127.0.0.1", DB_PORT: Number(process.env.IT_DB_PORT || 3306),
    DB_USER: process.env.IT_DB_USER || "root", DB_PASSWORD: process.env.IT_DB_PASSWORD || "", DB_NAME: process.env.IT_DB_NAME,
  });
}

async function user(name, company, role = "agent") {
  const [r] = await getPool().execute(
    `INSERT INTO users (name, company_name, email, password, role, status) VALUES (?, ?, ?, 'x', ?, 'active')`,
    [name, company, `tp-${RUN}-${++seq}@example.test`, role]
  );
  return r.insertId;
}
async function policy(ownerId, confirmedAt) {
  const pool = getPool();
  const [t] = await pool.execute(`INSERT INTO travellers (first_name, last_name, passport_or_id) VALUES ('Tr', ?, ?)`, [`P${seq}`, `TP${RUN}${++seq}`]);
  const [c] = await pool.execute(
    `INSERT INTO cases (traveller_id, destination, start_date, end_date, selected_plan_id, created_by, status) VALUES (?, 'France', '2026-12-10', '2026-12-20', ?, ?, 'Confirmed')`,
    [t.insertId, plan, ownerId]
  );
  const sale = await issuePolicy({
    caseId: c.insertId,
    caseRow: { id: c.insertId, first_name: "Tr", last_name: `P${seq}`, passport_or_id: `TP${RUN}${seq}`, destination: "France", start_date: "2026-12-10", end_date: "2026-12-20", plan_id: plan, plan_name: "TP", product_type: "Travel", currency: "XOF" },
    pricing: { premium: 10000, tax: 0, total: 10000, currency: "XOF", validityDays: 10 },
  });
  await pool.execute(`UPDATE sales SET confirmed_at = ? WHERE id = ?`, [confirmedAt, sale.saleId]);
  return { caseId: c.insertId, saleId: sale.saleId, policyNumber: sale.policyNumber };
}
const owner = async (caseId) => Number((await getPool().query(`SELECT created_by FROM cases WHERE id = ?`, [caseId]))[0][0].created_by);
const saleRow = async (saleId) => (await getPool().query(`SELECT policy_number, certificate_number, total, payment_status FROM sales WHERE id = ?`, [saleId]))[0][0];

test("setup: a sales rep with 3 December policies and 1 November policy; an agency; another seller", { skip }, async () => {
  const [p] = await getPool().execute(`INSERT INTO catalogue (product_type, name, coverage) VALUES ('Travel', ?, 'Medical')`, [`TP plan ${RUN}`]);
  plan = p.insertId;
  rep = await user(`Rep ${RUN}`, null, "sub_admin");
  agency = await user(`Agency owner ${RUN}`, `DJAKPA ${RUN} - Travel agency`);
  other = await user(`Other ${RUN}`, `Other agency ${RUN}`);
  for (let i = 0; i < 3; i++) moved.push(await policy(rep, "2026-12-0" + (i + 2) + " 10:00:00"));
  otherMonth = await policy(rep, "2026-11-28 10:00:00");
  keep.push(await policy(other, "2026-12-05 10:00:00"));
  assert.ok((await findAccounts(`DJAKPA ${RUN}`)).some((a) => a.id === agency));
});

test("the selection is the rep's December policies only — the Reconciliation rule", { skip }, async () => {
  const rows = await selectPolicies({ fromId: rep, month: "2026-12" });
  assert.deepEqual(rows.map((r) => r.case_id).sort(), moved.map((m) => m.caseId).sort());
  const recon = await getMonthlyReconciliation("2026-12");
  assert.equal(Number(recon.find((r) => r.user_id === rep).total_sales), 3, "same count as the Reconciliation screen");
  await assert.rejects(() => selectPolicies({ fromId: rep }), /Choose what to move/);
});

test("a wrong --expect changes nothing", { skip }, async () => {
  const rows = await selectPolicies({ fromId: rep, month: "2026-12" });
  await assert.rejects(() => applyTransfer({ fromId: rep, toId: agency, rows, expect: 69, backupDir: BACKUPS }), /Nothing was changed/);
  for (const m of moved) assert.equal(await owner(m.caseId), rep);
});

test("apply: only the owner changes; numbers, amounts and status stay; Reconciliation follows", { skip }, async () => {
  const before = await Promise.all(moved.map((m) => saleRow(m.saleId)));
  const rows = await selectPolicies({ fromId: rep, month: "2026-12" });
  const r = await applyTransfer({ fromId: rep, toId: agency, rows, expect: 3, backupDir: BACKUPS });
  assert.equal(r.moved, 3);
  backup = r.backup;
  for (const m of moved) assert.equal(await owner(m.caseId), agency);
  assert.deepEqual(await Promise.all(moved.map((m) => saleRow(m.saleId))), before, "policy/certificate numbers, amounts and status unchanged");
  assert.equal(await owner(otherMonth.caseId), rep, "the November policy stays");
  assert.equal(await owner(keep[0].caseId), other, "another seller's policy is untouched");

  const recon = await getMonthlyReconciliation("2026-12");
  assert.equal(Number(recon.find((x) => x.user_id === agency).total_sales), 3);
  assert.ok(!recon.some((x) => x.user_id === rep), "the rep no longer has December policies");

  const saved = JSON.parse(fs.readFileSync(backup, "utf8"));
  assert.equal(saved.policies.length, 3);
  assert.ok(saved.policies.every((p) => p.previous_created_by === rep));
});

test("running the same transfer again finds nothing to move", { skip }, async () => {
  const rows = await selectPolicies({ fromId: rep, month: "2026-12" });
  assert.equal(rows.length, 0);
});

test("undo: dry run first, then every policy goes back to the rep", { skip }, async () => {
  assert.deepEqual(await undoTransfer({ file: backup }), { wouldRestore: 3, of: 3 });
  for (const m of moved) assert.equal(await owner(m.caseId), agency, "dry run changed nothing");
  assert.deepEqual(await undoTransfer({ file: backup, apply: true }), { restored: 3, of: 3 });
  for (const m of moved) assert.equal(await owner(m.caseId), rep);
});

test.after(async () => {
  fs.rmSync(BACKUPS, { recursive: true, force: true });
  if (!CONFIGURED) return;
  await getPool().end();
});
