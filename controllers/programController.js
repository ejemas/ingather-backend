const pool = require('../config/database');
const QRCode = require('qrcode');
const crypto = require('crypto');
const { resolveTicketTier } = require('../utils/ticketTiers');
const { uploadEventFlyer, deleteEventFlyer } = require('../utils/supabaseStorage');
const { normalizeCustomFieldSchema, validateCustomResponses } = require('../utils/customFields');

const CANONICAL_PUBLIC_FRONTEND_ORIGIN = 'https://ingather.app';

const trimTrailingSlash = (value) => String(value || '').replace(/\/+$/, '');

const getPublicScanUrl = (programId) => (
  `${trimTrailingSlash(CANONICAL_PUBLIC_FRONTEND_ORIGIN)}/scan/${programId}`
);

const getPublicRsvpScannerUrl = (scannerToken) => (
  `${trimTrailingSlash(CANONICAL_PUBLIC_FRONTEND_ORIGIN)}/rsvp-scanner/${scannerToken}`
);

const getRsvpScannerSecret = () => (
  process.env.RSVP_SCANNER_SECRET || process.env.JWT_SECRET || 'ingather-rsvp-scanner-development-secret'
);

const signRsvpScannerPayload = (payload) => {
  const encodedPayload = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const signature = crypto
    .createHmac('sha256', getRsvpScannerSecret())
    .update(encodedPayload)
    .digest('base64url');
  return `${encodedPayload}.${signature}`;
};

const verifyRsvpScannerToken = (scannerToken) => {
  const [encodedPayload, signature] = String(scannerToken || '').split('.');
  if (!encodedPayload || !signature) return null;

  const expectedSignature = crypto
    .createHmac('sha256', getRsvpScannerSecret())
    .update(encodedPayload)
    .digest('base64url');

  const provided = Buffer.from(signature);
  const expected = Buffer.from(expectedSignature);
  if (provided.length !== expected.length || !crypto.timingSafeEqual(provided, expected)) {
    return null;
  }

  try {
    const payload = JSON.parse(Buffer.from(encodedPayload, 'base64url').toString('utf8'));
    const programId = Number(payload.programId);
    const churchId = Number(payload.churchId);
    if (!Number.isInteger(programId) || programId <= 0 || !Number.isInteger(churchId) || churchId <= 0) {
      return null;
    }
    return { programId, churchId };
  } catch (error) {
    return null;
  }
};

const createHttpError = (status, message, extra = {}) => {
  const error = new Error(message);
  error.status = status;
  error.publicMessage = message;
  Object.assign(error, extra);
  return error;
};

const normalizeRsvpCheckinToken = (token) => (
  String(token || '').trim().toUpperCase().replace(/[\s-]+/g, '')
);

const hashRsvpCheckinToken = (token) => (
  crypto.createHash('sha256').update(String(token || '')).digest('hex')
);

const hashNormalizedRsvpCheckinToken = (token) => (
  crypto.createHash('sha256').update(normalizeRsvpCheckinToken(token)).digest('hex')
);

const extractRsvpCheckinToken = (value) => {
  const raw = String(value || '').trim();
  if (!raw) return '';

  try {
    const parsed = new URL(raw);
    const match = parsed.pathname.match(/\/rsvp-checkin\/([^/?#]+)/);
    if (match) return decodeURIComponent(match[1]);
  } catch (error) {
    // Not a URL; treat as raw token.
  }

  const pathMatch = raw.match(/rsvp-checkin\/([^/?#]+)/);
  if (pathMatch) return decodeURIComponent(pathMatch[1]);
  return raw;
};

// The check-in personalized flyer was retired in Dec 2026 ("I'll be attending" flyers on RSVP pages replace it).
// Its columns stay in the database, but every event is saved as a standard one from now on.
const normalizeFlyerType = () => 'standard';

const parsePersonalizedTemplates = (value) => (
  String(value || '')
    .split(/\r?\n/)
    .map(message => message.trim())
    .filter(Boolean)
);

const normalizeCollectedEmail = (value) => (
  typeof value === 'string' ? value.trim().toLowerCase() : ''
);

const isValidCollectedEmail = (value) => {
  const email = normalizeCollectedEmail(value);
  return email.length > 0
    && email.length <= 255
    && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)
    && email.indexOf('@') === email.lastIndexOf('@');
};

const DEFAULT_TEXTAREA_LABEL = 'Additional Response';

const normalizeFieldConfig = (config = {}) => ({
  textareaLabel: typeof config.textareaLabel === 'string' && config.textareaLabel.trim()
    ? config.textareaLabel.trim().slice(0, 120)
    : DEFAULT_TEXTAREA_LABEL
});

const normalizeUrlField = (value) => {
  const raw = typeof value === 'string' ? value.trim() : '';
  if (!raw) return '';

  try {
    const url = new URL(raw);
    if (!['http:', 'https:'].includes(url.protocol)) return '';
    return url.toString();
  } catch (error) {
    return '';
  }
};

const normalizePersonalizedFlyerConfig = (config = {}) => {
  const templatesFromArray = Array.isArray(config.templates)
    ? config.templates.map(message => String(message || '').trim()).filter(Boolean)
    : [];
  const templates = templatesFromArray.length > 0
    ? templatesFromArray
    : parsePersonalizedTemplates(config.template);
  const template = templates[0] || '';

  return {
    template,
    templates,
    brandColor: typeof config.brandColor === 'string' && /^#[0-9A-Fa-f]{6}$/.test(config.brandColor)
      ? config.brandColor
      : '#E8590C',
    textColor: typeof config.textColor === 'string' && /^#[0-9A-Fa-f]{6}$/.test(config.textColor)
      ? config.textColor
      : '#FFFFFF',
    accentColor: typeof config.accentColor === 'string' && /^#[0-9A-Fa-f]{6}$/.test(config.accentColor)
      ? config.accentColor
      : '#FFB86B'
  };
};

const normalizeSponsorDisplayMode = (mode) => (
  mode === 'distribution' ? 'distribution' : 'carousel'
);

const cleanOptionalText = (value, maxLength = 255) => {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  return trimmed.slice(0, maxLength);
};

const cleanRequiredText = (value, label, maxLength = 255) => {
  const cleaned = cleanOptionalText(value, maxLength);
  if (!cleaned) {
    throw new Error(`${label} is required`);
  }
  return cleaned;
};

const normalizeSponsorUrl = (value) => {
  const cleaned = cleanRequiredText(value, 'Sponsor CTA link', 1000);
  try {
    const url = new URL(cleaned);
    if (!['http:', 'https:'].includes(url.protocol)) {
      throw new Error('Invalid sponsor CTA link');
    }
    return url.toString();
  } catch (error) {
    throw new Error('Sponsor CTA link must be a valid http or https URL');
  }
};

const normalizeSponsors = (sponsors = [], displayMode = 'carousel') => {
  if (!Array.isArray(sponsors)) {
    throw new Error('Sponsors must be an array');
  }

  const normalized = sponsors
    .filter(sponsor => sponsor && typeof sponsor === 'object')
    .map((sponsor, index) => {
      const percentage = sponsor.distributionPercentage === '' || sponsor.distributionPercentage === null || sponsor.distributionPercentage === undefined
        ? null
        : Number(sponsor.distributionPercentage);

      if (displayMode === 'distribution' && (!Number.isInteger(percentage) || percentage < 1 || percentage > 100)) {
        throw new Error('Each distribution sponsor must have a percentage between 1 and 100');
      }

      if (!sponsor.flyer?.dataUrl) {
        throw new Error('Each sponsor needs a flyer image');
      }

      return {
        sponsorName: cleanRequiredText(sponsor.sponsorName, 'Sponsor name'),
        ctaText: cleanRequiredText(sponsor.ctaText || 'Learn More', 'Sponsor CTA text', 80),
        ctaLink: normalizeSponsorUrl(sponsor.ctaLink),
        boothText: cleanOptionalText(sponsor.boothText, 160),
        campaignTag: cleanOptionalText(sponsor.campaignTag, 160),
        tier: displayMode === 'carousel' ? cleanOptionalText(sponsor.tier, 120) : null,
        distributionPercentage: displayMode === 'distribution' ? percentage : null,
        displayOrder: index,
        flyer: sponsor.flyer
      };
    });

  if (normalized.length > 12) {
    throw new Error('You can add up to 12 sponsors per program');
  }

  if (displayMode === 'distribution' && normalized.length > 0) {
    const total = normalized.reduce((sum, sponsor) => sum + sponsor.distributionPercentage, 0);
    if (total !== 100) {
      throw new Error('Sponsor distribution percentages must add up to exactly 100');
    }
  }

  return normalized;
};

const mapSponsor = (sponsor) => ({
  id: sponsor.id,
  programId: sponsor.program_id,
  sponsorName: sponsor.sponsor_name,
  flyerUrl: sponsor.flyer_url,
  ctaText: sponsor.cta_text,
  ctaLink: sponsor.cta_link,
  boothText: sponsor.booth_text,
  campaignTag: sponsor.campaign_tag,
  tier: sponsor.tier,
  distributionPercentage: sponsor.distribution_percentage,
  clickCount: parseInt(sponsor.click_count || 0, 10),
  displayOrder: sponsor.display_order
});

const mapChurch = (church) => ({
  id: church.id,
  churchName: church.church_name,
  branchName: church.branch_name,
  email: church.email,
  location: church.location,
  logoUrl: church.logo_url,
  organizationType: church.organization_type || null,
  createdAt: church.created_at
});

const getDateOnly = (value) => {
  if (!value) return '';
  if (typeof value === 'string') return value.slice(0, 10);
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  return String(value).slice(0, 10);
};

const getTodayDateOnly = () => new Date().toISOString().split('T')[0];

const getProgramStatus = (program, today = getTodayDateOnly()) => {
  if (!program.is_active) return 'completed';
  return getDateOnly(program.date) > today ? 'upcoming' : 'active';
};

const buildProgramListQueryParts = (churchId, startDate, endDate, today = getTodayDateOnly()) => {
  const params = [churchId];
  let datePredicate = '';
  let paramIndex = 2;

  if (startDate && endDate) {
    datePredicate = `p.date >= $${paramIndex}::date AND p.date <= $${paramIndex + 1}::date`;
    params.push(startDate, endDate);
    paramIndex += 2;
  } else if (startDate) {
    datePredicate = `p.date >= $${paramIndex}::date`;
    params.push(startDate);
    paramIndex += 1;
  } else if (endDate) {
    datePredicate = `p.date <= $${paramIndex}::date`;
    params.push(endDate);
    paramIndex += 1;
  }

  if (!datePredicate) {
    return {
      whereClause: 'p.church_id = $1',
      params
    };
  }

  params.push(today);
  return {
    whereClause: `p.church_id = $1 AND (${datePredicate} OR (p.is_active = true AND p.date > $${paramIndex}::date))`,
    params
  };
};

const mapProgramDetail = (program, counts = {}) => ({
  id: program.id,
  title: program.title,
  date: program.date,
  startTime: program.start_time,
  endTime: program.end_time,
  trackingMode: program.tracking_mode,
  dataFields: program.data_fields,
  dataFieldConfig: normalizeFieldConfig(program.data_field_config || {}),
  customFormSchema: normalizeCustomFieldSchema(program.custom_form_schema || []),
  giftingEnabled: program.gifting_enabled,
  totalWinners: program.total_winners,
  winnersSelected: program.winners_selected,
  winnersGifted: counts.winnersGifted || 0,
  flyerType: program.flyer_type || 'standard',
  personalizedFlyerConfig: program.personalized_flyer_config,
  personalizedBackgroundUrl: program.personalized_background_url,
  personalizedLogoUrl: program.personalized_logo_url,
  flyerUrl: program.flyer_url,
  sponsorDisplayMode: program.sponsor_display_mode || 'carousel',
  sponsorExpectedAttendees: program.sponsor_expected_attendees,
  proxyCheckinEnabled: program.proxy_checkin_enabled || false,
  strictDeviceFingerprinting: program.strict_device_fingerprinting !== false,
  qrCodeUrl: getPublicScanUrl(program.id),
  isActive: program.is_active,
  totalScans: program.total_scans,
  attendeesCount: counts.attendeesCount || 0,
  firstTimersCount: counts.firstTimersCount || 0,
  sharedDeviceCheckins: counts.sharedDeviceCheckins || 0,
  linkedPreEventCount: counts.linkedPreEventCount || 0
});

const mapAttendee = (attendee) => ({
  id: attendee.id,
  fullName: attendee.full_name,
  emailAddress: attendee.email_address,
  school: attendee.school,
  linkUrl: attendee.link_url || '',
  textareaResponse: attendee.textarea_response || '',
  phoneNumber: attendee.phone_number,
  address: attendee.address,
  firstTimer: attendee.first_timer,
  department: attendee.department,
  fellowship: attendee.fellowship,
  age: attendee.age,
  sex: attendee.sex,
  isWinner: attendee.is_winner,
  isGifted: attendee.is_gifted || false,
  personalizedMessage: attendee.personalized_message || null,
  proxyHostFingerprint: attendee.proxy_host_fingerprint || null,
  scanId: attendee.scan_id || null,
  preEventRsvpId: attendee.pre_event_rsvp_id || null,
  status: attendee.status || 'checked_in',
  registrationType: attendee.registration_type || (attendee.proxy_host_fingerprint ? 'proxy' : attendee.device_fingerprint?.startsWith('manual-') ? 'manual' : 'walk_in'),
  attendanceMode: attendee.attendance_mode || null,
  checkedInAt: attendee.checked_in_at || attendee.scan_time,
  customResponses: attendee.custom_responses || {},
  scanTime: attendee.scan_time
});

const mapScan = (scan) => ({
  id: scan.id,
  gender: scan.gender,
  firstTimer: scan.first_timer,
  scanTime: scan.scan_time
});

const formatProgramTime = (time) => {
  const str = typeof time === 'string' ? time : time.toString();
  const parts = str.split(':');
  return `${parts[0].padStart(2, '0')}:${parts[1].padStart(2, '0')}`;
};

const getChurchProfile = async (churchId) => {
  const result = await pool.query(
    'SELECT id, church_name, branch_name, email, location, logo_url, organization_type, created_at FROM churches WHERE id = $1',
    [churchId]
  );

  return result.rows.length > 0 ? mapChurch(result.rows[0]) : null;
};

const getUnreadCountForChurch = async (churchId) => {
  const result = await pool.query(
    `SELECT COUNT(*) AS unread
     FROM notifications n
     WHERE (n.church_id IS NULL OR n.church_id = $1)
       AND NOT EXISTS (
       SELECT 1 FROM notification_reads nr
       WHERE nr.notification_id = n.id AND nr.church_id = $1
     )`,
    [churchId]
  );

  return parseInt(result.rows[0].unread, 10);
};

// Dashboard dates come from the browser. Accept only real YYYY-MM-DD values.
const DATE_ONLY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const cleanDateParam = (value) => {
  if (typeof value !== 'string' || !DATE_ONLY_PATTERN.test(value)) return null;
  const parsed = new Date(`${value}T00:00:00Z`);
  return Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== value ? null : value;
};

// The organizer's own "today" (e.g. Lagos is UTC+1), trusted only within a day of the server.
const resolveDashboardToday = (clientToday) => {
  const serverToday = getTodayDateOnly();
  const cleaned = cleanDateParam(clientToday);
  if (!cleaned) return serverToday;
  const diffDays = Math.abs(Date.parse(`${cleaned}T00:00:00Z`) - Date.parse(`${serverToday}T00:00:00Z`)) / 86400000;
  return diffDays <= 1 ? cleaned : serverToday;
};

const getPreviousPeriod = (startDate, endDate) => {
  if (!startDate || !endDate) return null;
  const start = Date.parse(`${startDate}T00:00:00Z`);
  const end = Date.parse(`${endDate}T00:00:00Z`);
  if (!(end >= start)) return null;
  const days = Math.round((end - start) / 86400000) + 1;
  const prevEnd = new Date(start - 86400000).toISOString().slice(0, 10);
  const prevStart = new Date(start - days * 86400000).toISOString().slice(0, 10);
  return { prevStart, prevEnd };
};

const buildDashboardStatsPayload = async (churchId, rawStartDate, rawEndDate, clientToday) => {
  const startDate = cleanDateParam(rawStartDate);
  const endDate = cleanDateParam(rawEndDate);
  let dateFilter = '';
  const params = [churchId];
  let paramIndex = 2;

  if (startDate && endDate) {
    dateFilter = ` AND p.date >= $${paramIndex}::date AND p.date <= $${paramIndex + 1}::date`;
    params.push(startDate, endDate);
    paramIndex += 2;
  } else if (startDate) {
    dateFilter = ` AND p.date >= $${paramIndex}::date`;
    params.push(startDate);
    paramIndex += 1;
  } else if (endDate) {
    dateFilter = ` AND p.date <= $${paramIndex}::date`;
    params.push(endDate);
    paramIndex += 1;
  }

  const today = resolveDashboardToday(clientToday);
  const upcomingParams = [churchId, today];
  const programListQuery = buildProgramListQueryParts(churchId, startDate, endDate, today);
  const previousPeriod = getPreviousPeriod(startDate, endDate);

  const [
    summaryResult,
    upcomingResult,
    scanStatsResult,
    attendeeStatsResult,
    chartResult,
    programsResult,
    allTimeResult,
    preEventCountResult,
    nextUpcomingResult,
    checkinStatsResult,
    previousAttendanceResult,
    byEventResult,
    liveResult
  ] = await Promise.all([
    pool.query(
      `SELECT COUNT(*) as total_programs, COALESCE(SUM(total_scans), 0) as total_attendance
       FROM programs p
       WHERE p.church_id = $1${dateFilter}`,
      params
    ),
    pool.query(
      `SELECT COUNT(*) as upcoming_count
       FROM programs p
       WHERE p.church_id = $1 AND p.date > $2::date AND p.is_active = true`,
      upcomingParams
    ),
    pool.query(
      `SELECT
        COUNT(CASE WHEN s.gender = 'male' THEN 1 END) as male_count,
        COUNT(CASE WHEN s.gender = 'female' THEN 1 END) as female_count,
        COUNT(CASE WHEN s.first_timer = true THEN 1 END) as first_timer_count,
        COUNT(*) as total_scans_with_data
       FROM scans s
       JOIN programs p ON s.program_id = p.id
       WHERE p.church_id = $1${dateFilter}`,
      params
    ),
    pool.query(
      `SELECT
        COUNT(CASE WHEN a.sex = 'Male' THEN 1 END) as male_count,
        COUNT(CASE WHEN a.sex = 'Female' THEN 1 END) as female_count,
        COUNT(CASE WHEN a.first_timer = true THEN 1 END) as first_timer_count,
        COUNT(*) as total_attendees
       FROM attendees a
       JOIN programs p ON a.program_id = p.id
       WHERE p.church_id = $1${dateFilter}`,
      params
    ),
    pool.query(
      `SELECT p.date,
              SUM(p.total_scans) AS daily_attendance,
              COUNT(*) AS program_count
       FROM programs p
       WHERE p.church_id = $1${dateFilter}
       GROUP BY p.date
       ORDER BY p.date ASC`,
      params
    ),
    pool.query(
      `SELECT * FROM programs p
       WHERE ${programListQuery.whereClause}
       ORDER BY p.date DESC, p.start_time DESC`,
      programListQuery.params
    ),
    pool.query('SELECT COUNT(*) AS total FROM programs WHERE church_id = $1', [churchId]),
    pool.query('SELECT COUNT(*) AS total FROM pre_events WHERE church_id = $1', [churchId])
      .catch(() => ({ rows: [{ total: 0 }] })),
    pool.query(
      `SELECT id, title, date, start_time
       FROM programs p
       WHERE p.church_id = $1 AND p.date > $2::date AND p.is_active = true
       ORDER BY p.date ASC, p.start_time ASC
       LIMIT 1`,
      upcomingParams
    ),
    // Every check-in writes one scans row, so scans alone is the guest count (no double counting).
    pool.query(
      `SELECT
        COUNT(*) AS total,
        COUNT(CASE WHEN s.gender = 'female' THEN 1 END) AS female_count,
        COUNT(CASE WHEN s.gender = 'male' THEN 1 END) AS male_count,
        COUNT(CASE WHEN s.first_timer = true THEN 1 END) AS first_timer_count
       FROM scans s
       JOIN programs p ON s.program_id = p.id
       WHERE p.church_id = $1${dateFilter}`,
      params
    ),
    previousPeriod
      ? pool.query(
        `SELECT COUNT(*) AS total_programs, COALESCE(SUM(total_scans), 0) AS total_attendance
         FROM programs p
         WHERE p.church_id = $1 AND p.date >= $2::date AND p.date <= $3::date`,
        [churchId, previousPeriod.prevStart, previousPeriod.prevEnd]
      )
      : Promise.resolve(null),
    pool.query(
      `SELECT p.id, p.title, p.date, p.start_time, p.is_active, COALESCE(p.total_scans, 0) AS total_scans
       FROM programs p
       WHERE p.church_id = $1${dateFilter} AND p.date <= $${paramIndex}::date
       ORDER BY p.date ASC, p.start_time ASC
       LIMIT 120`,
      [...params, today]
    ),
    pool.query(
      `SELECT p.id, p.title, p.date, p.start_time, p.end_time, p.flyer_url,
              COALESCE(p.total_scans, 0) AS total_scans,
              (SELECT COUNT(*) FROM scans s WHERE s.program_id = p.id AND s.scan_time >= NOW() - INTERVAL '10 minutes') AS recent_scans
       FROM programs p
       WHERE p.church_id = $1 AND p.is_active = true AND p.date = $2::date
       ORDER BY p.start_time DESC
       LIMIT 1`,
      upcomingParams
    )
  ]);

  const totalMale = parseInt(scanStatsResult.rows[0].male_count, 10) + parseInt(attendeeStatsResult.rows[0].male_count, 10);
  const totalFemale = parseInt(scanStatsResult.rows[0].female_count, 10) + parseInt(attendeeStatsResult.rows[0].female_count, 10);
  const totalFirstTimer = parseInt(scanStatsResult.rows[0].first_timer_count, 10) + parseInt(attendeeStatsResult.rows[0].first_timer_count, 10);
  const totalPeople = totalMale + totalFemale + totalFirstTimer;

  const checkins = checkinStatsResult.rows[0] || {};
  const checkinTotal = parseInt(checkins.total, 10) || 0;
  const checkinFemale = parseInt(checkins.female_count, 10) || 0;
  const checkinMale = parseInt(checkins.male_count, 10) || 0;
  const checkinFirstTimers = parseInt(checkins.first_timer_count, 10) || 0;
  const currentAttendance = parseInt(summaryResult.rows[0].total_attendance, 10) || 0;
  const previousAttendance = previousAttendanceResult
    ? parseInt(previousAttendanceResult.rows[0].total_attendance, 10) || 0
    : null;
  const previousPrograms = previousAttendanceResult
    ? parseInt(previousAttendanceResult.rows[0].total_programs, 10) || 0
    : 0;
  const nextUpcoming = nextUpcomingResult.rows[0] || null;
  const liveRow = liveResult.rows[0] || null;

  return {
    today,
    totalProgramsAllTime: parseInt(allTimeResult.rows[0].total, 10) || 0,
    preEventCount: parseInt(preEventCountResult.rows[0].total, 10) || 0,
    nextUpcoming: nextUpcoming
      ? { id: nextUpcoming.id, title: nextUpcoming.title, date: nextUpcoming.date, startTime: nextUpcoming.start_time }
      : null,
    attendanceChange: previousAttendance !== null && previousPrograms > 0 && previousAttendance > 0
      ? {
        previous: previousAttendance,
        percent: Math.round(((currentAttendance - previousAttendance) / previousAttendance) * 100)
      }
      : null,
    checkins: {
      total: checkinTotal,
      female: checkinFemale,
      male: checkinMale,
      firstTimers: checkinFirstTimers
    },
    attendanceByEvent: byEventResult.rows.map(row => ({
      id: row.id,
      title: row.title,
      date: row.date,
      startTime: row.start_time,
      attendance: parseInt(row.total_scans, 10) || 0,
      status: getProgramStatus(row, today)
    })),
    live: liveRow
      ? {
        id: liveRow.id,
        title: liveRow.title,
        date: liveRow.date,
        startTime: liveRow.start_time,
        endTime: liveRow.end_time,
        flyerUrl: liveRow.flyer_url || null,
        checkedIn: parseInt(liveRow.total_scans, 10) || 0,
        lastTenMinutes: parseInt(liveRow.recent_scans, 10) || 0
      }
      : null,
    totalPrograms: parseInt(summaryResult.rows[0].total_programs, 10),
    totalAttendance: parseInt(summaryResult.rows[0].total_attendance, 10),
    upcomingPrograms: parseInt(upcomingResult.rows[0].upcoming_count, 10),
    genderBreakdown: {
      femalePercent: totalPeople > 0 ? Math.round((totalFemale / totalPeople) * 100) : 0,
      malePercent: totalPeople > 0 ? Math.round((totalMale / totalPeople) * 100) : 0,
      firstTimerPercent: totalPeople > 0 ? Math.round((totalFirstTimer / totalPeople) * 100) : 0,
      femaleCount: totalFemale,
      maleCount: totalMale,
      firstTimerCount: totalFirstTimer
    },
    attendanceOvertime: chartResult.rows.map(row => {
      const date = new Date(row.date + 'T00:00:00');
      return {
        name: `${date.toLocaleDateString('en-US', { weekday: 'short' })} ${date.getDate()}`,
        date: row.date,
        attendance: parseInt(row.daily_attendance, 10) || 0,
        programCount: parseInt(row.program_count, 10)
      };
    }),
    recentPrograms: programsResult.rows.map(program => ({
      id: program.id,
      title: program.title,
      date: program.date,
      startTime: program.start_time,
      endTime: program.end_time,
      trackingMode: program.tracking_mode,
      totalScans: program.total_scans,
      isActive: program.is_active,
      status: getProgramStatus(program, today),
      giftingEnabled: program.gifting_enabled,
      flyerType: program.flyer_type || 'standard',
      personalizedFlyerConfig: program.personalized_flyer_config,
      personalizedBackgroundUrl: program.personalized_background_url,
      personalizedLogoUrl: program.personalized_logo_url,
      flyerUrl: program.flyer_url,
      sponsorDisplayMode: program.sponsor_display_mode || 'carousel',
      sponsorExpectedAttendees: program.sponsor_expected_attendees,
      proxyCheckinEnabled: program.proxy_checkin_enabled || false,
      strictDeviceFingerprinting: program.strict_device_fingerprinting !== false,
      createdAt: program.created_at
    }))
  };
};

const buildAttendanceOverTimePayload = async (programId, program) => {
  const [bucketResult, rangeResult] = await Promise.all([
    pool.query(
      `SELECT
        to_char(scan_time, 'HH24') || ':' ||
        CASE
          WHEN EXTRACT(MINUTE FROM scan_time) < 30 THEN '00'
          ELSE '30'
        END AS time_bucket,
        COUNT(*) AS count
      FROM scans
      WHERE program_id = $1
      GROUP BY 1
      ORDER BY 1`,
      [programId]
    ),
    pool.query(
      `SELECT
        to_char(MIN(scan_time), 'HH24') || ':' ||
        CASE
          WHEN EXTRACT(MINUTE FROM MIN(scan_time)) < 30 THEN '00'
          ELSE '30'
        END AS min_bucket,
        to_char(MAX(scan_time), 'HH24') || ':' ||
        CASE
          WHEN EXTRACT(MINUTE FROM MAX(scan_time)) < 30 THEN '00'
          ELSE '30'
        END AS max_bucket
      FROM scans
      WHERE program_id = $1`,
      [programId]
    )
  ]);

  return {
    buckets: bucketResult.rows.map(row => ({
      time: row.time_bucket,
      scans: parseInt(row.count, 10)
    })),
    startTime: formatProgramTime(program.start_time),
    endTime: formatProgramTime(program.end_time),
    scanRangeStart: rangeResult.rows[0].min_bucket || null,
    scanRangeEnd: rangeResult.rows[0].max_bucket || null
  };
};

const buildCountOnlyStatsPayload = async (programId) => {
  const result = await pool.query(
    `SELECT
      COUNT(CASE WHEN gender = 'male' THEN 1 END) as male_count,
      COUNT(CASE WHEN gender = 'female' THEN 1 END) as female_count,
      COUNT(CASE WHEN first_timer = true THEN 1 END) as first_timer_count
     FROM scans
     WHERE program_id = $1`,
    [programId]
  );

  return {
    maleCount: parseInt(result.rows[0].male_count, 10),
    femaleCount: parseInt(result.rows[0].female_count, 10),
    firstTimerCount: parseInt(result.rows[0].first_timer_count, 10)
  };
};

const getSharedDeviceCheckins = async (db, programId) => {
  const result = await db.query(
    `SELECT COALESCE(SUM(device_count - 1), 0) AS shared_device_checkins
     FROM (
       SELECT device_fingerprint, COUNT(*) AS device_count
       FROM attendees
       WHERE program_id = $1
         AND proxy_host_fingerprint IS NULL
         AND device_fingerprint NOT LIKE 'manual-%'
         AND device_fingerprint NOT LIKE 'proxy-%'
       GROUP BY device_fingerprint
       HAVING COUNT(*) > 1
     ) duplicate_devices`,
    [programId]
  );

  return parseInt(result.rows[0].shared_device_checkins, 10) || 0;
};

const checkInRsvpForProgram = async ({ programId, churchId, token, io }) => {
  const client = await pool.connect();
  let transactionStarted = false;

  try {
    const id = Number(programId);
    const normalizedToken = extractRsvpCheckinToken(token);

    if (!normalizedToken || normalizeRsvpCheckinToken(normalizedToken).length < 6) {
      throw createHttpError(400, 'A valid RSVP QR token is required.');
    }

    const programResult = await client.query(
      'SELECT * FROM programs WHERE id = $1 AND church_id = $2',
      [id, churchId]
    );

    if (programResult.rows.length === 0) {
      throw createHttpError(404, 'Program not found.');
    }

    const program = programResult.rows[0];
    if (program.is_active === false) {
      throw createHttpError(400, 'This event has ended, so RSVP QR check-ins are disabled.');
    }

    await client.query('BEGIN');
    transactionStarted = true;

    const tokenHash = hashNormalizedRsvpCheckinToken(normalizedToken);
    const legacyTokenHash = hashRsvpCheckinToken(normalizedToken);
    // to_jsonb(pe) reads the page's ticket types without naming the column, so check-in keeps
    // working even before the ticket types database update has been run.
    const rsvpResult = await client.query(
      `SELECT per.*, to_jsonb(pe)->'ticket_tiers' AS pe_ticket_tiers
       FROM pre_event_rsvps per
       JOIN pre_events pe ON pe.id = per.pre_event_id
       WHERE pe.program_id = $1
         AND pe.church_id = $2
         AND per.checkin_token_hash = ANY($3::text[])
       LIMIT 1
       FOR UPDATE OF per`,
      [id, churchId, [...new Set([tokenHash, legacyTokenHash])]]
    );

    if (rsvpResult.rows.length === 0) {
      throw createHttpError(404, 'This RSVP QR code is not valid for this live event.');
    }

    const rsvp = rsvpResult.rows[0];
    // The guest's ticket type (VIP, Front Row ...) for the scanner, or null.
    const ticketTier = resolveTicketTier(rsvp.pe_ticket_tiers, rsvp.ticket_tier);
    if (rsvp.status === 'checked_in') {
      throw createHttpError(409, 'This RSVP has already checked in.', {
        alreadyCheckedIn: true,
        ticketTier,
        guestName: rsvp.full_name || ''
      });
    }

    const duplicateResult = await client.query(
      'SELECT id FROM attendees WHERE pre_event_rsvp_id = $1 LIMIT 1',
      [rsvp.id]
    );

    if (duplicateResult.rows.length > 0) {
      throw createHttpError(409, 'This RSVP has already checked in.', {
        alreadyCheckedIn: true,
        ticketTier,
        guestName: rsvp.full_name || ''
      });
    }

    const checkedInAt = new Date();
    const deviceFingerprint = `rsvp-qr-${id}-${rsvp.id}-${crypto.randomBytes(8).toString('hex')}`;
    const firstTimer = Boolean(rsvp.first_timer);
    const sex = cleanOptionalText(rsvp.sex);

    const scanResult = await client.query(
      `INSERT INTO scans
       (program_id, device_fingerprint, gender, first_timer)
       VALUES ($1, $2, $3, $4)
       RETURNING id`,
      [id, deviceFingerprint, sex ? sex.toLowerCase() : null, firstTimer]
    );

    const updatedProgram = await client.query(
      'UPDATE programs SET total_scans = total_scans + 1 WHERE id = $1 RETURNING total_scans',
      [id]
    );

    const attendeeResult = await client.query(
      `INSERT INTO attendees
       (program_id, full_name, email_address, school, link_url, textarea_response, phone_number, address, first_timer,
        department, fellowship, age, sex, is_winner, device_fingerprint, scan_id, pre_event_rsvp_id,
        status, registration_type, checked_in_at, attendance_mode, custom_responses)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, false, $14, $15, $16, 'checked_in', 'rsvp', $17, $18, $19::jsonb)
       RETURNING *`,
      [
        id,
        cleanOptionalText(rsvp.full_name),
        normalizeCollectedEmail(rsvp.ticket_email || rsvp.email_address),
        cleanOptionalText(rsvp.school),
        cleanOptionalText(rsvp.link_url, 1000),
        cleanOptionalText(rsvp.textarea_response, 5000),
        cleanOptionalText(rsvp.phone_number, 50),
        cleanOptionalText(rsvp.address, 1000),
        firstTimer,
        cleanOptionalText(rsvp.department, 100),
        cleanOptionalText(rsvp.fellowship, 100),
        rsvp.age || null,
        sex,
        deviceFingerprint,
        scanResult.rows[0].id,
        rsvp.id,
        checkedInAt,
        rsvp.attendance_mode || 'physical',
        JSON.stringify(rsvp.custom_answers || {})
      ]
    );

    await client.query(
      `UPDATE pre_event_rsvps
       SET status = 'checked_in',
           checked_in_at = $1,
           updated_at = CURRENT_TIMESTAMP
       WHERE id = $2`,
      [checkedInAt, rsvp.id]
    );

    const attendeeStats = await client.query(
      `SELECT
        COUNT(*) as total,
        COUNT(CASE WHEN sex = 'Male' THEN 1 END) as male_count,
        COUNT(CASE WHEN sex = 'Female' THEN 1 END) as female_count,
        COUNT(CASE WHEN first_timer = true THEN 1 END) as first_timer_count
       FROM attendees WHERE program_id = $1`,
      [id]
    );

    const sharedDeviceCheckins = await getSharedDeviceCheckins(client, id);

    await client.query('COMMIT');
    transactionStarted = false;

    const totalScans = parseInt(updatedProgram.rows[0].total_scans, 10);
    const attendee = mapAttendee(attendeeResult.rows[0]);
    const stats = {
      attendeeMaleCount: parseInt(attendeeStats.rows[0].male_count, 10),
      attendeeFemaleCount: parseInt(attendeeStats.rows[0].female_count, 10),
      attendeeFirstTimerCount: parseInt(attendeeStats.rows[0].first_timer_count, 10),
      attendeeTotal: parseInt(attendeeStats.rows[0].total, 10)
    };

    io?.emit(`program-${id}-update`, {
      totalScans,
      ...stats,
      sharedDeviceCheckins,
      timestamp: new Date()
    });

    return {
      success: true,
      attendee,
      ticketTier,
      totalScans,
      sharedDeviceCheckins,
      ...stats
    };
  } catch (error) {
    if (transactionStarted) await client.query('ROLLBACK');
    if (error.code === '23505') {
      throw createHttpError(409, 'This RSVP has already checked in.', { alreadyCheckedIn: true });
    }
    throw error;
  } finally {
    client.release();
  }
};

// Turns a create-event failure into a message the organizer can act on, with the form field it
// belongs to where there is one. Storage and database details stay in the server log.
const TIME_PATTERN = /^([01]\d|2[0-3]):[0-5]\d(:[0-5]\d)?$/;
const describeCreateProgramError = (error, fallback = 'We could not create the event. Please try again.') => {
  const message = error?.message || '';
  const sponsorField = { status: 400, field: 'sponsors' };
  if (/Sponsor CTA link/i.test(message)) return { ...sponsorField, error: 'Each sponsor needs a button link that starts with https://' };
  if (/Sponsor CTA text/i.test(message)) return { ...sponsorField, error: 'Each sponsor needs button text.' };
  if (/Sponsor name/i.test(message)) return { ...sponsorField, error: 'Each sponsor needs a name.' };
  if (/sponsor needs a flyer/i.test(message)) return { ...sponsorField, error: 'Each sponsor needs a flyer image.' };
  if (/up to 12 sponsors/i.test(message)) return { ...sponsorField, error: 'You can add up to 12 sponsors.' };
  if (/add up to exactly 100/i.test(message)) return { ...sponsorField, error: 'Sponsor shares must add up to exactly 100%.' };
  if (/percentage between 1 and 100/i.test(message)) return { ...sponsorField, error: 'Each sponsor needs a share of guests from 1 to 100.' };
  if (/Sponsors must be an array/i.test(message)) return { ...sponsorField, error: 'The sponsor list could not be read. Please try again.' };
  if (/payload is invalid|valid JPEG, PNG, or WebP|type is not supported/i.test(message)) {
    return { status: 400, field: 'flyer', error: 'One of your images could not be read. Use JPEG, PNG or WebP images.' };
  }
  if (/still too large/i.test(message)) return { status: 400, field: 'flyer', error: 'One of your images is too large even after compressing. Try a smaller image.' };
  if (/flyer upload failed|storage is not configured/i.test(message)) {
    return { status: 502, error: 'We could not upload your images right now. Please try again in a moment.' };
  }
  return { status: 500, error: fallback };
};

// Create Program
exports.createProgram = async (req, res) => {
  try {
    // Checks the form also makes, repeated here so a bad request can't save a broken event.
    const rawTitle = typeof req.body.programTitle === 'string' ? req.body.programTitle.trim() : '';
    if (!rawTitle) {
      return res.status(400).json({ error: 'Give your event a name.', field: 'programTitle' });
    }
    if (rawTitle.length > 255) {
      return res.status(400).json({ error: 'Keep the event name under 255 characters.', field: 'programTitle' });
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(req.body.date || '')) || Number.isNaN(new Date(`${req.body.date}T00:00:00Z`).getTime())) {
      return res.status(400).json({ error: 'Pick a valid date.', field: 'date' });
    }
    if (!TIME_PATTERN.test(String(req.body.startTime || ''))) {
      return res.status(400).json({ error: 'Pick a valid start time.', field: 'startTime' });
    }
    if (!TIME_PATTERN.test(String(req.body.endTime || ''))) {
      return res.status(400).json({ error: 'Pick a valid end time.', field: 'endTime' });
    }
    if (String(req.body.endTime).slice(0, 5) <= String(req.body.startTime).slice(0, 5)) {
      return res.status(400).json({ error: 'End time must be after the start time.', field: 'endTime' });
    }
    if (req.body.enableGifting === true && req.body.trackingMode === 'collect-data') {
      const winners = Number(req.body.numberOfWinners);
      if (!Number.isInteger(winners) || winners < 1 || winners > 1000) {
        return res.status(400).json({ error: 'Choose between 1 and 1,000 gift winners.', field: 'numberOfWinners' });
      }
    }

    const {
      programTitle,
      date,
      startTime,
      endTime,
      trackingMode,
      dataFields,
      dataFieldConfig,
      customFormSchema,
      enableGifting,
      numberOfWinners,
      eventFlyer,
      flyerType: requestedFlyerType,
      personalizedFlyerConfig,
      personalizedBackground,
      personalizedLogo,
      sponsorDisplayMode: requestedSponsorDisplayMode,
      sponsorExpectedAttendees,
      proxyCheckinEnabled,
      strictDeviceFingerprinting,
      sponsors: requestedSponsors
    } = req.body;

    const churchId = req.churchId;
    const flyerType = normalizeFlyerType(requestedFlyerType);
    const sponsorDisplayMode = normalizeSponsorDisplayMode(requestedSponsorDisplayMode);
    const normalizedSponsors = normalizeSponsors(requestedSponsors || [], sponsorDisplayMode);
    const normalizedSponsorExpectedAttendees = sponsorDisplayMode === 'distribution' && sponsorExpectedAttendees !== '' && sponsorExpectedAttendees !== null && sponsorExpectedAttendees !== undefined
      ? Number(sponsorExpectedAttendees)
      : null;
    const resolvedDataFields = { ...(dataFields || {}) };
    const resolvedDataFieldConfig = normalizeFieldConfig(dataFieldConfig || {});
    const resolvedCustomFormSchema = normalizeCustomFieldSchema(customFormSchema || []);
    const resolvedTrackingMode = flyerType === 'personalized' ? 'collect-data' : trackingMode;
    const normalizedProxyCheckinEnabled = resolvedTrackingMode === 'collect-data' && proxyCheckinEnabled === true;
    const normalizedStrictDeviceFingerprinting = resolvedTrackingMode !== 'collect-data' || strictDeviceFingerprinting !== false;
    const resolvedPersonalizedConfig = normalizePersonalizedFlyerConfig(personalizedFlyerConfig);
    let uploadedFlyer = null;
    let uploadedPersonalizedBackground = null;
    let uploadedPersonalizedLogo = null;
    const uploadedSponsors = [];

    if (sponsorDisplayMode === 'distribution' && normalizedSponsors.length > 0) {
      if (!Number.isInteger(normalizedSponsorExpectedAttendees) || normalizedSponsorExpectedAttendees < 1) {
        return res.status(400).json({ error: 'Enter how many guests you expect, so sponsor cards can be shared out.', field: 'sponsorExpectedAttendees' });
      }
    }

    if (flyerType === 'personalized') {
      resolvedDataFields.fullName = true;

      if (!resolvedPersonalizedConfig.template) {
        return res.status(400).json({ error: 'Add at least one message for the personalized flyer.', field: 'messages' });
      }
    }

    if (flyerType === 'standard' && eventFlyer?.dataUrl) {
      uploadedFlyer = await uploadEventFlyer({
        churchId,
        dataUrl: eventFlyer.dataUrl
      });
    }

    if (flyerType === 'personalized' && personalizedBackground?.dataUrl) {
      uploadedPersonalizedBackground = await uploadEventFlyer({
        churchId,
        dataUrl: personalizedBackground.dataUrl
      });
    }

    if (flyerType === 'personalized' && personalizedLogo?.dataUrl) {
      uploadedPersonalizedLogo = await uploadEventFlyer({
        churchId,
        dataUrl: personalizedLogo.dataUrl
      });
    }

    for (const sponsor of normalizedSponsors) {
      const uploadedSponsorFlyer = await uploadEventFlyer({
        churchId,
        dataUrl: sponsor.flyer.dataUrl,
        folder: 'sponsors'
      });

      uploadedSponsors.push({
        ...sponsor,
        flyerUrl: uploadedSponsorFlyer.flyerUrl,
        flyerStoragePath: uploadedSponsorFlyer.flyerStoragePath,
        flyerOriginalName: sponsor.flyer.originalName || null
      });
    }

    const personalizedConfigForStorage = flyerType === 'personalized'
      ? {
          ...resolvedPersonalizedConfig,
          backgroundUrl: uploadedPersonalizedBackground?.flyerUrl || null,
          logoUrl: uploadedPersonalizedLogo?.flyerUrl || null
        }
      : null;

    // Insert program and sponsors atomically.
    let result;
    const client = await pool.connect();
    let transactionStarted = false;
    try {
      await client.query('BEGIN');
      transactionStarted = true;

      result = await client.query(
        `INSERT INTO programs
         (church_id, title, date, start_time, end_time, tracking_mode, data_fields, data_field_config, custom_form_schema, gifting_enabled, total_winners, flyer_type, flyer_url, flyer_storage_path, flyer_original_name, personalized_flyer_config, personalized_background_url, personalized_background_storage_path, personalized_background_original_name, personalized_logo_url, personalized_logo_storage_path, personalized_logo_original_name, sponsor_display_mode, sponsor_expected_attendees, proxy_checkin_enabled, strict_device_fingerprinting)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, $25, $26)
         RETURNING *`,
        [
          churchId,
          programTitle,
          date,
          startTime,
          endTime,
          resolvedTrackingMode,
          JSON.stringify(resolvedDataFields),
          JSON.stringify(resolvedDataFieldConfig),
          JSON.stringify(resolvedCustomFormSchema),
          enableGifting || false,
          numberOfWinners || 0,
          flyerType,
          uploadedFlyer?.flyerUrl || null,
          uploadedFlyer?.flyerStoragePath || null,
          eventFlyer?.originalName || null,
          personalizedConfigForStorage ? JSON.stringify(personalizedConfigForStorage) : null,
          uploadedPersonalizedBackground?.flyerUrl || null,
          uploadedPersonalizedBackground?.flyerStoragePath || null,
          personalizedBackground?.originalName || null,
          uploadedPersonalizedLogo?.flyerUrl || null,
          uploadedPersonalizedLogo?.flyerStoragePath || null,
          personalizedLogo?.originalName || null,
          sponsorDisplayMode,
          normalizedSponsorExpectedAttendees,
          normalizedProxyCheckinEnabled,
          normalizedStrictDeviceFingerprinting
        ]
      );

      const program = result.rows[0];

      for (const sponsor of uploadedSponsors) {
        await client.query(
          `INSERT INTO event_sponsors
           (program_id, sponsor_name, flyer_url, flyer_storage_path, flyer_original_name, cta_text, cta_link, booth_text, campaign_tag, tier, distribution_percentage, display_order)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
          [
            program.id,
            sponsor.sponsorName,
            sponsor.flyerUrl,
            sponsor.flyerStoragePath,
            sponsor.flyerOriginalName,
            sponsor.ctaText,
            sponsor.ctaLink,
            sponsor.boothText,
            sponsor.campaignTag,
            sponsor.tier,
            sponsor.distributionPercentage,
            sponsor.displayOrder
          ]
        );
      }

      // Generate QR Code URL
      const qrCodeUrl = getPublicScanUrl(program.id);

      // Update program with QR code URL
      await client.query(
        'UPDATE programs SET qr_code_url = $1 WHERE id = $2',
        [qrCodeUrl, program.id]
      );

      await client.query('COMMIT');
      transactionStarted = false;
    } catch (error) {
      if (transactionStarted) {
        await client.query('ROLLBACK');
      }
      if (uploadedFlyer?.flyerStoragePath) {
        deleteEventFlyer(uploadedFlyer.flyerStoragePath).catch(deleteError => {
          console.error('Flyer cleanup warning:', deleteError.message);
        });
      }
      if (uploadedPersonalizedBackground?.flyerStoragePath) {
        deleteEventFlyer(uploadedPersonalizedBackground.flyerStoragePath).catch(deleteError => {
          console.error('Personalized flyer cleanup warning:', deleteError.message);
        });
      }
      if (uploadedPersonalizedLogo?.flyerStoragePath) {
        deleteEventFlyer(uploadedPersonalizedLogo.flyerStoragePath).catch(deleteError => {
          console.error('Personalized logo cleanup warning:', deleteError.message);
        });
      }
      uploadedSponsors.forEach(sponsor => {
        if (sponsor.flyerStoragePath) {
          deleteEventFlyer(sponsor.flyerStoragePath).catch(deleteError => {
            console.error('Sponsor flyer cleanup warning:', deleteError.message);
          });
        }
      });
      throw error;
    } finally {
      client.release();
    }

    const program = result.rows[0];

    const qrCodeUrl = getPublicScanUrl(program.id);

    // Generate QR code image as base64
    const qrCodeImage = await QRCode.toDataURL(qrCodeUrl);

    res.status(201).json({
      message: 'Program created successfully',
      program: {
        id: program.id,
        title: program.title,
        date: program.date,
        startTime: program.start_time,
        endTime: program.end_time,
        trackingMode: program.tracking_mode,
        dataFields: program.data_fields,
        giftingEnabled: program.gifting_enabled,
        totalWinners: program.total_winners,
        flyerType: program.flyer_type,
        personalizedFlyerConfig: program.personalized_flyer_config,
        personalizedBackgroundUrl: program.personalized_background_url,
      personalizedLogoUrl: program.personalized_logo_url,
      flyerUrl: program.flyer_url,
      sponsorDisplayMode: program.sponsor_display_mode,
      sponsorExpectedAttendees: program.sponsor_expected_attendees,
      proxyCheckinEnabled: program.proxy_checkin_enabled || false,
      strictDeviceFingerprinting: program.strict_device_fingerprinting !== false,
      sponsors: uploadedSponsors.map((sponsor, index) => ({
          id: index,
          sponsorName: sponsor.sponsorName,
          flyerUrl: sponsor.flyerUrl,
          ctaText: sponsor.ctaText,
          ctaLink: sponsor.ctaLink,
          boothText: sponsor.boothText,
          campaignTag: sponsor.campaignTag,
          tier: sponsor.tier,
          distributionPercentage: sponsor.distributionPercentage
        })),
        qrCodeUrl: qrCodeUrl,
        qrCodeImage: qrCodeImage,
        isActive: program.is_active,
        totalScans: program.total_scans
      }
    });
  } catch (error) {
    const described = describeCreateProgramError(error);
    if (described.status >= 500) console.error('Create program error:', error);
    const body = { error: described.error };
    if (described.field) body.field = described.field;
    res.status(described.status).json(body);
  }
};

/* ---------------- Edit an event ---------------- */

const pad2 = (value) => String(value).padStart(2, '0');
// DATE columns come back as Date objects at local midnight; the form wants YYYY-MM-DD.
const toDateInput = (value) => {
  if (!value) return '';
  if (value instanceof Date) return `${value.getFullYear()}-${pad2(value.getMonth() + 1)}-${pad2(value.getDate())}`;
  return String(value).slice(0, 10);
};
const toTimeInput = (value) => String(value || '').slice(0, 5);

// Once anyone has checked in, the parts of the event their check-in depended on are locked.
const countProgramCheckins = async (db, programId, totalScans) => {
  const result = await db.query('SELECT COUNT(*)::int AS count FROM attendees WHERE program_id = $1', [programId]);
  return Math.max(Number(result.rows[0]?.count || 0), Number(totalScans || 0));
};

const getActiveSponsorRows = async (db, programId) => {
  const result = await db.query(
    `SELECT * FROM event_sponsors
     WHERE program_id = $1 AND is_active = true
     ORDER BY display_order ASC, created_at ASC`,
    [programId]
  );
  return result.rows;
};

const mapProgramForEdit = (program, sponsorRows, checkinsCount) => ({
  id: program.id,
  title: program.title,
  date: toDateInput(program.date),
  startTime: toTimeInput(program.start_time),
  endTime: toTimeInput(program.end_time),
  trackingMode: program.tracking_mode,
  dataFields: program.data_fields || {},
  dataFieldConfig: normalizeFieldConfig(program.data_field_config || {}),
  customFormSchema: program.custom_form_schema || [],
  giftingEnabled: program.gifting_enabled === true,
  totalWinners: Number(program.total_winners || 0),
  winnersSelected: Number(program.winners_selected || 0),
  flyerType: program.flyer_type || 'standard',
  flyerUrl: program.flyer_url || null,
  flyerOriginalName: program.flyer_original_name || null,
  personalizedFlyerConfig: program.personalized_flyer_config || null,
  personalizedBackgroundUrl: program.personalized_background_url || null,
  personalizedBackgroundOriginalName: program.personalized_background_original_name || null,
  personalizedLogoUrl: program.personalized_logo_url || null,
  personalizedLogoOriginalName: program.personalized_logo_original_name || null,
  sponsorDisplayMode: program.sponsor_display_mode || 'carousel',
  sponsorExpectedAttendees: program.sponsor_expected_attendees,
  proxyCheckinEnabled: program.proxy_checkin_enabled === true,
  strictDeviceFingerprinting: program.strict_device_fingerprinting !== false,
  isActive: program.is_active !== false,
  checkinsCount,
  locked: checkinsCount > 0,
  sponsors: sponsorRows.map((row) => ({
    id: row.id,
    sponsorName: row.sponsor_name,
    flyerUrl: row.flyer_url,
    flyerOriginalName: row.flyer_original_name,
    ctaText: row.cta_text,
    ctaLink: row.cta_link,
    boothText: row.booth_text || '',
    campaignTag: row.campaign_tag || '',
    tier: row.tier || '',
    distributionPercentage: row.distribution_percentage,
    clickCount: Number(row.click_count || 0)
  }))
});

// Get everything the Edit Event page needs (protected)
exports.getProgramForEdit = async (req, res) => {
  try {
    const result = await pool.query('SELECT * FROM programs WHERE id = $1 AND church_id = $2', [req.params.id, req.churchId]);
    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Event not found.' });
    }
    const program = result.rows[0];
    const [checkinsCount, sponsorRows] = await Promise.all([
      countProgramCheckins(pool, program.id, program.total_scans),
      getActiveSponsorRows(pool, program.id)
    ]);
    return res.json({ program: mapProgramForEdit(program, sponsorRows, checkinsCount) });
  } catch (error) {
    console.error('Get program for edit error:', error);
    return res.status(500).json({ error: 'We could not load this event. Please try again.' });
  }
};

// Sponsors sent from the Edit page: existing ones carry their id and only send a flyer when it changed.
const normalizeSponsorsForUpdate = (sponsors, displayMode, existingById) => {
  if (!Array.isArray(sponsors)) throw new Error('Sponsors must be an array');
  const seen = new Set();
  const normalized = sponsors
    .filter((sponsor) => sponsor && typeof sponsor === 'object')
    .map((sponsor, index) => {
      const id = sponsor.id ? String(sponsor.id) : null;
      if (id && (!existingById.has(id) || seen.has(id))) {
        const missing = new Error('SPONSOR_NOT_FOUND');
        missing.code = 'SPONSOR_NOT_FOUND';
        throw missing;
      }
      if (id) seen.add(id);
      const percentage = sponsor.distributionPercentage === '' || sponsor.distributionPercentage === null || sponsor.distributionPercentage === undefined
        ? null
        : Number(sponsor.distributionPercentage);
      if (displayMode === 'distribution' && (!Number.isInteger(percentage) || percentage < 1 || percentage > 100)) {
        throw new Error('Each distribution sponsor must have a percentage between 1 and 100');
      }
      if (!id && !sponsor.flyer?.dataUrl) throw new Error('Each sponsor needs a flyer image');
      return {
        id,
        sponsorName: cleanRequiredText(sponsor.sponsorName, 'Sponsor name'),
        ctaText: cleanRequiredText(sponsor.ctaText || 'Learn More', 'Sponsor CTA text', 80),
        ctaLink: normalizeSponsorUrl(sponsor.ctaLink),
        boothText: cleanOptionalText(sponsor.boothText, 160),
        campaignTag: cleanOptionalText(sponsor.campaignTag, 160),
        tier: displayMode === 'carousel' ? cleanOptionalText(sponsor.tier, 120) : null,
        distributionPercentage: displayMode === 'distribution' ? percentage : null,
        displayOrder: index,
        flyer: sponsor.flyer?.dataUrl ? sponsor.flyer : null
      };
    });
  if (normalized.length > 12) throw new Error('You can add up to 12 sponsors per program');
  if (displayMode === 'distribution' && normalized.length > 0) {
    const total = normalized.reduce((sum, sponsor) => sum + sponsor.distributionPercentage, 0);
    if (total !== 100) throw new Error('Sponsor distribution percentages must add up to exactly 100');
  }
  return normalized;
};

// Save changes to an event (protected). The QR code and links never change.
exports.updateProgram = async (req, res) => {
  const newUploads = [];
  try {
    const result = await pool.query('SELECT * FROM programs WHERE id = $1 AND church_id = $2', [req.params.id, req.churchId]);
    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Event not found.' });
    }
    const existing = result.rows[0];
    const body = req.body || {};
    const checkinsCount = await countProgramCheckins(pool, existing.id, existing.total_scans);
    const locked = checkinsCount > 0;

    const title = typeof body.programTitle === 'string' ? body.programTitle.trim() : '';
    if (!title) return res.status(400).json({ error: 'Give your event a name.', field: 'programTitle' });
    if (title.length > 255) return res.status(400).json({ error: 'Keep the event name under 255 characters.', field: 'programTitle' });

    // Locked once guests have checked in: date, start time, check-in method and the form.
    const date = locked ? toDateInput(existing.date) : String(body.date || '');
    const startTime = locked ? toTimeInput(existing.start_time) : String(body.startTime || '');
    const endTime = String(body.endTime || '');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(new Date(`${date}T00:00:00Z`).getTime())) {
      return res.status(400).json({ error: 'Pick a valid date.', field: 'date' });
    }
    if (!TIME_PATTERN.test(startTime)) return res.status(400).json({ error: 'Pick a valid start time.', field: 'startTime' });
    if (!TIME_PATTERN.test(endTime)) return res.status(400).json({ error: 'Pick a valid end time.', field: 'endTime' });
    if (endTime.slice(0, 5) <= startTime.slice(0, 5)) {
      return res.status(400).json({ error: 'End time must be after the start time.', field: 'endTime' });
    }

    // One exception to the lock: a Count only event can switch to Collect data even after check-ins
    // (one way only), so names can be collected and an RSVP form linked mid-event. Check-ins so far
    // stay in the total; guests who check in from now on fill in the form. The form is set in the
    // same save. Collect data never switches back, since that would drop the names collected.
    const switchingToCollect = locked
      && existing.tracking_mode === 'count-only'
      && body.trackingMode === 'collect-data';
    const formLocked = locked && !switchingToCollect;
    const trackingMode = switchingToCollect
      ? 'collect-data'
      : (locked ? existing.tracking_mode : (body.trackingMode === 'collect-data' ? 'collect-data' : 'count-only'));
    const collect = trackingMode === 'collect-data';
    let dataFields = formLocked ? (existing.data_fields || {}) : (collect ? { ...(body.dataFields || {}) } : {});
    const dataFieldConfig = formLocked ? normalizeFieldConfig(existing.data_field_config || {}) : normalizeFieldConfig(body.dataFieldConfig || {});
    const customFormSchema = formLocked ? (existing.custom_form_schema || []) : (collect ? normalizeCustomFieldSchema(body.customFormSchema || []) : []);
    if (switchingToCollect && !Object.values(dataFields).some(Boolean) && customFormSchema.length === 0) {
      return res.status(400).json({ error: 'Add at least one field for guests to fill in, such as Full Name.', field: 'dataFields' });
    }

    const flyerType = normalizeFlyerType(body.flyerType);
    const personalizedConfig = normalizePersonalizedFlyerConfig(body.personalizedFlyerConfig || {});
    if (flyerType === 'personalized') {
      if (!collect) {
        return res.status(400).json({ error: 'The personalized flyer needs Collect details, since it uses names.', field: 'messages' });
      }
      if (!dataFields.fullName) {
        if (formLocked) {
          return res.status(400).json({ error: "The personalized flyer needs guests' names, but this form doesn't ask for them and can't change now.", field: 'messages' });
        }
        dataFields = { ...dataFields, fullName: true };
      }
      if (!personalizedConfig.template) {
        return res.status(400).json({ error: 'Add at least one message for the personalized flyer.', field: 'messages' });
      }
    }

    const enableGifting = collect && body.enableGifting === true;
    const winnersSelected = Number(existing.winners_selected || 0);
    let totalWinners = 0;
    if (enableGifting) {
      totalWinners = Number(body.numberOfWinners);
      if (!Number.isInteger(totalWinners) || totalWinners < 1 || totalWinners > 1000) {
        return res.status(400).json({ error: 'Choose between 1 and 1,000 gift winners.', field: 'numberOfWinners' });
      }
      if (totalWinners < winnersSelected) {
        return res.status(400).json({
          error: `${winnersSelected} ${winnersSelected === 1 ? 'winner has' : 'winners have'} already been drawn, so you can't choose fewer than ${winnersSelected}.`,
          field: 'numberOfWinners'
        });
      }
    }

    const sponsorDisplayMode = normalizeSponsorDisplayMode(body.sponsorDisplayMode);
    const existingSponsors = await getActiveSponsorRows(pool, existing.id);
    const existingById = new Map(existingSponsors.map((row) => [String(row.id), row]));
    const sponsors = normalizeSponsorsForUpdate(body.sponsors || [], sponsorDisplayMode, existingById);
    const expectedAttendees = sponsorDisplayMode === 'distribution' && sponsors.length > 0 ? Number(body.sponsorExpectedAttendees) : null;
    if (sponsorDisplayMode === 'distribution' && sponsors.length > 0 && (!Number.isInteger(expectedAttendees) || expectedAttendees < 1)) {
      return res.status(400).json({ error: 'Enter how many guests you expect, so sponsor cards can be shared out.', field: 'sponsorExpectedAttendees' });
    }

    // Upload new images first; nothing is saved if any upload fails.
    const upload = async (dataUrl, folder) => {
      const uploaded = await uploadEventFlyer({ churchId: req.churchId, dataUrl, ...(folder ? { folder } : {}) });
      newUploads.push(uploaded.flyerStoragePath);
      return uploaded;
    };
    const oldPathsToDelete = [];

    let flyer = { url: existing.flyer_url, path: existing.flyer_storage_path, name: existing.flyer_original_name };
    if (flyerType === 'standard' && body.eventFlyer?.dataUrl) {
      const uploaded = await upload(body.eventFlyer.dataUrl);
      if (flyer.path) oldPathsToDelete.push(flyer.path);
      flyer = { url: uploaded.flyerUrl, path: uploaded.flyerStoragePath, name: body.eventFlyer.originalName || null };
    } else if (body.removeEventFlyer === true) {
      if (flyer.path) oldPathsToDelete.push(flyer.path);
      flyer = { url: null, path: null, name: null };
    }

    const replaceImage = async (payload, remove, prefix) => {
      let image = {
        url: existing[`${prefix}_url`],
        path: existing[`${prefix}_storage_path`],
        name: existing[`${prefix}_original_name`]
      };
      if (flyerType === 'personalized' && payload?.dataUrl) {
        const uploaded = await upload(payload.dataUrl);
        if (image.path) oldPathsToDelete.push(image.path);
        image = { url: uploaded.flyerUrl, path: uploaded.flyerStoragePath, name: payload.originalName || null };
      } else if (remove === true) {
        if (image.path) oldPathsToDelete.push(image.path);
        image = { url: null, path: null, name: null };
      }
      return image;
    };
    const background = await replaceImage(body.personalizedBackground, body.removePersonalizedBackground, 'personalized_background');
    const logo = await replaceImage(body.personalizedLogo, body.removePersonalizedLogo, 'personalized_logo');

    for (const sponsor of sponsors) {
      if (sponsor.flyer?.dataUrl) {
        const uploaded = await upload(sponsor.flyer.dataUrl, 'sponsors');
        sponsor.newFlyer = { url: uploaded.flyerUrl, path: uploaded.flyerStoragePath, name: sponsor.flyer.originalName || null };
        const previous = sponsor.id ? existingById.get(sponsor.id) : null;
        if (previous?.flyer_storage_path) oldPathsToDelete.push(previous.flyer_storage_path);
      }
    }

    const personalizedForStorage = flyerType === 'personalized'
      ? { ...personalizedConfig, backgroundUrl: background.url || null, logoUrl: logo.url || null }
      : null;
    const keptIds = new Set(sponsors.filter((sponsor) => sponsor.id).map((sponsor) => sponsor.id));

    const client = await pool.connect();
    let updated;
    try {
      await client.query('BEGIN');
      const updateResult = await client.query(
        `UPDATE programs SET
           title = $1, date = $2, start_time = $3, end_time = $4, tracking_mode = $5,
           data_fields = $6, data_field_config = $7, custom_form_schema = $8::jsonb,
           gifting_enabled = $9, total_winners = $10, flyer_type = $11,
           flyer_url = $12, flyer_storage_path = $13, flyer_original_name = $14,
           personalized_flyer_config = $15,
           personalized_background_url = $16, personalized_background_storage_path = $17, personalized_background_original_name = $18,
           personalized_logo_url = $19, personalized_logo_storage_path = $20, personalized_logo_original_name = $21,
           sponsor_display_mode = $22, sponsor_expected_attendees = $23,
           proxy_checkin_enabled = $24, strict_device_fingerprinting = $25
         WHERE id = $26 AND church_id = $27
         RETURNING *`,
        [
          title, date, startTime, endTime, trackingMode,
          JSON.stringify(dataFields), JSON.stringify(dataFieldConfig), JSON.stringify(customFormSchema),
          enableGifting, totalWinners, flyerType,
          flyer.url, flyer.path, flyer.name,
          personalizedForStorage ? JSON.stringify(personalizedForStorage) : null,
          background.url, background.path, background.name,
          logo.url, logo.path, logo.name,
          sponsorDisplayMode, expectedAttendees,
          collect && body.proxyCheckinEnabled === true,
          !collect || body.strictDeviceFingerprinting !== false,
          existing.id, req.churchId
        ]
      );
      updated = updateResult.rows[0];

      for (const sponsor of sponsors) {
        if (sponsor.id) {
          await client.query(
            `UPDATE event_sponsors SET
               sponsor_name = $1, cta_text = $2, cta_link = $3, booth_text = $4, campaign_tag = $5, tier = $6,
               distribution_percentage = $7, display_order = $8,
               flyer_url = COALESCE($9, flyer_url), flyer_storage_path = COALESCE($10, flyer_storage_path),
               flyer_original_name = COALESCE($11, flyer_original_name),
               updated_at = CURRENT_TIMESTAMP
             WHERE id = $12 AND program_id = $13`,
            [
              sponsor.sponsorName, sponsor.ctaText, sponsor.ctaLink, sponsor.boothText, sponsor.campaignTag, sponsor.tier,
              sponsor.distributionPercentage, sponsor.displayOrder,
              sponsor.newFlyer?.url || null, sponsor.newFlyer?.path || null, sponsor.newFlyer?.name || null,
              sponsor.id, existing.id
            ]
          );
        } else {
          await client.query(
            `INSERT INTO event_sponsors
             (program_id, sponsor_name, flyer_url, flyer_storage_path, flyer_original_name, cta_text, cta_link, booth_text, campaign_tag, tier, distribution_percentage, display_order)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
            [
              existing.id, sponsor.sponsorName, sponsor.newFlyer.url, sponsor.newFlyer.path, sponsor.newFlyer.name,
              sponsor.ctaText, sponsor.ctaLink, sponsor.boothText, sponsor.campaignTag, sponsor.tier,
              sponsor.distributionPercentage, sponsor.displayOrder
            ]
          );
        }
      }
      // Removed sponsors are hidden, not deleted, so their click history stays in your reports.
      const removedIds = existingSponsors.map((row) => String(row.id)).filter((id) => !keptIds.has(id));
      if (removedIds.length > 0) {
        await client.query(
          'UPDATE event_sponsors SET is_active = false, updated_at = CURRENT_TIMESTAMP WHERE program_id = $1 AND id = ANY($2::uuid[])',
          [existing.id, removedIds]
        );
      }
      await client.query('COMMIT');
    } catch (dbError) {
      await client.query('ROLLBACK').catch(() => {});
      throw dbError;
    } finally {
      client.release();
    }

    // Saved: the replaced images are no longer used anywhere.
    newUploads.length = 0;
    oldPathsToDelete.forEach((path) => {
      deleteEventFlyer(path).catch((deleteError) => console.error('Old image cleanup warning:', deleteError.message));
    });

    const [freshCheckins, sponsorRows] = await Promise.all([
      countProgramCheckins(pool, updated.id, updated.total_scans),
      getActiveSponsorRows(pool, updated.id)
    ]);
    return res.json({ program: mapProgramForEdit(updated, sponsorRows, freshCheckins) });
  } catch (error) {
    newUploads.forEach((path) => {
      deleteEventFlyer(path).catch((deleteError) => console.error('Image cleanup warning:', deleteError.message));
    });
    if (error.code === 'SPONSOR_NOT_FOUND') {
      return res.status(409).json({ error: 'A sponsor on this page was changed elsewhere. Refresh the page and try again.', field: 'sponsors' });
    }
    const described = describeCreateProgramError(error, 'We could not save your changes. Please try again.');
    if (described.status >= 500) console.error('Update program error:', error);
    const payload = { error: described.error };
    if (described.field) payload.field = described.field;
    return res.status(described.status).json(payload);
  }
};

// Get all programs for a church
exports.getPrograms = async (req, res) => {
  try {
    const churchId = req.churchId;

    const result = await pool.query(
      `SELECT * FROM programs WHERE church_id = $1 ORDER BY date DESC, start_time DESC`,
      [churchId]
    );

    const programs = result.rows.map(program => ({
      id: program.id,
      title: program.title,
      date: program.date,
      startTime: program.start_time,
      endTime: program.end_time,
      trackingMode: program.tracking_mode,
      dataFields: program.data_fields,
      giftingEnabled: program.gifting_enabled,
      totalWinners: program.total_winners,
      winnersSelected: program.winners_selected,
      flyerType: program.flyer_type || 'standard',
      personalizedFlyerConfig: program.personalized_flyer_config,
      personalizedBackgroundUrl: program.personalized_background_url,
      personalizedLogoUrl: program.personalized_logo_url,
      flyerUrl: program.flyer_url,
      sponsorDisplayMode: program.sponsor_display_mode || 'carousel',
      sponsorExpectedAttendees: program.sponsor_expected_attendees,
      proxyCheckinEnabled: program.proxy_checkin_enabled || false,
      strictDeviceFingerprinting: program.strict_device_fingerprinting !== false,
      qrCodeUrl: getPublicScanUrl(program.id),
      isActive: program.is_active,
      status: getProgramStatus(program),
      totalScans: program.total_scans,
      createdAt: program.created_at
    }));

    res.json({ programs });
  } catch (error) {
    console.error('Get programs error:', error);
    res.status(500).json({ error: 'Server error fetching programs' });
  }
};

// Get dashboard bootstrap data in one request
exports.getDashboardBootstrap = async (req, res) => {
  try {
    const churchId = req.churchId;
    const { startDate, endDate, today } = req.query;

    const [church, unreadCount, stats] = await Promise.all([
      getChurchProfile(churchId),
      getUnreadCountForChurch(churchId),
      buildDashboardStatsPayload(churchId, startDate, endDate, today)
    ]);

    if (!church) {
      return res.status(404).json({ error: 'Church not found' });
    }

    return res.json({ church, unreadCount, stats });
  } catch (error) {
    console.error('Get dashboard bootstrap error:', error);
    return res.status(500).json({ error: 'Server error fetching dashboard bootstrap' });
  }
};

// Get single program details
exports.getProgramById = async (req, res) => {
  try {
    const { id } = req.params;
    const churchId = req.churchId;

    const result = await pool.query(
      'SELECT * FROM programs WHERE id = $1 AND church_id = $2',
      [id, churchId]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Program not found' });
    }

    const program = result.rows[0];

    // Get attendees count
    const attendeesResult = await pool.query(
      'SELECT COUNT(*) FROM attendees WHERE program_id = $1',
      [id]
    );

    // Get first timers count
    const firstTimersResult = await pool.query(
      'SELECT COUNT(*) FROM attendees WHERE program_id = $1 AND first_timer = true',
      [id]
    );

    // Get winners gifted count
    const winnersGiftedResult = await pool.query(
      'SELECT COUNT(*) FROM attendees WHERE program_id = $1 AND is_winner = true AND is_gifted = true',
      [id]
    );

    const linkedPreEventResult = await pool.query(
      'SELECT COUNT(*) FROM pre_events WHERE program_id = $1',
      [id]
    );

    const sharedDeviceCheckins = await getSharedDeviceCheckins(pool, id);

    res.json({
      id: program.id,
      title: program.title,
      date: program.date,
      startTime: program.start_time,
      endTime: program.end_time,
      trackingMode: program.tracking_mode,
      dataFields: program.data_fields,
      giftingEnabled: program.gifting_enabled,
      totalWinners: program.total_winners,
      winnersSelected: program.winners_selected,
      winnersGifted: parseInt(winnersGiftedResult.rows[0].count),
      flyerType: program.flyer_type || 'standard',
      personalizedFlyerConfig: program.personalized_flyer_config,
      personalizedBackgroundUrl: program.personalized_background_url,
      personalizedLogoUrl: program.personalized_logo_url,
      flyerUrl: program.flyer_url,
      sponsorDisplayMode: program.sponsor_display_mode || 'carousel',
      sponsorExpectedAttendees: program.sponsor_expected_attendees,
      proxyCheckinEnabled: program.proxy_checkin_enabled || false,
      strictDeviceFingerprinting: program.strict_device_fingerprinting !== false,
      qrCodeUrl: getPublicScanUrl(program.id),
      isActive: program.is_active,
      totalScans: program.total_scans,
      attendeesCount: parseInt(attendeesResult.rows[0].count),
      firstTimersCount: parseInt(firstTimersResult.rows[0].count),
      sharedDeviceCheckins,
      linkedPreEventCount: parseInt(linkedPreEventResult.rows[0].count, 10)
    });
  } catch (error) {
    console.error('Get program error:', error);
    res.status(500).json({ error: 'Server error fetching program' });
  }
};

// Get program detail bootstrap data in one request
exports.getProgramDetailBootstrap = async (req, res) => {
  try {
    const { id } = req.params;
    const churchId = req.churchId;

    const [church, unreadCount, programResult] = await Promise.all([
      getChurchProfile(churchId),
      getUnreadCountForChurch(churchId),
      pool.query(
        'SELECT * FROM programs WHERE id = $1 AND church_id = $2',
        [id, churchId]
      )
    ]);

    if (!church) {
      return res.status(404).json({ error: 'Church not found' });
    }

    if (programResult.rows.length === 0) {
      return res.status(404).json({ error: 'Program not found' });
    }

    const program = programResult.rows[0];
    const isCountOnly = program.tracking_mode === 'count-only';

    const [
      attendeesCountResult,
      firstTimersResult,
      winnersGiftedResult,
      attendeesResult,
      attendanceData,
      countOnlyStats,
      countOnlyScansResult,
      sharedDeviceCheckins,
      linkedPreEventResult
    ] = await Promise.all([
      pool.query('SELECT COUNT(*) FROM attendees WHERE program_id = $1', [id]),
      pool.query('SELECT COUNT(*) FROM attendees WHERE program_id = $1 AND first_timer = true', [id]),
      pool.query('SELECT COUNT(*) FROM attendees WHERE program_id = $1 AND is_winner = true AND is_gifted = true', [id]),
      pool.query(
        `SELECT *
         FROM attendees
         WHERE program_id = $1
           AND status = 'checked_in'
         ORDER BY COALESCE(checked_in_at, scan_time) DESC`,
        [id]
      ),
      buildAttendanceOverTimePayload(id, program),
      isCountOnly ? buildCountOnlyStatsPayload(id) : Promise.resolve(null),
      isCountOnly
        ? pool.query(
            `SELECT id, gender, first_timer, scan_time
             FROM scans
             WHERE program_id = $1
             ORDER BY scan_time DESC`,
            [id]
          )
        : Promise.resolve({ rows: [] }),
      getSharedDeviceCheckins(pool, id),
      pool.query('SELECT COUNT(*) FROM pre_events WHERE program_id = $1', [id])
    ]);

    return res.json({
      church,
      unreadCount,
      program: mapProgramDetail(program, {
        attendeesCount: parseInt(attendeesCountResult.rows[0].count, 10),
        firstTimersCount: parseInt(firstTimersResult.rows[0].count, 10),
        winnersGifted: parseInt(winnersGiftedResult.rows[0].count, 10),
        sharedDeviceCheckins,
        linkedPreEventCount: parseInt(linkedPreEventResult.rows[0].count, 10)
      }),
      attendees: attendeesResult.rows.map(mapAttendee),
      attendanceData,
      countOnlyStats,
      countOnlyScans: countOnlyScansResult.rows.map(mapScan)
    });
  } catch (error) {
    console.error('Get program detail bootstrap error:', error);
    return res.status(500).json({ error: 'Server error fetching program detail bootstrap' });
  }
};

exports.updateStrictDeviceFingerprinting = async (req, res) => {
  try {
    const { id } = req.params;
    const churchId = req.churchId;
    const { strictDeviceFingerprinting } = req.body;

    if (typeof strictDeviceFingerprinting !== 'boolean') {
      return res.status(400).json({ error: 'Strict device fingerprinting value is required' });
    }

    const result = await pool.query(
      `UPDATE programs
       SET strict_device_fingerprinting = $1
       WHERE id = $2 AND church_id = $3 AND tracking_mode = 'collect-data'
       RETURNING id, strict_device_fingerprinting`,
      [strictDeviceFingerprinting, id, churchId]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Collect-data program not found' });
    }

    return res.json({
      success: true,
      strictDeviceFingerprinting: result.rows[0].strict_device_fingerprinting !== false
    });
  } catch (error) {
    console.error('Update strict device fingerprinting error:', error);
    return res.status(500).json({
      error: error.message || 'Server error updating device fingerprinting setting'
    });
  }
};

// Stop program (disable QR code)
exports.stopProgram = async (req, res) => {
  try {
    const { id } = req.params;
    const churchId = req.churchId;

    const result = await pool.query(
      'UPDATE programs SET is_active = false WHERE id = $1 AND church_id = $2 RETURNING *',
      [id, churchId]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Program not found' });
    }

    res.json({ message: 'Program stopped successfully' });
  } catch (error) {
    console.error('Stop program error:', error);
    res.status(500).json({ error: 'Server error stopping program' });
  }
};

// Get attendees for a program
exports.getAttendees = async (req, res) => {
  try {
    const { id } = req.params;
    const churchId = req.churchId;

    // Verify program belongs to church
    const programCheck = await pool.query(
      'SELECT id FROM programs WHERE id = $1 AND church_id = $2',
      [id, churchId]
    );

    if (programCheck.rows.length === 0) {
      return res.status(404).json({ error: 'Program not found' });
    }

    const result = await pool.query(
      `SELECT *
       FROM attendees
       WHERE program_id = $1
         AND status = 'checked_in'
       ORDER BY COALESCE(checked_in_at, scan_time) DESC`,
      [id]
    );

    const attendees = result.rows.map(mapAttendee);

    res.json({ attendees });
  } catch (error) {
    console.error('Get attendees error:', error);
    res.status(500).json({ error: 'Server error fetching attendees' });
  }
};

exports.addManualAttendee = async (req, res) => {
  const client = await pool.connect();
  let transactionStarted = false;

  try {
    const { id } = req.params;
    const churchId = req.churchId;
    const formData = req.body.formData || {};

    await client.query('BEGIN');
    transactionStarted = true;

    const programResult = await client.query(
      'SELECT * FROM programs WHERE id = $1 AND church_id = $2',
      [id, churchId]
    );

    if (programResult.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Program not found' });
    }

    const program = programResult.rows[0];
    const dataFields = program.data_fields || {};

    if (!program.is_active) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'This program is no longer active' });
    }

    if (program.tracking_mode !== 'collect-data') {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'Manual attendee entry is only available for collect-data programs' });
    }

    const cleanText = (value) => (typeof value === 'string' ? value.trim() : '');
    const errors = {};

    if (dataFields.fullName && !cleanText(formData.fullName)) errors.fullName = 'Full name is required';
    if (dataFields.emailAddress) {
      if (!normalizeCollectedEmail(formData.emailAddress)) errors.emailAddress = 'Email address is required';
      else if (!isValidCollectedEmail(formData.emailAddress)) errors.emailAddress = 'Enter a valid email address';
    }
    if (dataFields.school && !cleanText(formData.school)) errors.school = 'School is required';
    if (dataFields.link && !normalizeUrlField(formData.linkUrl || formData.link)) errors.linkUrl = 'Enter a valid link starting with http:// or https://';
    if (dataFields.textarea && !cleanText(formData.textareaResponse)) errors.textareaResponse = 'Response is required';
    if (dataFields.phoneNumber && !cleanText(formData.phoneNumber)) errors.phoneNumber = 'Phone number is required';
    if (dataFields.address && !cleanText(formData.address)) errors.address = 'Address is required';
    if (dataFields.department && !cleanText(formData.department)) errors.department = 'Department is required';
    if (dataFields.sex && !cleanText(formData.sex)) errors.sex = 'Please select gender';

    const age = formData.age === '' || formData.age === null || formData.age === undefined
      ? null
      : Number(formData.age);

    if (dataFields.age && age !== null && (!Number.isInteger(age) || age < 0 || age > 130)) {
      errors.age = 'Age must be a valid number';
    }

    const customValidation = validateCustomResponses(program.custom_form_schema || [], formData.customResponses || {});
    Object.assign(errors, customValidation.errors);

    if (Object.keys(errors).length > 0) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'Please complete the required attendee fields', errors });
    }

    let isWinner = false;

    if (program.gifting_enabled && program.winners_selected < program.total_winners) {
      isWinner = Math.random() > 0.5;

      if (isWinner) {
        await client.query(
          'UPDATE programs SET winners_selected = winners_selected + 1 WHERE id = $1',
          [id]
        );
      }
    }

    const deviceFingerprint = `manual-${id}-${Date.now()}-${crypto.randomBytes(8).toString('hex')}`;
    const firstTimer = Boolean(formData.firstTimer);
    const sex = cleanText(formData.sex) || null;
    const emailAddress = dataFields.emailAddress ? normalizeCollectedEmail(formData.emailAddress) : null;
    const school = dataFields.school ? cleanText(formData.school) : null;
    const linkUrl = dataFields.link ? normalizeUrlField(formData.linkUrl || formData.link) : null;
    const textareaResponse = dataFields.textarea ? cleanText(formData.textareaResponse).slice(0, 5000) : null;

    const scanResult = await client.query(
      `INSERT INTO scans
       (program_id, device_fingerprint, gender, first_timer)
       VALUES ($1, $2, $3, $4)
       RETURNING id`,
      [id, deviceFingerprint, sex ? sex.toLowerCase() : null, firstTimer]
    );

    const updatedProgram = await client.query(
      'UPDATE programs SET total_scans = total_scans + 1 WHERE id = $1 RETURNING total_scans',
      [id]
    );

    const attendeeResult = await client.query(
      `INSERT INTO attendees
       (program_id, full_name, email_address, school, link_url, textarea_response, phone_number, address, first_timer, department, fellowship, age, sex, is_winner, device_fingerprint, scan_id, status, registration_type, checked_in_at, attendance_mode, custom_responses)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, 'checked_in', 'manual', CURRENT_TIMESTAMP, 'physical', $17::jsonb)
       RETURNING *`,
      [
        id,
        cleanText(formData.fullName) || null,
        emailAddress,
        school,
        linkUrl,
        textareaResponse,
        cleanText(formData.phoneNumber) || null,
        cleanText(formData.address) || null,
        firstTimer,
        cleanText(formData.department) || null,
        cleanText(formData.fellowship) || null,
        age,
        sex,
        isWinner,
        deviceFingerprint,
        scanResult.rows[0].id,
        JSON.stringify(customValidation.values)
      ]
    );

    const attendeeStats = await client.query(
      `SELECT
        COUNT(*) as total,
        COUNT(CASE WHEN sex = 'Male' THEN 1 END) as male_count,
        COUNT(CASE WHEN sex = 'Female' THEN 1 END) as female_count,
        COUNT(CASE WHEN first_timer = true THEN 1 END) as first_timer_count
       FROM attendees WHERE program_id = $1`,
      [id]
    );

    await client.query('COMMIT');
    transactionStarted = false;

    const totalScans = parseInt(updatedProgram.rows[0].total_scans, 10);
    const attendee = mapAttendee(attendeeResult.rows[0]);
    const stats = {
      attendeeMaleCount: parseInt(attendeeStats.rows[0].male_count, 10),
      attendeeFemaleCount: parseInt(attendeeStats.rows[0].female_count, 10),
      attendeeFirstTimerCount: parseInt(attendeeStats.rows[0].first_timer_count, 10),
      attendeeTotal: parseInt(attendeeStats.rows[0].total, 10)
    };

    const io = req.app.get('io');
    io?.emit(`program-${id}-update`, {
      totalScans,
      ...stats,
      timestamp: new Date()
    });

    return res.status(201).json({
      success: true,
      attendee,
      totalScans,
      isWinner,
      ...stats
    });
  } catch (error) {
    if (transactionStarted) await client.query('ROLLBACK');
    console.error('Manual attendee entry error:', error);
    return res.status(500).json({ error: 'Server error adding manual attendee' });
  } finally {
    client.release();
  }
};

exports.checkInRsvpQr = async (req, res) => {
  try {
    const payload = await checkInRsvpForProgram({
      programId: req.params.id,
      churchId: req.churchId,
      token: req.body.token,
      io: req.app.get('io')
    });
    return res.status(201).json(payload);
  } catch (error) {
    console.error('RSVP QR check-in error:', error);
    return res.status(error.status || 500).json({
      error: error.publicMessage || 'Server error checking in RSVP QR.',
      alreadyCheckedIn: Boolean(error.alreadyCheckedIn),
      ticketTier: error.ticketTier || null,
      guestName: error.alreadyCheckedIn ? (error.guestName || '') : undefined
    });
  }
};

exports.getRsvpScannerLink = async (req, res) => {
  try {
    const { id } = req.params;
    const churchId = req.churchId;

    const result = await pool.query(
      `SELECT p.id, p.church_id, COUNT(pe.id) AS linked_pre_events
       FROM programs p
       LEFT JOIN pre_events pe ON pe.program_id = p.id
       WHERE p.id = $1 AND p.church_id = $2
       GROUP BY p.id, p.church_id`,
      [id, churchId]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Program not found.' });
    }

    if (parseInt(result.rows[0].linked_pre_events, 10) < 1) {
      return res.status(400).json({ error: 'Link a Pre-Event to this live event before creating a scanner link.' });
    }

    const scannerToken = signRsvpScannerPayload({
      programId: Number(result.rows[0].id),
      churchId: Number(result.rows[0].church_id),
      iat: Date.now()
    });

    return res.json({
      scannerToken,
      scannerUrl: getPublicRsvpScannerUrl(scannerToken)
    });
  } catch (error) {
    console.error('Get RSVP scanner link error:', error);
    return res.status(500).json({ error: 'Server error creating RSVP scanner link.' });
  }
};

exports.getPublicRsvpScanner = async (req, res) => {
  try {
    const payload = verifyRsvpScannerToken(req.params.scannerToken);
    if (!payload) {
      return res.status(404).json({ error: 'This RSVP scanner link is invalid.' });
    }

    const result = await pool.query(
      `SELECT p.id, p.title, p.date, p.start_time, p.end_time, p.is_active, p.flyer_url, p.personalized_background_url,
              c.church_name, COUNT(pe.id) AS linked_pre_events,
              (SELECT COUNT(*) FROM attendees a WHERE a.program_id = p.id) AS checked_in_count
       FROM programs p
       JOIN churches c ON c.id = p.church_id
       LEFT JOIN pre_events pe ON pe.program_id = p.id
       WHERE p.id = $1 AND p.church_id = $2
       GROUP BY p.id, c.church_name`,
      [payload.programId, payload.churchId]
    );

    if (result.rows.length === 0 || parseInt(result.rows[0].linked_pre_events, 10) < 1) {
      return res.status(404).json({ error: 'This RSVP scanner link is no longer available.' });
    }

    const program = result.rows[0];
    return res.json({
      program: {
        id: program.id,
        title: program.title,
        date: program.date,
        startTime: program.start_time,
        endTime: program.end_time,
        isActive: program.is_active,
        organizerName: program.church_name,
        flyerUrl: program.flyer_url || program.personalized_background_url || null,
        checkedInCount: parseInt(program.checked_in_count, 10) || 0
      }
    });
  } catch (error) {
    console.error('Get public RSVP scanner error:', error);
    return res.status(500).json({ error: 'Server error loading RSVP scanner.' });
  }
};

exports.publicRsvpScannerCheckIn = async (req, res) => {
  try {
    const payload = verifyRsvpScannerToken(req.params.scannerToken);
    if (!payload) {
      return res.status(404).json({ error: 'This RSVP scanner link is invalid.' });
    }

    const response = await checkInRsvpForProgram({
      programId: payload.programId,
      churchId: payload.churchId,
      token: req.body.token,
      io: req.app.get('io')
    });

    return res.status(201).json(response);
  } catch (error) {
    console.error('Public RSVP scanner check-in error:', error);
    return res.status(error.status || 500).json({
      error: error.publicMessage || 'Server error checking in RSVP QR.',
      alreadyCheckedIn: Boolean(error.alreadyCheckedIn),
      ticketTier: error.ticketTier || null,
      guestName: error.alreadyCheckedIn ? (error.guestName || '') : undefined
    });
  }
};

// Get attendance over time (for chart)
// Uses simple SQL math for 30-minute bucketing (compatible with all PG versions).
// scan_time is TIMESTAMP WITHOUT TIME ZONE — PostgreSQL stores it using the
// session timezone (Africa/Lagos = WAT/UTC+1), so it is already local time.
// No manual offset is needed.
exports.getAttendanceOverTime = async (req, res) => {
  try {
    const { id } = req.params;
    const churchId = req.churchId;

    // Verify program ownership and fetch start/end times
    const programCheck = await pool.query(
      'SELECT id, start_time, end_time FROM programs WHERE id = $1 AND church_id = $2',
      [id, churchId]
    );

    if (programCheck.rows.length === 0) {
      return res.status(404).json({ error: 'Program not found' });
    }

    const program = programCheck.rows[0];

    // 30-minute bucketing — scan_time is already in local time, no offset needed.
    const result = await pool.query(
      `SELECT
        to_char(scan_time, 'HH24') || ':' ||
        CASE
          WHEN EXTRACT(MINUTE FROM scan_time) < 30 THEN '00'
          ELSE '30'
        END AS time_bucket,
        COUNT(*) AS count
      FROM scans
      WHERE program_id = $1
      GROUP BY 1
      ORDER BY 1`,
      [id]
    );

    const buckets = result.rows.map(row => ({
      time: row.time_bucket,
      scans: parseInt(row.count)
    }));

    // Also get the actual min/max scan bucket times so the frontend can
    // extend the chart skeleton to cover all scans (not just the program window).
    const rangeResult = await pool.query(
      `SELECT
        to_char(MIN(scan_time), 'HH24') || ':' ||
        CASE
          WHEN EXTRACT(MINUTE FROM MIN(scan_time)) < 30 THEN '00'
          ELSE '30'
        END AS min_bucket,
        to_char(MAX(scan_time), 'HH24') || ':' ||
        CASE
          WHEN EXTRACT(MINUTE FROM MAX(scan_time)) < 30 THEN '00'
          ELSE '30'
        END AS max_bucket
      FROM scans
      WHERE program_id = $1`,
      [id]
    );

    const scanRange = rangeResult.rows[0];

    // Format start/end times as HH:MM for the frontend skeleton generator
    const formatTime = (t) => {
      const str = typeof t === 'string' ? t : t.toString();
      const parts = str.split(':');
      return `${parts[0].padStart(2, '0')}:${parts[1].padStart(2, '0')}`;
    };

    console.log(`📊 Chart data: program=${id}, buckets=${buckets.length}, start=${formatTime(program.start_time)}, end=${formatTime(program.end_time)}, scanRange=${scanRange.min_bucket}-${scanRange.max_bucket}`);

    res.json({
      buckets,
      startTime: formatTime(program.start_time),
      endTime: formatTime(program.end_time),
      scanRangeStart: scanRange.min_bucket || null,
      scanRangeEnd: scanRange.max_bucket || null
    });
  } catch (error) {
    console.error('Get attendance over time error:', error);
    res.status(500).json({ error: 'Server error fetching attendance data' });
  }
};

// Get count-only statistics
exports.getCountOnlyStats = async (req, res) => {
  try {
    const { id } = req.params;
    const churchId = req.churchId;

    // Verify program belongs to church
    const programCheck = await pool.query(
      'SELECT id, tracking_mode FROM programs WHERE id = $1 AND church_id = $2',
      [id, churchId]
    );

    if (programCheck.rows.length === 0) {
      return res.status(404).json({ error: 'Program not found' });
    }

    // Get gender breakdown
    const genderStats = await pool.query(
      `SELECT 
        COUNT(CASE WHEN gender = 'male' THEN 1 END) as male_count,
        COUNT(CASE WHEN gender = 'female' THEN 1 END) as female_count,
        COUNT(CASE WHEN first_timer = true THEN 1 END) as first_timer_count
       FROM scans 
       WHERE program_id = $1`,
      [id]
    );

    res.json({
      stats: {
        maleCount: parseInt(genderStats.rows[0].male_count),
        femaleCount: parseInt(genderStats.rows[0].female_count),
        firstTimerCount: parseInt(genderStats.rows[0].first_timer_count)
      }
    });
  } catch (error) {
    console.error('Get count-only stats error:', error);
    res.status(500).json({ error: 'Server error fetching statistics' });
  }
};

// Mark winner as gifted
exports.markWinnerGifted = async (req, res) => {
  try {
    const { id, attendeeId } = req.params;
    const churchId = req.churchId;

    // Verify program belongs to church
    const programCheck = await pool.query(
      'SELECT id FROM programs WHERE id = $1 AND church_id = $2',
      [id, churchId]
    );

    if (programCheck.rows.length === 0) {
      return res.status(404).json({ error: 'Program not found' });
    }

    // Update the attendee's is_gifted status
    const result = await pool.query(
      'UPDATE attendees SET is_gifted = true WHERE id = $1 AND program_id = $2 AND is_winner = true RETURNING *',
      [attendeeId, id]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Winner not found' });
    }

    // Get updated winners gifted count
    const giftedCount = await pool.query(
      'SELECT COUNT(*) FROM attendees WHERE program_id = $1 AND is_winner = true AND is_gifted = true',
      [id]
    );

    // Emit real-time update
    const io = req.app.get('io');
    io.emit(`program-${id}-update`, {
      winnersGifted: parseInt(giftedCount.rows[0].count),
      giftedAttendeeId: parseInt(attendeeId),
      timestamp: new Date()
    });

    res.json({
      success: true,
      winnersGifted: parseInt(giftedCount.rows[0].count)
    });
  } catch (error) {
    console.error('Mark winner gifted error:', error);
    res.status(500).json({ error: 'Server error marking winner as gifted' });
  }
};

// Get sponsor engagement analytics for a program
exports.getSponsorAnalytics = async (req, res) => {
  try {
    const { id } = req.params;
    const churchId = req.churchId;

    const programCheck = await pool.query(
      'SELECT id FROM programs WHERE id = $1 AND church_id = $2',
      [id, churchId]
    );

    if (programCheck.rows.length === 0) {
      return res.status(404).json({ error: 'Program not found' });
    }

    const sponsorsResult = await pool.query(
      `SELECT
        s.*,
        COUNT(ce.id) FILTER (WHERE ce.clicked_at::date = CURRENT_DATE) AS today_clicks
       FROM event_sponsors s
       LEFT JOIN sponsor_click_events ce ON ce.sponsor_id = s.id
       WHERE s.program_id = $1 AND s.is_active = true
       GROUP BY s.id
       ORDER BY s.click_count DESC, s.display_order ASC`,
      [id]
    );

    const sponsors = sponsorsResult.rows.map(row => ({
      ...mapSponsor(row),
      todayClicks: parseInt(row.today_clicks || 0, 10)
    }));

    const totalClicks = sponsors.reduce((sum, sponsor) => sum + sponsor.clickCount, 0);
    const todayClicks = sponsors.reduce((sum, sponsor) => sum + sponsor.todayClicks, 0);
    const topSponsor = sponsors.length > 0 ? sponsors[0] : null;

    return res.json({
      sponsorCount: sponsors.length,
      totalClicks,
      todayClicks,
      topSponsor,
      sponsors
    });
  } catch (error) {
    console.error('Get sponsor analytics error:', error);
    return res.status(500).json({ error: 'Server error fetching sponsor analytics' });
  }
};

// Get dashboard statistics with date-range filtering
exports.getDashboardStats = async (req, res) => {
  try {
    const churchId = req.churchId;
    const { startDate, endDate } = req.query;

    console.log(`📊 Dashboard stats request: churchId=${churchId}, startDate=${startDate}, endDate=${endDate}`);

    // Build date filter clause — use explicit ::date cast for reliable comparison
    let dateFilter = '';
    const params = [churchId];
    let paramIndex = 2;

    if (startDate && endDate) {
      dateFilter = ` AND p.date >= $${paramIndex}::date AND p.date <= $${paramIndex + 1}::date`;
      params.push(startDate, endDate);
      paramIndex += 2;
    } else if (startDate) {
      dateFilter = ` AND p.date >= $${paramIndex}::date`;
      params.push(startDate);
      paramIndex += 1;
    } else if (endDate) {
      dateFilter = ` AND p.date <= $${paramIndex}::date`;
      params.push(endDate);
      paramIndex += 1;
    }

    // 1. Total Programs & Total Attendance in range
    const summaryResult = await pool.query(
      `SELECT COUNT(*) as total_programs, COALESCE(SUM(total_scans), 0) as total_attendance
       FROM programs p
       WHERE p.church_id = $1${dateFilter}`,
      params
    );

    const totalPrograms = parseInt(summaryResult.rows[0].total_programs);
    const totalAttendance = parseInt(summaryResult.rows[0].total_attendance);

    console.log(`📊 Found ${totalPrograms} programs, ${totalAttendance} total attendance in range`);

    // 2. Upcoming Programs (active programs dated after today)
    const today = getTodayDateOnly();
    const upcomingParams = [churchId, today];
    const programListQuery = buildProgramListQueryParts(churchId, startDate, endDate, today);

    const upcomingResult = await pool.query(
      `SELECT COUNT(*) as upcoming_count
       FROM programs p
       WHERE p.church_id = $1 AND p.date > $2::date AND p.is_active = true`,
      upcomingParams
    );

    const upcomingPrograms = parseInt(upcomingResult.rows[0].upcoming_count);

    // 3. Gender / First-Timer breakdown from scans table (for count-only programs)
    const scanStatsResult = await pool.query(
      `SELECT 
        COUNT(CASE WHEN s.gender = 'male' THEN 1 END) as male_count,
        COUNT(CASE WHEN s.gender = 'female' THEN 1 END) as female_count,
        COUNT(CASE WHEN s.first_timer = true THEN 1 END) as first_timer_count,
        COUNT(*) as total_scans_with_data
       FROM scans s
       JOIN programs p ON s.program_id = p.id
       WHERE p.church_id = $1${dateFilter}`,
      params
    );

    // 4. Gender / First-Timer breakdown from attendees table (for collect-data programs)
    const attendeeStatsResult = await pool.query(
      `SELECT 
        COUNT(CASE WHEN a.sex = 'Male' THEN 1 END) as male_count,
        COUNT(CASE WHEN a.sex = 'Female' THEN 1 END) as female_count,
        COUNT(CASE WHEN a.first_timer = true THEN 1 END) as first_timer_count,
        COUNT(*) as total_attendees
       FROM attendees a
       JOIN programs p ON a.program_id = p.id
       WHERE p.church_id = $1${dateFilter}`,
      params
    );

    // Combine gender stats from both sources
    const totalMale = parseInt(scanStatsResult.rows[0].male_count) + parseInt(attendeeStatsResult.rows[0].male_count);
    const totalFemale = parseInt(scanStatsResult.rows[0].female_count) + parseInt(attendeeStatsResult.rows[0].female_count);
    const totalFirstTimer = parseInt(scanStatsResult.rows[0].first_timer_count) + parseInt(attendeeStatsResult.rows[0].first_timer_count);
    const totalPeople = totalMale + totalFemale + totalFirstTimer;

    const genderBreakdown = {
      femalePercent: totalPeople > 0 ? Math.round((totalFemale / totalPeople) * 100) : 0,
      malePercent: totalPeople > 0 ? Math.round((totalMale / totalPeople) * 100) : 0,
      firstTimerPercent: totalPeople > 0 ? Math.round((totalFirstTimer / totalPeople) * 100) : 0,
      femaleCount: totalFemale,
      maleCount: totalMale,
      firstTimerCount: totalFirstTimer
    };

    // 5. Attendance over time — aggregate daily attendance across all programs
    const chartResult = await pool.query(
      `SELECT p.date,
              SUM(p.total_scans) AS daily_attendance,
              COUNT(*) AS program_count
       FROM programs p
       WHERE p.church_id = $1${dateFilter}
       GROUP BY p.date
       ORDER BY p.date ASC`,
      params
    );

    const attendanceOvertime = chartResult.rows.map(row => {
      const d = new Date(row.date + 'T00:00:00');
      const dayLabel = d.toLocaleDateString('en-US', { weekday: 'short' });
      const dayNum = d.getDate();
      return {
        name: `${dayLabel} ${dayNum}`,
        date: row.date,
        attendance: parseInt(row.daily_attendance) || 0,
        programCount: parseInt(row.program_count)
      };
    });

    // 6. Recent Programs in range
    const programsResult = await pool.query(
      `SELECT * FROM programs p
       WHERE ${programListQuery.whereClause}
       ORDER BY p.date DESC, p.start_time DESC`,
      programListQuery.params
    );

    const recentPrograms = programsResult.rows.map(program => ({
      id: program.id,
      title: program.title,
      date: program.date,
      startTime: program.start_time,
      endTime: program.end_time,
      trackingMode: program.tracking_mode,
      totalScans: program.total_scans,
      isActive: program.is_active,
      status: getProgramStatus(program, today),
      giftingEnabled: program.gifting_enabled,
      flyerType: program.flyer_type || 'standard',
      personalizedFlyerConfig: program.personalized_flyer_config,
      personalizedBackgroundUrl: program.personalized_background_url,
      personalizedLogoUrl: program.personalized_logo_url,
      flyerUrl: program.flyer_url,
      sponsorDisplayMode: program.sponsor_display_mode || 'carousel',
      sponsorExpectedAttendees: program.sponsor_expected_attendees,
      proxyCheckinEnabled: program.proxy_checkin_enabled || false,
      strictDeviceFingerprinting: program.strict_device_fingerprinting !== false,
      createdAt: program.created_at
    }));

    res.json({
      totalPrograms,
      totalAttendance,
      upcomingPrograms,
      genderBreakdown,
      attendanceOvertime,
      recentPrograms
    });
  } catch (error) {
    console.error('Get dashboard stats error:', error);
    res.status(500).json({ error: 'Server error fetching dashboard statistics' });
  }
};

// Delete a completed program
exports.deleteProgram = async (req, res) => {
  try {
    const { id } = req.params;
    const churchId = req.churchId;

    // Verify program belongs to church and is not active
    const programCheck = await pool.query(
      'SELECT id, is_active, flyer_storage_path, personalized_background_storage_path, personalized_logo_storage_path FROM programs WHERE id = $1 AND church_id = $2',
      [id, churchId]
    );

    if (programCheck.rows.length === 0) {
      return res.status(404).json({ error: 'Program not found' });
    }

    if (programCheck.rows[0].is_active) {
      return res.status(400).json({ error: 'Cannot delete an active program. Stop it first.' });
    }

    // Delete program (CASCADE will remove attendees and scans)
    await pool.query('DELETE FROM programs WHERE id = $1', [id]);

    if (programCheck.rows[0].flyer_storage_path) {
      deleteEventFlyer(programCheck.rows[0].flyer_storage_path).catch(deleteError => {
        console.error('Flyer cleanup warning:', deleteError.message);
      });
    }

    if (programCheck.rows[0].personalized_background_storage_path) {
      deleteEventFlyer(programCheck.rows[0].personalized_background_storage_path).catch(deleteError => {
        console.error('Personalized flyer cleanup warning:', deleteError.message);
      });
    }

    if (programCheck.rows[0].personalized_logo_storage_path) {
      deleteEventFlyer(programCheck.rows[0].personalized_logo_storage_path).catch(deleteError => {
        console.error('Personalized logo cleanup warning:', deleteError.message);
      });
    }

    res.json({ success: true, message: 'Program deleted successfully' });
  } catch (error) {
    console.error('Delete program error:', error);
    res.status(500).json({ error: 'Server error deleting program' });
  }
};
