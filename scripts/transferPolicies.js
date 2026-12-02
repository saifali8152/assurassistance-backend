#!/usr/bin/env node
/**
 * Move policies from one account to another (e.g. policies a sales rep sold
 * under his own login that belong to a travel agency).
 *
 * WHAT IT CHANGES — one column: cases.created_by, for the selected policies.
 * That is what decides whose policy it is everywhere: All Cases, the Sales
 * ledger, Reconciliation, commissions and the partner (agency) invoice.
 * Nothing else is touched: policy, certificate and invoice numbers, amounts,
 * payment status, certificates (they do not print the seller) and customers stay
 * as they are. Nothing is deleted.
 *
 * SAFE BY DEFAULT
 *   - Without --apply it only PRINTS what it would move (dry run).
 *   - --apply also needs --expect=<count>, the number you checked on screen;
 *     if the selection does not match, nothing is changed.
 *   - Before changing anything it writes a backup file under
 *     storage/transfers/ listing every policy and its previous owner.
 *   - One transaction: all policies move, or none.
 *   - --undo=<backup file> puts them back (dry run first, then --apply).
 *
 * USAGE (from backend/)
 *   # 1. Find the two accounts (prints id, name, company, email, role)
 *   node scripts/transferPolicies.js --find="Pierre Moussa"
 *   node scripts/transferPolicies.js --find="DJAKPA"
 *
 *   # 2. Preview: policies confirmed in December 2026 by account 57
 *   node scripts/transferPolicies.js --from=57 --to=112 --month=2026-12
 *
 *   # 3. Apply, giving the count you saw in the preview / on screen
 *   node scripts/transferPolicies.js --from=57 --to=112 --month=2026-12 --expect=69 --apply
 *
 *   # Undo (preview, then apply)
 *   node scripts/transferPolicies.js --undo=storage/transfers/transfer-2026-12-03T10-15-00Z.json
 *   node scripts/transferPolicies.js --undo=storage/transfers/transfer-2026-12-03T10-15-00Z.json --apply
 *
 * SELECTION
 *   --month=YYYY-MM            policies whose sale was confirmed in that month
 *                              (the same rule as the Reconciliation screen)
 *   --from-date / --to-date    YYYY-MM-DD, inclusive, on the same confirmation date
 *   --all                      every policy of the source account (use with care)
 *   --policies=AA-1,AA-2       only these policy numbers (must belong to --from)
 *   Accounts are given by numeric id; use --find to look ids up.
 */
import dotenv from "dotenv";
import fs from "fs";
import path from "path";
import { pathToFileURL } from "url";
import { initializePool, getPool } from "../utils/db.js";

const ACCOUNT_COLUMNS = "id, name, company_name, email, role, status, parent_agent_id";

export async function findAccounts(needle) {
  const like = `%${needle}%`;
  const [rows] = await getPool().query(
    `SELECT ${ACCOUNT_COLUMNS} FROM users
      WHERE name LIKE ? OR company_name LIKE ? OR email LIKE ? OR CAST(id AS CHAR) = ?
      ORDER BY id`,
    [like, like, like, String(needle)]
  );
  return rows;
}

async function account(id) {
  const [[row]] = await getPool().query(`SELECT ${ACCOUNT_COLUMNS} FROM users WHERE id = ?`, [id]);
  return row || null;
}

/** The policies that would move. Read-only. */
export async function selectPolicies({ fromId, month = null, fromDate = null, toDate = null, all = false, policies = null }) {
  const where = ["c.created_by = ?"];
  const params = [fromId];
  if (month) {
    if (!/^\d{4}-\d{2}$/.test(month)) throw new Error("--month must look like 2026-12");
    where.push("DATE_FORMAT(s.confirmed_at, '%Y-%m') = ?");
    params.push(month);
  }
  if (fromDate) { where.push("DATE(s.confirmed_at) >= ?"); params.push(fromDate); }
  if (toDate) { where.push("DATE(s.confirmed_at) <= ?"); params.push(toDate); }
  if (policies?.length) {
    where.push(`s.policy_number IN (${policies.map(() => "?").join(",")})`);
    params.push(...policies);
  }
  if (!month && !fromDate && !toDate && !all && !policies?.length) {
    throw new Error("Choose what to move: --month, --from-date/--to-date, --policies, or --all");
  }
  const [rows] = await getPool().query(
    `SELECT c.id AS case_id, c.created_by, s.id AS sale_id, s.policy_number, s.confirmed_at,
            s.payment_status, s.deleted_at,
            CASE WHEN s.plan_price IS NOT NULL AND s.plan_price > 0 THEN s.plan_price + COALESCE(s.tax, 0) ELSE s.total END AS amount,
            TRIM(CONCAT(COALESCE(t.last_name, ''), ' ', COALESCE(t.first_name, ''))) AS traveller
       FROM cases c
       JOIN sales s ON s.case_id = c.id
       LEFT JOIN travellers t ON t.id = c.traveller_id
      WHERE ${where.join(" AND ")}
      ORDER BY s.confirmed_at, s.id`,
    params
  );
  return rows;
}

function summarize(rows) {
  const live = rows.filter((r) => !r.deleted_at);
  return {
    count: rows.length,
    live: live.length,
    deleted: rows.length - live.length,
    amount: live.reduce((a, r) => a + Number(r.amount || 0), 0),
  };
}

function printPlan(from, to, rows) {
  const sum = summarize(rows);
  console.log(`\nFROM  #${from.id}  ${from.name}${from.company_name ? ` — ${from.company_name}` : ""}  <${from.email}>  role=${from.role}`);
  console.log(`TO    #${to.id}  ${to.name}${to.company_name ? ` — ${to.company_name}` : ""}  <${to.email}>  role=${to.role}\n`);
  for (const r of rows) {
    const d = r.confirmed_at ? new Date(r.confirmed_at).toISOString().slice(0, 10) : "—";
    console.log(`  ${String(r.policy_number).padEnd(16)} case #${String(r.case_id).padEnd(7)} ${d}  ${String(r.amount).padStart(9)}  ${String(r.payment_status || "").padEnd(7)} ${r.deleted_at ? "[deleted] " : ""}${r.traveller}`);
  }
  console.log(`\n  ${sum.count} policies (${sum.live} live, ${sum.deleted} soft-deleted) · live amount ${sum.amount}`);
  return sum;
}

/** Move the selected policies. All or nothing; writes a backup file first. */
export async function applyTransfer({ fromId, toId, rows, expect, backupDir, now = new Date() }) {
  if (expect === null || expect === undefined || expect === "") {
    throw new Error(`Add --expect=<count> (the selection has ${rows.length} policies). Nothing was changed.`);
  }
  if (Number(expect) !== rows.length) {
    throw new Error(`--expect=${expect} but the selection has ${rows.length} policies. Nothing was changed.`);
  }
  if (!rows.length) throw new Error("Nothing to move.");
  const caseIds = rows.map((r) => r.case_id);

  fs.mkdirSync(backupDir, { recursive: true });
  const file = path.join(backupDir, `transfer-${now.toISOString().replace(/[:.]/g, "-")}.json`);
  fs.writeFileSync(file, JSON.stringify({
    kind: "policy-transfer", at: now.toISOString(), fromId, toId,
    policies: rows.map((r) => ({ case_id: r.case_id, sale_id: r.sale_id, policy_number: r.policy_number, previous_created_by: r.created_by })),
  }, null, 2));

  const conn = await getPool().getConnection();
  try {
    await conn.beginTransaction();
    const [locked] = await conn.query(
      `SELECT id FROM cases WHERE id IN (${caseIds.map(() => "?").join(",")}) AND created_by = ? FOR UPDATE`,
      [...caseIds, fromId]
    );
    if (locked.length !== caseIds.length) {
      throw new Error(`Only ${locked.length} of ${caseIds.length} policies still belong to #${fromId} (changed meanwhile). Nothing was changed.`);
    }
    const [res] = await conn.query(
      `UPDATE cases SET created_by = ? WHERE id IN (${caseIds.map(() => "?").join(",")}) AND created_by = ?`,
      [toId, ...caseIds, fromId]
    );
    if (res.affectedRows !== caseIds.length) throw new Error(`Updated ${res.affectedRows}, expected ${caseIds.length}. Rolled back.`);
    await audit(conn, "policies.transfer", toId, { fromId, toId, count: caseIds.length, backup: path.basename(file) });
    await conn.commit();
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
  return { moved: caseIds.length, backup: file };
}

/** Put policies back from a backup file. Only those still owned by the target move back. */
export async function undoTransfer({ file, apply = false }) {
  const b = JSON.parse(fs.readFileSync(file, "utf8"));
  if (b.kind !== "policy-transfer") throw new Error("Not a transfer backup file");
  const ids = b.policies.map((p) => p.case_id);
  const [rows] = await getPool().query(
    `SELECT id FROM cases WHERE id IN (${ids.map(() => "?").join(",")}) AND created_by = ?`,
    [...ids, b.toId]
  );
  const still = new Set(rows.map((r) => r.id));
  const back = b.policies.filter((p) => still.has(p.case_id));
  if (!apply) return { wouldRestore: back.length, of: b.policies.length };
  const conn = await getPool().getConnection();
  try {
    await conn.beginTransaction();
    for (const p of back) {
      await conn.query(`UPDATE cases SET created_by = ? WHERE id = ? AND created_by = ?`, [p.previous_created_by, p.case_id, b.toId]);
    }
    await audit(conn, "policies.transfer_undo", b.fromId, { fromId: b.toId, toId: b.fromId, count: back.length, backup: path.basename(file) });
    await conn.commit();
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
  return { restored: back.length, of: b.policies.length };
}

async function audit(conn, action, entityId, detail) {
  try {
    await conn.query(
      `INSERT INTO admin_audit_log (user_id, action, entity, entity_id, detail, ip, user_agent)
       VALUES (NULL, ?, 'user', ?, ?, NULL, 'scripts/transferPolicies.js')`,
      [action, String(entityId), JSON.stringify(detail)]
    );
  } catch {
    /* audit table not migrated yet: the backup file is the record */
  }
}

function arg(name) {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : null;
}

async function main() {
  dotenv.config();
  const missing = ["DB_HOST", "DB_USER", "DB_NAME"].filter((k) => !process.env[k]);
  if (missing.length) throw new Error(`missing env ${missing.join(", ")}`);
  initializePool({
    DB_HOST: process.env.DB_HOST, DB_PORT: Number(process.env.DB_PORT || 3306),
    DB_USER: process.env.DB_USER, DB_PASSWORD: process.env.DB_PASSWORD, DB_NAME: process.env.DB_NAME,
  });
  const apply = process.argv.includes("--apply");

  if (arg("find")) {
    const rows = await findAccounts(arg("find"));
    if (!rows.length) console.log("No account matches.");
    for (const r of rows) console.log(`#${r.id}  ${r.name}${r.company_name ? ` — ${r.company_name}` : ""}  <${r.email}>  role=${r.role}  status=${r.status}${r.parent_agent_id ? `  parent=#${r.parent_agent_id}` : ""}`);
    return;
  }

  if (arg("undo")) {
    const r = await undoTransfer({ file: arg("undo"), apply });
    console.log(apply ? `Restored ${r.restored} of ${r.of} policies to their previous owner.` : `DRY RUN — would restore ${r.wouldRestore} of ${r.of} policies. Add --apply to do it.`);
    return;
  }

  const fromId = Number(arg("from"));
  const toId = Number(arg("to"));
  if (!fromId || !toId) throw new Error("Give --from=<account id> and --to=<account id> (look them up with --find)");
  if (fromId === toId) throw new Error("--from and --to are the same account");
  const [from, to] = [await account(fromId), await account(toId)];
  if (!from) throw new Error(`No account #${fromId}`);
  if (!to) throw new Error(`No account #${toId}`);

  const rows = await selectPolicies({
    fromId, month: arg("month"), fromDate: arg("from-date"), toDate: arg("to-date"),
    all: process.argv.includes("--all"),
    policies: arg("policies") ? arg("policies").split(",").map((s) => s.trim()).filter(Boolean) : null,
  });
  const sum = printPlan(from, to, rows);

  if (!apply) {
    console.log(`\nDRY RUN — nothing changed. To move them, run the same command with --expect=${sum.count} --apply`);
    return;
  }
  const r = await applyTransfer({ fromId, toId, rows, expect: arg("expect"), backupDir: path.resolve("storage/transfers") });
  console.log(`\nDONE — moved ${r.moved} policies from #${fromId} to #${toId}.\nBackup (keep it; --undo uses it): ${r.backup}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main()
    .catch((err) => {
      console.error(`\nERROR: ${err.message}`);
      process.exitCode = 1;
    })
    .finally(async () => {
      try { await getPool().end(); } catch { /* pool not opened */ }
    });
}
