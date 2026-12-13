// Shared ticket list for our other, stand-alone ticket pages (school concerts and the like).
// Those pages make and sign tickets themselves; this store only keeps one list for all their devices,
// makes sure a seat holds one ticket, and keeps the entrance marks. Each page has its own event name;
// the page proves itself with a token derived from its password — only the token's SHA-256 is kept here.
import crypto from 'node:crypto';
import { q } from './db.mjs';

const EVENTS = {
  // Zialy Urpaq concert, BiArt Music Hall, 17.12.2026
  d5b7be3610afe1ce6b44d090e02bf048a12c9157b42299af420beecfda795625: 'biart-2026-12',
};

export const SHARE_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS zu_tickets(
     ev text NOT NULL, tok text NOT NULL, scr text NOT NULL, r int NOT NULL, s int NOT NULL,
     off boolean NOT NULL DEFAULT false, used double precision, data jsonb NOT NULL, created double precision NOT NULL,
     PRIMARY KEY(ev, tok))`,
  // one ticket per seat (cancelled tickets do not count)
  `CREATE UNIQUE INDEX IF NOT EXISTS zu_tickets_seat ON zu_tickets(ev, scr, r, s) WHERE NOT off`,
];

export function shareEvent(key) {
  const h = crypto.createHash('sha256').update(String(key || '')).digest('hex');
  return EVENTS[h] || null;
}

const isUnique = (e) => e && (e.code === '23505' || /duplicate key|unique constraint/i.test(String(e.message)));
const clean = (t) => t && typeof t.tok === 'string' && t.tok.length > 10 && t.tok.length < 2000 && typeof t.scr === 'string' && Number.isInteger(t.r) && Number.isInteger(t.s);
const pub = (row) => ({ ...row.data, off: row.off ? row.data.off || 1 : undefined, used: row.used || undefined });

// events whose taken seats anyone may see (seat numbers only — no names, classes or tokens)
const PUBLIC = new Set(['biart-2026-12']);
export async function sharePublic(ev) {
  if (!PUBLIC.has(ev)) return { ok: false, error: 'KEY' };
  const rows = await q(`SELECT scr, r, s FROM zu_tickets WHERE ev=$1 AND NOT off`, [ev]);
  return { ok: true, taken: rows.map((x) => [x.scr, x.r, x.s]) };
}

export async function shareList(ev) {
  const rows = await q(`SELECT data, off, used FROM zu_tickets WHERE ev=$1 ORDER BY created`, [ev]);
  return { ok: true, tickets: rows.map(pub) };
}

async function insertOne(ev, t, now) {
  const { used, srv, local, ...data } = t;
  const r = await q(`INSERT INTO zu_tickets(ev,tok,scr,r,s,off,data,created) VALUES($1,$2,$3,$4,$5,$6,$7::jsonb,$8) ON CONFLICT DO NOTHING RETURNING tok`,
    [ev, t.tok, t.scr, t.r, t.s, !!t.off, JSON.stringify(data), now]);
  return r.length > 0;
}

export async function shareWrite(ev, body, now) {
  const list = Array.isArray(body.tickets) ? body.tickets.filter(clean).slice(0, 500) : [];
  if (body.a === 'add') {
    // all or nothing: if any seat is taken by now, nothing is written
    const seats = list.map((t) => [t.scr, t.r, t.s]);
    if (seats.length) {
      const busy = await q(`SELECT data->>'no' AS no FROM zu_tickets WHERE ev=$1 AND NOT off AND (scr, r, s) IN (SELECT * FROM jsonb_to_recordset($2::jsonb) AS x(scr text, r int, s int))`,
        [ev, JSON.stringify(seats.map(([scr, r, s]) => ({ scr, r, s })))]);
      if (busy.length) return { ok: false, error: 'CONFLICT', busy: busy.map((b) => b.no) };
    }
    const done = [];
    for (const t of list) {
      let ok = false;
      try { ok = await insertOne(ev, t, now); } catch (e) { if (!isUnique(e)) throw e; }
      if (!ok) {                                   // someone took the seat a moment ago: undo what this request wrote
        if (done.length) await q(`DELETE FROM zu_tickets WHERE ev=$1 AND tok = ANY($2)`, [ev, done]);
        return { ok: false, error: 'CONFLICT', busy: [t.no] };
      }
      done.push(t.tok);
    }
    return { ok: true, added: done.length };
  }
  if (body.a === 'import') {
    const have = new Set((await q(`SELECT tok FROM zu_tickets WHERE ev=$1`, [ev])).map((x) => x.tok));
    let added = 0; const clash = [];
    for (const t of list) { if (have.has(t.tok)) continue; if (await insertOne(ev, t, now)) added++; else clash.push(t.no); }
    return { ok: true, added, clash };
  }
  if (body.a === 'patch') {
    for (const it of (Array.isArray(body.items) ? body.items.slice(0, 500) : [])) {
      if (!it || typeof it.tok !== 'string' || !it.f || typeof it.f !== 'object') continue;
      const f = { ...it.f }; delete f.used; delete f.srv; delete f.local;
      const newTok = typeof f.tok === 'string' && f.tok.length > 10 ? f.tok : it.tok;
      await q(`UPDATE zu_tickets SET data = data || $3::jsonb, tok = $4, off = off OR $5 WHERE ev=$1 AND tok=$2`, [ev, it.tok, JSON.stringify(f), newTok, !!f.off]);
    }
    return { ok: true };
  }
  if (body.a === 'checkin') {
    if (body.undo) { await q(`UPDATE zu_tickets SET used=NULL WHERE ev=$1 AND tok=$2`, [ev, String(body.tok || '')]); return { ok: true }; }
    const hit = await q(`UPDATE zu_tickets SET used=$3 WHERE ev=$1 AND tok=$2 AND NOT off AND used IS NULL RETURNING tok`, [ev, String(body.tok || ''), now]);
    if (hit.length) return { ok: true, used: 0 };
    const row = (await q(`SELECT off, used FROM zu_tickets WHERE ev=$1 AND tok=$2`, [ev, String(body.tok || '')]))[0];
    if (!row) return { ok: true, unknown: true };
    return row.off ? { ok: true, off: true } : { ok: true, used: row.used };
  }
  return { ok: false, error: 'UNKNOWN' };
}
