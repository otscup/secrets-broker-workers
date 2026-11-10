/**
 * Audit Logging and Querying Subsystem
 *
 * Handles recording events into D1 audit_v2 (or fallback state.audit),
 * merging legacy records, paging, deduplication, and masked export.
 */

export const AUDIT_RED_EVENTS = [
  'secret.read-noapproval', 'access.denied', 'secret.read-deny', 'secret.write-deny',
  'grant.revoke', 'fill.redeem-deny', 'credential.cancel', 'policy.shadow-mismatch', 'admin.login-fail'
]

export const AUDIT_EVENT_GROUPS = {
  read: ['secret.read', 'secret.read-deny', 'secret.read-noapproval'],
  blocked: ['access.denied'],
  grant: ['grant.share', 'grant.revoke', 'grant.expire', 'grant.extend', 'request.approve', 'request.deny', 'request.auto-approve', 'request.create'],
  ai: ['ai.ask', 'telegram.*'],
  login: ['admin.login', 'admin.login-fail', 'admin.oidc-login', 'admin.origin-mismatch', 'vault.unlock', 'vault.lock', 'vault.oidc-unlock'],
  item: ['item.create', 'item.update', 'item.delete', 'item.rotate', 'item.rotate.restore', 'item.rotate.purge', 'item.expiry.update', 'fill-policy.update', 'use-policy.update', 'plaintext-read-policy.update'],
  oauth: ['oauth.*', 'fill.*'],
  connection: ['connection.request', 'connection.approve', 'connection.deny', 'connection.expire', 'connection.access-deny', 'connection.update', 'connection.revoke'],
  risk: AUDIT_RED_EVENTS,
}

export function auditEventMatches(kinds, event) {
  const text = String(event ?? '')
  return (kinds ?? []).some((kind) => (kind.endsWith('.*') ? text.startsWith(kind.slice(0, -1)) : text === kind))
}

export function parseAuditBound(value, endOfDay) {
  const text = String(value ?? '').trim()
  if (!text) return null
  const numeric = Number(text)
  if (Number.isFinite(numeric) && numeric > 0) return numeric
  const date = new Date(text)
  if (Number.isNaN(date.getTime())) return null
  if (endOfDay && /^\d{4}-\d{2}-\d{2}$/.test(text)) date.setHours(23, 59, 59, 999)
  return date.getTime()
}

export const LEGACY_AUDIT_LIMIT = 500
export const CONSOLE_STATE_AUDIT_LIMIT = 20
export const AUDIT_INSERT = 'INSERT INTO audit_v2 (at, event, subject, detail) VALUES (?, ?, ?, ?)'
export const AUDIT_SELECT = 'SELECT detail FROM audit_v2'

export function auditRecord(entry, nowIso) {
  return { ...entry, time: entry?.time ?? (nowIso ? nowIso() : new Date().toISOString()) }
}

export function auditParams(entry, maskName, nowIso) {
  const record = auditRecord(entry, nowIso)
  const nameMasked = record.name && maskName ? maskName(String(record.name)) : null
  return [record.time, String(record.event ?? ''), record.name == null ? null : String(record.name), JSON.stringify(nameMasked ? { ...record, nameMasked } : record)]
}

export async function addAudit(env, entry, { updateState, maskName, nowIso }) {
  try {
    if (!env.VAULT_DB) {
      return updateState(env, (state) => {
        state.audit = [auditRecord(entry, nowIso), ...(state.audit ?? [])].slice(0, LEGACY_AUDIT_LIMIT)
      })
    }
    await env.VAULT_DB.prepare(AUDIT_INSERT).bind(...auditParams(entry, maskName, nowIso)).run()
  } catch (error) {
    console.error('audit write failed: ' + String(error?.message ?? error))
  }
}

export function auditEntryFromRow(row) {
  try { return JSON.parse(row.detail ?? '{}') } catch { return null }
}

export function stripAuditIndex(entry) {
  if (!entry || !('nameMasked' in entry)) return entry
  const { nameMasked, ...rest } = entry
  return rest
}

export function maskAuditRow(entry, maskName) {
  return {
    ...entry,
    name: entry.name && maskName ? maskName(entry.name) : entry.name,
    oldName: entry.oldName && maskName ? maskName(entry.oldName) : entry.oldName,
    nameMasked: true,
  }
}

export function filterAuditRows(rows, { item, agent, kinds, query, fromMs, toMs }) {
  return rows.filter((entry) => {
    if (item && String(entry.name ?? '') !== item) return false
    if (agent && entry.agent !== agent) return false
    if (kinds && !auditEventMatches(kinds, entry.event)) return false
    if (query && !['event', 'agent', 'name', 'reason'].some((key) => String(entry[key] ?? '').toLowerCase().includes(query))) return false
    const at = Date.parse(String(entry.time ?? ''))
    if (fromMs != null && Number.isFinite(at) && at < fromMs) return false
    if (toMs != null && Number.isFinite(at) && at > toMs) return false
    return true
  })
}

export function auditDedupeKey(entry) {
  return String(entry?.time ?? '') + '\u0000' + String(entry?.event ?? '') + '\u0000' + String(entry?.name ?? '')
}

export function mergeLegacyAudit(rows, state, limit) {
  const legacy = (state?.audit ?? []).map(stripAuditIndex)
  if (!legacy.length) return rows
  const seen = new Set(rows.map(auditDedupeKey))
  const merged = rows.slice()
  for (const entry of legacy) {
    const key = auditDedupeKey(entry)
    if (seen.has(key)) continue
    seen.add(key)
    merged.push(entry)
  }
  merged.sort((a, b) => Date.parse(String(b?.time ?? '')) - Date.parse(String(a?.time ?? '')) || 0)
  return limit < 0 ? merged : merged.slice(0, limit)
}

export async function recentAuditEntries(env, state, limit = LEGACY_AUDIT_LIMIT) {
  if (!env.VAULT_DB) return (state?.audit ?? []).slice(0, limit).map(stripAuditIndex)
  try {
    const rows = await env.VAULT_DB.prepare(AUDIT_SELECT + ' ORDER BY id DESC LIMIT ?').bind(limit).all()
    const entries = (rows.results ?? []).map(auditEntryFromRow).filter(Boolean).map(stripAuditIndex)
    return mergeLegacyAudit(entries, state, limit)
  } catch (error) {
    console.error('audit read failed: ' + String(error?.message ?? error))
    return (state?.audit ?? []).slice(0, limit).map(stripAuditIndex)
  }
}

export async function auditEntriesSince(env, state, sinceMs) {
  const legacy = (state?.audit ?? []).filter((entry) => Number.isFinite(Date.parse(String(entry.time ?? '')))).map(stripAuditIndex)
  if (!env.VAULT_DB) return legacy
  try {
    const rows = await env.VAULT_DB.prepare(AUDIT_SELECT + ' WHERE at >= ? ORDER BY id DESC').bind(new Date(sinceMs).toISOString()).all()
    const entries = (rows.results ?? []).map(auditEntryFromRow).filter(Boolean).map(stripAuditIndex)
    return mergeLegacyAudit(entries, state, -1)
      .filter((entry) => {
        const at = Date.parse(String(entry.time ?? ''))
        return Number.isFinite(at) && at >= sinceMs
      })
  } catch (error) {
    console.error('audit read failed: ' + String(error?.message ?? error))
    return legacy.filter((entry) => Date.parse(String(entry.time ?? '')) >= sinceMs)
  }
}

export const LEGACY_AUDIT_CLAIM_MS = 5 * 60 * 1000
export const AUDIT_INSERT_LEGACY = 'INSERT INTO audit_v2 (at, event, subject, detail) SELECT ?, ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM audit_v2 WHERE at = ? AND event = ? AND coalesce(subject, \'\') = coalesce(?, \'\') AND detail = ?)'

export async function migrateLegacyAudit(env, state, { stateStub, updateState, maskName, nowIso }) {
  if (!env.VAULT_DB || typeof env.VAULT_DB.batch !== 'function') return
  const pending = Array.isArray(state?.audit) ? state.audit.slice() : []
  if (!pending.length) return
  const claimed = await stateStub(env).fetch('https://state/legacy-audit/claim', {
    method: 'POST',
    body: JSON.stringify({ staleMs: LEGACY_AUDIT_CLAIM_MS }),
  }).then((response) => response.json()).catch(() => null)
  if (!claimed?.ok) return
  const key = (entry) => String(entry?.time ?? '') + '\u0000' + String(entry?.event ?? '') + '\u0000' + String(entry?.name ?? '')
  try {
    await env.VAULT_DB.batch(pending.slice().reverse().map((entry) => {
      const params = auditParams(entry, maskName, nowIso)
      return env.VAULT_DB.prepare(AUDIT_INSERT_LEGACY).bind(...params, ...params)
    }))
    const inserted = new Set(pending.map(key))
    await updateState(env, (next) => {
      next.audit = (next.audit ?? []).filter((entry) => !inserted.has(key(entry)))
      next.settings ??= {}
      next.settings.legacyAuditMigratedAt = nowIso()
      delete next.settings.legacyAuditMigratingAt
      return next
    })
  } catch (error) {
    console.error('legacy audit migration failed: ' + String(error?.message ?? error))
    try {
      await updateState(env, (next) => {
        next.settings ??= {}
        delete next.settings.legacyAuditMigratingAt
        return next
      })
    } catch (releaseError) {
      console.error('legacy audit claim release failed: ' + String(releaseError?.message ?? releaseError))
    }
  }
}

export async function queryAuditPage(env, state, options, { maskName }) {
  const { item, agent, kinds, query, fromMs, toMs, masked, limit, offset } = options
  const legacyPage = () => {
    const rows = (state?.audit ?? []).map(stripAuditIndex)
    const visible = masked ? rows.map((r) => maskAuditRow(r, maskName)) : rows
    const filtered = filterAuditRows(visible, { item, agent, kinds, query, fromMs, toMs })
    const end = limit < 0 ? filtered.length : offset + limit
    return { entries: filtered.slice(offset, end), total: filtered.length }
  }
  if (!env.VAULT_DB) return legacyPage()
  try {
    const where = []
    const values = []
    const nameExpr = masked ? "json_extract(detail, '$.nameMasked')" : "json_extract(detail, '$.name')"
    if (item) { where.push(nameExpr + ' = ?'); values.push(item) }
    if (agent) { where.push("json_extract(detail, '$.agent') = ?"); values.push(agent) }
    if (kinds) {
      const clauses = []
      const exact = []
      for (const kind of kinds) {
        if (kind.endsWith('.*')) { clauses.push('event LIKE ?'); values.push(kind.slice(0, -1) + '%') } else exact.push(kind)
      }
      if (exact.length) { clauses.push('event IN (' + exact.map(() => '?').join(', ') + ')'); values.push(...exact) }
      where.push('(' + clauses.join(' OR ') + ')')
    }
    if (query) {
      const like = '%' + String(query).toLowerCase() + '%'
      where.push('(lower(event) LIKE ? OR lower(json_extract(detail, \'$.agent\')) LIKE ? OR lower(' + nameExpr + ') LIKE ? OR lower(json_extract(detail, \'$.reason\')) LIKE ?)')
      values.push(like, like, like, like)
    }
    if (fromMs != null) { where.push('at >= ?'); values.push(new Date(fromMs).toISOString()) }
    if (toMs != null) { where.push('at <= ?'); values.push(new Date(toMs).toISOString()) }
    const clause = where.length ? ' WHERE ' + where.join(' AND ') : ''
    const count = await env.VAULT_DB.prepare('SELECT COUNT(*) AS n FROM audit_v2' + clause).bind(...values).first()
    const total = Number(count?.n ?? 0)
    if (total === 0 && Array.isArray(state?.audit) && state.audit.length) return legacyPage()
    const rows = await env.VAULT_DB.prepare(AUDIT_SELECT + clause + ' ORDER BY id DESC LIMIT ? OFFSET ?').bind(...values, limit, offset).all()
    const entries = (rows.results ?? []).map(auditEntryFromRow).filter(Boolean)
      .map((entry) => (masked ? maskAuditRow(stripAuditIndex(entry), maskName) : stripAuditIndex(entry)))
    return { entries, total }
  } catch (error) {
    console.error('audit query failed: ' + String(error?.message ?? error))
    return { entries: [], total: 0 }
  }
}
