const crypto = require('crypto');
const QRCode = require('qrcode');
const pool = require('../config/database');
const { suspendedIds, isSuspended } = require('../utils/suspension');
const { safeCheckGuestRoom, organiserLimitMessage, PUBLIC_FULL_MESSAGE } = require('../utils/billingPlans');
const { getPublicFlyer, getDesignPath } = require('./attendeeFlyerController');
const {
  containsWebLink,
  isEventOverHourlyCap,
  checkRsvpVolume,
  EVENT_BUSY_MESSAGE,
  NAME_LINK_MESSAGE
} = require('../utils/rsvpProtection');
const { uploadEventFlyer, deleteEventFlyer } = require('../utils/supabaseStorage');
const { sendRsvpQrEmail, sendRsvpQrEmailBatch } = require('../utils/emailService');
const { normalizeCustomFieldSchema, validateCustomResponses } = require('../utils/customFields');
const { normalizeCommunityLinks } = require('../utils/communityLinks');
const { getPublicCityPicker } = require('../utils/cityPicker');
const {
  MAX_RSVP_IMPORT_ROWS,
  RSVP_IMPORT_CHUNK_SIZE,
  validateRsvpImportRows
} = require('../utils/rsvpImport');
const {
  normalizeTierName,
  sanitizeTiers,
  resolveTicketTier,
  validateTierInput,
  validateSaleInput,
  hasPrice,
  mergeImportedTierNames,
  MAX_TIERS
} = require('../utils/ticketTiers');
const {
  MAX_PER_ORDER,
  priceTicket,
  ticketsReady,
  getSettings: getTicketSettings,
  countByTier,
  hasPaidOrders
} = require('../utils/ticketSales');
const {
  QR_EMAIL_BATCH_LIMIT,
  completeQrEmailBatch,
  completeQrEmailSend,
  failQrEmailSend,
  getQrEmailQuota,
  reserveImportedQrEmailBatch,
  reserveQrEmailSend,
  shouldApplyQrEmailQuota
} = require('../utils/rsvpQrQuota');
const {
  RSVP_ANALYTICS_TIMEZONE,
  buildRsvpAnalytics
} = require('../utils/rsvpAnalytics');

const { withPersonalLinks } = require('../utils/eventLinks');

const PUBLIC_FRONTEND_ORIGIN = 'https://ingather.app';
const QR_EMAIL_PREPARATION_CONCURRENCY = 5;

const RSVP_FIELD_LABELS = {
  emailAddress: 'Email Address',
  fullName: 'Full Name',
  phoneNumber: 'Phone Number',
  school: 'School',
  link: 'Link',
  textarea: 'Additional Response',
  organization: 'Organization',
  ticketType: 'Ticket Type',
  address: 'Address',
  firstTimer: 'First-Timer',
  department: 'Department',
  fellowship: 'Group',
  age: 'Age',
  sex: 'Gender'
};

const OPTIONAL_RSVP_FIELDS = [
  'fullName',
  'phoneNumber',
  'school',
  'link',
  'textarea',
  'organization',
  'ticketType',
  'address',
  'firstTimer',
  'department',
  'fellowship',
  'age',
  'sex'
];

const trimTrailingSlash = (value) => String(value || '').replace(/\/+$/, '');

const getPublicRsvpUrl = (slug) => `${trimTrailingSlash(PUBLIC_FRONTEND_ORIGIN)}/rsvp/${slug}`;

const getRsvpCheckinUrl = (token) => `${trimTrailingSlash(PUBLIC_FRONTEND_ORIGIN)}/rsvp-checkin/${token}`;

const RSVP_TOKEN_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

const normalizeRsvpCheckinToken = (token) => (
  String(token || '').trim().toUpperCase().replace(/[\s-]+/g, '')
);

const generateRsvpCheckinToken = () => {
  const bytes = crypto.randomBytes(8);
  return Array.from(bytes, byte => RSVP_TOKEN_ALPHABET[byte % RSVP_TOKEN_ALPHABET.length]).join('');
};

const hashRsvpCheckinToken = (token) => (
  crypto.createHash('sha256').update(normalizeRsvpCheckinToken(token)).digest('hex')
);

const cleanText = (value, maxLength = 255) => {
  if (typeof value !== 'string') return '';
  return value.trim().slice(0, maxLength);
};

const parseBoolean = (value, fallback = false) => {
  if (typeof value === 'boolean') return value;
  if (value === 'true') return true;
  if (value === 'false') return false;
  return fallback;
};

const normalizeEmail = (value) => cleanText(value, 255).toLowerCase();

const isValidEmail = (value) => {
  const email = normalizeEmail(value);
  return email.length > 0
    && email.length <= 255
    && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)
    && email.indexOf('@') === email.lastIndexOf('@');
};

const DEFAULT_TEXTAREA_LABEL = 'Additional Response';

// Per-field required flags. A missing flag means required, so older pre-events keep their behavior.
const normalizeRequiredFields = (value) => {
  const source = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  return OPTIONAL_RSVP_FIELDS.reduce((requiredFields, field) => {
    if (field !== 'firstTimer' && typeof source[field] === 'boolean') {
      requiredFields[field] = source[field];
    }
    return requiredFields;
  }, {});
};

const normalizeFieldConfig = (config = {}) => ({
  textareaLabel: typeof config.textareaLabel === 'string' && config.textareaLabel.trim()
    ? config.textareaLabel.trim().slice(0, 120)
    : DEFAULT_TEXTAREA_LABEL,
  requiredFields: normalizeRequiredFields(config.requiredFields)
});

const isRsvpFieldRequired = (normalizedFields, fieldConfig, field) => (
  Boolean(normalizedFields[field]) && fieldConfig?.requiredFields?.[field] !== false
);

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

const normalizeRsvpFields = (fields = {}) => {
  const normalized = { emailAddress: true };
  OPTIONAL_RSVP_FIELDS.forEach((field) => {
    normalized[field] = Boolean(fields[field]);
  });
  return normalized;
};

const slugify = (value) => (
  cleanText(value, 90)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'pre-event'
);

const createCandidateSlug = (title) => `${slugify(title)}-${crypto.randomBytes(3).toString('hex')}`;

const createUniqueSlug = async (title) => {
  for (let attempt = 0; attempt < 6; attempt += 1) {
    const slug = createCandidateSlug(title);
    const result = await pool.query('SELECT id FROM pre_events WHERE slug = $1 LIMIT 1', [slug]);
    if (result.rows.length === 0) return slug;
  }
  return `${slugify(title)}-${Date.now().toString(36)}-${crypto.randomBytes(2).toString('hex')}`;
};

const parseEventDate = (value) => {
  if (!value) return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  return date;
};

// RSVP window. Every page stops taking RSVPs 12 hours after the event starts.
// An organizer can pick an earlier closing time (rsvp_closes_at), never a later one.
const RSVP_GRACE_MS = 12 * 60 * 60 * 1000;

const toDate = (value) => {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
};

const getRsvpWindow = (row, now = new Date()) => {
  const eventDate = toDate(row.event_date);
  const autoCloseAt = eventDate ? new Date(eventDate.getTime() + RSVP_GRACE_MS) : null;
  const chosen = toDate(row.rsvp_closes_at);
  const closesAt = chosen && (!autoCloseAt || chosen < autoCloseAt) ? chosen : autoCloseAt;
  return {
    closesAt,
    autoCloseAt,
    ended: Boolean(closesAt && now.getTime() >= closesAt.getTime())
  };
};

// Reads an optional "RSVPs close on" value. Returns { value } or { error }.
const parseRsvpClosesAt = (raw, eventDate) => {
  if (raw === null || raw === undefined || raw === '') return { value: null };
  const date = toDate(raw);
  if (!date) return { error: 'Pick a valid date and time for RSVPs to close.' };
  if (eventDate && date.getTime() > eventDate.getTime() + RSVP_GRACE_MS) {
    return { error: 'RSVPs can close no later than 12 hours after the event starts.' };
  }
  return { value: date };
};

const normalizeProgramId = (value) => {
  if (value === null || value === undefined || value === '') return null;
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
};

const normalizeAttendanceMode = (value) => {
  const normalized = String(value || '').trim().toLowerCase();
  return ['physical', 'virtual'].includes(normalized) ? normalized : null;
};

const mapPreEvent = (row, extras = {}) => ({
  id: row.id,
  programId: row.program_id || null,
  title: row.title,
  eventDate: row.event_date,
  description: row.description || '',
  venueName: row.venue_name || '',
  city: row.city || '',
  bannerUrl: row.banner_url || null,
  bannerOriginalName: row.banner_original_name || null,
  rsvpFields: normalizeRsvpFields(row.rsvp_fields || {}),
  rsvpFieldConfig: normalizeFieldConfig(row.rsvp_field_config || {}),
  customFormSchema: normalizeCustomFieldSchema(row.custom_form_schema || []),
  communityLinks: normalizeCommunityLinks(row.community_links || []),
  ticketTiers: sanitizeTiers(row.ticket_tiers),
  virtualAttendanceEnabled: row.virtual_attendance_enabled === true,
  slug: row.slug,
  publicUrl: getPublicRsvpUrl(row.slug),
  discoverEnabled: row.discover_enabled === true,
  isRsvpActive: row.is_rsvp_active !== false,
  // rsvpClosesAt: the organizer's own closing time (or null). rsvpEndsAt: when RSVPs actually stop.
  rsvpClosesAt: row.rsvp_closes_at || null,
  rsvpEndsAt: getRsvpWindow(row).closesAt,
  rsvpEnded: getRsvpWindow(row).ended,
  rsvpCount: parseInt(row.rsvp_count || extras.rsvpCount || 0, 10),
  churchName: row.church_name || row.organizer_name || '',
  // Host logo for the public RSVP page. Only stored image links are shared, never inline image data.
  hostLogoUrl: /^https:\/\//i.test(String(row.church_logo_url || '')) ? row.church_logo_url : null,
  createdAt: row.created_at,
  updatedAt: row.updated_at
});

const mapRsvp = (row) => ({
  id: row.id,
  preEventId: row.pre_event_id,
  // Bought tickets are emailed to the buyer, so that is the address to show and use.
  emailAddress: row.ticket_email || row.email_address,
  // What this guest's ticket cost, or null for an RSVP.
  ticketPrice: row.ticket_price ?? null,
  fullName: row.full_name || '',
  phoneNumber: row.phone_number || '',
  school: row.school || '',
  linkUrl: row.link_url || '',
  textareaResponse: row.textarea_response || '',
  organization: row.organization || '',
  ticketType: row.ticket_type || '',
  // The ticket type the organiser gave this guest (import, manual add or edit). Separate from the
  // optional "Ticket Type" question on the public form above, which guests fill in themselves.
  ticketTier: row.ticket_tier || '',
  address: row.address || '',
  firstTimer: Boolean(row.first_timer),
  department: row.department || '',
  fellowship: row.fellowship || '',
  age: row.age,
  sex: row.sex || '',
  customAnswers: row.custom_answers || {},
  status: row.status || 'pre_registered',
  registrationType: row.registration_type || 'rsvp',
  registrationSource: row.registration_source || 'legacy',
  attendanceMode: row.attendance_mode || null,
  checkedInAt: row.checked_in_at || null,
  checkinQrSentAt: row.checkin_qr_sent_at || null,
  checkinQrLastSentAt: row.checkin_qr_last_sent_at || null,
  hasCheckinQr: Boolean(row.checkin_token_hash),
  createdAt: row.created_at
});

const sendCheckinQrForRsvp = async ({ preEvent, rsvp, token }) => {
  let reservationId = null;

  try {
    if (shouldApplyQrEmailQuota(rsvp.registration_source)) {
      const reservation = await reserveQrEmailSend({
        churchId: preEvent.church_id,
        preEventId: preEvent.id,
        rsvpId: rsvp.id
      });
      reservationId = reservation.reservationId;
    }

    const checkinToken = normalizeRsvpCheckinToken(token || generateRsvpCheckinToken());
    const checkinTokenHash = hashRsvpCheckinToken(checkinToken);
    const checkinLink = getRsvpCheckinUrl(checkinToken);
    const qrDataUrl = await QRCode.toDataURL(checkinLink, {
      errorCorrectionLevel: 'M',
      margin: 2,
      width: 320
    });
    let qrImageUrl = null;

    try {
      const uploadedQr = await uploadEventFlyer({
        churchId: preEvent.church_id,
        dataUrl: qrDataUrl,
        folder: 'rsvp-qr'
      });
      qrImageUrl = uploadedQr.flyerUrl;
    } catch (uploadError) {
      console.error('RSVP QR image upload failed:', uploadError.message);
    }

    const emailResult = await sendRsvpQrEmail({
      email: rsvp.ticket_email || rsvp.email_address,
      isTicket: Boolean(rsvp.ticket_item_id),
      attendeeName: rsvp.full_name,
      eventTitle: preEvent.title,
      eventDate: preEvent.event_date,
      organizerName: preEvent.church_name,
      venueName: preEvent.venue_name || null,
      city: preEvent.city || null,
      qrImageUrl,
      checkinLink,
      checkinToken,
      bannerUrl: preEvent.banner_url || null,
      ticketTier: resolveTicketTier(preEvent.ticket_tiers, rsvp.ticket_tier)
    });

    if (!emailResult.sent) {
      const quota = await failQrEmailSend(reservationId, emailResult.reason);
      reservationId = null;
      return { ...emailResult, tokenHash: checkinTokenHash, quota };
    }

    const quota = await completeQrEmailSend({
      reservationId,
      rsvpId: rsvp.id,
      tokenHash: checkinTokenHash
    });
    reservationId = null;
    return { ...emailResult, tokenHash: checkinTokenHash, quota };
  } catch (error) {
    if (reservationId) {
      await failQrEmailSend(reservationId, error.message).catch(() => null);
    }
    throw error;
  }
};

const mapWithConcurrency = async (items, concurrency, worker) => {
  const results = new Array(items.length);
  let nextIndex = 0;

  const runWorker = async () => {
    while (nextIndex < items.length) {
      const currentIndex = nextIndex;
      nextIndex += 1;
      results[currentIndex] = await worker(items[currentIndex], currentIndex);
    }
  };

  const workerCount = Math.min(Math.max(1, concurrency), items.length);
  await Promise.all(Array.from({ length: workerCount }, runWorker));
  return results;
};

const prepareImportedQrEmail = async (preEvent, rsvp) => {
  try {
    const checkinToken = generateRsvpCheckinToken();
    const checkinTokenHash = hashRsvpCheckinToken(checkinToken);
    const checkinLink = getRsvpCheckinUrl(checkinToken);
    const qrDataUrl = await QRCode.toDataURL(checkinLink, {
      errorCorrectionLevel: 'M',
      margin: 2,
      width: 320
    });
    const uploadedQr = await uploadEventFlyer({
      churchId: preEvent.church_id,
      dataUrl: qrDataUrl,
      folder: 'rsvp-qr'
    });

    return {
      prepared: true,
      reservationId: rsvp.reservation_id,
      rsvpId: rsvp.id,
      emailAddress: rsvp.email_address,
      tokenHash: checkinTokenHash,
      qrStoragePath: uploadedQr.flyerStoragePath,
      email: {
        email: rsvp.email_address,
        attendeeName: rsvp.full_name,
        eventTitle: preEvent.title,
        eventDate: preEvent.event_date,
        organizerName: preEvent.church_name,
        venueName: preEvent.venue_name || null,
        city: preEvent.city || null,
        qrImageUrl: uploadedQr.flyerUrl,
        checkinLink,
        checkinToken,
        bannerUrl: preEvent.banner_url || null,
        ticketTier: resolveTicketTier(preEvent.ticket_tiers, rsvp.ticket_tier)
      }
    };
  } catch (error) {
    return {
      prepared: false,
      reservationId: rsvp.reservation_id,
      rsvpId: rsvp.id,
      emailAddress: rsvp.email_address,
      reason: error.message || 'QR image preparation failed.'
    };
  }
};

const cleanupPreparedQrAssets = async (items) => {
  await Promise.allSettled(
    items
      .filter(item => item?.qrStoragePath)
      .map(item => deleteEventFlyer(item.qrStoragePath))
  );
};

const getOwnedPreEventRow = async (churchId, id) => {
  const result = await pool.query(
    `SELECT pre_event.*, church.church_name
     FROM pre_events pre_event
     JOIN churches church ON church.id = pre_event.church_id
     WHERE pre_event.id = $1 AND pre_event.church_id = $2`,
    [id, churchId]
  );
  return result.rows[0] || null;
};

const countRemainingImportedQrEmails = async (preEventId) => {
  const result = await pool.query(
    `SELECT COUNT(*) AS count
     FROM pre_event_rsvps
     WHERE pre_event_id = $1
       AND registration_source = 'import'
       AND checkin_qr_sent_at IS NULL
       AND status = 'pre_registered'`,
    [preEventId]
  );
  return parseInt(result.rows[0]?.count || '0', 10);
};

const validateLinkedProgram = async (churchId, programId) => {
  const normalizedProgramId = normalizeProgramId(programId);
  if (!normalizedProgramId) return null;

  const result = await pool.query(
    'SELECT id FROM programs WHERE id = $1 AND church_id = $2 LIMIT 1',
    [normalizedProgramId, churchId]
  );

  if (result.rows.length === 0) {
    throw new Error('Linked live program was not found in this workspace.');
  }

  return normalizedProgramId;
};

const validateRsvpPayload = (fields, customFormSchema = [], formData = {}, virtualAttendanceEnabled = false, fieldConfig = {}) => {
  const normalizedFields = normalizeRsvpFields(fields);
  const normalizedFieldConfig = normalizeFieldConfig(fieldConfig || {});
  const isRequired = (field) => isRsvpFieldRequired(normalizedFields, normalizedFieldConfig, field);
  const emailAddress = normalizeEmail(formData.emailAddress || formData.email);

  if (!isValidEmail(emailAddress)) {
    throw new Error('A valid email address is required.');
  }

  const payload = {
    emailAddress,
    fullName: null,
    phoneNumber: null,
    school: null,
    linkUrl: null,
    textareaResponse: null,
    organization: null,
    ticketType: null,
    address: null,
    firstTimer: false,
    department: null,
    fellowship: null,
    age: null,
    sex: null,
    attendanceMode: null
  };

  const attendanceMode = normalizeAttendanceMode(formData.attendanceMode);
  if (virtualAttendanceEnabled && !attendanceMode) {
    throw new Error('Please select how you will attend.');
  }
  payload.attendanceMode = virtualAttendanceEnabled ? attendanceMode : null;

  OPTIONAL_RSVP_FIELDS.forEach((field) => {
    if (field === 'link') {
      const rawLink = cleanText(formData.linkUrl || formData.link, 2048);
      const linkUrl = normalizeUrlField(rawLink);
      if ((isRequired('link') && !linkUrl) || (normalizedFields.link && rawLink && !linkUrl)) {
        throw new Error('Link must be a valid http or https URL.');
      }
      payload.linkUrl = linkUrl || null;
      return;
    }

    if (field === 'textarea') {
      const response = cleanText(formData.textareaResponse, 5000);
      if (isRequired('textarea') && !response) {
        throw new Error('Additional response is required.');
      }
      payload.textareaResponse = response || null;
      return;
    }

    if (field === 'firstTimer') {
      payload.firstTimer = Boolean(formData.firstTimer);
      return;
    }

    if (field === 'age') {
      const rawAge = String(formData.age ?? '').trim();
      if (isRequired('age') && !rawAge) {
        throw new Error('Age is required.');
      }
      if (rawAge) {
        const age = Number(rawAge);
        if (!Number.isInteger(age) || age < 1 || age > 120) {
          throw new Error('Age must be a number between 1 and 120.');
        }
        payload.age = age;
      }
      return;
    }

    const maxLength = field === 'phoneNumber' ? 50 : field === 'address' ? 1000 : 255;
    const value = cleanText(formData[field], maxLength);
    if (isRequired(field) && !value) {
      throw new Error(`${RSVP_FIELD_LABELS[field]} is required.`);
    }

    // Names appear in the QR email, so a link here could be used to send scams from Ingather.
    if (field === 'fullName' && value && containsWebLink(value)) {
      throw new Error(NAME_LINK_MESSAGE);
    }

    if (field === 'sex' && value && !['Male', 'Female'].includes(value)) {
      throw new Error('Please select a valid gender.');
    }

    payload[field] = value || null;
  });

  const customValidation = validateCustomResponses(customFormSchema, formData.customResponses || {});
  if (Object.keys(customValidation.errors).length > 0) {
    const firstError = Object.values(customValidation.errors)[0];
    const error = new Error(firstError || 'Please complete the required custom fields.');
    error.customErrors = customValidation.errors;
    throw error;
  }

  payload.customAnswers = customValidation.values;

  return payload;
};

const insertPreEventRsvp = async (preEvent, payload, registrationSource) => {
  const result = await pool.query(
    `INSERT INTO pre_event_rsvps (
      pre_event_id, email_address, full_name, phone_number, school,
      link_url, textarea_response, organization, ticket_type, address, first_timer,
      department, fellowship, age, sex, custom_answers, attendance_mode, status, registration_type, registration_source
    )
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16::jsonb, $17, 'pre_registered', 'rsvp', $18)
    RETURNING *`,
    [
      preEvent.id,
      payload.emailAddress,
      payload.fullName,
      payload.phoneNumber,
      payload.school,
      payload.linkUrl,
      payload.textareaResponse,
      payload.organization,
      payload.ticketType,
      payload.address,
      payload.firstTimer,
      payload.department,
      payload.fellowship,
      payload.age,
      payload.sex,
      JSON.stringify(payload.customAnswers || {}),
      payload.attendanceMode,
      registrationSource
    ]
  );

  return result.rows[0];
};

const sendAndRefreshRsvpQr = async (preEvent, rsvp, token) => {
  const emailResult = await sendCheckinQrForRsvp({ preEvent, rsvp, token });
  if (!emailResult.sent) return { emailResult, rsvp };

  const refreshed = await pool.query('SELECT * FROM pre_event_rsvps WHERE id = $1', [rsvp.id]);
  return {
    emailResult,
    rsvp: refreshed.rows[0] || {
      ...rsvp,
      checkin_token_hash: emailResult.tokenHash,
      checkin_qr_sent_at: new Date(),
      checkin_qr_last_sent_at: new Date()
    }
  };
};

// Banner problems the organizer can fix themselves (wrong file, too big). Anything else is a server issue.
const BANNER_USER_ERRORS = [
  [/payload is invalid|valid JPEG, PNG, or WebP|type is not supported/i, 'That banner image could not be read. Use a JPEG, PNG or WebP image.'],
  [/still too large/i, 'That banner is too large even after compressing. Try a smaller image.']
];

const describeCreateError = (error) => {
  const message = error?.message || '';
  if (/Linked live program/i.test(message)) return { status: 400, field: 'programId', error: message };
  if (/Community link/i.test(message)) return { status: 400, field: 'communityLinks', error: message };
  const bannerMatch = BANNER_USER_ERRORS.find(([pattern]) => pattern.test(message));
  if (bannerMatch) return { status: 400, field: 'banner', error: bannerMatch[1] };
  if (/flyer upload failed|storage is not configured/i.test(message)) {
    return { status: 502, field: 'banner', error: 'We could not upload the banner right now. Please try again in a moment.' };
  }
  return { status: 500, error: 'We could not create the page. Please try again.' };
};

// Tickets chosen while creating the page: [{ name, price, quantity, description }]. Checked before
// anything is saved. Returns null when the page is an ordinary free RSVP page.
const TICKET_COLOR_ORDER = ['blue', 'gold', 'purple', 'green', 'orange', 'red', 'black', 'grey'];
const readNewTickets = async (ticketing) => {
  if (!ticketing || ticketing.selling !== true) return null;
  const fail = (message) => Object.assign(new Error(message), { ticketing: true });
  if (!(await ticketsReady())) throw fail('Ticket sales are not switched on yet. Choose Free RSVP for now.');
  const list = Array.isArray(ticketing.tiers) ? ticketing.tiers : [];
  if (list.length === 0) throw fail('Add at least one ticket.');
  if (list.length > MAX_TIERS) throw fail(`An event page can have up to ${MAX_TIERS} ticket types.`);
  const tiers = [];
  list.forEach((item, index) => {
    try {
      const clean = validateTierInput({ name: item?.name, color: TICKET_COLOR_ORDER[index % TICKET_COLOR_ORDER.length], note: '' }, tiers);
      if (!hasPrice(item)) throw new Error(`Type a price for ${clean.name}. Use 0 for a free ticket.`);
      const sale = validateSaleInput({ price: item.price, quantity: item.quantity, onSale: true, description: item.description });
      tiers.push({ id: crypto.randomBytes(4).toString('hex'), ...clean, ...sale });
    } catch (error) {
      throw fail(error.message);
    }
  });
  return { tiers, feePayer: ticketing.feePayer === 'organiser' ? 'organiser' : 'guest' };
};

exports.createPreEvent = async (req, res) => {
  let uploadedBanner = null;

  try {
    const newTickets = await readNewTickets(req.body.ticketing);
    const title = cleanText(req.body.title, 255);
    const eventDate = parseEventDate(req.body.eventDate);
    const description = cleanText(req.body.description, 5000);
    const venueName = cleanText(req.body.venueName, 255);
    const city = cleanText(req.body.city, 120);
    const discoverEnabled = parseBoolean(req.body.discoverEnabled, false);
    const rsvpFields = normalizeRsvpFields(req.body.rsvpFields);
    const rsvpFieldConfig = normalizeFieldConfig(req.body.rsvpFieldConfig || {});
    const customFormSchema = normalizeCustomFieldSchema(req.body.customFormSchema || []);
    const communityLinks = normalizeCommunityLinks(req.body.communityLinks);
    const virtualAttendanceEnabled = parseBoolean(req.body.virtualAttendanceEnabled, false);
    const isRsvpActive = req.body.isRsvpActive !== false;
    const linkedProgramId = await validateLinkedProgram(req.churchId, req.body.programId);

    if (!title) {
      return res.status(400).json({ error: 'Event name is required.', field: 'title' });
    }

    if (!eventDate) {
      return res.status(400).json({ error: 'A valid event date and time is required.', field: 'eventDate' });
    }

    if (discoverEnabled && !city) {
      return res.status(400).json({ error: 'Add a city to show this page on Discover.', field: 'city' });
    }

    const closing = parseRsvpClosesAt(req.body.rsvpClosesAt, eventDate);
    if (closing.error) {
      return res.status(400).json({ error: closing.error, field: 'rsvpClosesAt' });
    }
    if (closing.value && closing.value.getTime() <= Date.now()) {
      return res.status(400).json({ error: 'That closing time has already passed. Pick a time in the future.', field: 'rsvpClosesAt' });
    }

    if (req.body.banner?.dataUrl) {
      uploadedBanner = await uploadEventFlyer({
        churchId: req.churchId,
        dataUrl: req.body.banner.dataUrl,
        folder: 'pre-events'
      });
    }

    const slug = await createUniqueSlug(title);

    const result = await pool.query(
      `INSERT INTO pre_events (
        church_id, program_id, title, event_date, description, venue_name, city, discover_enabled,
        banner_url, banner_storage_path, banner_original_name, rsvp_fields, rsvp_field_config, custom_form_schema, community_links, virtual_attendance_enabled, slug, is_rsvp_active,
        rsvp_closes_at
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::jsonb, $13::jsonb, $14::jsonb, $15::jsonb, $16, $17, $18, $19)
      RETURNING *`,
      [
        req.churchId,
        linkedProgramId,
        title,
        eventDate,
        description || null,
        venueName || null,
        city || null,
        discoverEnabled,
        uploadedBanner?.flyerUrl || null,
        uploadedBanner?.flyerStoragePath || null,
        cleanText(req.body.banner?.originalName, 255) || null,
        JSON.stringify(rsvpFields),
        JSON.stringify(rsvpFieldConfig),
        JSON.stringify(customFormSchema),
        JSON.stringify(communityLinks),
        virtualAttendanceEnabled,
        slug,
        isRsvpActive,
        closing.value
      ]
    );

    let created = result.rows[0];
    if (newTickets) {
      // If the tickets can't be saved the page goes too, so nobody is left with a free page by mistake.
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        created = (await client.query(
          'UPDATE pre_events SET ticket_tiers = $1::jsonb WHERE id = $2 RETURNING *',
          [JSON.stringify(newTickets.tiers), created.id]
        )).rows[0];
        await require('./ticketController')._internals.saveSettings(client, created, { selling: true, feePayer: newTickets.feePayer });
        await client.query('COMMIT');
      } catch (ticketError) {
        await client.query('ROLLBACK').catch(() => {});
        await pool.query('DELETE FROM pre_events WHERE id = $1', [result.rows[0].id]).catch(() => {});
        throw ticketError.statusCode ? Object.assign(ticketError, { ticketing: true }) : ticketError;
      } finally {
        client.release();
      }
    }

    return res.status(201).json({ preEvent: mapPreEvent(created) });
  } catch (error) {
    if (uploadedBanner?.flyerStoragePath) {
      deleteEventFlyer(uploadedBanner.flyerStoragePath).catch(deleteError => {
        console.error('Pre-event banner cleanup failed:', deleteError.message);
      });
    }

    if (error.ticketing) return res.status(error.statusCode || 400).json({ error: error.message, field: 'tickets' });

    const described = describeCreateError(error);
    if (described.status >= 500) console.error('Create pre-event error:', error);
    const body = { error: described.error };
    if (described.field) body.field = described.field;
    return res.status(described.status).json(body);
  }
};

exports.getPreEvents = async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT pe.*, COUNT(per.id) AS rsvp_count
       FROM pre_events pe
       LEFT JOIN pre_event_rsvps per ON per.pre_event_id = pe.id
       WHERE pe.church_id = $1
       GROUP BY pe.id
       ORDER BY pe.event_date DESC, pe.created_at DESC`,
      [req.churchId]
    );

    return res.json({ preEvents: await withPersonalLinks(result.rows.map(mapPreEvent)) });
  } catch (error) {
    console.error('Get pre-events error:', error);
    return res.status(500).json({ error: 'Server error fetching pre-events.' });
  }
};

exports.getPreEventById = async (req, res) => {
  try {
    const preEvent = await getOwnedPreEventRow(req.churchId, req.params.id);
    if (!preEvent) {
      return res.status(404).json({ error: 'Pre-event not found.' });
    }

    const [rsvpsResult, qrEmailQuota] = await Promise.all([
      pool.query(
        `SELECT per.*,
                to_char(
                  timezone($2, timezone(current_setting('TimeZone'), per.created_at)),
                  'YYYY-MM-DD'
                ) AS registration_date_key
         FROM pre_event_rsvps per
         WHERE per.pre_event_id = $1
         ORDER BY per.created_at DESC`,
        [preEvent.id, RSVP_ANALYTICS_TIMEZONE]
      ),
      getQrEmailQuota(req.churchId)
    ]);

    const rsvps = rsvpsResult.rows.map(mapRsvp);
    return res.json({
      preEvent: await withPersonalLinks(mapPreEvent(preEvent, { rsvpCount: rsvps.length })),
      rsvps,
      analytics: buildRsvpAnalytics(rsvpsResult.rows),
      qrEmailQuota
    });
  } catch (error) {
    console.error('Get pre-event detail error:', error);
    return res.status(500).json({ error: 'Server error fetching pre-event.' });
  }
};

exports.getQrEmailQuota = async (req, res) => {
  try {
    const quota = await getQrEmailQuota(req.churchId);
    return res.json(quota);
  } catch (error) {
    console.error('Get RSVP QR email quota error:', error);
    return res.status(500).json({ error: 'Unable to load the QR email allowance.' });
  }
};

exports.importPreEventRsvps = async (req, res) => {
  const client = await pool.connect();
  let transactionStarted = false;

  try {
    const rows = req.body.rows;
    if (!Array.isArray(rows) || rows.length === 0) {
      return res.status(400).json({ error: 'Add at least one attendee row to import.' });
    }
    if (rows.length > MAX_RSVP_IMPORT_ROWS) {
      return res.status(400).json({ error: `A single import can contain at most ${MAX_RSVP_IMPORT_ROWS.toLocaleString()} attendees.` });
    }

    const validation = validateRsvpImportRows(rows);

    await client.query('BEGIN');
    transactionStarted = true;

    const preEventResult = await client.query(
      'SELECT id FROM pre_events WHERE id = $1 AND church_id = $2',
      [req.params.id, req.churchId]
    );
    if (preEventResult.rows.length === 0) {
      await client.query('ROLLBACK');
      transactionStarted = false;
      return res.status(404).json({ error: 'Pre-event not found.' });
    }

    const lockResult = await client.query(
      'SELECT pg_try_advisory_xact_lock($1::integer, $2::integer) AS acquired',
      [Number(req.churchId), Number(req.params.id)]
    );
    if (!lockResult.rows[0]?.acquired) {
      await client.query('ROLLBACK');
      transactionStarted = false;
      return res.status(409).json({ error: 'Another attendee import is already running for this event.' });
    }

    const errors = [...validation.errors];
    let duplicateCount = validation.duplicateCount;
    let candidates = validation.validRows;

    // Ticket types (optional). Rows can carry one; rows without get the default type, if chosen.
    const defaultTicketType = normalizeTierName(req.body.defaultTicketType);
    if (defaultTicketType.length > 60) {
      await client.query('ROLLBACK');
      transactionStarted = false;
      return res.status(400).json({ error: 'The default ticket type can be up to 60 characters.' });
    }
    const usesTicketTypes = Boolean(defaultTicketType) || candidates.some(row => row.ticketTier);
    const updateExistingTicketTypes = usesTicketTypes && req.body.updateExistingTicketTypes === true;
    let existingToRetype = [];

    if (candidates.length > 0) {
      const existingResult = await client.query(
        `SELECT email_address
         FROM pre_event_rsvps
         WHERE pre_event_id = $1
           AND LOWER(email_address) = ANY($2::text[])`,
        [req.params.id, candidates.map(row => row.emailAddress)]
      );
      const existingEmails = new Set(existingResult.rows.map(row => normalizeEmail(row.email_address)));

      candidates = candidates.filter((row) => {
        if (!existingEmails.has(row.emailAddress)) return true;
        if (updateExistingTicketTypes && (row.ticketTier || defaultTicketType)) {
          existingToRetype.push(row);
          return false;
        }
        duplicateCount += 1;
        errors.push({
          sourceRow: row.sourceRow,
          emailAddress: row.emailAddress,
          type: 'duplicate',
          reason: 'This email is already registered for the event.'
        });
        return false;
      });
    }

    // Plans (Dec 2026): the import can't take the event past its guest limit.
    if (candidates.length > 0) {
      // Checked outside the import's transaction, so a missing plan table can't abort the import.
      const planEvent = await pool.query('SELECT * FROM pre_events WHERE id = $1', [req.params.id]);
      const room = await safeCheckGuestRoom(pool, planEvent.rows[0], candidates.length);
      if (!room.ok) {
        await client.query('ROLLBACK');
        transactionStarted = false;
        return res.status(403).json({ error: organiserLimitMessage(room, candidates.length), code: 'PLAN_LIMIT' });
      }
    }

    let ticketTypesCreated = [];
    let ticketTypesUpdated = 0;
    if (usesTicketTypes) {
      const tierRow = await client.query(
        'SELECT ticket_tiers FROM pre_events WHERE id = $1 FOR UPDATE',
        [req.params.id]
      );
      const merged = mergeImportedTierNames(
        tierRow.rows[0]?.ticket_tiers,
        [...candidates, ...existingToRetype].map(row => row.ticketTier || defaultTicketType)
      );
      candidates = candidates.map(row => ({ ...row, ticketTier: merged.canonical(row.ticketTier || defaultTicketType) }));
      existingToRetype = existingToRetype.map(row => ({ ...row, ticketTier: merged.canonical(row.ticketTier || defaultTicketType) }));
      ticketTypesCreated = merged.created;
      if (merged.created.length > 0) {
        await client.query(
          'UPDATE pre_events SET ticket_tiers = $1::jsonb, updated_at = CURRENT_TIMESTAMP WHERE id = $2',
          [JSON.stringify(merged.tiers), req.params.id]
        );
      }

      // Guests already on the list: only their ticket type changes, nothing else.
      for (let index = 0; index < existingToRetype.length; index += RSVP_IMPORT_CHUNK_SIZE) {
        const chunk = existingToRetype.slice(index, index + RSVP_IMPORT_CHUNK_SIZE);
        const updateResult = await client.query(
          `UPDATE pre_event_rsvps per
           SET ticket_tier = imported.ticket_tier,
               updated_at = CURRENT_TIMESTAMP
           FROM UNNEST($2::text[], $3::text[]) AS imported(email_address, ticket_tier)
           WHERE per.pre_event_id = $1
             AND LOWER(per.email_address) = imported.email_address
           RETURNING per.id`,
          [req.params.id, chunk.map(row => row.emailAddress), chunk.map(row => row.ticketTier)]
        );
        ticketTypesUpdated += updateResult.rowCount;
      }
    }

    let importedCount = 0;
    for (let index = 0; index < candidates.length; index += RSVP_IMPORT_CHUNK_SIZE) {
      const chunk = candidates.slice(index, index + RSVP_IMPORT_CHUNK_SIZE);
      const insertResult = usesTicketTypes
        ? await client.query(
          `INSERT INTO pre_event_rsvps
           (pre_event_id, full_name, email_address, ticket_tier, status, registration_type, registration_source)
           SELECT $1, imported.full_name, imported.email_address, imported.ticket_tier, 'pre_registered', 'rsvp', 'import'
           FROM UNNEST($2::text[], $3::text[], $4::text[]) AS imported(full_name, email_address, ticket_tier)
           ON CONFLICT (pre_event_id, email_address) DO NOTHING
           RETURNING email_address`,
          [
            req.params.id,
            chunk.map(row => row.fullName),
            chunk.map(row => row.emailAddress),
            chunk.map(row => row.ticketTier || null)
          ]
        )
        : await client.query(
          `INSERT INTO pre_event_rsvps
           (pre_event_id, full_name, email_address, status, registration_type, registration_source)
           SELECT $1, imported.full_name, imported.email_address, 'pre_registered', 'rsvp', 'import'
           FROM UNNEST($2::text[], $3::text[]) AS imported(full_name, email_address)
           ON CONFLICT (pre_event_id, email_address) DO NOTHING
           RETURNING email_address`,
          [
            req.params.id,
            chunk.map(row => row.fullName),
            chunk.map(row => row.emailAddress)
          ]
        );

      const insertedEmails = new Set(insertResult.rows.map(row => normalizeEmail(row.email_address)));
      importedCount += insertedEmails.size;
      chunk.forEach((row) => {
        if (insertedEmails.has(row.emailAddress)) return;
        duplicateCount += 1;
        errors.push({
          sourceRow: row.sourceRow,
          emailAddress: row.emailAddress,
          type: 'duplicate',
          reason: 'This email was registered while the import was running.'
        });
      });
    }

    await client.query('COMMIT');
    transactionStarted = false;

    return res.status(201).json({
      success: true,
      summary: {
        received: validation.received,
        imported: importedCount,
        invalid: validation.invalidCount,
        duplicates: duplicateCount,
        ticketTypesCreated: ticketTypesCreated.length,
        ticketTypesUpdated
      },
      ticketTypesCreated,
      errors
    });
  } catch (error) {
    if (transactionStarted) await client.query('ROLLBACK');
    if (error.statusCode === 400) {
      return res.status(400).json({ error: `${error.message} No rows were added.` });
    }
    console.error('Pre-event RSVP import error:', error);
    return res.status(500).json({ error: 'Unable to import attendees. No rows were added.' });
  } finally {
    client.release();
  }
};

exports.sendImportedRsvpQrBatch = async (req, res) => {
  try {
    const preEvent = await getOwnedPreEventRow(req.churchId, req.params.id);
    if (!preEvent) {
      return res.status(404).json({ error: 'Pre-event not found.' });
    }

    const reservation = await reserveImportedQrEmailBatch({
      churchId: req.churchId,
      preEventId: preEvent.id,
      maxCount: QR_EMAIL_BATCH_LIMIT
    });
    const selectedRsvps = reservation.reservations;

    if (selectedRsvps.length === 0) {
      return res.json({
        success: true,
        summary: {
          selected: 0,
          sent: 0,
          failed: 0,
          remainingUnsent: await countRemainingImportedQrEmails(preEvent.id)
        },
        errors: [],
        quota: reservation.quota
      });
    }

    const preparationResults = await mapWithConcurrency(
      selectedRsvps,
      QR_EMAIL_PREPARATION_CONCURRENCY,
      rsvp => prepareImportedQrEmail(preEvent, rsvp)
    );
    const preparedEmails = preparationResults.filter(result => result.prepared);
    const failures = preparationResults
      .filter(result => !result.prepared)
      .map(result => ({
        reservationId: result.reservationId,
        rsvpId: result.rsvpId,
        emailAddress: result.emailAddress,
        reason: result.reason || 'QR image preparation failed.'
      }));

    if (preparedEmails.length === 0) {
      const quota = await completeQrEmailBatch({
        churchId: req.churchId,
        failures
      });
      return res.json({
        success: true,
        summary: {
          selected: selectedRsvps.length,
          sent: 0,
          failed: failures.length,
          remainingUnsent: await countRemainingImportedQrEmails(preEvent.id)
        },
        errors: failures.map(({ rsvpId, emailAddress, reason }) => ({ rsvpId, emailAddress, reason })),
        quota
      });
    }

    const idempotencyHash = crypto
      .createHash('sha256')
      .update(preparedEmails.map(item => item.reservationId).join(','))
      .digest('hex')
      .slice(0, 48);
    let batchResult;
    try {
      batchResult = await sendRsvpQrEmailBatch({
        emails: preparedEmails.map(item => item.email),
        idempotencyKey: `rsvp-qr-${preEvent.id}-${idempotencyHash}`
      });
    } catch (providerError) {
      batchResult = {
        sent: false,
        accepted: [],
        errors: [],
        reason: providerError.message || 'The email provider rejected the QR email batch.'
      };
    }

    if (!batchResult.sent) {
      const providerFailures = preparedEmails.map(item => ({
        reservationId: item.reservationId,
        rsvpId: item.rsvpId,
        emailAddress: item.emailAddress,
        reason: batchResult.reason || 'The email provider rejected the QR email batch.'
      }));
      const allFailures = [...failures, ...providerFailures];
      const quota = await completeQrEmailBatch({
        churchId: req.churchId,
        failures: allFailures
      });
      await cleanupPreparedQrAssets(preparedEmails);

      return res.status(502).json({
        error: batchResult.reason || 'The email provider rejected the QR email batch.',
        summary: {
          selected: selectedRsvps.length,
          sent: 0,
          failed: allFailures.length,
          remainingUnsent: await countRemainingImportedQrEmails(preEvent.id)
        },
        errors: allFailures.map(({ rsvpId, emailAddress, reason }) => ({ rsvpId, emailAddress, reason })),
        quota
      });
    }

    const providerErrorByIndex = new Map(
      batchResult.errors
        .filter(error => Number.isInteger(Number(error.index)))
        .map(error => [Number(error.index), error.message || 'The email provider rejected this recipient.'])
    );
    const successes = [];
    const providerRejectedItems = [];
    let acceptedIndex = 0;

    preparedEmails.forEach((item, index) => {
      const providerError = providerErrorByIndex.get(index);
      if (providerError) {
        failures.push({
          reservationId: item.reservationId,
          rsvpId: item.rsvpId,
          emailAddress: item.emailAddress,
          reason: providerError
        });
        providerRejectedItems.push(item);
        return;
      }

      if (!batchResult.accepted[acceptedIndex]) {
        failures.push({
          reservationId: item.reservationId,
          rsvpId: item.rsvpId,
          emailAddress: item.emailAddress,
          reason: 'The email provider did not confirm this recipient.'
        });
        providerRejectedItems.push(item);
        return;
      }

      acceptedIndex += 1;
      successes.push({
        reservationId: item.reservationId,
        rsvpId: item.rsvpId,
        tokenHash: item.tokenHash
      });
    });

    const quota = await completeQrEmailBatch({
      churchId: req.churchId,
      successes,
      failures
    });
    await cleanupPreparedQrAssets(providerRejectedItems);

    return res.json({
      success: true,
      summary: {
        selected: selectedRsvps.length,
        sent: successes.length,
        failed: failures.length,
        remainingUnsent: await countRemainingImportedQrEmails(preEvent.id)
      },
      errors: failures.map(({ rsvpId, emailAddress, reason }) => ({ rsvpId, emailAddress, reason })),
      quota
    });
  } catch (error) {
    console.error('Send imported RSVP QR batch error:', error);
    return res.status(error.statusCode || 500).json({
      error: error.statusCode ? error.message : 'Unable to send imported RSVP QR emails.',
      code: error.code || null,
      quota: error.quota || null
    });
  }
};

exports.updatePreEvent = async (req, res) => {
  let uploadedBanner = null;

  try {
    const existing = await getOwnedPreEventRow(req.churchId, req.params.id);
    if (!existing) {
      return res.status(404).json({ error: 'Pre-event not found.' });
    }

    const title = cleanText(req.body.title ?? existing.title, 255);
    const eventDate = parseEventDate(req.body.eventDate ?? existing.event_date);
    const description = cleanText(req.body.description ?? existing.description, 5000);
    const venueName = cleanText(req.body.venueName ?? existing.venue_name, 255);
    const city = cleanText(req.body.city ?? existing.city, 120);
    const rsvpFields = normalizeRsvpFields(req.body.rsvpFields || existing.rsvp_fields);
    const rsvpFieldConfig = normalizeFieldConfig(req.body.rsvpFieldConfig || existing.rsvp_field_config || {});
    const customFormSchema = normalizeCustomFieldSchema(
      Object.prototype.hasOwnProperty.call(req.body, 'customFormSchema')
        ? req.body.customFormSchema
        : existing.custom_form_schema || []
    );
    const communityLinks = normalizeCommunityLinks(
      Object.prototype.hasOwnProperty.call(req.body, 'communityLinks')
        ? req.body.communityLinks
        : existing.community_links || []
    );
    const virtualAttendanceEnabled = typeof req.body.virtualAttendanceEnabled === 'boolean'
      ? req.body.virtualAttendanceEnabled
      : existing.virtual_attendance_enabled === true;
    const linkedProgramId = Object.prototype.hasOwnProperty.call(req.body, 'programId')
      ? await validateLinkedProgram(req.churchId, req.body.programId)
      : existing.program_id || null;
    const isRsvpActive = typeof req.body.isRsvpActive === 'boolean'
      ? req.body.isRsvpActive
      : existing.is_rsvp_active !== false;
    const discoverEnabled = typeof req.body.discoverEnabled === 'boolean'
      ? req.body.discoverEnabled
      : existing.discover_enabled === true;

    if (!title) {
      return res.status(400).json({ error: 'Event name is required.' });
    }

    if (!eventDate) {
      return res.status(400).json({ error: 'A valid event date and time is required.' });
    }

    const closesAtSent = Object.prototype.hasOwnProperty.call(req.body, 'rsvpClosesAt');
    const closing = parseRsvpClosesAt(closesAtSent ? req.body.rsvpClosesAt : existing.rsvp_closes_at, eventDate);
    if (closing.error) {
      // A saved closing time can fall outside the window when only the event date moved.
      const error = closesAtSent ? closing.error : 'RSVPs are set to close more than 12 hours after the new event time. Move the closing time earlier first.';
      return res.status(400).json({ error, field: 'rsvpClosesAt' });
    }
    const previousClose = toDate(existing.rsvp_closes_at);
    const closeChanged = (closing.value?.getTime() || null) !== (previousClose?.getTime() || null);
    if (closesAtSent && closeChanged && closing.value && closing.value.getTime() <= Date.now()) {
      return res.status(400).json({ error: 'That closing time has already passed. Pick a time in the future.', field: 'rsvpClosesAt' });
    }

    if (req.body.banner?.dataUrl) {
      uploadedBanner = await uploadEventFlyer({
        churchId: req.churchId,
        dataUrl: req.body.banner.dataUrl,
        folder: 'pre-events'
      });
    }

    const result = await pool.query(
      `UPDATE pre_events
       SET title = $1,
           program_id = $2,
           event_date = $3,
           description = $4,
           venue_name = $5,
           city = $6,
           discover_enabled = $7,
           banner_url = COALESCE($8, banner_url),
           banner_storage_path = COALESCE($9, banner_storage_path),
           banner_original_name = COALESCE($10, banner_original_name),
           rsvp_fields = $11::jsonb,
           rsvp_field_config = $12::jsonb,
           custom_form_schema = $13::jsonb,
           community_links = $14::jsonb,
           virtual_attendance_enabled = $15,
           is_rsvp_active = $16,
           rsvp_closes_at = $19,
           updated_at = CURRENT_TIMESTAMP
       WHERE id = $17 AND church_id = $18
       RETURNING *`,
      [
        title,
        linkedProgramId,
        eventDate,
        description || null,
        venueName || null,
        city || null,
        discoverEnabled,
        uploadedBanner?.flyerUrl || null,
        uploadedBanner?.flyerStoragePath || null,
        req.body.banner?.dataUrl ? cleanText(req.body.banner?.originalName, 255) || null : null,
        JSON.stringify(rsvpFields),
        JSON.stringify(rsvpFieldConfig),
        JSON.stringify(customFormSchema),
        JSON.stringify(communityLinks),
        virtualAttendanceEnabled,
        isRsvpActive,
        existing.id,
        req.churchId,
        closing.value
      ]
    );

    if (uploadedBanner?.flyerStoragePath && existing.banner_storage_path) {
      deleteEventFlyer(existing.banner_storage_path).catch(deleteError => {
        console.error('Old pre-event banner cleanup failed:', deleteError.message);
      });
    }

    return res.json({ preEvent: await withPersonalLinks(mapPreEvent(result.rows[0])) });
  } catch (error) {
    if (uploadedBanner?.flyerStoragePath) {
      deleteEventFlyer(uploadedBanner.flyerStoragePath).catch(deleteError => {
        console.error('Pre-event banner cleanup failed:', deleteError.message);
      });
    }

    const described = describeCreateError(error);
    if (described.status >= 500) console.error('Update pre-event error:', error);
    const body = {
      error: described.status === 500 ? 'We could not save your changes. Please try again.' : described.error
    };
    if (described.field) body.field = described.field;
    return res.status(described.status).json(body);
  }
};

exports.deletePreEvent = async (req, res) => {
  try {
    const existing = await getOwnedPreEventRow(req.churchId, req.params.id);
    if (!existing) {
      return res.status(404).json({ error: 'Pre-event not found.' });
    }

    if (await hasPaidOrders(pool, existing.id)) {
      return res.status(409).json({ error: 'Tickets have been sold for this event, so it can\'t be deleted. Use Pause sales to stop new buyers.' });
    }

    const flyerDesignPath = await getDesignPath(existing.id);
    await pool.query('DELETE FROM pre_events WHERE id = $1 AND church_id = $2', [existing.id, req.churchId]);
    if (flyerDesignPath) {
      deleteEventFlyer(flyerDesignPath).catch(deleteError => {
        console.error('Deleted pre-event flyer cleanup failed:', deleteError.message);
      });
    }

    if (existing.banner_storage_path) {
      deleteEventFlyer(existing.banner_storage_path).catch(deleteError => {
        console.error('Deleted pre-event banner cleanup failed:', deleteError.message);
      });
    }

    return res.json({ message: 'Pre-event deleted successfully.' });
  } catch (error) {
    console.error('Delete pre-event error:', error);
    return res.status(500).json({ error: 'Server error deleting pre-event.' });
  }
};

// The tickets a guest can choose from, or null when the page takes free RSVPs. Never includes the usher
// note, how many were sold, or how many are left beyond what one order can hold.
const getPublicTickets = async (preEvent, hasFreeRoom) => {
  const settings = await getTicketSettings(pool, preEvent.id);
  if (!settings.selling) return null;
  const tiers = sanitizeTiers(preEvent.ticket_tiers).filter((tier) => hasPrice(tier) && tier.onSale);
  const counts = await countByTier(pool, preEvent.id);
  return {
    maxPerOrder: MAX_PER_ORDER,
    feePayer: settings.feePayer,
    tiers: tiers.map((tier) => {
      const taken = counts.get(tier.id) || { sold: 0, held: 0 };
      const left = tier.price === 0 && !hasFreeRoom ? 0 : Math.max(0, tier.quantity - taken.sold - taken.held);
      const { price, guestPays } = priceTicket(tier.price, settings.feePayer);
      return {
        id: tier.id, name: tier.name, description: tier.description || '', price, guestFee: guestPays - price,
        soldOut: left === 0, available: Math.min(left, MAX_PER_ORDER), almostGone: left > 0 && left <= 10
      };
    })
  };
};

exports.getPublicPreEvent = async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT pe.id, pe.title, pe.event_date, pe.description, pe.venue_name, pe.city,
              pe.banner_url, pe.rsvp_fields, pe.rsvp_field_config, pe.custom_form_schema, pe.community_links, pe.slug, pe.is_rsvp_active,
              pe.rsvp_closes_at, pe.discover_enabled, pe.virtual_attendance_enabled, pe.church_id, c.church_name, c.logo_url AS church_logo_url,
              COUNT(per.id) AS rsvp_count
       FROM pre_events pe
       JOIN churches c ON c.id = pe.church_id
       LEFT JOIN pre_event_rsvps per ON per.pre_event_id = pe.id
       WHERE pe.slug = $1
       GROUP BY pe.id, c.church_name, c.logo_url`,
      [req.params.slug]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'RSVP page not found.' });
    }

    // An organiser suspended by the Ingather team: the page shows as closed.
    if (await isSuspended(result.rows[0].church_id)) result.rows[0].is_rsvp_active = false;
    const preEvent = mapPreEvent(result.rows[0]);
    // City picker: an HQ page can send each guest to their city's RSVP page. Never fails the page.
    const cityPicker = await getPublicCityPicker(result.rows[0].id);
    if (cityPicker) preEvent.cityPicker = cityPicker;
    // Plans (Dec 2026): tell visitors up front when the event is full. Never fails the page.
    try {
      const planRow = await pool.query('SELECT * FROM pre_events WHERE id = $1', [result.rows[0].id]);
      const room = await safeCheckGuestRoom(pool, planRow.rows[0], 1);
      const tickets = await getPublicTickets(planRow.rows[0], room.ok);
      if (tickets) preEvent.tickets = tickets;
      preEvent.registrationFull = !tickets && !room.ok;
      // "I'll be attending" flyer guests can make after they RSVP (paid plans), or null.
      preEvent.attendingFlyer = await getPublicFlyer(planRow.rows[0]);
    } catch (planError) {
      console.error('Public RSVP page plan check failed:', planError.message);
    }
    return res.json({ preEvent });
  } catch (error) {
    console.error('Get public pre-event error:', error);
    return res.status(500).json({ error: 'Server error fetching RSVP page.' });
  }
};

// Public Discover list. Optional query params:
//   q       search text (event title, city, venue, host or description)
//   city    exact city name, or "online" for events that allow online attendance
//   limit   1 to 60 (default 24)
//   offset  for "Show more events"
//   facets  "1" to also return the city chips (cities that actually have events)
exports.getDiscoverPreEvents = async (req, res) => {
  try {
    const limit = Math.min(Math.max(parseInt(req.query.limit || '24', 10) || 24, 1), 60);
    const offset = Math.min(Math.max(parseInt(req.query.offset || '0', 10) || 0, 0), 5000);
    const city = cleanText(req.query.city, 120);
    const search = cleanText(req.query.q, 120);
    const wantFacets = req.query.facets === '1' || req.query.facets === 'true';

    const hidden = [...(await suspendedIds())]; // suspended organisers (whole numbers only)
    const baseWhere = `pe.discover_enabled = TRUE
         AND pe.is_rsvp_active = TRUE
         AND pe.event_date >= (CURRENT_TIMESTAMP - INTERVAL '12 hours')
         AND (pe.rsvp_closes_at IS NULL OR pe.rsvp_closes_at > CURRENT_TIMESTAMP)${hidden.length ? `
         AND pe.church_id NOT IN (${hidden.join(', ')})` : ''}`;
    const filters = [];
    const filterParams = [];

    if (city) {
      if (city.toLowerCase() === 'online') {
        filters.push('pe.virtual_attendance_enabled = TRUE');
      } else {
        filterParams.push(city);
        filters.push(`LOWER(TRIM(pe.city)) = LOWER($${filterParams.length})`);
      }
    }

    if (search) {
      filterParams.push(`%${search.replace(/[\\%_]/g, (character) => `\\${character}`)}%`);
      const n = filterParams.length;
      filters.push(`(pe.title ILIKE $${n} OR pe.city ILIKE $${n} OR pe.venue_name ILIKE $${n}
           OR c.church_name ILIKE $${n} OR pe.description ILIKE $${n})`);
    }

    const where = [baseWhere, ...filters].join('\n         AND ');
    const listParams = [...filterParams, limit, offset];

    const result = await pool.query(
      `SELECT pe.id, pe.title, pe.event_date, pe.description, pe.venue_name, pe.city,
              pe.banner_url, pe.custom_form_schema, pe.community_links, pe.slug, pe.is_rsvp_active, pe.discover_enabled,
              pe.virtual_attendance_enabled, c.church_name, COUNT(per.id) AS rsvp_count
       FROM pre_events pe
       JOIN churches c ON c.id = pe.church_id
       LEFT JOIN pre_event_rsvps per ON per.pre_event_id = pe.id
       WHERE ${where}
       GROUP BY pe.id, c.church_name
       ORDER BY pe.event_date ASC, pe.created_at DESC
       LIMIT $${filterParams.length + 1} OFFSET $${filterParams.length + 2}`,
      listParams
    );

    const countResult = await pool.query(
      `SELECT COUNT(*) AS total
       FROM pre_events pe
       JOIN churches c ON c.id = pe.church_id
       WHERE ${where}`,
      filterParams
    );
    const total = parseInt(countResult.rows[0]?.total || 0, 10);

    const payload = {
      preEvents: result.rows.map(mapPreEvent),
      total,
      hasMore: offset + result.rows.length < total
    };

    if (wantFacets) {
      const facetResult = await pool.query(
        `SELECT INITCAP(LOWER(TRIM(pe.city))) AS city, COUNT(*) AS count
         FROM pre_events pe
         WHERE ${baseWhere}
           AND COALESCE(TRIM(pe.city), '') <> ''
         GROUP BY INITCAP(LOWER(TRIM(pe.city)))
         ORDER BY COUNT(*) DESC, INITCAP(LOWER(TRIM(pe.city))) ASC
         LIMIT 8`
      );
      const onlineResult = await pool.query(
        `SELECT COUNT(*) AS count FROM pre_events pe WHERE ${baseWhere} AND pe.virtual_attendance_enabled = TRUE`
      );
      payload.cities = facetResult.rows.map((row) => ({ name: row.city, count: parseInt(row.count, 10) }));
      payload.onlineCount = parseInt(onlineResult.rows[0]?.count || 0, 10);
    }

    return res.json(payload);
  } catch (error) {
    console.error('Get discover pre-events error:', error);
    return res.status(500).json({ error: 'Server error fetching discover events.' });
  }
};

exports.submitPublicRsvp = async (req, res) => {
  try {
    const eventResult = await pool.query(
      `SELECT pe.*, c.church_name
       FROM pre_events pe
       JOIN churches c ON c.id = pe.church_id
       WHERE pe.slug = $1`,
      [req.params.slug]
    );

    if (eventResult.rows.length === 0) {
      return res.status(404).json({ error: 'RSVP page not found.' });
    }

    const preEvent = eventResult.rows[0];
    if (preEvent.is_rsvp_active === false || await isSuspended(preEvent.church_id)) {
      return res.status(403).json({ error: 'RSVPs are currently closed for this event.' });
    }

    if (getRsvpWindow(preEvent).ended) {
      return res.status(403).json({ error: 'RSVPs have closed for this event.', code: 'RSVP_ENDED' });
    }

    // A page that sells tickets has no free way in.
    if ((await getTicketSettings(pool, preEvent.id)).selling) {
      return res.status(409).json({ error: 'This event sells tickets. Refresh the page to buy yours.', code: 'TICKETS_ONLY' });
    }

    const payload = validateRsvpPayload(
      preEvent.rsvp_fields,
      preEvent.custom_form_schema || [],
      req.body.formData || req.body,
      preEvent.virtual_attendance_enabled === true,
      preEvent.rsvp_field_config || {}
    );

    // Security: one event can take only so many public RSVPs an hour (RSVP_EVENT_HOURLY_CAP).
    if (await isEventOverHourlyCap(preEvent.id)) {
      return res.status(429).json({ error: EVENT_BUSY_MESSAGE, code: 'RSVP_BUSY' });
    }

    // Plans (Dec 2026): a full event takes no new RSVPs. Guests already registered are unaffected.
    const room = await safeCheckGuestRoom(pool, preEvent, 1);
    if (!room.ok) {
      return res.status(403).json({ error: PUBLIC_FULL_MESSAGE, code: 'EVENT_FULL' });
    }

    const rsvp = await insertPreEventRsvp(preEvent, payload, 'public');

    // Unusual volume alerts the organiser and the Ingather team. It never pauses emails.
    checkRsvpVolume(preEvent);

    // The spot is saved, so answer the guest now. Making the QR and emailing it can take
    // several seconds (image upload + email provider); waiting for it made slow connections
    // show an error even though the RSVP had worked. The email goes out straight after.
    res.status(201).json({
      success: true,
      message: 'Your access is secured. See you there!',
      qrEmailQueued: true,
      qrEmailSent: false,
      emailWarning: null,
      sentTo: rsvp.email_address || payload.emailAddress || null,
      rsvp: mapRsvp(rsvp)
    });

    // If this email fails, the RSVP shows "Not sent" on the organizer's dashboard, where it can be resent.
    // Returned so tests can wait for it; Express ignores it, and it never rejects.
    return sendAndRefreshRsvpQr(preEvent, rsvp, generateRsvpCheckinToken())
      .then(({ emailResult }) => {
        if (!emailResult?.sent) {
          console.error(`RSVP QR email not sent (RSVP ${rsvp.id}):`, emailResult?.reason || 'unknown reason');
        }
      })
      .catch((emailError) => {
        console.error(`RSVP QR email send failed (RSVP ${rsvp.id}):`, emailError.message);
      });
  } catch (error) {
    if (res.headersSent) {
      console.error('Submit public RSVP error after responding:', error);
      return undefined;
    }

    if (error.code === '23505') {
      return res.status(409).json({
        error: "You've already RSVP'd with this email. Check your inbox and spam folder for your QR pass from Ingather.",
        code: 'ALREADY_REGISTERED'
      });
    }

    const isValidationError = /required|valid email|valid http|age must|valid gender|invalid option|select how|web links/i.test(error.message || '');
    if (isValidationError) {
      return res.status(400).json({ error: error.message });
    }

    console.error('Submit public RSVP error:', error);
    return res.status(500).json({ error: 'Server error submitting RSVP.' });
  }
};

exports.createManualRsvp = async (req, res) => {
  try {
    const preEvent = await getOwnedPreEventRow(req.churchId, req.params.id);
    if (!preEvent) {
      return res.status(404).json({ error: 'Pre-event not found.' });
    }

    const payload = validateRsvpPayload(
      preEvent.rsvp_fields,
      preEvent.custom_form_schema || [],
      req.body.formData || {},
      preEvent.virtual_attendance_enabled === true,
      preEvent.rsvp_field_config || {}
    );

    // Optional ticket type chosen by the organiser (checked before anything is saved).
    const manualTierId = req.body.ticketTierId ? String(req.body.ticketTierId) : null;
    const manualTier = manualTierId
      ? sanitizeTiers(preEvent.ticket_tiers).find(tier => tier.id === manualTierId)
      : null;
    if (manualTierId && !manualTier) {
      return res.status(400).json({ error: 'That ticket type no longer exists. Refresh and try again.' });
    }

    const room = await safeCheckGuestRoom(pool, preEvent, 1);
    if (!room.ok) {
      return res.status(403).json({ error: organiserLimitMessage(room, 1), code: 'PLAN_LIMIT' });
    }

    let rsvp = await insertPreEventRsvp(preEvent, payload, 'manual');
    if (manualTier) {
      const withTier = await pool.query(
        'UPDATE pre_event_rsvps SET ticket_tier = $1 WHERE id = $2 RETURNING *',
        [manualTier.name, rsvp.id]
      );
      rsvp = withTier.rows[0] || rsvp;
    }
    let qrEmail = { sent: false };
    const shouldSendQrEmail = req.body.sendQrEmail !== false;

    if (shouldSendQrEmail) {
      try {
        const sendResult = await sendAndRefreshRsvpQr(preEvent, rsvp, generateRsvpCheckinToken());
        qrEmail = sendResult.emailResult;
        rsvp = sendResult.rsvp;
      } catch (emailError) {
        console.error('Manual RSVP QR email send failed:', emailError.message);
        qrEmail = { sent: false, reason: emailError.message };
      }
    }

    return res.status(201).json({
      success: true,
      message: shouldSendQrEmail && !qrEmail.sent
        ? 'RSVP added, but the QR email was not sent. You can resend it from the table.'
        : 'RSVP added successfully.',
      qrEmailSent: Boolean(qrEmail.sent),
      emailWarning: shouldSendQrEmail && !qrEmail.sent ? (qrEmail.reason || 'QR email was not sent.') : null,
      quota: qrEmail.quota || null,
      qrEmailQuota: qrEmail.quota || null,
      rsvp: mapRsvp(rsvp)
    });
  } catch (error) {
    if (error.code === '23505') {
      return res.status(409).json({ error: 'This email has already secured access for this event.' });
    }

    const isValidationError = /required|valid email|valid http|age must|valid gender|invalid option|select how|web links/i.test(error.message || '');
    if (isValidationError) {
      return res.status(400).json({ error: error.message, customErrors: error.customErrors || null });
    }

    console.error('Create manual RSVP error:', error);
    return res.status(500).json({ error: 'Server error adding RSVP manually.' });
  }
};

exports.resendRsvpQrEmail = async (req, res) => {
  try {
    const preEvent = await getOwnedPreEventRow(req.churchId, req.params.id);
    if (!preEvent) {
      return res.status(404).json({ error: 'Pre-event not found.' });
    }

    const rsvpResult = await pool.query(
      `SELECT *
       FROM pre_event_rsvps
       WHERE id = $1 AND pre_event_id = $2`,
      [req.params.rsvpId, preEvent.id]
    );

    if (rsvpResult.rows.length === 0) {
      return res.status(404).json({ error: 'RSVP record not found.' });
    }

    const rsvp = rsvpResult.rows[0];
    if (rsvp.status === 'checked_in') {
      return res.status(400).json({ error: 'This RSVP has already checked in.' });
    }

    const emailResult = await sendCheckinQrForRsvp({ preEvent, rsvp });
    if (!emailResult.sent) {
      return res.status(500).json({
        error: emailResult.reason || 'Failed to send RSVP QR email.',
        quota: emailResult.quota || null
      });
    }

    const refreshed = await pool.query('SELECT * FROM pre_event_rsvps WHERE id = $1', [rsvp.id]);
    return res.json({
      success: true,
      message: 'RSVP QR email resent.',
      rsvp: mapRsvp(refreshed.rows[0]),
      quota: emailResult.quota || null
    });
  } catch (error) {
    console.error('Resend RSVP QR email error:', error);
    return res.status(error.statusCode || 500).json({
      error: error.statusCode ? error.message : 'Server error resending RSVP QR email.',
      code: error.code || null,
      quota: error.quota || null
    });
  }
};

// ---------- Ticket types (Nov 2026) ----------
// Organisers name their own types (Regular, VIP, Front Row ...). Each change runs in a transaction
// with the RSVP page row locked, so two people editing at once cannot lose each other's changes.
const withLockedTicketTiers = async (churchId, preEventId, work) => {
  const client = await pool.connect();
  let transactionStarted = false;
  try {
    await client.query('BEGIN');
    transactionStarted = true;
    const result = await client.query(
      'SELECT id, ticket_tiers FROM pre_events WHERE id = $1 AND church_id = $2 FOR UPDATE',
      [preEventId, churchId]
    );
    if (result.rows.length === 0) {
      throw Object.assign(new Error('Pre-event not found.'), { statusCode: 404 });
    }
    const tiers = sanitizeTiers(result.rows[0].ticket_tiers);
    const outcome = await work(client, tiers);
    await client.query(
      'UPDATE pre_events SET ticket_tiers = $1::jsonb, updated_at = CURRENT_TIMESTAMP WHERE id = $2',
      [JSON.stringify(outcome.tiers), preEventId]
    );
    await client.query('COMMIT');
    transactionStarted = false;
    return outcome;
  } catch (error) {
    if (transactionStarted) await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
};

const sendTicketTierError = (res, error, fallback) => {
  if (error.statusCode) return res.status(error.statusCode).json({ error: error.message });
  console.error(`${fallback}:`, error);
  return res.status(500).json({ error: `${fallback}. Please try again.` });
};

// Guests per ticket type, plus how many have checked in.
const countGuestsByTier = async (preEventId) => {
  const result = await pool.query(
    `SELECT LOWER(ticket_tier) AS tier_key,
            COUNT(*)::int AS guests,
            COUNT(*) FILTER (WHERE status = 'checked_in')::int AS checked_in
     FROM pre_event_rsvps
     WHERE pre_event_id = $1 AND ticket_tier IS NOT NULL
     GROUP BY LOWER(ticket_tier)`,
    [preEventId]
  );
  return result.rows;
};

// POST /api/pre-events/:id/ticket-tiers { name, color, note }
exports.createTicketTier = async (req, res) => {
  try {
    const outcome = await withLockedTicketTiers(req.churchId, req.params.id, async (client, tiers) => {
      if (tiers.length >= MAX_TIERS) {
        throw Object.assign(new Error(`An RSVP page can have up to ${MAX_TIERS} ticket types.`), { statusCode: 400 });
      }
      const clean = validateTierInput(req.body || {}, tiers);
      const tier = { id: crypto.randomBytes(4).toString('hex'), ...clean, ...validateSaleInput(req.body || {}) };
      return { tiers: [...tiers, tier], tier };
    });
    return res.status(201).json({ ticketTiers: outcome.tiers, ticketTier: outcome.tier });
  } catch (error) {
    return sendTicketTierError(res, error, 'Could not add the ticket type');
  }
};

// PUT /api/pre-events/:id/ticket-tiers/:tierId { name?, color?, note? }
// Renaming a type renames it for every guest who holds it.
exports.updateTicketTier = async (req, res) => {
  try {
    const outcome = await withLockedTicketTiers(req.churchId, req.params.id, async (client, tiers) => {
      const current = tiers.find(tier => tier.id === req.params.tierId);
      if (!current) throw Object.assign(new Error('That ticket type no longer exists.'), { statusCode: 404 });
      const clean = validateTierInput({
        name: req.body?.name ?? current.name,
        color: req.body?.color ?? current.color,
        note: req.body?.note ?? current.note
      }, tiers, current.id);
      const sale = validateSaleInput(req.body || {}, current);
      const taken = (await countByTier(client, req.params.id)).get(current.id);
      if (taken?.sold && Object.keys(sale).length > 0) {
        if (!hasPrice(sale)) throw Object.assign(new Error(`You've sold ${taken.sold} of these. Take it off sale instead of removing the price.`), { statusCode: 409 });
        if (sale.quantity < taken.sold) throw Object.assign(new Error(`You've already sold ${taken.sold}, so there can't be fewer than that.`), { statusCode: 409 });
      }
      let guestsRenamed = 0;
      if (clean.name !== current.name) {
        const renamed = await client.query(
          `UPDATE pre_event_rsvps
           SET ticket_tier = $1, updated_at = CURRENT_TIMESTAMP
           WHERE pre_event_id = $2 AND LOWER(ticket_tier) = LOWER($3)`,
          [clean.name, req.params.id, current.name]
        );
        guestsRenamed = renamed.rowCount;
      }
      const updated = { ...current, ...clean, ...sale };
      return { tiers: tiers.map(tier => (tier.id === current.id ? updated : tier)), tier: updated, guestsRenamed };
    });
    return res.json({ ticketTiers: outcome.tiers, ticketTier: outcome.tier, guestsRenamed: outcome.guestsRenamed });
  } catch (error) {
    return sendTicketTierError(res, error, 'Could not update the ticket type');
  }
};

// DELETE /api/pre-events/:id/ticket-tiers/:tierId?moveTo=<tierId>
// Guests holding the deleted type move to another type, or to no type. This is also how two
// similar types ("Front Row", "front-row ticket") are merged into one.
exports.deleteTicketTier = async (req, res) => {
  try {
    const outcome = await withLockedTicketTiers(req.churchId, req.params.id, async (client, tiers) => {
      const current = tiers.find(tier => tier.id === req.params.tierId);
      if (!current) throw Object.assign(new Error('That ticket type no longer exists.'), { statusCode: 404 });
      const taken = (await countByTier(client, req.params.id)).get(current.id);
      if (taken?.sold || taken?.held) {
        throw Object.assign(new Error(`${current.name} tickets have been bought, so this type can't be removed. Edit it and take it off sale instead.`), { statusCode: 409 });
      }
      const moveToId = String(req.query.moveTo || '').trim();
      const target = moveToId ? tiers.find(tier => tier.id === moveToId && tier.id !== current.id) : null;
      if (moveToId && !target) {
        throw Object.assign(new Error('Choose a ticket type that still exists to move these guests to.'), { statusCode: 400 });
      }
      const moved = await client.query(
        `UPDATE pre_event_rsvps
         SET ticket_tier = $1, updated_at = CURRENT_TIMESTAMP
         WHERE pre_event_id = $2 AND LOWER(ticket_tier) = LOWER($3)`,
        [target ? target.name : null, req.params.id, current.name]
      );
      return { tiers: tiers.filter(tier => tier.id !== current.id), guestsMoved: moved.rowCount, movedTo: target ? target.name : null };
    });
    return res.json({ ticketTiers: outcome.tiers, guestsMoved: outcome.guestsMoved, movedTo: outcome.movedTo });
  } catch (error) {
    return sendTicketTierError(res, error, 'Could not delete the ticket type');
  }
};

// PUT /api/pre-events/:id/ticket-tiers/order { ids: [...] } — display order.
exports.reorderTicketTiers = async (req, res) => {
  try {
    const ids = Array.isArray(req.body?.ids) ? req.body.ids.map(String) : [];
    const outcome = await withLockedTicketTiers(req.churchId, req.params.id, async (client, tiers) => {
      const byId = new Map(tiers.map(tier => [tier.id, tier]));
      const ordered = ids.filter(id => byId.has(id)).map(id => byId.get(id));
      const rest = tiers.filter(tier => !ids.includes(tier.id));
      return { tiers: [...ordered, ...rest] };
    });
    return res.json({ ticketTiers: outcome.tiers });
  } catch (error) {
    return sendTicketTierError(res, error, 'Could not reorder the ticket types');
  }
};

// GET /api/pre-events/:id/ticket-tiers — types with guest and check-in counts.
exports.getTicketTiers = async (req, res) => {
  try {
    const preEvent = await getOwnedPreEventRow(req.churchId, req.params.id);
    if (!preEvent) return res.status(404).json({ error: 'Pre-event not found.' });
    const tiers = sanitizeTiers(preEvent.ticket_tiers);
    const counts = new Map((await countGuestsByTier(preEvent.id)).map(row => [row.tier_key, row]));
    return res.json({
      ticketTiers: tiers.map(tier => ({
        ...tier,
        guests: counts.get(tier.name.toLowerCase())?.guests || 0,
        checkedIn: counts.get(tier.name.toLowerCase())?.checked_in || 0
      }))
    });
  } catch (error) {
    return sendTicketTierError(res, error, 'Could not load the ticket types');
  }
};

// PUT /api/pre-events/:id/rsvps/:rsvpId/ticket-tier { tierId | null }
// The guest keeps the same QR pass; the scanner shows the new type from now on.
exports.setRsvpTicketTier = async (req, res) => {
  try {
    const preEvent = await getOwnedPreEventRow(req.churchId, req.params.id);
    if (!preEvent) return res.status(404).json({ error: 'Pre-event not found.' });
    const tiers = sanitizeTiers(preEvent.ticket_tiers);
    const tierId = req.body?.tierId ? String(req.body.tierId) : null;
    const tier = tierId ? tiers.find(item => item.id === tierId) : null;
    if (tierId && !tier) return res.status(400).json({ error: 'That ticket type no longer exists. Refresh and try again.' });
    const result = await pool.query(
      `UPDATE pre_event_rsvps
       SET ticket_tier = $1, updated_at = CURRENT_TIMESTAMP
       WHERE id = $2 AND pre_event_id = $3
       RETURNING *`,
      [tier ? tier.name : null, req.params.rsvpId, preEvent.id]
    );
    if (result.rows.length === 0) return res.status(404).json({ error: 'RSVP record not found.' });
    return res.json({ rsvp: mapRsvp(result.rows[0]) });
  } catch (error) {
    return sendTicketTierError(res, error, 'Could not change the ticket type');
  }
};

// Shared with ticket sales (controllers/ticketController.js) and unit tests.
exports.validateRsvpPayload = validateRsvpPayload;
exports.getRsvpWindow = getRsvpWindow;
exports.sendAndRefreshRsvpQr = sendAndRefreshRsvpQr;
exports.generateRsvpCheckinToken = generateRsvpCheckinToken;

// Public RSVP pass: the guest opens their pass from the link in their RSVP email.
// It returns only what the pass shows. Never the guest's email, phone or answers.
exports.getPublicRsvpPass = async (req, res) => {
  try {
    const rawToken = String(req.params.token || '').trim();
    const normalized = normalizeRsvpCheckinToken(rawToken);
    if (normalized.length < 6 || normalized.length > 64) {
      return res.status(404).json({ error: 'This pass link is not valid.' });
    }

    const hashes = [...new Set([
      hashRsvpCheckinToken(normalized),
      crypto.createHash('sha256').update(rawToken).digest('hex')
    ])];

    const result = await pool.query(
      `SELECT per.full_name, per.attendance_mode, per.status, per.checked_in_at,
              to_jsonb(per)->>'ticket_tier' AS ticket_tier,
              to_jsonb(pe)->'ticket_tiers' AS ticket_tiers,
              pe.title, pe.event_date, pe.venue_name, pe.city, pe.banner_url, pe.slug,
              pe.virtual_attendance_enabled, c.church_name,
              p.is_active AS program_is_active
       FROM pre_event_rsvps per
       JOIN pre_events pe ON pe.id = per.pre_event_id
       JOIN churches c ON c.id = pe.church_id
       LEFT JOIN programs p ON p.id = pe.program_id
       WHERE per.checkin_token_hash = ANY($1::text[])
       LIMIT 1`,
      [hashes]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'This pass link is not valid.' });
    }

    const row = result.rows[0];
    // The guest sees their ticket type's name and colour; the usher note stays with the ushers.
    const tier = resolveTicketTier(row.ticket_tiers, row.ticket_tier);
    return res.json({
      pass: {
        guestName: row.full_name || '',
        ticketTier: tier ? { name: tier.name, color: tier.color, bg: tier.bg, fg: tier.fg } : null,
        attendanceMode: row.attendance_mode || null,
        checkedIn: row.status === 'checked_in',
        checkedInAt: row.checked_in_at,
        code: normalized,
        event: {
          title: row.title,
          organizerName: row.church_name,
          eventDate: row.event_date,
          venueName: row.venue_name,
          city: row.city,
          bannerUrl: row.banner_url,
          slug: row.slug,
          virtualAttendanceEnabled: Boolean(row.virtual_attendance_enabled),
          checkInClosed: row.program_is_active === false
        }
      }
    });
  } catch (error) {
    console.error('Get RSVP pass error:', error);
    return res.status(500).json({ error: 'Server error loading this pass.' });
  }
};
