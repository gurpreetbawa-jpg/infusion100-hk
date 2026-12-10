// Event-day attendance for the admin participants page.
//
// Status model (derived per participant):
//   cancelled / no_show  - set by an admin, always wins
//   expected             - not arrived yet (also admin-forced "not arrived")
//   checked_out          - admin recorded them leaving the course (optionally at a checkpoint)
//   finished             - admin-set, OR has an event_finishes row (app "Mark as Finished")
//   checked_in           - admin tapped "check in", OR the app has sent an event-day location ping
// Any status an admin sets explicitly is authoritative; only a deliberate in-app check-in /
// tracking start / finish clears the "negative" ones (see clearAttendanceOverride in routes/api.js).
//
// Tags (medal received, completed 50k on another day, custom...) are independent of day status.
//
// Position is derived from the participant's latest event-day ping:
//   course_km  - distance along the route (public/route-track.json), by projecting onto the polyline
//   walked_km  - sum of straight-line hops between all of their event-day pings (approximate)

const fs = require('fs');
const path = require('path');
const db = require('../db');

const STATUSES = ['expected', 'checked_in', 'checked_out', 'finished', 'no_show', 'cancelled'];
const STATUS_RANK = { expected: 0, checked_in: 1, checked_out: 2, finished: 3, no_show: 4, cancelled: 5 };
// Values an admin may set. 'auto' clears the override (derive from app check-ins).
const STATUS_INPUTS = ['auto', ...STATUSES];
// A finish (app or admin) at/after this course km counts as completing the 50k
const FULL_COURSE_KM = 49;
const TAG_MEDAL = 'medal_received';
const TAG_OTHER_DAY = 'completed_other_day';
const PLANNED_NONE = 'none';
const NO_GROUP = '__none__';

const EARTH_KM = 6371;
const rad = (d) => (d * Math.PI) / 180;

function haversineKm(a, b) {
  const dLat = rad(b[0] - a[0]);
  const dLng = rad(b[1] - a[1]);
  const h = Math.sin(dLat / 2) ** 2 +
    Math.cos(rad(a[0])) * Math.cos(rad(b[0])) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_KM * Math.asin(Math.min(1, Math.sqrt(h)));
}

// --- Route geometry -------------------------------------------------------
let route = null;
function loadRoute() {
  if (route) return route;
  const pts = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'public', 'route-track.json'), 'utf8'));
  const cum = [0];
  for (let i = 1; i < pts.length; i++) cum.push(cum[i - 1] + haversineKm(pts[i - 1], pts[i]));
  route = { pts, cum };
  return route;
}

// Projects a position onto the route polyline.
// Returns { courseKm, offRouteKm } using a local flat-earth approximation (fine at ~50km scale).
function snapToRoute(lat, lng) {
  const { pts, cum } = loadRoute();
  const kx = 111.32 * Math.cos(rad(lat));
  const ky = 110.57;
  let best = { dist: Infinity, courseKm: 0 };
  for (let i = 1; i < pts.length; i++) {
    const ax = (pts[i - 1][1] - lng) * kx;
    const ay = (pts[i - 1][0] - lat) * ky;
    const bx = (pts[i][1] - lng) * kx;
    const by = (pts[i][0] - lat) * ky;
    const dx = bx - ax;
    const dy = by - ay;
    const len2 = dx * dx + dy * dy;
    // t = position of the origin (the ping) projected onto segment a->b, clamped to [0,1]
    const t = len2 === 0 ? 0 : Math.max(0, Math.min(1, -(ax * dx + ay * dy) / len2));
    const px = ax + t * dx;
    const py = ay + t * dy;
    const dist = Math.sqrt(px * px + py * py);
    if (dist < best.dist) best = { dist, courseKm: cum[i - 1] + t * (cum[i] - cum[i - 1]) };
  }
  return { courseKm: best.courseKm, offRouteKm: best.dist };
}

// --- Data loading ---------------------------------------------------------
const PARTICIPANT_SQL = `
  WITH seg AS (
    SELECT id, participant_id, recorded_at, lat::float8 AS lat, lng::float8 AS lng,
           LAG(lat::float8) OVER w AS plat, LAG(lng::float8) OVER w AS plng
    FROM location_pings
    WHERE practice_walk_id IS NULL AND lat IS NOT NULL AND lng IS NOT NULL
    WINDOW w AS (PARTITION BY participant_id ORDER BY recorded_at, id)
  ), agg AS (
    SELECT participant_id,
           COUNT(*)::int AS ping_count,
           MIN(recorded_at) AS first_ping_at,
           COALESCE(SUM(CASE WHEN plat IS NULL THEN 0 ELSE
             2 * 6371 * asin(LEAST(1, sqrt(
               sin(radians(lat - plat) / 2) ^ 2 +
               cos(radians(plat)) * cos(radians(lat)) * sin(radians(lng - plng) / 2) ^ 2))) END), 0) AS walked_km
    FROM seg GROUP BY participant_id
  )
  SELECT p.*,
         a.ping_count, a.first_ping_at, COALESCE(a.walked_km, 0) AS walked_km,
         lp.lat::float8 AS last_lat, lp.lng::float8 AS last_lng,
         lp.recorded_at AS last_ping_at, lp.location_name AS last_location,
         ef.finished_at, ef.location_name AS finish_location,
         ef.lat::float8 AS finish_lat, ef.lng::float8 AS finish_lng,
         EXISTS (SELECT 1 FROM tracking_sessions ts
                 WHERE ts.participant_id = p.id AND ts.status = 'active' AND ts.practice_walk_id IS NULL) AS tracking_active
  FROM participants p
  LEFT JOIN agg a ON a.participant_id = p.id
  LEFT JOIN LATERAL (
    SELECT lat, lng, recorded_at, location_name FROM location_pings
    WHERE participant_id = p.id AND practice_walk_id IS NULL
    ORDER BY recorded_at DESC, id DESC LIMIT 1
  ) lp ON TRUE
  LEFT JOIN event_finishes ef ON ef.participant_id = p.id
  WHERE ($1::text IS NULL OR p.full_name ILIKE $1 OR p.email ILIKE $1)
  ORDER BY p.id`;

function computeStatus(r) {
  const s = r.event_status;
  // Explicit admin statuses are authoritative
  if (s && s !== 'checked_in' && STATUSES.includes(s)) return s;
  if (r.finished_at) return 'finished';
  if (s === 'checked_in' || r.last_ping_at) return 'checked_in';
  return 'expected';
}

const round1 = (n) => Math.round(n * 10) / 10;

function enrichRow(r, checkpoints, tags) {
  const { strava_token, strava_refresh_token, first_ping_at, ...rest } = r;
  const out = { ...rest, strava_connected: !!strava_token };
  out.status = computeStatus(r);
  out.arrived_at = r.checked_in_at || first_ping_at || null;
  out.ended_at = out.status === 'finished' ? (r.finished_at || r.checked_out_at || null)
    : out.status === 'checked_out' ? (r.checked_out_at || null) : null;
  out.tags = tags || [];

  // 50k completion: tagged "completed on another day", or finished on the day at/near the end.
  const keys = new Set(out.tags.map(t => t.key).filter(Boolean));
  let doneOnDay = false;
  if (out.status === 'finished') {
    if (r.finish_lat != null && r.finish_lng != null) {
      doneOnDay = snapToRoute(r.finish_lat, r.finish_lng).courseKm >= FULL_COURSE_KM;
    } else {
      doneOnDay = Number(r.planned_distance_km) >= 50;
    }
  }
  const doneOtherDay = keys.has(TAG_OTHER_DAY);
  out.completed_50k = doneOnDay || doneOtherDay;
  out.completed_50k_how = doneOnDay ? 'event_day' : doneOtherDay ? 'other_day' : null;
  out.medal_received = keys.has(TAG_MEDAL);
  out.medal_due = out.completed_50k && !out.medal_received;
  out.walked_km = round1(Number(r.walked_km) || 0);
  out.course_km = null;
  out.off_route_km = null;
  out.nearest_checkpoint = null;
  if (r.last_lat != null && r.last_lng != null) {
    const snap = snapToRoute(r.last_lat, r.last_lng);
    out.course_km = round1(snap.courseKm);
    out.off_route_km = round1(snap.offRouteKm);
    let best = null;
    for (const c of checkpoints) {
      const d = haversineKm([r.last_lat, r.last_lng], [c.lat, c.lng]);
      if (!best || d < best.d) best = { d, name: c.name };
    }
    out.nearest_checkpoint = best ? best.name : null;
  }
  return out;
}

// Tiny TTL cache: the page auto-refreshes and the per-participant ping aggregation is the costly part.
// Admin writes call invalidate() so edits show immediately.
const CACHE_TTL_MS = 4000;
const cache = new Map();
function invalidate() { cache.clear(); metaCache = null; }

async function loadParticipants(search) {
  const key = search || '';
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.rows;
  const rows = await loadParticipantsUncached(search);
  if (cache.size > 20) cache.clear();
  cache.set(key, { at: Date.now(), rows });
  return rows;
}

async function loadParticipantsUncached(search) {
  const like = search ? `%${String(search).slice(0, 100).replace(/[\\%_]/g, '\\$&')}%` : null;
  const [rows, bridges, tagRows] = await Promise.all([
    db.query(PARTICIPANT_SQL, [like]),
    db.query(`SELECT name, lat::float8 AS lat, lng::float8 AS lng FROM bridges
              WHERE UPPER(COALESCE(wpt_type, '')) <> 'TOILET' ORDER BY order_index`),
    db.query(`SELECT pt.participant_id, t.id, t.key, t.name, pt.note, pt.tag_date::text AS tag_date
              FROM participant_tags pt JOIN tags t ON t.id = pt.tag_id ORDER BY t.is_system DESC, t.name`),
  ]);
  const byPerson = new Map();
  for (const t of tagRows.rows) {
    const list = byPerson.get(t.participant_id) || [];
    list.push({ id: t.id, key: t.key, name: t.name, note: t.note, tag_date: t.tag_date });
    byPerson.set(t.participant_id, list);
  }
  return rows.rows.map(r => enrichRow(r, bridges.rows, byPerson.get(r.id)));
}

// Tag definitions + checkpoint names (for dropdowns). Small, so cached briefly like the rows.
let metaCache = null;
async function loadMeta() {
  if (metaCache && Date.now() - metaCache.at < CACHE_TTL_MS) return metaCache.meta;
  const [tags, bridges] = await Promise.all([
    db.query(`SELECT t.id, t.key, t.name, t.is_system,
                     (SELECT COUNT(*)::int FROM participant_tags pt WHERE pt.tag_id = t.id) AS usage
              FROM tags t ORDER BY t.is_system DESC, t.name`),
    db.query(`SELECT name, cumulative_km::float8 AS km FROM bridges
              WHERE UPPER(COALESCE(wpt_type, '')) <> 'TOILET' ORDER BY order_index`),
  ]);
  const meta = { tags: tags.rows, checkpoints: bridges.rows };
  metaCache = { at: Date.now(), meta };
  return meta;
}

// --- Filtering / sorting --------------------------------------------------
function num(v) {
  if (v === undefined || v === null || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 && n <= 100000 ? n : undefined; // undefined = invalid
}

// Parses + validates query-string filters. Returns { filters } or { error }.
function parseFilters(q) {
  const f = {};
  if (q.group) {
    if (typeof q.group !== 'string' || q.group.length > 100) return { error: 'Invalid group' };
    f.group = q.group;
  }
  if (q.walking === '1' || q.walking === '0') f.walking = q.walking === '1';
  else if (q.walking) return { error: 'Invalid walking filter' };

  if (q.status && q.status !== 'all') {
    if (!STATUSES.includes(q.status)) return { error: 'Invalid status filter' };
    f.status = q.status;
  }
  if (q.planned) {
    if (q.planned === PLANNED_NONE) f.planned = PLANNED_NONE;
    else {
      const n = num(q.planned);
      if (n == null) return { error: 'Invalid planned distance' };
      f.planned = n;
    }
  }
  if (q.role) {
    if (!['walker', 'assistant'].includes(q.role)) return { error: 'Invalid role filter' };
    f.role = q.role;
  }
  if (q.tag) { const n = parseInt(q.tag, 10); if (!(n > 0)) return { error: 'Invalid tag filter' }; f.tag = n; }
  if (q.no_tag) { const n = parseInt(q.no_tag, 10); if (!(n > 0)) return { error: 'Invalid tag filter' }; f.noTag = n; }
  if (q.medal) {
    if (!['due', 'received'].includes(q.medal)) return { error: 'Invalid medal filter' };
    f.medal = q.medal;
  }
  if (q.completed50 === '1') f.completed50 = true;
  else if (q.completed50) return { error: 'Invalid completed filter' };
  if (q.progress) {
    if (!['course', 'walked'].includes(q.progress)) return { error: 'Invalid progress mode' };
    f.progress = q.progress;
    f.minKm = num(q.min_km);
    f.maxKm = num(q.max_km);
    if (f.minKm === undefined || f.maxKm === undefined) return { error: 'Invalid distance range' };
  }
  return { filters: f };
}

const groupKey = (r) => r.group_name || NO_GROUP;

const PREDICATES = {
  group: (r, f) => groupKey(r) === f.group,
  walking: (r, f) => !!r.walking_on_day === f.walking,
  role: (r, f) => (r.event_role || 'walker') === f.role,
  planned: (r, f) => {
    const planned = r.planned_distance_km == null ? null : Number(r.planned_distance_km);
    return f.planned === PLANNED_NONE ? planned === null : planned === f.planned;
  },
  status: (r, f) => r.status === f.status,
  tag: (r, f) => r.tags.some(t => t.id === f.tag),
  noTag: (r, f) => !r.tags.some(t => t.id === f.noTag),
  medal: (r, f) => (f.medal === 'due' ? r.medal_due : r.medal_received),
  completed50: (r) => r.completed_50k,
  progress: (r, f) => {
    if (f.minKm == null && f.maxKm == null) return true;
    // "On course" needs a position; "walked" treats no pings as 0 km
    const v = f.progress === 'course' ? r.course_km : r.walked_km;
    if (v == null) return false;
    return (f.minKm == null || v >= f.minKm) && (f.maxKm == null || v <= f.maxKm);
  },
};

// Applies every filter except those named in `skip` (used to build facet counts)
function applyFilters(rows, f, skip = []) {
  const active = Object.keys(PREDICATES).filter(k => f[k] !== undefined && !skip.includes(k));
  return rows.filter(r => active.every(k => PREDICATES[k](r, f)));
}

function countBy(rows, keyFn) {
  const m = new Map();
  for (const r of rows) {
    const k = keyFn(r);
    const e = m.get(k) || { key: k, total: 0, expected: 0, arrived: 0 };
    e.total++;
    if (r.status === 'expected') e.expected++;
    if (r.status === 'checked_in' || r.status === 'checked_out' || r.status === 'finished') e.arrived++;
    m.set(k, e);
  }
  return [...m.values()];
}

const byName = (a, b) => (a.full_name || a.email || '').localeCompare(b.full_name || b.email || '', undefined, { sensitivity: 'base' });
const SORTERS = {
  name: byName,
  group: (a, b) => (a.group_name || '\uffff').localeCompare(b.group_name || '\uffff', undefined, { sensitivity: 'base' }) || byName(a, b),
  planned: (a, b) => (Number(a.planned_distance_km ?? Infinity) - Number(b.planned_distance_km ?? Infinity)) || byName(a, b),
  status: (a, b) => STATUS_RANK[a.status] - STATUS_RANK[b.status] || byName(a, b),
  progress: (a, b) => ((b.course_km ?? -1) - (a.course_km ?? -1)) || byName(a, b),
  registered: (a, b) => new Date(a.registered_at) - new Date(b.registered_at),
};

function sortRows(rows, sort, dir) {
  const fn = SORTERS[sort] || SORTERS.registered;
  const sorted = [...rows].sort(fn);
  return dir === 'desc' ? sorted.reverse() : sorted;
}

const hasTag = (r, key) => r.tags.some(t => t.key === key);

// Whole-event summary, independent of any filter
function summarize(rows) {
  const walkers = rows.filter(r => r.walking_on_day);
  const n = (fn) => walkers.filter(fn).length;
  const crew = rows.filter(r => r.event_role === 'assistant');
  return {
    total: rows.length,
    assistants_total: crew.length,
    assistants_arrived: crew.filter(r => ['checked_in', 'checked_out', 'finished'].includes(r.status)).length,
    walking_total: walkers.length,
    // Someone who completed the 50k on another day is not "yet to arrive"
    walking_expected: n(r => r.status === 'expected' && !hasTag(r, TAG_OTHER_DAY)),
    walking_on_route: n(r => r.status === 'checked_in'),
    walking_checked_out: n(r => r.status === 'checked_out'),
    walking_finished: n(r => r.status === 'finished'),
    completed_50k: rows.filter(r => r.completed_50k).length,
    medals_received: rows.filter(r => r.medal_received).length,
    medals_due: rows.filter(r => r.medal_due).length,
  };
}

// Builds the full API payload for GET /participants
function query(rows, filters, { sort = 'registered', dir, page = 1, limit = 25, meta = null } = {}) {
  const byAllButStatus = applyFilters(rows, filters, ['status']);
  const statusCounts = { all: byAllButStatus.length };
  for (const s of STATUSES) statusCounts[s] = 0;
  for (const r of byAllButStatus) statusCounts[r.status]++;

  const matched = applyFilters(rows, filters);
  const sorted = sortRows(matched, sort, dir || (sort === 'registered' ? 'desc' : 'asc'));
  const pages = Math.max(1, Math.ceil(sorted.length / limit));
  const pageNum = Math.min(page, pages);
  const slice = sorted.slice((pageNum - 1) * limit, pageNum * limit);

  const facetBase = applyFilters(rows, filters, ['status', 'group']);
  const tagBase = applyFilters(rows, filters, ['status', 'tag', 'noTag', 'medal', 'completed50']);
  const byTag = {};
  for (const r of tagBase) for (const t of r.tags) byTag[t.id] = (byTag[t.id] || 0) + 1;
  return {
    tag_facets: {
      by_tag: byTag,
      medal_due: tagBase.filter(r => r.medal_due).length,
      medal_received: tagBase.filter(r => r.medal_received).length,
      completed_50k: tagBase.filter(r => r.completed_50k).length,
    },
    tags: meta ? meta.tags : [],
    checkpoints: meta ? meta.checkpoints : [],
    participants: slice,
    total: sorted.length,
    page: pageNum,
    pages,
    status_counts: statusCounts,
    groups: countBy(facetBase, groupKey).sort((a, b) => (a.key === NO_GROUP) - (b.key === NO_GROUP) || a.key.localeCompare(b.key)),
    planned: countBy(applyFilters(rows, filters, ['status', 'planned']),
      r => (r.planned_distance_km == null ? PLANNED_NONE : String(Number(r.planned_distance_km)))),
    all_groups: [...new Set(rows.map(r => r.group_name).filter(Boolean))].sort((a, b) => a.localeCompare(b)),
    summary: summarize(rows),
  };
}

module.exports = {
  STATUSES, STATUS_INPUTS, NO_GROUP, PLANNED_NONE,
  loadParticipants, loadMeta, invalidate, hasTag, TAG_MEDAL, TAG_OTHER_DAY, applyFilters, parseFilters, query, snapToRoute, computeStatus, haversineKm,
};
