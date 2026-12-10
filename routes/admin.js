const express = require('express');
const fs = require('fs');
const path = require('path');
const os = require('os');
const multer = require('multer');
const { ZipArchive } = require('archiver');
const unzipper = require('unzipper');
const db = require('../db');
const attendance = require('../lib/attendance');
const { isAdmin } = require('../middleware/auth');
const router = express.Router();

const BACKUP_TABLES = [
  'participants', 'bridges', 'practice_walks', 'walks',
  'walk_likes', 'walk_comments', 'participant_follows',
  'location_pings', 'tracking_sessions', 'event_finishes',
  'practice_walk_participants', 'deletion_requests', 'push_subscriptions',
  'tags', 'participant_tags',
];

const SEQUENCE_TABLES = [
  'participants', 'location_pings', 'tracking_sessions', 'walks',
  'walk_comments', 'event_finishes', 'bridges', 'push_subscriptions',
  'deletion_requests', 'practice_walks', 'tags',
];

const backupUpload = multer({
  storage: multer.diskStorage({
    destination: os.tmpdir(),
    filename: (req, file, cb) => cb(null, `restore-${Date.now()}.zip`),
  }),
  limits: { fileSize: 500 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    if (file.originalname.endsWith('.zip') || file.mimetype === 'application/zip') {
      cb(null, true);
    } else {
      cb(new Error('Only zip files are allowed'));
    }
  },
});

router.use(isAdmin);

// Returns de-duplicated array of positive ints, [] if absent, or null if invalid
function cleanIds(v) {
  if (v == null) return [];
  if (!Array.isArray(v) || v.length > 5000) return null;
  const ids = v.map(x => parseId(x));
  if (ids.some(x => x === null)) return null;
  return [...new Set(ids)];
}

const VALID_ROLES = ['participant', 'admin'];
const VALID_EVENT_ROLES = ['walker', 'assistant'];
const parseId = (v) => {
  const n = Number(v);
  return Number.isSafeInteger(n) && n > 0 && n <= 2147483647 ? n : null;
};

// Neutralise spreadsheet formula injection (=, +, -, @, tab, CR) and escape quotes
function csvCell(value) {
  let v = value == null ? '' : String(value);
  if (/^[=+\-@\t\r]/.test(v)) v = "'" + v;
  return `"${v.replace(/"/g, '""')}"`;
}

// Allow-list of columns per table, taken from the live schema at restore time
async function getTableColumns(client, table) {
  const r = await client.query(
    `SELECT column_name FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = $1`,
    [table]
  );
  return new Set(r.rows.map(x => x.column_name));
}

const SORT_KEYS = ['name', 'group', 'planned', 'status', 'progress', 'registered'];

// Shared by the list and CSV export so both honour the same filters
async function loadAttendance(req) {
  const parsed = attendance.parseFilters(req.query);
  if (parsed.error) return { error: parsed.error };
  const search = typeof req.query.search === 'string' ? req.query.search.trim() : '';
  const rows = await attendance.loadParticipants(search || null);
  const sort = SORT_KEYS.includes(req.query.sort) ? req.query.sort : 'group';
  const dir = req.query.dir === 'desc' ? 'desc' : req.query.dir === 'asc' ? 'asc' : undefined;
  return { rows, filters: parsed.filters, sort, dir };
}

router.get('/api/participants', async (req, res) => {
  try {
    const loaded = await loadAttendance(req);
    if (loaded.error) return res.status(400).json({ error: loaded.error });
    const page = Math.max(1, parseInt(req.query.page) || 1);
    const limit = Math.min(Math.max(1, parseInt(req.query.limit) || 25), 200);
    const meta = await attendance.loadMeta();
    res.json(attendance.query(loaded.rows, loaded.filters, { sort: loaded.sort, dir: loaded.dir, page, limit, meta }));
  } catch (err) {
    console.error('Admin participants error:', err);
    res.status(500).json({ error: 'Failed to fetch participants' });
  }
});

// "Who's left": walkers who haven't arrived yet, who are on the course, and who are done/out
router.get('/api/participants/whos-left', async (req, res) => {
  try {
    const parsed = attendance.parseFilters({ group: req.query.group, planned: req.query.planned });
    if (parsed.error) return res.status(400).json({ error: parsed.error });
    const everyone = await attendance.loadParticipants(null);
    const rows = everyone.filter(r => r.walking_on_day);
    const scoped = attendance.applyFilters(rows, parsed.filters);
    const crew = attendance.applyFilters(everyone.filter(r => r.event_role === 'assistant'), { group: parsed.filters.group });
    const pick = (r) => ({
      id: r.id, full_name: r.full_name, email: r.email, group_name: r.group_name,
      phone: r.phone, emergency_contact_name: r.emergency_contact_name,
      emergency_contact_phone: r.emergency_contact_phone,
      planned_distance_km: r.planned_distance_km, status: r.status,
      arrived_at: r.arrived_at, ended_at: r.ended_at, checkout_checkpoint: r.checkout_checkpoint,
      last_ping_at: r.last_ping_at, course_km: r.course_km,
      nearest_checkpoint: r.nearest_checkpoint, tracking_active: r.tracking_active,
      tags: r.tags.map(t => t.name), medal_due: r.medal_due, event_role: r.event_role,
    });
    const by = (st) => scoped.filter(r => r.status === st);
    // Someone who already completed the 50k on another day is not "yet to arrive"
    const yetToArrive = by('expected').filter(r => !attendance.hasTag(r, attendance.TAG_OTHER_DAY));
    const done = scoped.filter(r => r.status === 'checked_out' || r.status === 'finished');
    res.json({
      yet_to_arrive: yetToArrive.map(pick),
      on_course: by('checked_in').map(pick),
      done: done.map(pick),
      // Support crew, listed separately so they never inflate the walker numbers
      assistants: crew.map(pick),
      counts: {
        assistants: crew.length,
        assistants_arrived: crew.filter(r => ['checked_in', 'checked_out', 'finished'].includes(r.status)).length,
        walkers: scoped.length,
        yet_to_arrive: yetToArrive.length,
        on_course: by('checked_in').length,
        checked_out: by('checked_out').length,
        finished: by('finished').length,
        no_show: by('no_show').length,
        cancelled: by('cancelled').length,
        done_other_day: by('expected').length - yetToArrive.length,
      },
    });
  } catch (err) {
    console.error('Whos-left error:', err);
    res.status(500).json({ error: "Failed to load who's left" });
  }
});

// Readable Hong Kong time for CSV cells (Excel-friendly)
const hkt = (v) => v ? new Date(v).toLocaleString('en-GB', { timeZone: 'Asia/Hong_Kong', hour12: false }) : '';
const COMPLETED_HOW = { event_day: 'Event day', other_day: 'Another day' };
const STATUS_TEXT = { expected: 'Not arrived', checked_in: 'Checked in', checked_out: 'Checked out',
  finished: 'Finished', no_show: 'No show', cancelled: 'Cancelled' };

router.get('/api/participants/export', async (req, res) => {
  try {
    const loaded = await loadAttendance(req);
    if (loaded.error) return res.status(400).json({ error: loaded.error });
    const rows = attendance.query(loaded.rows, loaded.filters, {
      sort: loaded.sort, dir: loaded.dir, page: 1, limit: Number.MAX_SAFE_INTEGER,
    }).participants;

    const cols = [
      ['Full Name', r => csvCell(r.full_name)],
      ['Email', r => csvCell(r.email)],
      ['Phone', r => csvCell(r.phone)],
      ['Emergency Contact', r => csvCell(r.emergency_contact_name)],
      ['Emergency Phone', r => csvCell(r.emergency_contact_phone)],
      ['Group', r => csvCell(r.group_name)],
      ['Status', r => csvCell(STATUS_TEXT[r.status] || r.status)],
      ['Arrived (HKT)', r => csvCell(hkt(r.arrived_at))],
      ['Checked Out / Finished (HKT)', r => csvCell(hkt(r.ended_at))],
      ['Checked Out At Checkpoint', r => csvCell(r.checkout_checkpoint)],
      ['Course km', r => r.course_km ?? ''],
      ['Walked km', r => r.walked_km ?? ''],
      ['Nearest Checkpoint', r => csvCell(r.nearest_checkpoint)],
      ['Last Seen (HKT)', r => csvCell(hkt(r.last_ping_at))],
      ['Last Location', r => csvCell(r.last_location)],
      ['Tracking Active', r => (r.tracking_active ? 'Yes' : 'No')],
      ['Completed 50k', r => csvCell(r.completed_50k ? COMPLETED_HOW[r.completed_50k_how] : 'No')],
      ['Medal Received', r => (r.medal_received ? 'Yes' : 'No')],
      ['Medal Due', r => (r.medal_due ? 'Yes' : 'No')],
      ['Tags', r => csvCell(r.tags.map(t => t.name).join('; '))],
      ['Tag Notes', r => csvCell(r.tags.filter(t => t.note || t.tag_date)
        .map(t => `${t.name}: ${[t.tag_date, t.note].filter(Boolean).join(' - ')}`).join('; '))],
      ['Role on the Day', r => (r.event_role === 'assistant' ? 'Assistant' : 'Walker')],
      ['Walking on Day', r => (r.walking_on_day ? 'Yes' : 'No')],
      ['Planned Distance (km)', r => r.planned_distance_km ?? ''],
      ['Fundraising Page', r => (r.has_fundraising_page ? 'Yes' : 'No')],
      ['Account Role', r => csvCell(r.role)],
      ['Registered (HKT)', r => csvCell(hkt(r.registered_at))],
      ['Strava', r => (r.strava_connected ? 'Yes' : 'No')],
    ];
    const csvRows = [cols.map(c => c[0]).join(',')];
    for (const row of rows) csvRows.push(cols.map(c => c[1](row)).join(','));

    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename=infusion100-participants.csv');
    res.send('\ufeff' + csvRows.join('\n')); // BOM so Excel reads UTF-8 names correctly
  } catch (err) {
    console.error('Export error:', err);
    res.status(500).json({ error: 'Failed to export' });
  }
});

// Set event-day status (incl. checked out + checkpoint) and/or group for one participant
router.patch('/api/participants/:id/attendance', async (req, res) => {
  try {
    const id = parseId(req.params.id);
    if (!id) return res.status(404).json({ error: 'Participant not found' });
    const { status, group_name, checkpoint } = req.body || {};
    if (status === undefined && group_name === undefined) {
      return res.status(400).json({ error: 'Nothing to update' });
    }

    const sets = [];
    const params = [];
    if (status !== undefined) {
      if (!attendance.STATUS_INPUTS.includes(status)) return res.status(400).json({ error: 'Invalid status' });
      if (checkpoint != null && (typeof checkpoint !== 'string' || checkpoint.length > 100)) {
        return res.status(400).json({ error: 'Invalid checkpoint' });
      }
      // 'auto' clears the override so status is derived from the app's check-ins again
      params.push(status === 'auto' ? null : status);
      sets.push(`event_status = $${params.length}`);
      // Arrival time is kept once someone is on / through the course, cleared if they never arrived
      sets.push(status === 'checked_in' ? 'checked_in_at = COALESCE(checked_in_at, NOW())'
        : ['checked_out', 'finished'].includes(status) ? 'checked_in_at = checked_in_at'
        : 'checked_in_at = NULL');
      if (status === 'checked_out' || status === 'finished') {
        sets.push('checked_out_at = COALESCE(checked_out_at, NOW())');
        if (status === 'checked_out') {
          params.push((checkpoint || '').trim() || null);
          sets.push(`checkout_checkpoint = $${params.length}`);
        } else {
          sets.push('checkout_checkpoint = NULL');
        }
      } else {
        sets.push('checked_out_at = NULL', 'checkout_checkpoint = NULL');
      }
    }
    if (group_name !== undefined) {
      if (group_name !== null && typeof group_name !== 'string') return res.status(400).json({ error: 'Invalid group' });
      const g = (group_name || '').trim();
      if (g.length > 100) return res.status(400).json({ error: 'Group name too long (max 100)' });
      params.push(g || null);
      sets.push(`group_name = $${params.length}`);
    }
    params.push(id);
    const result = await db.query(
      `UPDATE participants SET ${sets.join(', ')} WHERE id = $${params.length} RETURNING id`,
      params
    );
    if (result.rows.length === 0) return res.status(404).json({ error: 'Participant not found' });
    attendance.invalidate();
    console.log(`[ATTENDANCE] ${req.user.full_name || req.user.email} set participant ${id}: ${JSON.stringify({ status, group_name, checkpoint })}`);

    const row = (await attendance.loadParticipants(null)).find(r => r.id === id);
    res.json(row);
  } catch (err) {
    console.error('Attendance update error:', err);
    res.status(500).json({ error: 'Failed to update attendance' });
  }
});

// --- Tags (admin-managed labels such as "Medal received (50k)") ---
router.get('/api/tags', async (req, res) => {
  try {
    res.json((await attendance.loadMeta()).tags);
  } catch (err) {
    console.error('Tags list error:', err);
    res.status(500).json({ error: 'Failed to load tags' });
  }
});

function cleanTagName(v) {
  if (typeof v !== 'string') return null;
  const n = v.trim().replace(/\s+/g, ' ');
  return n && n.length <= 60 ? n : null;
}

router.post('/api/tags', async (req, res) => {
  try {
    const name = cleanTagName(req.body && req.body.name);
    if (!name) return res.status(400).json({ error: 'Tag name is required (max 60 characters)' });
    const r = await db.query('INSERT INTO tags (name) VALUES ($1) RETURNING id, key, name, is_system', [name]);
    attendance.invalidate();
    res.json({ ...r.rows[0], usage: 0 });
  } catch (err) {
    if (err.code === '23505') return res.status(409).json({ error: 'A tag with that name already exists' });
    console.error('Tag create error:', err);
    res.status(500).json({ error: 'Failed to create tag' });
  }
});

router.patch('/api/tags/:id', async (req, res) => {
  try {
    const id = parseId(req.params.id);
    const name = cleanTagName(req.body && req.body.name);
    if (!id || !name) return res.status(400).json({ error: 'Valid tag id and name required' });
    // Built-in tags drive the medal/completed logic by key, but their label can still be renamed
    const r = await db.query('UPDATE tags SET name = $1 WHERE id = $2 RETURNING id, key, name, is_system', [name, id]);
    if (r.rows.length === 0) return res.status(404).json({ error: 'Tag not found' });
    attendance.invalidate();
    res.json(r.rows[0]);
  } catch (err) {
    if (err.code === '23505') return res.status(409).json({ error: 'A tag with that name already exists' });
    console.error('Tag rename error:', err);
    res.status(500).json({ error: 'Failed to rename tag' });
  }
});

router.delete('/api/tags/:id', async (req, res) => {
  try {
    const id = parseId(req.params.id);
    if (!id) return res.status(404).json({ error: 'Tag not found' });
    const r = await db.query('DELETE FROM tags WHERE id = $1 AND is_system = FALSE RETURNING id', [id]);
    if (r.rows.length === 0) return res.status(400).json({ error: 'Tag not found, or it is a built-in tag that cannot be deleted' });
    attendance.invalidate();
    res.json({ success: true });
  } catch (err) {
    console.error('Tag delete error:', err);
    res.status(500).json({ error: 'Failed to delete tag' });
  }
});

// Apply / update a tag on a participant (optional date + note, e.g. the day they walked 50k)
router.put('/api/participants/:id/tags/:tagId', async (req, res) => {
  try {
    const id = parseId(req.params.id);
    const tagId = parseId(req.params.tagId);
    if (!id || !tagId) return res.status(404).json({ error: 'Not found' });
    const { note, tag_date } = req.body || {};
    if (note != null && (typeof note !== 'string' || note.length > 200)) return res.status(400).json({ error: 'Note too long (max 200)' });
    let dateVal = null;
    if (tag_date) {
      if (typeof tag_date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(tag_date) || isNaN(new Date(tag_date).getTime())) {
        return res.status(400).json({ error: 'Date must be YYYY-MM-DD' });
      }
      dateVal = tag_date;
    }
    await db.query(
      `INSERT INTO participant_tags (participant_id, tag_id, note, tag_date) VALUES ($1, $2, $3, $4)
       ON CONFLICT (participant_id, tag_id) DO UPDATE SET note = EXCLUDED.note, tag_date = EXCLUDED.tag_date`,
      [id, tagId, (note || '').trim() || null, dateVal]
    );
    attendance.invalidate();
    console.log(`[TAG] ${req.user.email} tagged participant ${id} with tag ${tagId}`);
    res.json((await attendance.loadParticipants(null)).find(r => r.id === id) || { success: true });
  } catch (err) {
    if (err.code === '23503') return res.status(404).json({ error: 'Participant or tag not found' });
    console.error('Tag apply error:', err);
    res.status(500).json({ error: 'Failed to apply tag' });
  }
});

router.delete('/api/participants/:id/tags/:tagId', async (req, res) => {
  try {
    const id = parseId(req.params.id);
    const tagId = parseId(req.params.tagId);
    if (!id || !tagId) return res.status(404).json({ error: 'Not found' });
    await db.query('DELETE FROM participant_tags WHERE participant_id = $1 AND tag_id = $2', [id, tagId]);
    attendance.invalidate();
    res.json((await attendance.loadParticipants(null)).find(r => r.id === id) || { success: true });
  } catch (err) {
    console.error('Tag remove error:', err);
    res.status(500).json({ error: 'Failed to remove tag' });
  }
});

// Bulk-assign groups from pasted lines: "email, group" (comma, semicolon or tab separated)
router.post('/api/participants/groups/import', async (req, res) => {
  try {
    const { text } = req.body || {};
    if (typeof text !== 'string' || text.length > 500000) return res.status(400).json({ error: 'Paste lines of "email, group"' });
    const lines = text.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
    if (lines.length === 0 || lines.length > 5000) return res.status(400).json({ error: 'Provide between 1 and 5000 lines' });

    const emails = [];
    const groups = [];
    const invalid = [];
    for (const line of lines) {
      const m = line.match(/^([^,;\t]+)[,;\t](.*)$/);
      const email = m && m[1].trim().toLowerCase().replace(/^"|"$/g, '');
      const group = m ? m[2].trim().replace(/^"|"$/g, '').trim() : '';
      if (!m || !email.includes('@') || group.length > 100) { invalid.push(line.slice(0, 80)); continue; }
      emails.push(email);
      groups.push(group || null);
    }
    if (emails.length === 0) return res.status(400).json({ error: 'No valid "email, group" lines found', invalid });

    const result = await db.query(
      `UPDATE participants p SET group_name = v.grp
       FROM unnest($1::text[], $2::text[]) AS v(email, grp)
       WHERE LOWER(p.email) = v.email RETURNING LOWER(p.email) AS email`,
      [emails, groups]
    );
    attendance.invalidate();
    const matched = new Set(result.rows.map(r => r.email));
    const unmatched = [...new Set(emails.filter(e => !matched.has(e)))];
    console.log(`[ATTENDANCE] Group import by ${req.user.email}: ${result.rowCount} updated, ${unmatched.length} unmatched`);
    res.json({ updated: result.rowCount, unmatched, invalid });
  } catch (err) {
    console.error('Group import error:', err);
    res.status(500).json({ error: 'Failed to import groups' });
  }
});

router.put('/api/participants/:id', async (req, res) => {
  try {
    const { full_name, phone, emergency_contact_name, emergency_contact_phone,
            walking_on_day, role, planned_distance_km, has_fundraising_page, event_role } = req.body;

    const id = parseId(req.params.id);
    if (event_role !== undefined && !VALID_EVENT_ROLES.includes(event_role)) {
      return res.status(400).json({ error: 'Invalid event role' });
    }
    if (!id) return res.status(404).json({ error: 'Participant not found' });
    if (!VALID_ROLES.includes(role)) return res.status(400).json({ error: 'Invalid role' });
    const plannedDistance = planned_distance_km === '' || planned_distance_km == null
      ? null
      : Number(planned_distance_km);
    if (plannedDistance !== null && !(Number.isFinite(plannedDistance) && plannedDistance >= 0 && plannedDistance <= 1000)) {
      return res.status(400).json({ error: 'Invalid planned distance' });
    }
    // Prevent an admin from locking themselves out by demoting their own account
    if (id === req.user.id && role !== 'admin') {
      return res.status(400).json({ error: 'You cannot remove your own admin role' });
    }

    const result = await db.query(
      `UPDATE participants SET full_name = $1, phone = $2, emergency_contact_name = $3,
       emergency_contact_phone = $4, role = $6, has_fundraising_page = $8,
       event_role = COALESCE($10::text, event_role),
       -- an assistant is never a walker, whatever else was sent
       walking_on_day = CASE WHEN COALESCE($10::text, event_role) = 'assistant' THEN FALSE ELSE $5::boolean END,
       planned_distance_km = CASE WHEN COALESCE($10::text, event_role) = 'assistant' THEN NULL ELSE $7::numeric END
       WHERE id = $9 RETURNING *`,
      [full_name, phone, emergency_contact_name, emergency_contact_phone,
       walking_on_day ?? false, role, plannedDistance, has_fundraising_page ?? false,
       id, event_role ?? null]
    );

    if (result.rows.length === 0) return res.status(404).json({ error: 'Participant not found' });
    attendance.invalidate();
    const { strava_token, strava_refresh_token, ...safe } = result.rows[0];
    safe.strava_connected = !!strava_token;
    res.json(safe);
  } catch (err) {
    console.error('Update participant error:', err);
    res.status(500).json({ error: 'Failed to update participant' });
  }
});

router.delete('/api/participants/:id', async (req, res) => {
  try {
    const id = parseId(req.params.id);
    if (!id) return res.status(404).json({ error: 'Participant not found' });
    if (id === req.user.id) return res.status(400).json({ error: 'You cannot delete your own account here' });
    const result = await db.query('DELETE FROM participants WHERE id = $1 RETURNING id', [id]);
    if (result.rows.length === 0) return res.status(404).json({ error: 'Participant not found' });
    attendance.invalidate();
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: 'Failed to delete participant' });
  }
});

// --- Admin Stats ---
router.get('/api/stats', async (req, res) => {
  try {
    const result = await db.query(`
      SELECT
        (SELECT COUNT(*) FROM walks) AS total_walks,
        (SELECT COUNT(*) FROM participants WHERE strava_token IS NOT NULL) AS strava_linked
    `);
    res.json(result.rows[0]);
  } catch (err) {
    res.status(500).json({ error: 'Failed to fetch stats' });
  }
});

// --- Push Notifications ---
router.get('/api/notifications/subscribers', async (req, res) => {
  try {
    const result = await db.query(
      `SELECT p.id, p.full_name, p.email, COUNT(ps.id) AS device_count
       FROM push_subscriptions ps
       JOIN participants p ON p.id = ps.participant_id
       GROUP BY p.id, p.full_name, p.email
       ORDER BY p.full_name`
    );
    res.json({ count: result.rows.length, subscribers: result.rows });
  } catch (err) {
    res.status(500).json({ error: 'Failed to count subscribers' });
  }
});

router.post('/api/notifications/send', async (req, res) => {
  try {
    const webpush = req.app.locals.webpush;
    if (!webpush) return res.status(500).json({ error: 'Push not configured' });

    const { title, body, url, participant_id } = req.body;
    if (!title || !body) return res.status(400).json({ error: 'Title and body required' });
    if (typeof title !== 'string' || typeof body !== 'string' || title.length > 100 || body.length > 500) {
      return res.status(400).json({ error: 'Title (max 100) and body (max 500) must be strings' });
    }
    if (url != null && (typeof url !== 'string' || !/^\/(?![\/\\])/.test(url))) {
      return res.status(400).json({ error: 'URL must be a site-relative path' });
    }

    let query = 'SELECT * FROM push_subscriptions';
    const params = [];
    if (participant_id) {
      const pid = parseId(participant_id);
      if (!pid) return res.status(400).json({ error: 'Invalid participant id' });
      query += ' WHERE participant_id = $1';
      params.push(pid);
    }

    const subs = await db.query(query, params);
    const payload = JSON.stringify({ title, body, ...(url && { url }) });

    let sent = 0;
    let failed = 0;
    for (const sub of subs.rows) {
      const pushSub = {
        endpoint: sub.endpoint,
        keys: { p256dh: sub.keys_p256dh, auth: sub.keys_auth },
      };
      try {
        await webpush.sendNotification(pushSub, payload);
        sent++;
      } catch (err) {
        failed++;
        if (err.statusCode === 410 || err.statusCode === 404) {
          await db.query('DELETE FROM push_subscriptions WHERE id = $1', [sub.id]);
        }
      }
    }

    console.log(`[PUSH] Sent ${sent}, failed ${failed} (target: ${participant_id || 'broadcast'})`);
    res.json({ sent, failed });
  } catch (err) {
    console.error('Send notification error:', err);
    res.status(500).json({ error: 'Failed to send notifications' });
  }
});

// --- Deletion Requests ---
router.get('/api/deletion-requests', async (req, res) => {
  try {
    const { status } = req.query;
    let query = 'SELECT * FROM deletion_requests';
    const params = [];
    if (status) {
      params.push(status);
      query += ' WHERE status = $1';
    }
    query += ' ORDER BY created_at DESC';
    const result = await db.query(query, params);
    res.json({ requests: result.rows });
  } catch (err) {
    console.error('Deletion requests list error:', err);
    res.status(500).json({ error: 'Failed to fetch deletion requests' });
  }
});

router.put('/api/deletion-requests/:id', async (req, res) => {
  try {
    const { status } = req.body;
    if (!['completed', 'rejected'].includes(status)) {
      return res.status(400).json({ error: 'Status must be completed or rejected' });
    }
    const result = await db.query(
      `UPDATE deletion_requests SET status = $1, resolved_at = NOW(), resolved_by = $2
       WHERE id = $3 RETURNING *`,
      [status, req.user.id, req.params.id]
    );
    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Request not found' });
    }
    console.log(`[DELETION] Request ${req.params.id} marked as ${status} by ${req.user.full_name}`);
    res.json(result.rows[0]);
  } catch (err) {
    console.error('Update deletion request error:', err);
    res.status(500).json({ error: 'Failed to update deletion request' });
  }
});

// --- Practice Walks ---
router.get('/api/practice-walks', async (req, res) => {
  try {
    const result = await db.query(`
      SELECT pw.*,
        (SELECT COUNT(*) FROM practice_walk_participants WHERE practice_walk_id = pw.id) AS participant_count
      FROM practice_walks pw
      ORDER BY pw.walk_date DESC, pw.walk_time DESC NULLS LAST
    `);
    res.json({ practice_walks: result.rows });
  } catch (err) {
    console.error('Admin practice walks list error:', err);
    res.status(500).json({ error: 'Failed to fetch practice walks' });
  }
});

router.get('/api/practice-walks/:id', async (req, res) => {
  try {
    if (!parseId(req.params.id)) return res.status(404).json({ error: 'Practice walk not found' });
    const walk = await db.query('SELECT * FROM practice_walks WHERE id = $1', [req.params.id]);
    if (walk.rows.length === 0) return res.status(404).json({ error: 'Practice walk not found' });

    const participants = await db.query(`
      SELECT p.id, p.full_name, p.email, p.avatar_url
      FROM practice_walk_participants pwp
      JOIN participants p ON p.id = pwp.participant_id
      WHERE pwp.practice_walk_id = $1
      ORDER BY p.full_name
    `, [req.params.id]);

    res.json({ ...walk.rows[0], participants: participants.rows });
  } catch (err) {
    console.error('Admin practice walk detail error:', err);
    res.status(500).json({ error: 'Failed to fetch practice walk' });
  }
});

router.post('/api/practice-walks', async (req, res) => {
  const client = await db.getClient();
  try {
    const { title, walk_date, walk_time } = req.body;
    if (typeof title !== 'string' || !title.trim() || title.length > 255 || !walk_date) {
      return res.status(400).json({ error: 'Title and date are required' });
    }
    const participant_ids = cleanIds(req.body.participant_ids);
    if (participant_ids === null) return res.status(400).json({ error: 'Invalid participant list' });

    await client.query('BEGIN');
    const result = await client.query(
      'INSERT INTO practice_walks (title, walk_date, walk_time, created_by) VALUES ($1, $2, $3, $4) RETURNING *',
      [title, walk_date, walk_time || null, req.user.id]
    );
    const pw = result.rows[0];

    if (participant_ids && participant_ids.length > 0) {
      const values = participant_ids.map((pid, i) => `($1, $${i + 2})`).join(', ');
      await client.query(
        `INSERT INTO practice_walk_participants (practice_walk_id, participant_id) VALUES ${values}`,
        [pw.id, ...participant_ids]
      );
    }

    await client.query('COMMIT');
    console.log(`[PRACTICE] Created: "${title}" on ${walk_date} by ${req.user.full_name}`);
    res.json(pw);
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('Create practice walk error:', err);
    res.status(500).json({ error: 'Failed to create practice walk' });
  } finally {
    client.release();
  }
});

router.put('/api/practice-walks/:id', async (req, res) => {
  const client = await db.getClient();
  try {
    const { title, walk_date, walk_time } = req.body;
    const walkId = parseId(req.params.id);
    if (!walkId) return res.status(404).json({ error: 'Practice walk not found' });
    if (typeof title !== 'string' || !title.trim() || title.length > 255 || !walk_date) {
      return res.status(400).json({ error: 'Title and date are required' });
    }
    const participant_ids = cleanIds(req.body.participant_ids);
    if (participant_ids === null) return res.status(400).json({ error: 'Invalid participant list' });

    await client.query('BEGIN');
    const result = await client.query(
      'UPDATE practice_walks SET title = $1, walk_date = $2, walk_time = $3 WHERE id = $4 RETURNING *',
      [title, walk_date, walk_time || null, walkId]
    );
    if (result.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Practice walk not found' });
    }

    await client.query('DELETE FROM practice_walk_participants WHERE practice_walk_id = $1', [walkId]);
    if (participant_ids && participant_ids.length > 0) {
      const values = participant_ids.map((pid, i) => `($1, $${i + 2})`).join(', ');
      await client.query(
        `INSERT INTO practice_walk_participants (practice_walk_id, participant_id) VALUES ${values}`,
        [walkId, ...participant_ids]
      );
    }

    await client.query('COMMIT');
    console.log(`[PRACTICE] Updated: "${title}" (id:${req.params.id})`);
    res.json(result.rows[0]);
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('Update practice walk error:', err);
    res.status(500).json({ error: 'Failed to update practice walk' });
  } finally {
    client.release();
  }
});

router.delete('/api/practice-walks/:id', async (req, res) => {
  try {
    const result = await db.query('DELETE FROM practice_walks WHERE id = $1 RETURNING id', [req.params.id]);
    if (result.rows.length === 0) return res.status(404).json({ error: 'Practice walk not found' });
    console.log(`[PRACTICE] Deleted: id:${req.params.id}`);
    res.json({ success: true });
  } catch (err) {
    console.error('Delete practice walk error:', err);
    res.status(500).json({ error: 'Failed to delete practice walk' });
  }
});

router.delete('/api/event-day', async (req, res) => {
  try {
    const pings = await db.query('DELETE FROM location_pings WHERE practice_walk_id IS NULL RETURNING id');
    const finishes = await db.query('DELETE FROM event_finishes RETURNING id');
    // Admin-set attendance (checked in/out, no show...) is event-day data too. Groups and tags are kept.
    const statuses = await db.query(
      `UPDATE participants SET event_status = NULL, checked_in_at = NULL, checked_out_at = NULL, checkout_checkpoint = NULL
       WHERE event_status IS NOT NULL OR checked_in_at IS NOT NULL OR checked_out_at IS NOT NULL RETURNING id`
    );
    attendance.invalidate();
    console.log(`[EVENT-DAY RESET] Deleted ${pings.rowCount} check-ins, ${finishes.rowCount} finishes, reset ${statuses.rowCount} statuses`);
    res.json({ checkins_deleted: pings.rowCount, finishes_deleted: finishes.rowCount, statuses_reset: statuses.rowCount });
  } catch (err) {
    console.error('Event day reset error:', err);
    res.status(500).json({ error: 'Failed to reset event day data' });
  }
});

// --- Backup & Restore ---
router.get('/api/backup', async (req, res) => {
  try {
    const date = new Date().toISOString().split('T')[0];
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', `attachment; filename=infusion100-backup-${date}.zip`);

    const archive = new ZipArchive({ zlib: { level: 6 } });
    archive.on('error', err => {
      console.error('Archiver error:', err);
      if (!res.headersSent) res.status(500).json({ error: 'Backup failed' });
      else res.destroy();
    });
    archive.pipe(res);

    for (const table of BACKUP_TABLES) {
      const result = await db.query(`SELECT * FROM ${table} ORDER BY 1`);
      archive.append(JSON.stringify(result.rows, null, 2), { name: `data/${table}.json` });
    }

    const uploadsDir = path.join(__dirname, '..', 'uploads');
    if (fs.existsSync(uploadsDir)) {
      archive.directory(uploadsDir, 'files/uploads');
    }

    await archive.finalize();
  } catch (err) {
    console.error('Backup error:', err);
    if (!res.headersSent) res.status(500).json({ error: 'Backup failed' });
  }
});

router.post('/api/restore', backupUpload.single('backup'), async (req, res) => {
  const zipPath = req.file?.path;
  try {
    if (!zipPath) return res.status(400).json({ error: 'No backup file provided' });

    const tableData = {};
    const fileEntries = [];

    const directory = await unzipper.Open.file(zipPath);
    for (const entry of directory.files) {
      if (entry.type === 'Directory') continue;
      if (entry.path.startsWith('data/') && entry.path.endsWith('.json')) {
        const tableName = path.basename(entry.path, '.json');
        // Only known tables: the name is later interpolated into SQL
        if (!BACKUP_TABLES.includes(tableName)) continue;
        if (entry.uncompressedSize > 200 * 1024 * 1024) throw new Error('Backup entry too large');
        const content = await entry.buffer();
        const parsed = JSON.parse(content.toString());
        if (!Array.isArray(parsed)) throw new Error(`Invalid data for table ${tableName}`);
        tableData[tableName] = parsed;
      } else if (entry.path.startsWith('files/uploads/')) {
        fileEntries.push(entry);
      }
    }

    const client = await db.getClient();
    try {
      await client.query('BEGIN');

      await client.query(`
        TRUNCATE TABLE
          walk_likes, walk_comments, participant_follows, event_finishes,
          push_subscriptions, practice_walk_participants, location_pings,
          tracking_sessions, deletion_requests, walks, practice_walks,
          participants, bridges, tags, participant_tags
        RESTART IDENTITY CASCADE
      `);

      for (const table of BACKUP_TABLES) {
        const rows = tableData[table] || [];
        const allowedCols = await getTableColumns(client, table);
        for (const row of rows) {
          if (!row || typeof row !== 'object' || Array.isArray(row)) throw new Error(`Invalid row in ${table}`);
          const keys = Object.keys(row);
          if (keys.length === 0) continue;
          // Column names are interpolated into SQL — reject anything not in the live schema
          const bad = keys.find(k => !allowedCols.has(k));
          if (bad) throw new Error(`Unknown column "${bad}" in table ${table}`);
          const placeholders = keys.map((_, i) => `$${i + 1}`).join(', ');
          await client.query(
            `INSERT INTO ${table} (${keys.join(', ')}) VALUES (${placeholders})`,
            keys.map(k => {
              const v = row[k];
              return v !== null && typeof v === 'object' ? JSON.stringify(v) : v;
            })
          );
        }
      }

      // Backups made before tags existed have no rows for them: restore the built-in tags
      await client.query(
        `INSERT INTO tags (key, name, is_system) VALUES
           ('medal_received', 'Medal received (50k)', TRUE),
           ('completed_other_day', 'Completed 50k on another day', TRUE)
         ON CONFLICT DO NOTHING`
      );

      for (const table of SEQUENCE_TABLES) {
        await client.query(`
          SELECT setval(
            pg_get_serial_sequence('${table}', 'id'),
            COALESCE((SELECT MAX(id) FROM ${table}), 0) + 1,
            false
          )
        `);
      }

      await client.query('COMMIT');
      attendance.invalidate();
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }

    const uploadsDir = path.resolve(__dirname, '..', 'uploads');
    if (fs.existsSync(uploadsDir)) fs.rmSync(uploadsDir, { recursive: true });
    fs.mkdirSync(uploadsDir, { recursive: true });

    for (const entry of fileEntries) {
      const relativePath = entry.path.replace('files/uploads/', '');
      const destPath = path.resolve(uploadsDir, relativePath);
      // Zip-slip guard: entry names like ../../server.js must not escape uploads/
      if (!destPath.startsWith(uploadsDir + path.sep)) {
        console.warn(`[RESTORE] Skipped unsafe path: ${entry.path}`);
        continue;
      }
      fs.mkdirSync(path.dirname(destPath), { recursive: true });
      const content = await entry.buffer();
      fs.writeFileSync(destPath, content);
    }

    const totalRows = Object.values(tableData).reduce((sum, rows) => sum + rows.length, 0);
    console.log(`[RESTORE] ${totalRows} rows across ${Object.keys(tableData).length} tables, ${fileEntries.length} files`);
    res.json({ success: true, tables: Object.keys(tableData).length, files: fileEntries.length });
  } catch (err) {
    console.error('Restore error:', err);
    res.status(500).json({ error: err.message || 'Restore failed' });
  } finally {
    if (zipPath) {
      try { fs.unlinkSync(zipPath); } catch {}
    }
  }
});

module.exports = router;
