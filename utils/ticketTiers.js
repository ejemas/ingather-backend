// Ticket types for RSVP pages (Nov 2026): Regular, VIP, Front Row ... in the organiser's own words.
// Stored on pre_events.ticket_tiers as [{ id, name, color, note }]; a guest's type is the name in
// pre_event_rsvps.ticket_tier. Only the organiser sets a guest's type (import, manual add, edit).
const crypto = require('crypto');

const MAX_TIERS = 20;
const MAX_TIER_NAME = 60;
const MAX_TIER_NOTE = 140;

// A fixed palette, so colours are always safe to put in emails and pages.
// bg = badge background, fg = badge text.
const TIER_COLORS = {
  gold: { bg: '#F6E7B8', fg: '#7A5200', label: 'Gold' },
  black: { bg: '#1F1B18', fg: '#FFFFFF', label: 'Black' },
  orange: { bg: '#FDE3D3', fg: '#B23F05', label: 'Orange' },
  blue: { bg: '#DCEAFE', fg: '#1D4E9E', label: 'Blue' },
  green: { bg: '#D9F2E1', fg: '#166534', label: 'Green' },
  purple: { bg: '#EDE4FE', fg: '#5B2BB5', label: 'Purple' },
  red: { bg: '#FDE0E0', fg: '#A61B1B', label: 'Red' },
  grey: { bg: '#ECEBE9', fg: '#3F3A36', label: 'Grey' }
};
const COLOR_KEYS = Object.keys(TIER_COLORS);
// Colours handed out in order to types created automatically by an import.
const AUTO_COLORS = ['blue', 'gold', 'purple', 'green', 'black', 'orange', 'red', 'grey'];

// "  vip   ticket " -> "vip ticket"; keeps the organiser's own casing.
const normalizeTierName = (value) => String(value ?? '')
  .replace(/[\u0000-\u001F\u007F]/g, ' ')
  .replace(/\s+/g, ' ')
  .trim();

// For matching: "VIP", "vip" and " Vip " are the same type.
const tierKey = (value) => normalizeTierName(value).toLowerCase();

const newTierId = () => crypto.randomBytes(4).toString('hex');

const cleanColor = (value, fallback = 'grey') => (COLOR_KEYS.includes(value) ? value : fallback);

// Whatever is stored, hand back a clean list (also copes with null or a column that is not there yet).
const sanitizeTiers = (value) => {
  let list = value;
  if (typeof list === 'string') {
    try { list = JSON.parse(list); } catch (error) { list = []; }
  }
  if (!Array.isArray(list)) return [];
  const seen = new Set();
  const result = [];
  list.forEach((item) => {
    const name = normalizeTierName(item?.name).slice(0, MAX_TIER_NAME);
    const key = name.toLowerCase();
    if (!name || seen.has(key) || result.length >= MAX_TIERS) return;
    seen.add(key);
    result.push({
      id: /^[a-f0-9]{8}$/.test(String(item?.id || '')) ? item.id : newTierId(),
      name,
      color: cleanColor(item?.color),
      note: normalizeTierName(item?.note).slice(0, MAX_TIER_NOTE)
    });
  });
  return result;
};

// The ticket type to show for a guest: their type with its colour and usher note, or null.
// A type that is no longer set up still shows (in grey), so nothing disappears at the door.
const resolveTicketTier = (tiers, name) => {
  const clean = normalizeTierName(name);
  if (!clean) return null;
  const found = sanitizeTiers(tiers).find(tier => tier.name.toLowerCase() === clean.toLowerCase());
  const color = found ? found.color : 'grey';
  return {
    name: found ? found.name : clean,
    color,
    note: found ? found.note : '',
    bg: TIER_COLORS[color].bg,
    fg: TIER_COLORS[color].fg
  };
};

// Checks one type from the organiser. Throws a readable error the controller turns into a 400.
const validateTierInput = ({ name, color, note }, existing = [], ignoreId = null) => {
  const cleanName = normalizeTierName(name);
  if (!cleanName) throw Object.assign(new Error('Give the ticket type a name.'), { statusCode: 400 });
  if (cleanName.length > MAX_TIER_NAME) {
    throw Object.assign(new Error(`Ticket type names can be up to ${MAX_TIER_NAME} characters.`), { statusCode: 400 });
  }
  const clash = existing.find(tier => tier.id !== ignoreId && tier.name.toLowerCase() === cleanName.toLowerCase());
  if (clash) throw Object.assign(new Error(`You already have a ticket type called "${clash.name}".`), { statusCode: 409 });
  const cleanNote = normalizeTierName(note);
  if (cleanNote.length > MAX_TIER_NOTE) {
    throw Object.assign(new Error(`The usher note can be up to ${MAX_TIER_NOTE} characters.`), { statusCode: 400 });
  }
  return { name: cleanName, color: cleanColor(color, 'blue'), note: cleanNote };
};

// For an import: the ticket types found in the rows, grouped so "VIP" and "vip" are one type,
// added to the event's list (existing types keep their name, colour and note).
const mergeImportedTierNames = (existingTiers, names) => {
  const tiers = sanitizeTiers(existingTiers);
  const byKey = new Map(tiers.map(tier => [tier.name.toLowerCase(), tier]));
  const created = [];
  names.forEach((raw) => {
    const name = normalizeTierName(raw);
    if (!name) return;
    const key = name.toLowerCase();
    if (byKey.has(key)) return;
    if (tiers.length >= MAX_TIERS) {
      throw Object.assign(new Error(`An RSVP page can have up to ${MAX_TIERS} ticket types. This file would add more.`), { statusCode: 400 });
    }
    const tier = { id: newTierId(), name, color: AUTO_COLORS[tiers.length % AUTO_COLORS.length], note: '' };
    tiers.push(tier);
    byKey.set(key, tier);
    created.push(tier.name);
  });
  // The canonical name for every key, so each guest is stored with the type's exact spelling.
  const canonical = (raw) => {
    const key = tierKey(raw);
    return key ? (byKey.get(key)?.name || null) : null;
  };
  return { tiers, created, canonical };
};

module.exports = {
  MAX_TIERS,
  MAX_TIER_NAME,
  MAX_TIER_NOTE,
  TIER_COLORS,
  COLOR_KEYS,
  normalizeTierName,
  tierKey,
  sanitizeTiers,
  resolveTicketTier,
  validateTierInput,
  mergeImportedTierNames
};
