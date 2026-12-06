// Company database API: sign-in, till sync and the admin's all-chemists views.
// Storage is the sync_records table (migrations/003_sync.sql): one JSON row per
// till record, scoped to a chemist (branch) or company-wide (scope 0).
import crypto from 'node:crypto'
import { Router, type NextFunction, type Request, type Response } from 'express'
import { sql } from './db'
import { hashPassword } from '../src/lib/sha256'
import { HQ_NUMBER, SEED_BRANCH, SEED_PURCHASE, SEED_USERS, chemCode, chemCodeProblem, cleanChemistName, registerChemCodes } from '../src/db/seedData'
import { COUNTER_FIELDS, GLOBAL_KV_KEYS, GLOBAL_TABLES, SYNCED_TABLES, hasAdminRights, isLocalKvKey, isSeqKvKey } from '../src/db/syncSchema'
import { MEDICINE_GROUPS, MEDICINE_LIST } from '../src/db/medicineList'
import type { Branch, MedicineNameRec, Product, Role, StaffMessage, Supplier, User } from '../src/db/types'
import { LEGACY_DOCS_PREFIX, LEGACY_TASKS_KEY, convertLegacyDocs, convertLegacyTasks } from '../src/db/legacyDemo'
import { ensureRelational, project } from './relational'

type Rec = Record<string, unknown>
type Row = { tbl: string; scope: number; id: string; data: string | null; deleted: number; ts: number; seq: number }
type AuthedUser = User & { id: number }
type AuthedRequest = Request & { user: AuthedUser; token: string }

const GLOBAL = new Set<string>(GLOBAL_TABLES)
const ROLES: Role[] = ['owner', 'manager', 'cashier', 'purchase']
const PULL_LIMIT = 1000

/* ── Record store ────────────────────────────────────────────────────────── */
// Prepared on first use: the tables only exist once migrate() has run at boot.
const prepareAll = () => ({
  get: sql.prepare('SELECT * FROM sync_records WHERE tbl = ? AND scope = ? AND id = ?'),
  upsert: sql.prepare(
    `INSERT INTO sync_records (tbl, scope, id, data, deleted, ts, seq, updated_by, updated_at)
     VALUES (@tbl, @scope, @id, @data, @deleted, @ts, @seq, @updated_by, @updated_at)
     ON CONFLICT(tbl, scope, id) DO UPDATE SET
       data = excluded.data, deleted = excluded.deleted, ts = excluded.ts, seq = excluded.seq,
       updated_by = excluded.updated_by, updated_at = excluded.updated_at`,
  ),
  nextSeq: sql.prepare("UPDATE sync_meta SET v = v + 1 WHERE k = 'seq' RETURNING v"),
  maxSeq: sql.prepare("SELECT v FROM sync_meta WHERE k = 'seq'"),
  list: sql.prepare('SELECT * FROM sync_records WHERE tbl = ? AND scope = ? AND deleted = 0'),
  pull: sql.prepare(`SELECT * FROM sync_records WHERE seq > ? AND scope IN (0, ?) ORDER BY seq LIMIT ${PULL_LIMIT}`),
})
let prepared: ReturnType<typeof prepareAll> | undefined
const stmt = new Proxy({} as ReturnType<typeof prepareAll>, {
  get: (_t, k: keyof ReturnType<typeof prepareAll>) => (prepared ??= prepareAll())[k],
})

const getRow = (tbl: string, scope: number, id: string | number) => stmt.get.get(tbl, scope, String(id)) as Row | undefined
const parse = (row: Row | undefined): Rec | undefined => (row && !row.deleted && row.data ? (JSON.parse(row.data) as Rec) : undefined)

function writeRow(tbl: string, scope: number, id: string | number, data: Rec | null, ts: number, userId: number | null) {
  if (tbl === 'branches' && data && typeof data.name === 'string') data = { ...data, name: cleanChemistName(data.name) }
  const seq = (stmt.nextSeq.get() as { v: number }).v
  stmt.upsert.run({
    tbl,
    scope,
    id: String(id),
    data: data ? JSON.stringify(data) : null,
    deleted: data ? 0 : 1,
    ts,
    seq,
    updated_by: userId,
    updated_at: Date.now(),
  })
  // A chemist's code may have changed: refresh it before the relational copy uses it.
  if (tbl === 'branches') registerChemCodes(branches())
  // Keep the relational tables (migrations/004) in step.
  project(tbl, scope, String(id), data)
}

const isLegacyKvKey = (key: string) => key.startsWith(LEGACY_DOCS_PREFIX) || key === LEGACY_TASKS_KEY

/**
 * Old builds kept documents and tasks as one kv list per screen. Turn every
 * such list into one docs/tasks record per entry (stable ids: the tills
 * convert their own copies the same way) and delete the list. Runs on boot and
 * after a push from a till still on an old build, so nothing typed there is lost.
 */
function convertLegacyKv(scope?: number): number {
  const where = scope === undefined ? '' : ' AND scope = ?'
  const rows = sql
    .prepare(`SELECT * FROM sync_records WHERE tbl = 'kv' AND deleted = 0 AND (id LIKE ? OR id = ?)${where}`)
    .all(`${LEGACY_DOCS_PREFIX}%`, LEGACY_TASKS_KEY, ...(scope === undefined ? [] : [scope])) as (Row & { updated_by: number | null })[]
  let n = 0
  for (const row of rows) {
    const value = (JSON.parse(row.data ?? '{}') as Rec).value
    const recs: [string, Rec][] =
      row.id === LEGACY_TASKS_KEY
        ? convertLegacyTasks(value).map((t) => ['tasks', t])
        : convertLegacyDocs(row.id, value).map((d) => ['docs', d as unknown as Rec])
    for (const [t, rec] of recs) {
      const cur = getRow(t, row.scope, rec.id as number)
      if (cur && cur.ts > row.ts) continue // changed (or deleted) on a new till since
      if (cur && !cur.deleted && cur.data === JSON.stringify(rec)) continue
      writeRow(t, row.scope, rec.id as number, rec, row.ts, row.updated_by)
      n++
    }
    writeRow('kv', row.scope, row.id, null, row.ts, row.updated_by)
  }
  return n
}

function listTable<T = Rec>(tbl: string, scope: number): T[] {
  return (stmt.list.all(tbl, scope) as Row[]).map((r) => JSON.parse(r.data!) as T)
}

const users = () => listTable<AuthedUser>('users', 0)
const branches = () => listTable<Branch & { id: number }>('branches', 0).sort((a, b) => a.number - b.number)

function scopeOf(tbl: string, id: string | number, branchId: number): number {
  if (GLOBAL.has(tbl)) return 0
  if (tbl === 'kv' && GLOBAL_KV_KEYS.has(String(id))) return 0
  return branchId
}

function toPulled(row: Row) {
  return {
    t: row.tbl,
    id: row.tbl === 'kv' ? row.id : Number(row.id),
    data: row.deleted || !row.data ? null : (JSON.parse(row.data) as Rec),
    deleted: !!row.deleted,
    ts: row.ts,
  }
}

/** Create the starter admin, CHEM1 cashier and Chemist 1 on a new server.
 * On companies that started before the purchases dashboard, add the
 * purchase account (server-assigned id and the first open chemist, so no till
 * id can clash). */
export function ensureSeeds(): void {
  registerChemCodes(branches())
  sql.transaction(() => {
    // The chemist first: staff accounts point at it.
    if (!(sql.prepare("SELECT 1 FROM sync_records WHERE tbl = 'branches' LIMIT 1").get())) {
      writeRow('branches', 0, SEED_BRANCH.id, SEED_BRANCH as unknown as Rec, 0, null)
    }
    if (!(sql.prepare("SELECT 1 FROM sync_records WHERE tbl = 'users' LIMIT 1").get())) {
      for (const u of SEED_USERS) writeRow('users', 0, u.id, u as unknown as Rec, 0, null)
    } else if (
      !sql
        .prepare("SELECT 1 FROM sync_records WHERE tbl = 'users' AND deleted = 0 AND json_extract(data, '$.username') = 'purchase' LIMIT 1")
        .get()
    ) {
      const next = Number((sql.prepare("SELECT MAX(CAST(id AS INTEGER)) + 1 AS next FROM sync_records WHERE tbl = 'users'").get() as { next: number }).next) || 1
      const home = branches().find((b) => b.active) ?? branches()[0]
      if (home) writeRow('users', 0, next, { ...SEED_PURCHASE, id: next, branchId: home.id } as unknown as Rec, Date.now(), null)
    }
  })()
  ensureRelational()
  sql.transaction(() => convertLegacyKv())()
  // The purchases account used to have no password; it now has the admin's rights,
  // so one without a password gets the admin's starter password subgeo22.
  sql.transaction(() => {
    for (const u of users()) {
      if (u.role === 'purchase' && safeEqual(hashPassword(u.salt, ''), u.passHash)) {
        const salt = crypto.randomBytes(8).toString('hex')
        writeRow('users', 0, u.id, { ...u, salt, passHash: hashPassword(salt, 'subgeo22') } as unknown as Rec, Date.now(), null)
        console.log(`Account "${u.username}" had no password: it is now subgeo22`)
      }
    }
  })()
  // Remove only a duplicated default code at the end of saved chemist names.
  sql.transaction(() => {
    for (const b of branches()) {
      const name = cleanChemistName(b.name)
      if (name !== b.name) writeRow('branches', 0, b.id!, { ...b, name }, Date.now(), null)
    }
  })()
  seedStandardMedicineData()
}

/** Seed the standard medicine groups (categories) and standard medicine names
 * once per company, skipping any name or group that already exists. */
function seedStandardMedicineData(): void {
  sql.transaction(() => {
    const now = Date.now()
    const existingCats = new Set(listTable<{ name: string }>('categories', 0).map((c) => c.name.toUpperCase()))
    for (const g of MEDICINE_GROUPS) {
      if (existingCats.has(g.toUpperCase())) continue
      writeRow('categories', 0, newServerId(), { name: g, color: '#64748b' }, now, null)
      existingCats.add(g.toUpperCase())
    }
    const known = new Set(listTable<MedicineNameRec>('medicineNames', 0).map((n) => n.name.toUpperCase()))
    for (const m of MEDICINE_LIST) {
      if (known.has(m.name.toUpperCase())) continue
      writeRow('medicineNames', 0, newServerId(), { ...m, source: 'standard', active: true, createdAt: now, updatedAt: now }, now, null)
      known.add(m.name.toUpperCase())
    }
  })()
}

/* ── Auth ─────────────────────────────────────────────────────────────────── */
const failures = new Map<string, { n: number; until: number }>()

function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a)
  const y = Buffer.from(b)
  return x.length === y.length && crypto.timingSafeEqual(x, y)
}

function requireAuth(req: Request, res: Response, next: NextFunction) {
  const m = /^Bearer\s+([a-f0-9]{64})$/i.exec(req.headers.authorization ?? '')
  const session = m ? (sql.prepare('SELECT * FROM auth_sessions WHERE token = ?').get(m[1]) as { user_id: number; last_seen: number } | undefined) : undefined
  const user = session ? (parse(getRow('users', 0, session.user_id)) as AuthedUser | undefined) : undefined
  if (!m || !session || !user || !user.active) {
    res.status(401).json({ error: 'Not signed in' })
    return
  }
  if (Date.now() - session.last_seen > 60_000) {
    sql.prepare('UPDATE auth_sessions SET last_seen = ? WHERE token = ?').run(Date.now(), m[1])
  }
  ;(req as AuthedRequest).user = user
  ;(req as AuthedRequest).token = m[1]
  next()
}

function requireOwner(req: Request, res: Response, next: NextFunction) {
  if (!hasAdminRights((req as AuthedRequest).user.role)) {
    res.status(403).json({ error: 'Admin only' })
    return
  }
  next()
}

/** Owners reach every chemist; everyone else only their own. */
function canAccessBranch(user: AuthedUser, branchId: number): boolean {
  return hasAdminRights(user.role) || user.branchId === branchId
}

function branchParam(v: unknown): number | undefined {
  const n = Number(v)
  return Number.isInteger(n) && n > 0 ? n : undefined
}

/* ── Write rules ──────────────────────────────────────────────────────────── */
/** Why a change may not be stored, or undefined when it may. */
function denyReason(user: AuthedUser, tbl: string, scope: number, id: string | number, incoming: Rec | null, existing: Rec | undefined): string | undefined {
  if (tbl === 'users' && incoming) {
    const u = incoming as unknown as User
    if (!u.username || !/^[a-z0-9._-]{2,32}$/.test(u.username)) return 'User name must be 2-32 letters/digits'
    if (!u.passHash || !u.salt) return 'User has no password'
    if (!ROLES.includes(u.role)) return `Unknown role "${String(u.role)}"`
    if (u.role !== 'owner' && !branchParam(u.branchId)) return `${u.username} needs a chemist number`
    if (u.branchId && !parse(getRow('branches', 0, u.branchId))) return `Chemist ${u.branchId} does not exist`
    // A user name may be shared only by cashiers / managers of different chemists (passwords differ).
    const sharable = (r: Role) => r === 'cashier' || r === 'manager'
    const same = users().filter((x) => x.username === u.username && String(x.id) !== String(id))
    if (same.some((x) => !sharable(x.role)) || (same.length && !sharable(u.role))) return `User name "${u.username}" is already taken`
    if (same.some((x) => x.branchId === u.branchId)) return `"${u.username}" already has an account at that chemist`
  }
  if (tbl === 'users') {
    // Never leave the company without an active admin.
    const owners = users().filter((x) => x.role === 'owner' && x.active && String(x.id) !== String(id))
    const stillOwner = incoming && (incoming as unknown as User).role === 'owner' && (incoming as unknown as User).active
    if (owners.length === 0 && !stillOwner) return 'At least one active admin (owner) must remain'
  }
  if (tbl === 'branches' && incoming) {
    const b = incoming as unknown as Branch
    if (!Number.isInteger(b.number) || b.number < 1) return 'Chemist number must be 1 or more'
    const clash = branches().find((x) => x.number === b.number && String(x.id) !== String(id))
    if (clash) return `Chemist No. ${b.number} (${chemCode(b.number)}) already exists`
    const codeProblem = chemCodeProblem(b.code ?? '', b.number, branches().filter((x) => String(x.id) !== String(id)))
    if (codeProblem) return codeProblem
  }
  if (tbl === 'categories' || tbl === 'suppliers' || tbl === 'medicineNames') return undefined
  if (hasAdminRights(user.role)) return undefined

  if (scope !== 0) return scope === user.branchId ? undefined : 'Not your chemist'
  if (tbl === 'messages') {
    const was = existing as unknown as StaffMessage | undefined
    if (!incoming) return was?.fromId === user.id ? undefined : 'You can only delete messages you sent'
    if (!was) return (incoming as unknown as StaffMessage).fromId === user.id ? undefined : 'A message must be sent as yourself'
    if (was.fromId === user.id) return undefined
    // Everyone else may only mark it read.
    const { readBy: _a, ...before } = existing!
    const { readBy: _b, ...after } = incoming
    return JSON.stringify(before) === JSON.stringify(after) ? undefined : 'Only the sender can change a message'
  }
  if (tbl === 'kv') return user.role === 'manager' ? undefined : 'Only the admin or a manager can change shared settings'
  if (tbl === 'users') {
    if (String(id) !== String(user.id) || !incoming || !existing) return 'Only the admin can manage staff'
    for (const k of ['username', 'role', 'branchId', 'active'] as const) {
      if (incoming[k] !== existing[k]) return 'Only the admin can change user name, role, chemist or status'
    }
    return undefined
  }
  return 'Only the admin can change chemists'
}

/* ── Router ───────────────────────────────────────────────────────────────── */
export const syncRouter = Router()

syncRouter.post('/auth/login', (req, res) => {
  const username = String(req.body?.username ?? '').trim().toLowerCase()
  const password = String(req.body?.password ?? '')
  const key = `${req.ip}|${username}`
  const f = failures.get(key)
  if (f && f.until > Date.now()) {
    res.status(429).json({ error: 'Too many wrong passwords. Try again in a few minutes.' })
    return
  }
  // Cashiers of different chemists may share a user name ("subgeo"): the password picks the account.
  const named = users().filter((u) => u.username === username)
  // Every account needs its password (an empty one is never accepted).
  const matches = (u: AuthedUser) => password !== '' && safeEqual(hashPassword(u.salt, password), u.passHash)
  const hit = named.filter(matches)
  const user = hit.find((u) => u.active) ?? hit[0] ?? (named.length === 1 ? named[0] : undefined)
  if (!user || !user.active || !hit.includes(user)) {
    const n = (f?.n ?? 0) + 1
    failures.set(key, { n, until: n >= 8 ? Date.now() + 5 * 60_000 : 0 })
    res.status(401).json({ error: user && !user.active ? 'This account is disabled' : 'Invalid user name or password' })
    return
  }
  failures.delete(key)
  if (!hasAdminRights(user.role)) {
    const b = user.branchId ? (parse(getRow('branches', 0, user.branchId)) as Branch | undefined) : undefined
    if (!b || !b.active) {
      res.status(403).json({ error: 'Your chemist is closed or not set. Ask the admin.' })
      return
    }
  }
  const token = crypto.randomBytes(32).toString('hex')
  const now = Date.now()
  sql.prepare('INSERT INTO auth_sessions (token, user_id, created_at, last_seen) VALUES (?, ?, ?, ?)').run(token, user.id, now, now)
  res.json({ token, user, branches: branches() })
})

syncRouter.post('/auth/logout', requireAuth, (req, res) => {
  sql.prepare('DELETE FROM auth_sessions WHERE token = ?').run((req as AuthedRequest).token)
  res.json({ ok: true })
})

syncRouter.get('/auth/me', requireAuth, (req, res) => {
  res.json({ user: (req as AuthedRequest).user, branches: branches() })
})

syncRouter.get('/sync/pull', requireAuth, (req, res) => {
  const user = (req as AuthedRequest).user
  const branchId = branchParam(req.query.branch)
  if (!branchId || !canAccessBranch(user, branchId)) {
    res.status(403).json({ error: 'Not your chemist' })
    return
  }
  let since = Math.max(0, Number(req.query.since) || 0)
  // A cursor from before a server reset: start over.
  if (since > (stmt.maxSeq.get() as { v: number }).v) since = 0
  const rows = stmt.pull.all(since, branchId) as Row[]
  res.json({
    changes: rows.map(toPulled),
    cursor: rows.length ? rows[rows.length - 1].seq : since,
    more: rows.length === PULL_LIMIT,
  })
})

syncRouter.post('/sync/push', requireAuth, (req, res) => {
  const user = (req as AuthedRequest).user
  const branchId = branchParam(req.body?.branchId)
  if (!branchId || !canAccessBranch(user, branchId)) {
    res.status(403).json({ error: 'Not your chemist' })
    return
  }
  const changes = Array.isArray(req.body?.changes) ? (req.body.changes as Rec[]) : []
  const deletes = Array.isArray(req.body?.deletes) ? (req.body.deletes as Rec[]) : []
  const rejected: { t: string; id: string | number; reason: string; current: ReturnType<typeof toPulled> | null }[] = []
  const reject = (t: string, id: string | number, scope: number, reason: string) => {
    const row = getRow(t, scope, id)
    rejected.push({ t, id, reason, current: row ? toPulled(row) : null })
  }

  let legacyPushed = false
  try {
    sql.transaction(() => {
      for (const c of changes) {
        const t = String(c.t)
        const id = c.id as string | number
        const data = c.data as Rec | undefined
        if (!SYNCED_TABLES.includes(t) || id === undefined || id === null || !data || typeof data !== 'object') continue
        if (t === 'kv' && isLocalKvKey(String(id))) continue
        const scope = scopeOf(t, id, branchId)
        const row = getRow(t, scope, id)
        const existing = parse(row)
        const ts = Math.min(Number(c.ts) || 0, Date.now() + 5 * 60_000)
        const why = denyReason(user, t, scope, id, data, existing)
        if (why) {
          reject(t, id, scope, why)
          continue
        }
        // Deleted later than this edit: the delete stands.
        if (row?.deleted && row.ts > ts) continue

        let next: Rec
        if (!existing) {
          // New record: its counters already include every local change.
          next = { ...data }
        } else {
          next = ts >= row!.ts ? { ...data } : { ...existing }
          const deltas = (c.deltas ?? {}) as Record<string, number>
          for (const f of COUNTER_FIELDS[t] ?? []) next[f] = Number(existing[f] ?? 0) + (Number(deltas[f]) || 0)
          if (t === 'kv' && isSeqKvKey(String(id))) next.value = Math.max(Number(existing.value ?? 0), Number(data.value ?? 0))
        }
        // Older tills do not send the optional custom branch code. Keep the saved
        // value when they update a branch's other details.
        if (t === 'branches' && existing && !Object.prototype.hasOwnProperty.call(data, 'code') && existing.code !== undefined) {
          next.code = existing.code
        }
        writeRow(t, scope, id, next, Math.max(ts, row?.ts ?? 0), user.id)
        if (t === 'kv' && isLegacyKvKey(String(id))) legacyPushed = true
      }
      for (const d of deletes) {
        const t = String(d.t)
        const id = d.id as string | number
        if (!SYNCED_TABLES.includes(t) || id === undefined || id === null) continue
        const scope = scopeOf(t, id, branchId)
        const row = getRow(t, scope, id)
        if (!row || row.deleted) continue
        const why = denyReason(user, t, scope, id, null, parse(row))
        if (why) {
          reject(t, id, scope, why)
          continue
        }
        writeRow(t, scope, id, null, Math.max(Number(d.at) || Date.now(), row.ts), user.id)
      }
      if (legacyPushed) convertLegacyKv(branchId)
    })()
  } catch (e) {
    res.status(500).json({ error: e instanceof Error ? e.message : String(e) })
    return
  }
  res.json({ ok: true, rejected })
})

/* ── Admin: all chemists ──────────────────────────────────────────────────── */
syncRouter.get('/admin/overview', requireAuth, requireOwner, (req, res) => {
  const dayStart = Number(req.query.dayStart) || new Date().setHours(0, 0, 0, 0)
  const monthStart = Number(req.query.monthStart) || new Date(new Date().getFullYear(), new Date().getMonth(), 1).getTime()
  // dayStart is the till's local midnight, so whole-day steps from it are the till's local days.
  const trendFrom = dayStart - 6 * 86_400_000

  const sales = sql
    .prepare(
      `SELECT scope,
         SUM(CASE WHEN json_extract(data, '$.createdAt') >= @day THEN json_extract(data, '$.total') ELSE 0 END) AS today,
         SUM(CASE WHEN json_extract(data, '$.createdAt') >= @day AND json_extract(data, '$.total') > 0 THEN 1 ELSE 0 END) AS todayCount,
         SUM(CASE WHEN json_extract(data, '$.createdAt') >= @month THEN json_extract(data, '$.total') ELSE 0 END) AS month,
         MAX(json_extract(data, '$.createdAt')) AS lastSale
       FROM sync_records
       WHERE tbl = 'sales' AND deleted = 0 AND json_extract(data, '$.status') != 'voided'
       GROUP BY scope`,
    )
    .all({ day: dayStart, month: monthStart }) as { scope: number; today: number | null; todayCount: number; month: number | null; lastSale: number | null }[]

  const stock = sql
    .prepare(
      `SELECT scope,
         SUM(CASE WHEN json_extract(data, '$.trackStock') THEN 1 ELSE 0 END) AS products,
         SUM(CASE WHEN json_extract(data, '$.trackStock') AND json_extract(data, '$.stock') > 0
                  THEN json_extract(data, '$.stock') * json_extract(data, '$.cost') ELSE 0 END) AS stockValue,
         SUM(CASE WHEN json_extract(data, '$.trackStock') AND json_extract(data, '$.stock') > 0
                  THEN json_extract(data, '$.stock') * json_extract(data, '$.price') ELSE 0 END) AS expectedValue,
         SUM(CASE WHEN json_extract(data, '$.active') AND json_extract(data, '$.trackStock')
                   AND json_extract(data, '$.stock') <= json_extract(data, '$.reorderLevel') THEN 1 ELSE 0 END) AS lowStock,
         SUM(CASE WHEN json_extract(data, '$.trackStock') AND json_extract(data, '$.stock') <= 0 THEN 1 ELSE 0 END) AS outOfStock
       FROM sync_records
       WHERE tbl = 'products' AND deleted = 0
       GROUP BY scope`,
    )
    .all() as { scope: number; products: number; stockValue: number | null; expectedValue: number | null; lowStock: number; outOfStock: number }[]

  const owing = sql
    .prepare(
      `SELECT scope, SUM(MAX(json_extract(data, '$.balance'), 0)) AS owing
       FROM sync_records WHERE tbl = 'customers' AND deleted = 0 GROUP BY scope`,
    )
    .all() as { scope: number; owing: number | null }[]

  const openShifts = sql
    .prepare(
      `SELECT scope, json_extract(data, '$.userId') AS userId, json_extract(data, '$.openedAt') AS openedAt
       FROM sync_records WHERE tbl = 'shifts' AND deleted = 0 AND json_extract(data, '$.closedAt') IS NULL`,
    )
    .all() as { scope: number; userId: number; openedAt: number }[]

  const trend = sql
    .prepare(
      `SELECT scope, CAST((json_extract(data, '$.createdAt') - @from) / 86400000 AS INTEGER) AS day,
         SUM(json_extract(data, '$.total')) AS total
       FROM sync_records
       WHERE tbl = 'sales' AND deleted = 0 AND json_extract(data, '$.status') != 'voided'
         AND json_extract(data, '$.createdAt') >= @from
       GROUP BY scope, day`,
    )
    .all({ from: trendFrom }) as { scope: number; day: number; total: number }[]

  const activity = sql
    .prepare('SELECT scope, MAX(updated_at) AS at FROM sync_records WHERE scope > 0 GROUP BY scope')
    .all() as { scope: number; at: number }[]

  const allUsers = users()
  const by = <T extends { scope: number }>(list: T[], scope: number) => list.find((x) => x.scope === scope)
  res.json({
    branches: branches().map((b) => {
      const s = by(sales, b.id)
      const k = by(stock, b.id)
      const shift = openShifts.find((x) => x.scope === b.id)
      return {
        ...b,
        code: chemCode(b.number),
        todaySales: s?.today ?? 0,
        todayCount: s?.todayCount ?? 0,
        monthSales: s?.month ?? 0,
        lastSale: s?.lastSale ?? null,
        products: k?.products ?? 0,
        stockValue: k?.stockValue ?? 0,
        expectedValue: k?.expectedValue ?? 0,
        lowStock: k?.lowStock ?? 0,
        outOfStock: k?.outOfStock ?? 0,
        owing: by(owing, b.id)?.owing ?? 0,
        openShift: shift ? { by: allUsers.find((u) => u.id === shift.userId)?.name ?? '', at: shift.openedAt } : null,
        staff: allUsers.filter((u) => u.branchId === b.id && u.active).map((u) => ({ id: u.id, name: u.name, username: u.username, role: u.role })),
        lastActivity: by(activity, b.id)?.at ?? null,
        trend: Array.from({ length: 7 }, (_, i) => trend.find((t) => t.scope === b.id && t.day === i)?.total ?? 0),
      }
    }),
    trendFrom,
  })
})

/** Medicines of one chemist (for comparing, copying and transfers). */
syncRouter.get('/admin/products', requireAuth, requireOwner, (req, res) => {
  const branchId = branchParam(req.query.branch)
  if (!branchId) {
    res.status(400).json({ error: 'branch is required' })
    return
  }
  res.json(listTable<Product>('products', branchId).sort((a, b) => a.name.localeCompare(b.name)))
})

function medicineNameTokens(value: string): string[] {
  return value
    .toUpperCase()
    .replace(/(\d)\s*['’]?\s*S\b/g, '$1S')
    .replace(/(\d+)\s*[X×]\s*(\d+)/g, '$1X$2')
    .replace(/(\d+(?:\.\d+)?)\s*(MG|MCG|GM|G|ML|IU|%)(?=\b)/g, '$1$2')
    .replace(/\bTABLETS?\b|\bTABS?\b/g, ' TAB ')
    .replace(/\bCAPSULES?\b|\bCAPS?\b/g, ' CAP ')
    .replace(/\bSUSPENSIONS?\b/g, ' SUSP ')
    .replace(/[^A-Z0-9]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean)
}

function medicineNameSimilarity(a: string[], b: string[]): number {
  if (!a.length || !b.length) return 0
  const remaining = new Set(b.map((_, i) => i))
  let matched = 0
  for (const token of a) {
    let bestIndex = -1
    let best = 0
    for (const index of remaining) {
      const other = b[index]
      if (token === other) {
        bestIndex = index
        best = 1
        break
      }
      // Never fuzzy-match a different strength, volume, pack count, or multiplier.
      if (/\d/.test(token) || /\d/.test(other) || Math.min(token.length, other.length) < 5) continue
      const max = Math.max(token.length, other.length)
      let prev = Array.from({ length: other.length + 1 }, (_, i) => i)
      for (let i = 1; i <= token.length; i++) {
        const next = [i]
        for (let j = 1; j <= other.length; j++) {
          next[j] = Math.min(next[j - 1] + 1, prev[j] + 1, prev[j - 1] + (token[i - 1] === other[j - 1] ? 0 : 1))
        }
        prev = next
      }
      const similarity = 1 - prev[other.length] / max
      if (similarity > best) {
        best = similarity
        bestIndex = index
      }
    }
    if (bestIndex >= 0 && best >= 0.8) {
      matched += best
      remaining.delete(bestIndex)
    }
  }
  return (2 * matched) / (a.length + b.length)
}

/** Search all chemists for likely identities; prices remain attached to their source branch. */
syncRouter.post('/admin/match-medicines', requireAuth, requireOwner, (req, res) => {
  const items = Array.isArray(req.body?.items) ? (req.body.items as { key?: unknown; code?: unknown; name?: unknown }[]) : []
  if (items.length > 500) {
    res.status(400).json({ error: 'Match at most 500 invoice lines at a time' })
    return
  }
  const catalogue = branches().flatMap((branch) => {
    const docs = listTable<Rec>('docs', branch.id!).filter((d) => d.slug === 'medicine')
    const allProducts = listTable<Product & { id: number }>('products', branch.id!)
    return allProducts
      .filter((p) => p.archivedAt === undefined && p.active && p.trackStock && !/^SRV-/i.test(p.sku))
      .map((p) => {
        const sku = p.sku.trim().toUpperCase()
        const name = p.name.trim().toUpperCase()
        const doc = docs.find((d) => {
          const values = (d.values ?? {}) as Rec
          return String(values.docNo ?? '').trim().toUpperCase() === sku || String(values.name ?? '').trim().toUpperCase() === name
        })
        const values = (doc?.values ?? {}) as Rec
        const wholeKes = Number(String(values.whole ?? '').replace(/,/g, '').trim())
        return {
          id: p.id,
          branchId: branch.id!,
          branchNumber: branch.number,
          branchName: branch.name,
          branchCode: chemCode(branch.number),
          isHq: branch.number === HQ_NUMBER,
          sku: p.sku,
          barcode: p.barcode,
          name: p.name,
          categoryId: p.categoryId,
          brand: p.brand,
          partNumber: p.partNumber,
          fitment: p.fitment ?? [],
          reorderLevel: p.reorderLevel,
          maxStock: p.maxStock,
          taxable: p.taxable,
          serialized: p.serialized,
          trackStock: p.trackStock,
          price: p.price,
          minPrice: p.minPrice,
          updatedAt: p.updatedAt,
          packSize: Math.max(0, Math.round(Number(values.packSize) || 0)) || undefined,
          sellBy: Math.max(0, Math.round(Number(values.sellBy) || 0)) || undefined,
          wholeCents: Number.isFinite(wholeKes) && wholeKes > 0 ? Math.round(wholeKes * 100) : undefined,
          uom: String(values.uom ?? ''),
        }
      })
  })

  const results = items.map((item) => {
    const key = Number(item.key)
    const nameTokens = medicineNameTokens(String(item.name ?? ''))
    const nameKey = nameTokens.join(' ')
    const code = String(item.code ?? '').trim().toUpperCase().replace(/[^A-Z0-9]+/g, '')
    const candidates = catalogue.flatMap((product) => {
      const productTokens = medicineNameTokens(product.name)
      const productKey = productTokens.join(' ')
      const productCodes = [product.sku, product.barcode ?? ''].map((x) => x.trim().toUpperCase().replace(/[^A-Z0-9]+/g, ''))
      const codeMatch = !!code && productCodes.includes(code)
      const exactName = !!nameKey && nameKey === productKey
      const similarity = medicineNameSimilarity(nameTokens, productTokens)
      const critical = (tokens: string[]) => tokens.filter((token) =>
        (/\d/.test(token) && /(?:MG|MCG|GM|G|ML|IU|%|S)$/.test(token)) || /^\d+X\d+$/.test(token),
      ).sort()
      const leftCritical = critical(nameTokens)
      const rightCritical = critical(productTokens)
      const criticalMatch = leftCritical.length === rightCritical.length && leftCritical.every((token, i) => token === rightCritical[i])
      const automatic = exactName || (criticalMatch && ((codeMatch && similarity >= 0.78) || similarity >= 0.92))
      if (!exactName && similarity < 0.35) return []
      return [{
        ...product,
        score: (exactName ? 1000 : codeMatch ? 800 : 500) + Math.round(similarity * 100),
        auto: automatic,
        matchReason: exactName ? 'Exact medicine name' : codeMatch ? 'Item code and similar medicine name' : 'Similar medicine name',
      }]
    })
    candidates.sort((a, b) => b.score - a.score || Number(b.isHq) - Number(a.isHq) || b.updatedAt - a.updatedAt || a.branchNumber - b.branchNumber)
    return { key: Number.isInteger(key) ? key : item.key, candidates: candidates.slice(0, 8) }
  })
  res.json({ results })
})

/** HQ medicine prices are defaults only; each chemist saves its own editable prices. */
syncRouter.get('/price-defaults/hq', requireAuth, (_req, res) => {
  const hq = listTable<Branch>('branches', 0).find((b) => b.number === HQ_NUMBER)
  if (!hq?.id) {
    res.json([])
    return
  }
  const docs = listTable<Rec>('docs', hq.id).filter((d) => d.slug === 'medicine')
  const defaults = listTable<Product>('products', hq.id)
    .filter((p) => p.archivedAt === undefined && !/^SRV-/i.test(p.sku) && p.price > 0)
    .map((p) => {
      const code = p.sku.trim().toUpperCase()
      const name = p.name.trim().toUpperCase()
      const doc = docs.find((d) => {
        const v = (d.values ?? {}) as Record<string, string>
        return (v.docNo ?? '').trim().toUpperCase() === code || (v.name ?? '').trim().toUpperCase() === name
      })
      const v = (doc?.values ?? {}) as Record<string, string>
      const wholeKes = Number(String(v.whole ?? '').replace(/,/g, '').trim())
      return {
        sku: p.sku,
        name: p.name,
        price: p.price,
        ...(p.minPrice !== undefined ? { minPrice: p.minPrice } : {}),
        ...(Number.isFinite(wholeKes) && wholeKes > 0 ? { whole: Math.round(wholeKes * 100) } : {}),
      }
    })
    .sort((a, b) => a.name.localeCompare(b.name))
  res.json(defaults)
})

/** All suppliers (global list) for filtering what stock to transfer. */
syncRouter.get('/admin/suppliers', requireAuth, requireOwner, (_req, res) => {
  res.json(listTable<Supplier>('suppliers', 0).sort((a, b) => a.name.localeCompare(b.name)))
})

/** Direct invoice receipts at one chemist, available when moving stock and its GRN. */
syncRouter.get('/admin/receipts', requireAuth, requireOwner, (req, res) => {
  const branchId = branchParam(req.query.branch)
  if (!branchId) {
    res.status(400).json({ error: 'branch is required' })
    return
  }
  const docs = listTable<Rec>('docs', branchId).filter((d) => d.slug === 'pur-grn-direct-invoice')
  res.json(
    docs
      .map((d) => {
        const values = (d.values ?? {}) as Record<string, string>
        const lines = ((d.lines ?? []) as { productId?: number; name: string; qty: number }[]).map((l) => ({ productId: l.productId, name: l.name, qty: l.qty }))
        return {
          id: d.id,
          docNo: values.docNo ?? d.docNo ?? '',
          vendor: values.vendorName ?? '',
          invoice: values.invoice ?? '',
          date: values.mrnDate ?? values.invoiceDate ?? '',
          total: values.total ?? '',
          createdAt: d.createdAt,
          lines,
          units: lines.reduce((sum, l) => sum + (Number(l.qty) || 0), 0),
        }
      })
      .sort((a, b) => Number(b.createdAt) - Number(a.createdAt)),
  )
})

const transferName = (name: string) => name.toUpperCase().replace(/[^A-Z0-9]+/g, ' ').trim()
const savedMoneyCents = (value: unknown): number | undefined => {
  const raw = String(value ?? '').replace(/,/g, '').trim()
  if (!raw) return undefined
  const amount = Number(raw)
  return Number.isFinite(amount) && amount >= 0 ? Math.round(amount * 100) : undefined
}
/** Match the same medicine in another chemist; codes can be reused across branches. */
function matchAtDestination(dest: (Product & { id: number })[], src: Product): (Product & { id: number }) | undefined {
  const name = transferName(src.name)
  return dest.find((p) => p.sku.toUpperCase() === src.sku.toUpperCase() && transferName(p.name) === name)
    ?? dest.find((p) => p.sku.toUpperCase() === src.sku.toUpperCase())
    ?? dest.find((p) => transferName(p.name) === name)
}

/** Copy the medicine list of one chemist into another (zero stock; existing SKUs are skipped). */
syncRouter.post('/admin/copy-catalogue', requireAuth, requireOwner, (req, res) => {
  const user = (req as AuthedRequest).user
  const from = branchParam(req.body?.from)
  const to = branchParam(req.body?.to)
  if (!from || !to || from === to || !parse(getRow('branches', 0, to))) {
    res.status(400).json({ error: 'Pick two different chemists' })
    return
  }
  const have = new Set(listTable<Product>('products', to).map((p) => p.sku.toUpperCase()))
  const now = Date.now()
  let added = 0
  sql.transaction(() => {
    for (const p of listTable<Product & { id: number }>('products', from)) {
      if (have.has(p.sku.toUpperCase())) continue
      const id = newServerId()
      writeRow('products', to, id, { ...p, id, stock: 0, createdAt: now, updatedAt: now }, now, user.id)
      have.add(p.sku.toUpperCase())
      added++
    }
    if (added) addLog(to, user, `Medicine list copied from ${branchCode(from)}`, `${added} medicine(s)`)
  })()
  res.json({ ok: true, added })
})

/** Move stock between chemists and optionally move the Direct Invoice that recorded its receipt. */
syncRouter.post('/admin/transfer', requireAuth, requireOwner, (req, res) => {
  const user = (req as AuthedRequest).user
  const from = branchParam(req.body?.from)
  const to = branchParam(req.body?.to)
  const items = Array.isArray(req.body?.items) ? (req.body.items as { productId: number; qty: number }[]) : []
  const moveDocId = req.body?.moveDocId !== undefined && req.body?.moveDocId !== null ? Number(req.body.moveDocId) : undefined
  const transferInvoiceAll = req.body?.transferInvoiceAll === true
  if (!from || !to || from === to || !parse(getRow('branches', 0, to))) {
    res.status(400).json({ error: 'Pick two different chemists' })
    return
  }
  if (items.some((i) => !Number.isInteger(i.qty) || i.qty <= 0) || (items.length === 0 && moveDocId === undefined)) {
    res.status(400).json({ error: 'Enter a whole quantity above 0 for each medicine' })
    return
  }
  if (transferInvoiceAll && moveDocId === undefined) {
    res.status(400).json({ error: 'Select a Direct Invoice before transferring all invoice items' })
    return
  }
  if (moveDocId !== undefined && (!Number.isSafeInteger(moveDocId) || moveDocId <= 0)) {
    res.status(400).json({ error: 'Pick a valid Direct Invoice record to move' })
    return
  }
  const now = Date.now()
  const ref = `${items.length || transferInvoiceAll ? 'TRF' : 'DOC'}-${branchCode(from)}-${branchCode(to)}-${now.toString(36).toUpperCase()}`
  let movedDocNo = ''
  let transferredItems = 0
  let transferredUnits = 0
  try {
    sql.transaction(() => {
      const dest = listTable<Product & { id: number }>('products', to)
      const idAtDest = new Map<number, number>()
      const lineTargetIds = new Map<Rec, number>()
      const moveDoc = moveDocId === undefined ? undefined : parse(getRow('docs', from, moveDocId))
      if (moveDocId !== undefined && (!moveDoc || moveDoc.slug !== 'pur-grn-direct-invoice')) throw new Error('That Direct Invoice is no longer at the sending chemist')
      const moveLines = (moveDoc?.lines ?? []) as Rec[]
      let transferItems = items
      if (transferInvoiceAll && moveDoc) {
        // The invoice selection scopes All to that invoice's lines. Move no more
        // than the quantity on each invoice line and no more than remains at source.
        const requested = new Map<number, number>()
        for (const line of moveLines) {
          const productId = Number(line.productId)
          const qty = Number(line.qty)
          if (Number.isSafeInteger(productId) && productId > 0 && Number.isFinite(qty) && qty > 0) {
            requested.set(productId, (requested.get(productId) ?? 0) + Math.floor(qty))
          }
        }
        transferItems = [...requested].flatMap(([productId, wanted]) => {
          const src = parse(getRow('products', from, productId)) as (Product & { id: number }) | undefined
          const qty = src?.trackStock ? Math.min(Math.max(0, Number(src.stock) || 0), wanted) : 0
          return qty > 0 ? [{ productId, qty }] : []
        })
      }
      for (const item of transferItems) {
        const src = parse(getRow('products', from, item.productId)) as (Product & { id: number }) | undefined
        if (!src) throw new Error(`Medicine ${item.productId} not found at ${branchCode(from)}`)
        if (src.trackStock && src.stock < item.qty) throw new Error(`${src.name}: only ${src.stock} in stock at ${branchCode(from)}`)
        writeRow('products', from, src.id, { ...src, stock: src.stock - item.qty, updatedAt: now }, now, user.id)
        writeRow('movements', from, newServerId(), { productId: src.id, change: -item.qty, reason: 'transfer', reference: ref, note: `To ${branchCode(to)}`, userId: user.id, at: now }, now, user.id)

        let target = matchAtDestination(dest, src)
        if (target) {
          target = { ...target, stock: target.stock + item.qty, updatedAt: now }
          dest[dest.findIndex((p) => p.id === target!.id)] = target
        } else {
          const clash = dest.some((p) => p.sku.toUpperCase() === src.sku.toUpperCase())
          const sku = clash ? `${src.sku}-${branchCode(from)}` : src.sku
          target = { ...src, id: newServerId(), sku, barcode: clash ? sku : src.barcode, stock: item.qty, createdAt: now, updatedAt: now }
          dest.push(target)
        }
        idAtDest.set(src.id, target.id)
        writeRow('products', to, target.id, target as unknown as Rec, now, user.id)
        writeRow('movements', to, newServerId(), { productId: target.id, change: item.qty, reason: 'transfer', reference: ref, note: `From ${branchCode(from)}`, userId: user.id, at: now }, now, user.id)
        transferredItems++
        transferredUnits += item.qty
      }
      if (moveDoc && moveDocId !== undefined) {
        const supplierName = String(((moveDoc.values ?? {}) as Rec).vendorName ?? '')
        const supplier = listTable<Supplier>('suppliers', 0).find((s) => transferName(s.name) === transferName(supplierName))
        const sourceMedicineDocs = listTable<Rec>('docs', from).filter((d) => d.slug === 'medicine')
        const destinationMedicineDocs = listTable<Rec>('docs', to).filter((d) => d.slug === 'medicine')
        for (const line of moveLines) {
          const sourceId = Number(line.productId)
          const src = line.productId === undefined ? undefined : parse(getRow('products', from, sourceId)) as (Product & { id: number }) | undefined
          const lineName = String(line.name ?? src?.name ?? '').trim()
          const lineSku = String(line.sku ?? src?.sku ?? '').trim()
          const skuKey = lineSku || src?.sku || ''
          const nameKey = transferName(lineName || src?.name || '')
          const sourceMedicine = sourceMedicineDocs.find((d) => {
            const values = (d.values ?? {}) as Rec
            return String(values.docNo ?? d.docNo ?? '').trim().toUpperCase() === skuKey.toUpperCase()
              || (nameKey && transferName(String(values.name ?? '')) === nameKey)
          })
          const mappedId = line.productId === undefined ? undefined : idAtDest.get(sourceId)
          let target = mappedId === undefined ? undefined : dest.find((p) => p.id === mappedId)
          target ??= src ? matchAtDestination(dest, src) : undefined
          if (!target) {
            const normalizedName = nameKey
            target = dest.find((p) => lineSku && p.sku.toUpperCase() === lineSku.toUpperCase() && transferName(p.name) === normalizedName)
              ?? dest.find((p) => lineSku && p.sku.toUpperCase() === lineSku.toUpperCase())
              ?? dest.find((p) => normalizedName && transferName(p.name) === normalizedName)
          }
          if (!target) {
            const medicineValues = (sourceMedicine?.values ?? {}) as Rec
            const sku = lineSku || src?.sku || String(medicineValues.docNo ?? sourceMedicine?.docNo ?? '') || `INV-${branchCode(from)}-${sourceId || newServerId()}`
            const clash = dest.some((p) => p.sku.toUpperCase() === sku.toUpperCase())
            const targetSku = clash ? `${sku}-${branchCode(from)}` : sku
            const lineCost = Number(line.cost)
            const lineRate = Number(line.rate)
            const lineBest = Number(line.best)
            target = src
              ? { ...src, id: newServerId(), sku: targetSku, barcode: clash ? targetSku : src.barcode, stock: 0, createdAt: now, updatedAt: now }
              : {
                  id: newServerId(),
                  sku: targetSku,
                  barcode: clash ? targetSku : lineSku || undefined,
                  name: lineName || targetSku,
                  fitment: [],
                  cost: savedMoneyCents(medicineValues.cost) ?? (Number.isFinite(lineCost) ? lineCost : 0),
                  price: savedMoneyCents(medicineValues.retail) ?? (Number.isFinite(lineRate) ? lineRate : 0),
                  ...(Number.isFinite(lineBest) && lineBest > 0 ? { minPrice: lineBest } : {}),
                  stock: 0,
                  reorderLevel: 0,
                  supplierId: supplier?.id,
                  taxable: Number(line.vatPct) > 0,
                  serialized: false,
                  trackStock: true,
                  active: true,
                  createdAt: now,
                  updatedAt: now,
                }
            dest.push(target)
            writeRow('products', to, target.id, target as unknown as Rec, now, user.id)
          }
          if (line.productId !== undefined) idAtDest.set(sourceId, target.id)
          lineTargetIds.set(line, target.id)

          // Keep pack/UOM and other saved medicine details with the product.
          if (sourceMedicine) {
            const exists = destinationMedicineDocs.some((d) => {
              const values = (d.values ?? {}) as Rec
              return String(values.docNo ?? d.docNo ?? '').trim().toUpperCase() === skuKey.toUpperCase()
                || transferName(String(values.name ?? '')) === nameKey
            })
            if (!exists) {
              const sourceMedicineId = Number(sourceMedicine.id)
              const targetMedicineId = sourceMedicineId > 0 && !parse(getRow('docs', to, sourceMedicineId)) ? sourceMedicineId : newServerId()
              const values = { ...((sourceMedicine.values ?? {}) as Rec), cost: (target.cost / 100).toFixed(2), retail: (target.price / 100).toFixed(2) }
              const copied = { ...sourceMedicine, id: targetMedicineId, values, createdAt: now, updatedAt: now }
              writeRow('docs', to, targetMedicineId, copied, now, user.id)
              destinationMedicineDocs.push(copied)
            }
          }
        }
        const lines = moveLines.map((line) => {
          const productId = lineTargetIds.get(line) ?? (line.productId !== undefined ? idAtDest.get(Number(line.productId)) : undefined)
          return productId !== undefined ? { ...line, productId } : line
        })
        const values: Rec = { ...((moveDoc.values ?? {}) as Rec), transferredFrom: branchCode(from), transferRef: ref }
        movedDocNo = String(values.docNo ?? moveDoc.docNo ?? '')
        writeRow('docs', to, moveDocId, { ...moveDoc, lines, values, updatedAt: now }, now, user.id)
        writeRow('docs', from, moveDocId, null, now, user.id)
      }
      const action = movedDocNo ? `${movedDocNo} moved` : ''
      const detail = `${transferredItems ? `${transferredItems} medicine(s), ${transferredUnits} unit(s)` : 'Direct Invoice record only'}${action ? ` · ${action}` : ''} · ${ref}`
      addLog(from, user, transferredItems ? `Stock transferred to ${branchCode(to)}` : `Direct Invoice moved to ${branchCode(to)}`, detail)
      addLog(to, user, transferredItems ? `Stock received from ${branchCode(from)}` : `Direct Invoice moved from ${branchCode(from)}`, detail)
    })()
  } catch (e) {
    res.status(400).json({ error: e instanceof Error ? e.message : String(e) })
    return
  }
  res.json({ ok: true, reference: ref, movedDocNo, transferredItems, transferredUnits })
})

/* ── helpers ──────────────────────────────────────────────────────────────── */
// Same id scheme as the tills (src/db/db.ts genId) so server-made records never clash.
let lastServerId = 0
function newServerId(): number {
  const id = (Date.now() - 1_700_000_000_000) * 4096 + Math.floor(Math.random() * 4096)
  lastServerId = id > lastServerId ? id : lastServerId + 1
  return lastServerId
}

function branchCode(branchId: number): string {
  const b = parse(getRow('branches', 0, branchId)) as Branch | undefined
  return b ? chemCode(b.number) : `#${branchId}`
}

function addLog(scope: number, user: AuthedUser, action: string, detail: string) {
  const id = newServerId()
  writeRow('logs', scope, id, { id, at: Date.now(), kind: 'stock', action, detail, userId: user.id, userName: user.name }, Date.now(), user.id)
}

/* ── One-time company setup: chemists SUBGEO1 … SUBGEO12 ─────────────────── */
/**
 * Make sure chemists 1 … count exist (shown as SUBGEO1 … SUBGEOn) and each has
 * a cashier signing in as "subgeo" with password 0001 … 00nn (the password
 * picks the chemist). The chemist that is number 1 today becomes number
 * `count` first, keeping all its data. Safe to run again: nothing that exists
 * is recreated, and passwords that were changed are left alone.
 * Run on the server: npm run setup:subgeo
 */
export function setupSubgeoChemists(count = 12): string[] {
  const out: string[] = []
  sql.transaction(() => {
    const now = Date.now()
    // Medicines + sales recorded for a chemist (its data lives under its id, not its number).
    const stocked = (id: number) =>
      (sql.prepare("SELECT COUNT(*) AS n FROM sync_records WHERE scope = ? AND deleted = 0 AND tbl IN ('products', 'sales')").get(id) as { n: number }).n
    const starterName = (name: string, n: number) => new RegExp(`^(CHEMIST ${n}|SUBGEO ${n}|SCL UMOJA 3)$`, 'i').test(name.trim())
    let list = branches()
    const first = list.find((b) => b.number === 1)
    const last = list.find((b) => b.number === count)
    // The stocked chemist that is number 1 today becomes number `count`. An empty
    // chemist already holding that number swaps to 1 (data never moves, only numbers).
    if (first && stocked(first.id) > 0 && (!last || stocked(last.id) === 0)) {
      if (last) writeRow('branches', 0, last.id, { ...last, number: 9999 } as unknown as Rec, now, null)
      writeRow('branches', 0, first.id, { ...first, number: count, name: starterName(first.name, 1) ? `SUBGEO ${count}` : first.name } as unknown as Rec, now, null)
      out.push(`${chemCode(1)} (${first.name}, ${stocked(first.id)} medicines/sales) is now ${chemCode(count)} — all its data stays with it`)
      if (last) {
        writeRow('branches', 0, last.id, { ...last, number: 1, name: starterName(last.name, count) ? 'SUBGEO 1' : last.name } as unknown as Rec, now, null)
        out.push(`The empty ${chemCode(count)} (${last.name}) is now ${chemCode(1)}`)
      }
    } else if (first && last && stocked(first.id) > 0 && stocked(last.id) > 0) {
      out.push(`NOT renumbered: both ${chemCode(1)} (${first.name}) and ${chemCode(count)} (${last.name}) already hold medicines or sales — tell support which one is which`)
    }
    list = branches()
    for (let n = 1; n <= count; n++) {
      if (list.some((b) => b.number === n)) continue
      const id = newServerId()
      writeRow('branches', 0, id, { id, number: n, name: `SUBGEO ${n}`, location: '', phone: '', active: true, createdAt: now } as unknown as Rec, now, null)
      out.push(`Created ${chemCode(n)} (name and location: set them in Utilities → Chemists → Edit Selected)`)
    }
    list = branches()
    for (let n = 1; n <= count; n++) {
      const b = list.find((x) => x.number === n)!
      const password = String(n).padStart(4, '0')
      const mine = users().find((u) => u.username === 'subgeo' && u.branchId === b.id)
      if (mine) {
        // A starter password (0000, or another chemist's 0001 … 00nn) moves to the chemist's own
        // one, so no two "subgeo" accounts share a password; a password someone chose is kept.
        const starters = Array.from({ length: count + 1 }, (_, i) => String(i).padStart(4, '0')).filter((x) => x !== password)
        const starter = starters.some((x) => safeEqual(hashPassword(mine.salt, x), mine.passHash))
        if (starter) {
          const salt = crypto.randomBytes(8).toString('hex')
          writeRow('users', 0, mine.id, { ...mine, salt, passHash: hashPassword(salt, password), name: /^SUBGEO\d*$/.test(mine.name) ? chemCode(n) : mine.name } as unknown as Rec, now, null)
          out.push(`Cashier subgeo of ${chemCode(n)}: password is now ${password}`)
        }
        continue
      }
      const id = newServerId()
      const salt = crypto.randomBytes(8).toString('hex')
      writeRow('users', 0, id, { id, name: chemCode(n), username: 'subgeo', salt, passHash: hashPassword(salt, password), role: 'cashier', active: true, branchId: b.id } as unknown as Rec, now, null)
      out.push(`Cashier subgeo / ${password} → ${chemCode(n)}`)
    }

    // HQ: the head-office pharmacy, cashier "subgeo" / 0000 (no SUBGEO cashier keeps 0000 after the loop above).
    let hq = branches().find((b) => b.number === HQ_NUMBER)
    if (!hq) {
      const id = newServerId()
      writeRow('branches', 0, id, { id, number: HQ_NUMBER, name: 'HQ', location: '', phone: '', active: true, createdAt: now } as unknown as Rec, now, null)
      hq = branches().find((b) => b.number === HQ_NUMBER)!
      out.push('Created HQ (head office)')
    }
    if (!users().some((u) => u.username === 'subgeo' && u.branchId === hq!.id)) {
      const taken = users().some((u) => u.username === 'subgeo' && safeEqual(hashPassword(u.salt, '0000'), u.passHash))
      if (taken) out.push('HQ cashier NOT created: another "subgeo" account still uses 0000 — change that one first')
      else {
        const id = newServerId()
        const salt = crypto.randomBytes(8).toString('hex')
        writeRow('users', 0, id, { id, name: 'HQ', username: 'subgeo', salt, passHash: hashPassword(salt, '0000'), role: 'cashier', active: true, branchId: hq.id } as unknown as Rec, now, null)
        out.push('Cashier subgeo / 0000 → HQ')
      }
    }
  })()
  return out
}

/* ── Clear one chemist's stock so it can be keyed in afresh ─────────────── */

/** Document registers that hold stock (receipts, adjustments, the Medicine form). */
export const STOCK_DOC_SLUGS = ['pur-grn-direct-invoice', 'pur-inv-grn', 'stock-adjust-minus', 'stock-adjust-plus', 'medicine'] as const

export type StockResetPlan = {
  branchId: number
  code: string
  name: string
  medicines: number
  services: number
  movements: number
  docs: Record<string, number>
  total: number
}

type LiveRow = { tbl: string; id: string; data: string }

function stockRowsOf(branchId: number): { plan: Omit<StockResetPlan, 'branchId' | 'code' | 'name'>; rows: LiveRow[] } {
  const live = sql
    .prepare("SELECT tbl, id, data FROM sync_records WHERE scope = ? AND deleted = 0 AND tbl IN ('products', 'movements', 'docs')")
    .all(branchId) as LiveRow[]
  const rows: LiveRow[] = []
  const docs: Record<string, number> = Object.fromEntries(STOCK_DOC_SLUGS.map((s) => [s, 0]))
  let medicines = 0
  let services = 0
  let movements = 0
  for (const r of live) {
    const d = JSON.parse(r.data) as Rec
    if (r.tbl === 'products') {
      // Services (Services Master, SKU "SRV-…") are not stock: keep them.
      if (/^SRV-/i.test(String(d.sku ?? ''))) {
        services++
        continue
      }
      medicines++
    } else if (r.tbl === 'movements') movements++
    else {
      const slug = String(d.slug ?? '')
      if (!(slug in docs)) continue
      docs[slug]++
    }
    rows.push(r)
  }
  return { plan: { medicines, services, movements, docs, total: rows.length }, rows }
}

/** Find a chemist by its number (12 = SUBGEO12, 100 = HQ). */
export function chemistByNumber(n: number): { id: number; code: string; name: string } | undefined {
  registerChemCodes(branches())
  for (const r of sql.prepare("SELECT id, data FROM sync_records WHERE tbl = 'branches' AND scope = 0 AND deleted = 0").all() as { id: string; data: string }[]) {
    const b = JSON.parse(r.data) as Rec
    if (Number(b.number) === n) return { id: Number(r.id), code: chemCode(n), name: String(b.name ?? '') }
  }
  return undefined
}

/** What resetChemistStock would delete (nothing is changed). */
export function planStockReset(branchId: number, code: string, name: string): StockResetPlan {
  return { branchId, code, name, ...stockRowsOf(branchId).plan }
}

/**
 * Delete every medicine of one chemist, with its stock history and stock
 * documents. Each record is deleted exactly as a till would delete it, so every
 * till removes it too on its next sync. Sales, customers, shifts, indents and
 * LPOs stay (their lines keep the medicine name; the link is cleared).
 */
export function resetChemistStock(branchId: number): number {
  const { rows } = stockRowsOf(branchId)
  const now = Date.now()
  // Documents and movements first, then the medicines they point at.
  const order = (t: string) => (t === 'products' ? 1 : 0)
  sql.transaction(() => {
    for (const r of [...rows].sort((a, b) => order(a.tbl) - order(b.tbl))) writeRow(r.tbl, branchId, r.id, null, now, null)
  })()
  return rows.length
}
