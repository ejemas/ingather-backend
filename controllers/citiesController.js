// Cities (Nov 2026): an HQ account with city accounts under it. See utils/cities.js for the model.
//
// Every HQ action checks, on the server, that the city belongs to the signed-in HQ.
// A city pass (HQ managing a city) can never reach these routes: the sign-in check refuses it.
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const pool = require('../config/database');
const { notePasswordChanged } = require('../utils/sessionGuard');
const { getPasswordProblem } = require('../utils/passwordPolicy');
const { sendCityLeadInviteEmail, sendCityJoinInviteEmail } = require('../utils/emailService');
const {
  MAX_CITIES,
  httpError,
  validateCityName,
  cityPublicName,
  normalizeEmail,
  isValidEmail,
  noLeadEmail,
  isNoLeadEmail,
  newInviteToken,
  hashInviteToken,
  inviteExpiry,
  unusablePassword,
  todayInLagos,
  isMissingSchema,
  logCityActivity
} = require('../utils/cities');

const LOGIN_TOKEN_DAYS = 7;
const CITY_PASS_FALLBACK_SECONDS = 12 * 60 * 60;

const frontendBaseUrl = () => (process.env.FRONTEND_URL || 'https://ingather.app').replace(/\/+$/, '');

const sendError = (res, error, fallback) => {
  if (isMissingSchema(error)) {
    return res.status(503).json({ error: 'Cities is not switched on yet. Please try again later.', code: 'CITIES_NOT_READY' });
  }
  if (error && error.statusCode) {
    return res.status(error.statusCode).json({ error: error.message, ...(error.code && typeof error.code === 'string' && /^[A-Z_]+$/.test(error.code) ? { code: error.code } : {}) });
  }
  if (error && error.code === '23505') {
    return res.status(409).json({ error: 'That email already has an Ingather account.' });
  }
  console.error(`${fallback}:`, error);
  return res.status(500).json({ error: `${fallback}. Please try again.` });
};

const withTransaction = async (work) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
};

const hashPassword = async (password) => bcrypt.hash(password, await bcrypt.genSalt(10));

const parseId = (value) => {
  const id = Number(value);
  return Number.isInteger(id) && id > 0 ? id : null;
};

const mapProfile = (church) => ({
  id: church.id,
  churchName: church.church_name,
  branchName: church.branch_name,
  email: church.email,
  location: church.location,
  logoUrl: church.logo_url,
  organizationType: church.organization_type || null
});

// The signed-in account as an HQ. A city can't have cities of its own.
const loadHq = async (db, hqId, { lock = false } = {}) => {
  const result = await db.query(
    `SELECT id, church_name, location, logo_url, organization_type, parent_church_id
       FROM churches WHERE id = $1${lock ? ' FOR UPDATE' : ''}`,
    [hqId]
  );
  const hq = result.rows[0];
  if (!hq) throw httpError(404, 'Your account could not be found.');
  if (hq.parent_church_id) throw httpError(403, "This account is a city of another HQ, so it can't add cities of its own.");
  return hq;
};

// One of this HQ's cities, or a 404.
const loadCity = async (db, hqId, cityId, { lock = false } = {}) => {
  const result = await db.query(
    `SELECT * FROM churches WHERE id = $1 AND parent_church_id = $2${lock ? ' FOR UPDATE' : ''}`,
    [cityId, hqId]
  );
  if (!result.rows[0]) throw httpError(404, 'That city is not part of your HQ.');
  return result.rows[0];
};

const assertCityNameFree = async (db, hqId, cityName, ignoreCityId = null) => {
  const result = await db.query(
    `SELECT 1 FROM churches WHERE parent_church_id = $1 AND LOWER(city_name) = LOWER($2) AND id <> COALESCE($3::int, -1)
     UNION ALL
     SELECT 1 FROM city_invites WHERE hq_church_id = $1 AND kind = 'join' AND status = 'pending'
       AND expires_at > NOW() AND LOWER(city_name) = LOWER($2)
     LIMIT 1`,
    [hqId, cityName, ignoreCityId]
  );
  if (result.rows.length > 0) throw httpError(409, `You already have a city called ${cityName}.`);
};

const assertRoomForCity = async (db, hqId) => {
  const result = await db.query(
    `SELECT (SELECT COUNT(*) FROM churches WHERE parent_church_id = $1)
          + (SELECT COUNT(*) FROM city_invites WHERE hq_church_id = $1 AND kind = 'join' AND status = 'pending' AND expires_at > NOW()) AS n`,
    [hqId]
  );
  if (Number(result.rows[0].n) >= MAX_CITIES) throw httpError(400, `An HQ can have up to ${MAX_CITIES} cities.`);
};

const assertEmailFree = async (db, email, ignoreChurchId = null) => {
  const result = await db.query('SELECT id FROM churches WHERE email = $1 AND id <> COALESCE($2::int, -1)', [email, ignoreChurchId]);
  if (result.rows.length > 0) {
    throw httpError(409, "This email already has an Ingather account. Choose 'Invite an existing account' to invite it, or use another email for the lead.", { code: 'EMAIL_HAS_ACCOUNT' });
  }
};

// keepEarlier: a resend adds a fresh link but leaves the earlier one working until either is used,
// so a failed email never leaves the lead with no working link.
const createLeadInvite = async (db, { hqId, cityId, email, cityName, keepEarlier = false }) => {
  if (!keepEarlier) {
    await db.query(
      `UPDATE city_invites SET status = 'cancelled', responded_at = NOW()
        WHERE city_church_id = $1 AND kind = 'lead' AND status = 'pending'`,
      [cityId]
    );
  }
  const token = newInviteToken();
  await db.query(
    `INSERT INTO city_invites (hq_church_id, city_church_id, kind, email, city_name, token_hash, expires_at)
     VALUES ($1, $2, 'lead', $3, $4, $5, $6)`,
    [hqId, cityId, email, cityName, hashInviteToken(token), inviteExpiry()]
  );
  return token;
};

const leadInviteLink = (token) => `${frontendBaseUrl()}/city-invite/${encodeURIComponent(token)}`;

const notify = async (db, churchId, title, message) => {
  await db.query('INSERT INTO notifications (title, message, church_id) VALUES ($1, $2, $3)', [String(title).slice(0, 255), message, churchId]);
};

// Puts a joined account back to its own names and takes it out of the HQ.
const detachJoinedCity = async (db, cityId) => {
  await db.query(
    `UPDATE churches
        SET church_name = COALESCE(original_church_name, church_name),
            branch_name = COALESCE(original_branch_name, branch_name),
            parent_church_id = NULL, city_name = NULL, city_origin = NULL, city_joined_at = NULL,
            original_church_name = NULL, original_branch_name = NULL,
            updated_at = CURRENT_TIMESTAMP
      WHERE id = $1`,
    [cityId]
  );
  await db.query(
    `UPDATE city_invites SET status = 'cancelled', responded_at = NOW()
      WHERE city_church_id = $1 AND status = 'pending'`,
    [cityId]
  );
};

/* ---------------- Status (every account) ---------------- */

// GET /api/cities/status — is this account an HQ, a city or neither, and any invites to join an HQ.
exports.getStatus = async (req, res) => {
  try {
    const me = await pool.query(
      `SELECT c.id, c.parent_church_id, c.city_name, c.city_origin, h.church_name AS hq_name,
              (SELECT COUNT(*)::int FROM churches k WHERE k.parent_church_id = c.id) AS city_count
         FROM churches c
         LEFT JOIN churches h ON h.id = c.parent_church_id
        WHERE c.id = $1`,
      [req.churchId]
    );
    const row = me.rows[0];
    if (!row) return res.status(404).json({ error: 'Your account could not be found.' });

    const invites = row.parent_church_id || row.city_count > 0
      ? { rows: [] }
      : await pool.query(
        `SELECT i.id, i.city_name, i.expires_at, h.church_name AS hq_name
           FROM city_invites i
           JOIN churches h ON h.id = i.hq_church_id
          WHERE i.kind = 'join' AND i.status = 'pending' AND i.city_church_id = $1 AND i.expires_at > NOW()
          ORDER BY i.created_at DESC`,
        [req.churchId]
      );

    return res.json({
      available: true,
      role: row.parent_church_id ? 'city' : row.city_count > 0 ? 'hq' : 'none',
      hqName: row.parent_church_id ? row.hq_name : null,
      cityName: row.parent_church_id ? row.city_name : null,
      cityOrigin: row.parent_church_id ? row.city_origin : null,
      cityCount: row.city_count,
      invites: invites.rows.map((invite) => ({
        id: invite.id,
        hqName: invite.hq_name,
        cityName: invite.city_name,
        expiresAt: invite.expires_at
      }))
    });
  } catch (error) {
    // Before the database update is run, every account is simply not part of Cities.
    if (isMissingSchema(error)) return res.json({ available: false, role: 'none', invites: [] });
    return sendError(res, error, 'Could not load your Cities status');
  }
};

/* ---------------- HQ overview ---------------- */

// GET /api/cities — HQ's cities with their numbers, plus totals.
exports.getOverview = async (req, res) => {
  try {
    const hq = await loadHq(pool, req.churchId);
    const today = todayInLagos();
    const citiesResult = await pool.query(
      `SELECT id, church_name, city_name, email, city_origin, city_joined_at, logo_url
         FROM churches WHERE parent_church_id = $1
        ORDER BY LOWER(city_name), id`,
      [hq.id]
    );
    const cityRows = citiesResult.rows;
    const ids = cityRows.map((city) => city.id);

    const [rsvpResult, pagesResult, programResult, liveResult, leadInvites, joinInvites] = await Promise.all([
      ids.length ? pool.query(
        `SELECT pe.church_id,
                COUNT(per.id)::int AS total,
                COUNT(per.id) FILTER (
                  WHERE ((per.created_at AT TIME ZONE current_setting('TimeZone')) AT TIME ZONE 'Africa/Lagos')::date = $2::date
                )::int AS today,
                COUNT(per.id) FILTER (WHERE per.status = 'checked_in')::int AS checked_in
           FROM pre_events pe
           JOIN pre_event_rsvps per ON per.pre_event_id = pe.id
          WHERE pe.church_id = ANY($1::int[])
          GROUP BY pe.church_id`,
        [ids, today]
      ) : { rows: [] },
      ids.length ? pool.query(
        `SELECT church_id, COUNT(*)::int AS pages,
                COUNT(*) FILTER (WHERE is_rsvp_active = true AND event_date >= NOW() - INTERVAL '12 hours')::int AS open_pages
           FROM pre_events WHERE church_id = ANY($1::int[]) GROUP BY church_id`,
        [ids]
      ) : { rows: [] },
      ids.length ? pool.query(
        `SELECT church_id,
                COUNT(*) FILTER (WHERE is_active = true AND date > $2::date)::int AS upcoming,
                COALESCE(SUM(total_scans) FILTER (WHERE date = $2::date), 0)::int AS checked_in_today
           FROM programs WHERE church_id = ANY($1::int[]) GROUP BY church_id`,
        [ids, today]
      ) : { rows: [] },
      ids.length ? pool.query(
        `SELECT church_id, id, title, COALESCE(total_scans, 0)::int AS checked_in, start_time
           FROM programs
          WHERE church_id = ANY($1::int[]) AND is_active = true AND date = $2::date
          ORDER BY start_time ASC`,
        [ids, today]
      ) : { rows: [] },
      pool.query(
        `SELECT city_church_id, email, expires_at FROM city_invites
          WHERE hq_church_id = $1 AND kind = 'lead' AND status = 'pending'
          ORDER BY expires_at ASC`,
        [hq.id]
      ),
      pool.query(
        `SELECT id, email, city_name, created_at, expires_at FROM city_invites
          WHERE hq_church_id = $1 AND kind = 'join' AND status = 'pending' AND expires_at > NOW()
          ORDER BY created_at DESC`,
        [hq.id]
      )
    ]);

    const byCity = (rows) => new Map(rows.map((row) => [row.church_id, row]));
    const rsvps = byCity(rsvpResult.rows);
    const pages = byCity(pagesResult.rows);
    const programs = byCity(programResult.rows);
    const pendingLead = new Map(leadInvites.rows.map((row) => [row.city_church_id, row]));
    const liveByCity = new Map();
    liveResult.rows.forEach((row) => {
      if (!liveByCity.has(row.church_id)) liveByCity.set(row.church_id, []);
      liveByCity.get(row.church_id).push({ id: row.id, title: row.title, checkedIn: row.checked_in });
    });

    const cities = cityRows.map((city) => {
      const invite = pendingLead.get(city.id);
      const noLead = isNoLeadEmail(city.email);
      const live = liveByCity.get(city.id) || [];
      return {
        id: city.id,
        name: city.church_name,
        cityName: city.city_name,
        origin: city.city_origin,
        joinedAt: city.city_joined_at,
        logoUrl: city.logo_url,
        lead: {
          email: noLead ? '' : city.email,
          status: noLead ? 'none' : invite ? (new Date(invite.expires_at) < new Date() ? 'expired' : 'invited') : 'active'
        },
        rsvps: rsvps.get(city.id)?.total || 0,
        rsvpsToday: rsvps.get(city.id)?.today || 0,
        rsvpCheckedIn: rsvps.get(city.id)?.checked_in || 0,
        rsvpPages: pages.get(city.id)?.pages || 0,
        openRsvpPages: pages.get(city.id)?.open_pages || 0,
        upcomingEvents: programs.get(city.id)?.upcoming || 0,
        checkedInToday: programs.get(city.id)?.checked_in_today || 0,
        live
      };
    });

    const sum = (key) => cities.reduce((total, city) => total + (Number(city[key]) || 0), 0);
    return res.json({
      hq: { id: hq.id, name: hq.church_name },
      today,
      totals: {
        cities: cities.length,
        rsvps: sum('rsvps'),
        rsvpsToday: sum('rsvpsToday'),
        checkedInToday: sum('checkedInToday'),
        liveEvents: cities.reduce((total, city) => total + city.live.length, 0),
        upcomingEvents: sum('upcomingEvents')
      },
      cities,
      pendingJoins: joinInvites.rows.map((invite) => ({
        id: invite.id,
        email: invite.email,
        cityName: invite.city_name,
        createdAt: invite.created_at,
        expiresAt: invite.expires_at
      }))
    });
  } catch (error) {
    return sendError(res, error, 'Could not load your cities');
  }
};

/* ---------------- Add a city ---------------- */

// POST /api/cities { cityName, email, mode: 'new' | 'existing', skipLead }
// skipLead (new city accounts only): add the city now without a lead; HQ adds the lead later
// with "Add a lead". Until then the account has a placeholder email that can't sign in or get mail.
exports.addCity = async (req, res) => {
  try {
    const cityName = validateCityName(req.body?.cityName);
    const email = normalizeEmail(req.body?.email);
    const mode = req.body?.mode === 'existing' ? 'existing' : 'new';
    const skipLead = mode === 'new' && req.body?.skipLead === true;

    if (skipLead) {
      const outcome = await withTransaction(async (client) => {
        const hq = await loadHq(client, req.churchId, { lock: true });
        await assertRoomForCity(client, hq.id);
        await assertCityNameFree(client, hq.id, cityName);
        const passwordHash = await hashPassword(unusablePassword());
        // The no-lead email needs the new id, so insert with a unique temporary one, then set it.
        const inserted = await client.query(
          `INSERT INTO churches (church_name, branch_name, email, password, location, logo_url, organization_type,
                                 is_verified, parent_church_id, city_name, city_origin, city_joined_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, true, $8, $9, 'created', NOW())
           RETURNING id`,
          [cityPublicName(hq.church_name, cityName), cityName, noLeadEmail(`new-${hq.id}`), passwordHash, cityName,
            hq.logo_url || null, hq.organization_type || null, hq.id, cityName]
        );
        const cityId = inserted.rows[0].id;
        await client.query('UPDATE churches SET email = $1 WHERE id = $2', [noLeadEmail(cityId), cityId]);
        await logCityActivity({ hqId: hq.id, cityId, action: `Added ${cityName} without a lead`, db: client });
        return { cityId };
      });
      return res.status(201).json({
        message: `${cityName} added. Add its lead any time from the city's menu.`,
        cityId: outcome.cityId
      });
    }

    if (!isValidEmail(email)) throw httpError(400, "Enter the lead's email address.");

    if (mode === 'new') {
      const outcome = await withTransaction(async (client) => {
        const hq = await loadHq(client, req.churchId, { lock: true });
        await assertRoomForCity(client, hq.id);
        await assertCityNameFree(client, hq.id, cityName);
        await assertEmailFree(client, email);
        const passwordHash = await hashPassword(unusablePassword());
        const inserted = await client.query(
          `INSERT INTO churches (church_name, branch_name, email, password, location, logo_url, organization_type,
                                 is_verified, parent_church_id, city_name, city_origin, city_joined_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, true, $8, $9, 'created', NOW())
           RETURNING id`,
          [cityPublicName(hq.church_name, cityName), cityName, email, passwordHash, cityName, hq.logo_url || null,
            hq.organization_type || null, hq.id, cityName]
        );
        const cityId = inserted.rows[0].id;
        const token = await createLeadInvite(client, { hqId: hq.id, cityId, email, cityName });
        await logCityActivity({ hqId: hq.id, cityId, action: `Added ${cityName} with ${email} as lead`, db: client });
        return { hq, cityId, token };
      });
      const sent = await sendCityLeadInviteEmail({ email, hqName: outcome.hq.church_name, cityName, inviteLink: leadInviteLink(outcome.token) });
      return res.status(201).json({
        message: sent.sent ? `${cityName} added. We emailed ${email} to set their password.` : `${cityName} added, but the invite email could not be sent. Use Resend invite.`,
        cityId: outcome.cityId,
        emailSent: Boolean(sent.sent)
      });
    }

    // An existing Ingather account: it must accept before anything changes.
    const outcome = await withTransaction(async (client) => {
      const hq = await loadHq(client, req.churchId, { lock: true });
      await assertRoomForCity(client, hq.id);
      await assertCityNameFree(client, hq.id, cityName);
      const targetResult = await client.query(
        `SELECT id, church_name, email, is_verified, parent_church_id,
                (SELECT COUNT(*)::int FROM churches k WHERE k.parent_church_id = c.id) AS city_count
           FROM churches c WHERE email = $1 FOR UPDATE`,
        [email]
      );
      const target = targetResult.rows[0];
      if (!target) throw httpError(404, "No Ingather account uses this email. Choose 'New city account' to create one.");
      if (target.id === hq.id) throw httpError(400, "That's your own account. Invite a different account.");
      if (target.parent_church_id) throw httpError(409, 'That account is already part of an HQ.');
      if (target.city_count > 0) throw httpError(409, "That account is an HQ with its own cities, so it can't join another HQ.");
      if (!target.is_verified) throw httpError(409, "That account hasn't verified its email yet.");
      const already = await client.query(
        `SELECT 1 FROM city_invites WHERE hq_church_id = $1 AND city_church_id = $2 AND kind = 'join'
            AND status = 'pending' AND expires_at > NOW()`,
        [hq.id, target.id]
      );
      if (already.rows.length > 0) throw httpError(409, 'You already invited that account. It needs to accept or decline.');
      const invite = await client.query(
        `INSERT INTO city_invites (hq_church_id, city_church_id, kind, email, city_name, expires_at)
         VALUES ($1, $2, 'join', $3, $4, $5) RETURNING id`,
        [hq.id, target.id, email, cityName, inviteExpiry()]
      );
      await notify(
        client,
        target.id,
        `${hq.church_name} invited you to join as ${cityName}`,
        `${hq.church_name} wants your account to become its ${cityName} city. Open Cities in your dashboard to accept or decline. Nothing changes until you accept.`
      );
      return { hq, target, inviteId: invite.rows[0].id };
    });
    const sent = await sendCityJoinInviteEmail({
      email,
      hqName: outcome.hq.church_name,
      cityName,
      workspaceName: outcome.target.church_name,
      reviewLink: `${frontendBaseUrl()}/cities`
    });
    return res.status(201).json({
      message: `Invite sent to ${email}. ${cityName} appears here once they accept.`,
      inviteId: outcome.inviteId,
      emailSent: Boolean(sent.sent)
    });
  } catch (error) {
    return sendError(res, error, 'Could not add the city');
  }
};

/* ---------------- Manage one city ---------------- */

// PUT /api/cities/:id { cityName }
exports.renameCity = async (req, res) => {
  try {
    const cityId = parseId(req.params.id);
    if (!cityId) throw httpError(404, 'That city is not part of your HQ.');
    const cityName = validateCityName(req.body?.cityName);
    await withTransaction(async (client) => {
      const hq = await loadHq(client, req.churchId, { lock: true });
      const city = await loadCity(client, hq.id, cityId, { lock: true });
      await assertCityNameFree(client, hq.id, cityName, city.id);
      await client.query(
        `UPDATE churches SET city_name = $1, church_name = $2, branch_name = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $3`,
        [cityName, cityPublicName(hq.church_name, cityName), city.id]
      );
      await client.query(`UPDATE city_invites SET city_name = $1 WHERE city_church_id = $2 AND status = 'pending'`, [cityName, city.id]);
      if (city.city_name !== cityName) {
        await logCityActivity({ hqId: hq.id, cityId: city.id, action: `Renamed the city from ${city.city_name} to ${cityName}`, db: client });
      }
    });
    return res.json({ message: `Renamed to ${cityName}.` });
  } catch (error) {
    return sendError(res, error, 'Could not rename the city');
  }
};

// PUT /api/cities/:id/lead { email } — a new lead for a city HQ created. The old lead is signed out.
exports.replaceLead = async (req, res) => {
  try {
    const cityId = parseId(req.params.id);
    if (!cityId) throw httpError(404, 'That city is not part of your HQ.');
    const email = normalizeEmail(req.body?.email);
    if (!isValidEmail(email)) throw httpError(400, "Enter the new lead's email address.");
    const outcome = await withTransaction(async (client) => {
      const hq = await loadHq(client, req.churchId, { lock: true });
      const city = await loadCity(client, hq.id, cityId, { lock: true });
      if (city.city_origin !== 'created') {
        throw httpError(400, "This city joined with its own account, so its lead is that account's owner. You can remove the city instead.");
      }
      if (normalizeEmail(city.email) === email) throw httpError(400, 'That person is already the lead. Use Resend invite if they need a new link.');
      await assertEmailFree(client, email, city.id);
      const passwordHash = await hashPassword(unusablePassword());
      const updated = await client.query(
        `UPDATE churches SET email = $1, password = $2, password_changed_at = NOW(), updated_at = CURRENT_TIMESTAMP
          WHERE id = $3 RETURNING password_changed_at`,
        [email, passwordHash, city.id]
      );
      const token = await createLeadInvite(client, { hqId: hq.id, cityId: city.id, email, cityName: city.city_name });
      await logCityActivity({ hqId: hq.id, cityId: city.id, action: `Made ${email} the lead`, db: client });
      return { hq, city, token, changedAt: updated.rows[0].password_changed_at };
    });
    // Signs the old lead out everywhere at once.
    notePasswordChanged(outcome.city.id, outcome.changedAt);
    const sent = await sendCityLeadInviteEmail({ email, hqName: outcome.hq.church_name, cityName: outcome.city.city_name, inviteLink: leadInviteLink(outcome.token) });
    return res.json({
      message: sent.sent ? `${email} is now the lead. We emailed them to set their password.` : `${email} is now the lead, but the invite email could not be sent. Use Resend invite.`,
      emailSent: Boolean(sent.sent)
    });
  } catch (error) {
    return sendError(res, error, 'Could not change the lead');
  }
};

// DELETE /api/cities/:id/lead — no lead for now. The old lead is signed out; HQ keeps the city.
exports.removeLead = async (req, res) => {
  try {
    const cityId = parseId(req.params.id);
    if (!cityId) throw httpError(404, 'That city is not part of your HQ.');
    const outcome = await withTransaction(async (client) => {
      const hq = await loadHq(client, req.churchId, { lock: true });
      const city = await loadCity(client, hq.id, cityId, { lock: true });
      if (city.city_origin !== 'created') {
        throw httpError(400, "This city joined with its own account, so its lead is that account's owner. You can remove the city instead.");
      }
      if (isNoLeadEmail(city.email)) throw httpError(400, 'This city has no lead.');
      const passwordHash = await hashPassword(unusablePassword());
      const updated = await client.query(
        `UPDATE churches SET email = $1, password = $2, password_changed_at = NOW(), updated_at = CURRENT_TIMESTAMP
          WHERE id = $3 RETURNING password_changed_at`,
        [noLeadEmail(city.id), passwordHash, city.id]
      );
      await client.query(
        `UPDATE city_invites SET status = 'cancelled', responded_at = NOW() WHERE city_church_id = $1 AND kind = 'lead' AND status = 'pending'`,
        [city.id]
      );
      await logCityActivity({ hqId: hq.id, cityId: city.id, action: `Removed ${city.email} as lead`, db: client });
      return { city, changedAt: updated.rows[0].password_changed_at };
    });
    notePasswordChanged(outcome.city.id, outcome.changedAt);
    return res.json({ message: `${outcome.city.city_name} has no lead now. Its events and guests stay with you.` });
  } catch (error) {
    return sendError(res, error, 'Could not remove the lead');
  }
};

// POST /api/cities/:id/resend-invite — a fresh link for a lead who hasn't set their password yet.
exports.resendLeadInvite = async (req, res) => {
  try {
    const cityId = parseId(req.params.id);
    if (!cityId) throw httpError(404, 'That city is not part of your HQ.');
    const outcome = await withTransaction(async (client) => {
      const hq = await loadHq(client, req.churchId, { lock: true });
      const city = await loadCity(client, hq.id, cityId, { lock: true });
      const pending = await client.query(
        `SELECT id FROM city_invites WHERE city_church_id = $1 AND kind = 'lead' AND status = 'pending' AND LOWER(email) = LOWER($2)`,
        [city.id, city.email]
      );
      if (pending.rows.length === 0 || isNoLeadEmail(city.email)) throw httpError(400, 'There is no invite waiting for this city.');
      const token = await createLeadInvite(client, { hqId: hq.id, cityId: city.id, email: city.email, cityName: city.city_name, keepEarlier: true });
      return { hq, city, token };
    });
    const sent = await sendCityLeadInviteEmail({ email: outcome.city.email, hqName: outcome.hq.church_name, cityName: outcome.city.city_name, inviteLink: leadInviteLink(outcome.token) });
    if (!sent.sent) return res.status(502).json({ error: 'The invite email could not be sent. Please try again.' });
    return res.json({ message: `We sent a new link to ${outcome.city.email}.` });
  } catch (error) {
    return sendError(res, error, 'Could not resend the invite');
  }
};

// DELETE /api/cities/:id — a city that joined with its own account leaves HQ and keeps its data.
exports.removeCity = async (req, res) => {
  try {
    const cityId = parseId(req.params.id);
    if (!cityId) throw httpError(404, 'That city is not part of your HQ.');
    const city = await withTransaction(async (client) => {
      const hq = await loadHq(client, req.churchId, { lock: true });
      const found = await loadCity(client, hq.id, cityId, { lock: true });
      if (found.city_origin !== 'joined') {
        throw httpError(400, 'Cities you created stay with your HQ, with all their events and guests. You can change or remove the lead instead.');
      }
      await detachJoinedCity(client, found.id);
      await notify(client, found.id, `You are no longer part of ${hq.church_name}`,
        `${hq.church_name} removed your account from its cities. Your events, RSVPs and guests are all still here, and your account uses its own name again.`);
      return found;
    });
    return res.json({ message: `${city.city_name} is no longer part of your HQ. It keeps its own events and guests.` });
  } catch (error) {
    return sendError(res, error, 'Could not remove the city');
  }
};

// POST /api/cities/:id/manage — a city pass, so HQ can open this city's dashboard.
exports.manageCity = async (req, res) => {
  try {
    const cityId = parseId(req.params.id);
    if (!cityId) throw httpError(404, 'That city is not part of your HQ.');
    const hq = await loadHq(pool, req.churchId);
    const city = await loadCity(pool, hq.id, cityId);
    const nowSeconds = Math.floor(Date.now() / 1000);
    // The pass never outlives HQ's own sign-in.
    const exp = Number.isInteger(req.tokenExp) && req.tokenExp > nowSeconds ? req.tokenExp : nowSeconds + CITY_PASS_FALLBACK_SECONDS;
    const token = jwt.sign({ churchId: city.id, email: city.email, hqChurchId: hq.id, exp }, process.env.JWT_SECRET);
    return res.json({
      token,
      city: { id: city.id, name: city.church_name, cityName: city.city_name, hqName: hq.church_name }
    });
  } catch (error) {
    return sendError(res, error, 'Could not open the city');
  }
};

// GET /api/cities/:id/activity — what HQ changed in this city.
exports.getActivity = async (req, res) => {
  try {
    const cityId = parseId(req.params.id);
    if (!cityId) throw httpError(404, 'That city is not part of your HQ.');
    const hq = await loadHq(pool, req.churchId);
    await loadCity(pool, hq.id, cityId);
    const result = await pool.query(
      `SELECT id, action, created_at FROM city_activity
        WHERE city_church_id = $1 AND hq_church_id = $2
        ORDER BY created_at DESC, id DESC LIMIT 50`,
      [cityId, hq.id]
    );
    return res.json({ activity: result.rows.map((row) => ({ id: row.id, action: row.action, at: row.created_at })) });
  } catch (error) {
    return sendError(res, error, 'Could not load the activity');
  }
};

// DELETE /api/cities/invites/:inviteId — HQ withdraws an invite to an existing account.
exports.cancelJoinInvite = async (req, res) => {
  try {
    const inviteId = parseId(req.params.inviteId);
    if (!inviteId) throw httpError(404, 'That invite could not be found.');
    const result = await pool.query(
      `UPDATE city_invites SET status = 'cancelled', responded_at = NOW()
        WHERE id = $1 AND hq_church_id = $2 AND kind = 'join' AND status = 'pending' RETURNING city_name`,
      [inviteId, req.churchId]
    );
    if (!result.rows[0]) throw httpError(404, 'That invite could not be found.');
    return res.json({ message: `Invite for ${result.rows[0].city_name} withdrawn.` });
  } catch (error) {
    return sendError(res, error, 'Could not withdraw the invite');
  }
};

/* ---------------- The invited or joined account ---------------- */

// POST /api/cities/join-invites/:inviteId/accept — an existing account joins the HQ.
exports.acceptJoinInvite = async (req, res) => {
  try {
    const inviteId = parseId(req.params.inviteId);
    if (!inviteId) throw httpError(404, 'That invite could not be found.');
    const outcome = await withTransaction(async (client) => {
      const inviteResult = await client.query(
        `SELECT * FROM city_invites WHERE id = $1 AND kind = 'join' AND city_church_id = $2 FOR UPDATE`,
        [inviteId, req.churchId]
      );
      const invite = inviteResult.rows[0];
      if (!invite || invite.status !== 'pending') throw httpError(404, 'This invite is no longer available.');
      if (new Date(invite.expires_at) <= new Date()) throw httpError(410, 'This invite has expired. Ask HQ to send a new one.');
      const hq = await loadHq(client, invite.hq_church_id, { lock: true }).catch(() => {
        throw httpError(409, "The HQ that invited you can't add cities right now.");
      });
      const meResult = await client.query(
        `SELECT id, church_name, branch_name, parent_church_id,
                (SELECT COUNT(*)::int FROM churches k WHERE k.parent_church_id = c.id) AS city_count
           FROM churches c WHERE id = $1 FOR UPDATE`,
        [req.churchId]
      );
      const me = meResult.rows[0];
      if (!me) throw httpError(404, 'Your account could not be found.');
      if (me.parent_church_id) throw httpError(409, 'Your account is already part of an HQ.');
      if (me.city_count > 0) throw httpError(409, "Your account is an HQ with its own cities, so it can't join another HQ.");
      const room = await client.query('SELECT COUNT(*)::int AS n FROM churches WHERE parent_church_id = $1', [hq.id]);
      if (room.rows[0].n >= MAX_CITIES) throw httpError(409, "The HQ that invited you can't add more cities.");
      const clash = await client.query(
        'SELECT 1 FROM churches WHERE parent_church_id = $1 AND LOWER(city_name) = LOWER($2)',
        [hq.id, invite.city_name]
      );
      if (clash.rows.length > 0) throw httpError(409, `${hq.church_name} already has a city called ${invite.city_name}. Ask them to send a new invite.`);

      await client.query(
        `UPDATE churches
            SET original_church_name = church_name, original_branch_name = branch_name,
                church_name = $1, branch_name = $2, parent_church_id = $3, city_name = $2,
                city_origin = 'joined', city_joined_at = NOW(), updated_at = CURRENT_TIMESTAMP
          WHERE id = $4`,
        [cityPublicName(hq.church_name, invite.city_name), invite.city_name, hq.id, me.id]
      );
      await client.query(`UPDATE city_invites SET status = 'accepted', responded_at = NOW() WHERE id = $1`, [invite.id]);
      await client.query(
        `UPDATE city_invites SET status = 'cancelled', responded_at = NOW()
          WHERE city_church_id = $1 AND kind = 'join' AND status = 'pending' AND id <> $2`,
        [me.id, invite.id]
      );
      await notify(client, hq.id, `${invite.city_name} joined your HQ`, `${me.church_name} accepted your invite and is now your ${invite.city_name} city.`);
      await logCityActivity({ hqId: hq.id, cityId: me.id, action: `Joined as ${invite.city_name}`, db: client });
      return { hq, invite };
    });
    return res.json({ message: `You're now ${cityPublicName(outcome.hq.church_name, outcome.invite.city_name)}.` });
  } catch (error) {
    return sendError(res, error, 'Could not accept the invite');
  }
};

// POST /api/cities/join-invites/:inviteId/decline
exports.declineJoinInvite = async (req, res) => {
  try {
    const inviteId = parseId(req.params.inviteId);
    if (!inviteId) throw httpError(404, 'That invite could not be found.');
    const result = await withTransaction(async (client) => {
      const updated = await client.query(
        `UPDATE city_invites SET status = 'declined', responded_at = NOW()
          WHERE id = $1 AND kind = 'join' AND city_church_id = $2 AND status = 'pending'
          RETURNING hq_church_id, city_name`,
        [inviteId, req.churchId]
      );
      if (!updated.rows[0]) throw httpError(404, 'This invite is no longer available.');
      const me = await client.query('SELECT church_name FROM churches WHERE id = $1', [req.churchId]);
      await notify(client, updated.rows[0].hq_church_id, `Invite for ${updated.rows[0].city_name} declined`,
        `${me.rows[0]?.church_name || 'The account you invited'} declined your invite to join as ${updated.rows[0].city_name}.`);
      return updated.rows[0];
    });
    return res.json({ message: `Invite for ${result.city_name} declined.` });
  } catch (error) {
    return sendError(res, error, 'Could not decline the invite');
  }
};

// POST /api/cities/leave — an account that joined leaves its HQ and keeps all its data.
exports.leaveHq = async (req, res) => {
  try {
    const outcome = await withTransaction(async (client) => {
      const meResult = await client.query(
        `SELECT c.id, c.city_name, c.city_origin, c.parent_church_id, h.church_name AS hq_name
           FROM churches c LEFT JOIN churches h ON h.id = c.parent_church_id
          WHERE c.id = $1 FOR UPDATE OF c`,
        [req.churchId]
      );
      const me = meResult.rows[0];
      if (!me || !me.parent_church_id) throw httpError(400, 'Your account is not part of an HQ.');
      if (me.city_origin !== 'joined') {
        throw httpError(400, `This city was created by ${me.hq_name}, so it stays with them. Ask them if you no longer want to lead it.`);
      }
      await detachJoinedCity(client, me.id);
      await notify(client, me.parent_church_id, `${me.city_name} left your HQ`, `Your ${me.city_name} city left your HQ. It keeps its own events and guests.`);
      return me;
    });
    return res.json({ message: `You've left ${outcome.hq_name}. Your account uses its own name again.` });
  } catch (error) {
    return sendError(res, error, 'Could not leave the HQ');
  }
};

/* ---------------- A new city lead sets their password (public link) ---------------- */

const findLeadInvite = async (db, token, { lock = false } = {}) => {
  const raw = String(token || '');
  if (raw.length < 20 || raw.length > 200) return null;
  const result = await db.query(
    `SELECT i.*, h.church_name AS hq_name
       FROM city_invites i JOIN churches h ON h.id = i.hq_church_id
      WHERE i.token_hash = $1 AND i.kind = 'lead'${lock ? ' FOR UPDATE OF i' : ''}`,
    [hashInviteToken(raw)]
  );
  return result.rows[0] || null;
};

// GET /api/cities/lead-invite/:token
exports.getLeadInvite = async (req, res) => {
  try {
    const invite = await findLeadInvite(pool, req.params.token);
    if (!invite) return res.status(404).json({ error: 'This invite link is not valid.' });
    const state = invite.status === 'accepted' ? 'used'
      : invite.status !== 'pending' ? 'cancelled'
        : new Date(invite.expires_at) <= new Date() ? 'expired' : 'ready';
    return res.json({
      state,
      hqName: invite.hq_name,
      cityName: invite.city_name,
      email: state === 'ready' ? invite.email : null
    });
  } catch (error) {
    return sendError(res, error, 'Could not load the invite');
  }
};

// POST /api/cities/lead-invite/:token/accept { password } — sets the password and signs the lead in.
exports.acceptLeadInvite = async (req, res) => {
  try {
    const password = String(req.body?.password || '');
    const problem = getPasswordProblem(password);
    if (problem) throw httpError(400, problem);
    const outcome = await withTransaction(async (client) => {
      const invite = await findLeadInvite(client, req.params.token, { lock: true });
      if (!invite) throw httpError(404, 'This invite link is not valid.');
      if (invite.status === 'accepted') throw httpError(410, 'This invite was already used. Log in with your email and password.');
      if (invite.status !== 'pending') throw httpError(410, 'This invite was replaced or withdrawn. Ask HQ for a new one.');
      if (new Date(invite.expires_at) <= new Date()) throw httpError(410, 'This invite has expired. Ask HQ to resend it.');
      const cityResult = await client.query(
        `SELECT * FROM churches WHERE id = $1 AND email = $2 AND parent_church_id = $3 FOR UPDATE`,
        [invite.city_church_id, normalizeEmail(invite.email), invite.hq_church_id]
      );
      const city = cityResult.rows[0];
      if (!city) throw httpError(410, 'This invite was replaced or withdrawn. Ask HQ for a new one.');
      const passwordHash = await hashPassword(password);
      const updated = await client.query(
        `UPDATE churches SET password = $1, is_verified = true, password_changed_at = NOW(), updated_at = CURRENT_TIMESTAMP
          WHERE id = $2 RETURNING *`,
        [passwordHash, city.id]
      );
      await client.query(`UPDATE city_invites SET status = 'accepted', responded_at = NOW() WHERE id = $1`, [invite.id]);
      // Any other link sent to this lead (an earlier or later resend) stops working.
      await client.query(
        `UPDATE city_invites SET status = 'cancelled', responded_at = NOW()
          WHERE city_church_id = $1 AND kind = 'lead' AND status = 'pending' AND id <> $2`,
        [city.id, invite.id]
      );
      await notify(client, invite.hq_church_id, `${invite.city_name} lead is set up`, `${invite.email} set their password and can now run ${invite.city_name}.`);
      return { city: updated.rows[0] };
    });
    notePasswordChanged(outcome.city.id, outcome.city.password_changed_at);
    const token = jwt.sign({ churchId: outcome.city.id, email: outcome.city.email }, process.env.JWT_SECRET, { expiresIn: `${LOGIN_TOKEN_DAYS}d` });
    return res.json({ message: 'Password set. Welcome to Ingather.', token, church: mapProfile(outcome.city) });
  } catch (error) {
    return sendError(res, error, 'Could not set your password');
  }
};
