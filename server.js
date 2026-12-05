'use strict';

const express = require('express');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const { DEFAULTS, DEFAULT_OFFICIALS } = require('./lib/seed');

const PORT = process.env.PORT || 3000;
const DATA_DIR = path.join(__dirname, 'data');
const DB_FILE = path.join(DATA_DIR, 'database.json');
const DB_VERSION = 2;

const ADMIN_COOKIE = 'pinya_admin';
const RESIDENT_COOKIE = 'pinya_resident';
const SESSION_TTL_MS = 2 * 60 * 60 * 1000;
const MIN_PASSWORD_LENGTH = 6;
const MAX_ITEMS = 2000;

// What each collection must contain. Admins may replace a whole collection at once.
const COLLECTIONS = {
  residents: { required: ['id', 'fullName'], dates: ['birthdate'] },
  announcements: { required: ['id', 'title'] },
  facilities: { required: ['id', 'name'] },
  equipment: { required: ['id', 'name'] },
  resolutions: { required: ['id', 'title'] },
  certHistory: { required: ['id'] },
  appointments: { required: ['id', 'residentName'] },
  certRequests: { required: ['id', 'residentId'] },
  officials: { required: ['id', 'name'] }
};

// ---------- Small helpers ----------
const text = (value, max = 200) => String(value ?? '').trim().slice(0, max);
const isISODate = value => /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(Date.parse(value));
const todayISO = () => new Date().toISOString().slice(0, 10);
const digitsOnly = value => String(value ?? '').replace(/\D/g, '');
const newId = prefix => `${prefix}-${Date.now()}-${crypto.randomBytes(2).toString('hex')}`;
const sameName = (a, b) => text(a, 120).toLowerCase() === text(b, 120).toLowerCase();

// Names are compared ignoring case, accents, punctuation and word order.
// A typed middle initial ("Maria S. Reyes") matches a full middle name ("Maria Santos Reyes").
function parseName(value) {
  const all = String(value ?? '')
    .toLowerCase()
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter(token => token && token !== 'hon');
  return { words: all.filter(t => t.length > 1), initials: all.filter(t => t.length === 1) };
}
const nameTokens = value => parseName(value).words;

// Does the typed name refer to this resident? Every typed word must be in the resident's name, and any
// resident word the typed name left out must be covered by a typed initial.
function sameResidentName(typed, stored) {
  const t = parseName(typed);
  const r = parseName(stored);
  if (!t.words.length || !t.words.every(w => r.words.includes(w))) return false;
  const missing = r.words.filter(w => !t.words.includes(w));
  const initials = [...t.initials];
  return missing.every(word => {
    const at = initials.indexOf(word[0]);
    if (at === -1) return false;
    initials.splice(at, 1);
    return true;
  });
}
const nameKey = value => nameTokens(value).sort().join(' ');

// Looks a typed name up in the verified residents: one exact match plus close matches to suggest.
function findResidentsByName(name) {
  const tokens = nameTokens(name);
  if (!tokens.length) return { exact: null, similar: [] };
  const exact = db.residents.find(r => sameResidentName(name, r.fullName)) || null;
  const similar = db.residents
    .filter(r => r !== exact)
    .map(r => ({ r, shared: nameTokens(r.fullName).filter(t => tokens.includes(t)).length }))
    .filter(({ shared }) => shared >= Math.min(2, tokens.length))
    .sort((a, b) => b.shared - a.shared)
    .slice(0, 5)
    .map(({ r }) => ({ id: r.id, fullName: r.fullName, barangayId: r.barangayId }));
  return { exact, similar };
}

function nextBarangayId() {
  const year = new Date().getFullYear();
  const highest = db.residents.reduce((max, r) => {
    const match = /^BP-\d{4}-(\d+)$/.exec(String(r.barangayId ?? ''));
    return match ? Math.max(max, Number(match[1])) : max;
  }, 0);
  return `BP-${year}-${String(highest + 1).padStart(4, '0')}`;
}

function newValidationNo() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  for (;;) {
    const code = Array.from(crypto.randomBytes(5), b => alphabet[b % alphabet.length]).join('');
    const value = `VR-${new Date().getFullYear()}-${code}`;
    if (!db.registrations.some(r => r.validationNo === value)) return value;
  }
}

function calculateAge(birthdate) {
  if (!isISODate(birthdate)) return null;
  const [year, month, day] = birthdate.split('-').map(Number);
  const now = new Date();
  let age = now.getFullYear() - year;
  if (now.getMonth() + 1 < month || (now.getMonth() + 1 === month && now.getDate() < day)) age--;
  return Math.max(age, 0);
}

// Validates and cleans a list of records sent by the admin page.
function cleanCollection(key, items) {
  const rule = COLLECTIONS[key];
  if (!Array.isArray(items) || items.length > MAX_ITEMS) return { error: 'Invalid list.' };

  const seen = new Set();
  const cleaned = [];
  for (const raw of items) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { error: 'Invalid record.' };
    const record = {};
    for (const [field, value] of Object.entries(raw)) {
      if (value === null || ['string', 'number', 'boolean'].includes(typeof value)) {
        record[field] = typeof value === 'string' ? value.slice(0, 2000) : value;
      }
    }
    if (rule.required.some(field => !String(record[field] ?? '').trim())) {
      return { error: `Each record needs: ${rule.required.join(', ')}.` };
    }
    if ((rule.dates || []).some(field => record[field] && !isISODate(String(record[field])))) {
      return { error: 'Invalid date in record.' };
    }
    if (seen.has(record.id)) return { error: 'Duplicate record id.' };
    seen.add(record.id);
    cleaned.push(record);
  }
  return { items: cleaned };
}

// ---------- Database (JSON file, loaded once, written atomically) ----------
let db;

function saveDB() {
  const tmp = `${DB_FILE}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(db, null, 2), 'utf-8');
  fs.renameSync(tmp, DB_FILE);
}

function createAdmin() {
  const password = process.env.ADMIN_PASSWORD || crypto.randomBytes(6).toString('base64url');
  if (!process.env.ADMIN_PASSWORD) {
    console.log(`\n*** FIRST RUN — admin login: admin / ${password}  (change it in the Admin Portal) ***\n`);
  }
  return {
    username: 'admin',
    passwordHash: bcrypt.hashSync(password, 10),
    fullName: 'Hon. Reymon V. Samonte / Brgy. Secretary',
    updatedAt: new Date().toISOString()
  };
}

function loadDB() {
  fs.mkdirSync(DATA_DIR, { recursive: true });

  let existing = null;
  try {
    existing = JSON.parse(fs.readFileSync(DB_FILE, 'utf-8'));
  } catch {
    existing = null;
  }

  let admin = existing?.admin;
  if (admin && !admin.passwordHash && typeof admin.password === 'string') {
    admin.passwordHash = bcrypt.hashSync(admin.password, 10); // migrate plain-text passwords
  }
  if (admin) delete admin.password;
  if (!admin?.passwordHash) admin = createAdmin();

  // Older database files used a different layout; start from the current starter data and keep the admin login.
  db = existing?.version === DB_VERSION
    ? { ...existing, admin }
    : { version: DB_VERSION, admin, ...structuredClone(DEFAULTS) };

  Object.keys(COLLECTIONS).forEach(key => { if (!Array.isArray(db[key])) db[key] = []; });
  // Older databases have no officials list yet; start from the standard one.
  if (!db.officials.length) db.officials = structuredClone(DEFAULT_OFFICIALS);
  // Registrations wait here until an admin verifies them; credentials are resident passwords (hashed), kept apart from resident records.
  if (!Array.isArray(db.registrations)) db.registrations = [];
  if (!db.credentials || typeof db.credentials !== 'object' || Array.isArray(db.credentials)) db.credentials = {};
  saveDB();
}

// ---------- Sessions (in memory, httpOnly cookies) ----------
// The admin website and the resident website use separate cookies, so signing in on one never affects the other.
const sessions = new Map();

function readCookie(header, name) {
  const match = (header || '').split(';').map(part => part.trim()).find(part => part.startsWith(`${name}=`));
  return match ? decodeURIComponent(match.slice(name.length + 1)) : null;
}

function loadSession(req, cookieName, role) {
  const sid = readCookie(req.headers.cookie, cookieName);
  const session = sid && sessions.get(sid);
  if (session && session.role === role && session.expires > Date.now()) {
    session.expires = Date.now() + SESSION_TTL_MS;
    return { sid, ...session };
  }
  if (sid) sessions.delete(sid);
  return null;
}

function sessionMiddleware(req, res, next) {
  req.admin = loadSession(req, ADMIN_COOKIE, 'admin');
  req.resident = loadSession(req, RESIDENT_COOKIE, 'resident');
  next();
}

function startSession(res, cookieName, data) {
  const sid = crypto.randomBytes(32).toString('hex');
  sessions.set(sid, { ...data, expires: Date.now() + SESSION_TTL_MS });
  res.cookie(cookieName, sid, {
    httpOnly: true,
    sameSite: 'strict',
    secure: process.env.NODE_ENV === 'production',
    maxAge: SESSION_TTL_MS
  });
}

function endSession(req, res, which) {
  if ((which === 'admin' || which === 'both') && req.admin) { sessions.delete(req.admin.sid); res.clearCookie(ADMIN_COOKIE); }
  if ((which === 'resident' || which === 'both') && req.resident) { sessions.delete(req.resident.sid); res.clearCookie(RESIDENT_COOKIE); }
}

setInterval(() => {
  const now = Date.now();
  sessions.forEach((session, sid) => { if (session.expires <= now) sessions.delete(sid); });
}, 10 * 60 * 1000).unref();

const isAdmin = req => Boolean(req.admin);
const currentResident = req => (req.resident ? db.residents.find(r => r.id === req.resident.residentId) || null : null);

function requireAdmin(req, res, next) {
  if (!isAdmin(req)) return res.status(401).json({ success: false, message: 'Admin sign-in required.' });
  next();
}

// ---------- Rate limiting (per IP, in memory) ----------
function rateLimit({ windowMs, max, message }) {
  const hits = new Map();
  setInterval(() => hits.clear(), windowMs).unref();
  return (req, res, next) => {
    const count = (hits.get(req.ip) || 0) + 1;
    hits.set(req.ip, count);
    if (count > max) return res.status(429).json({ success: false, message });
    next();
  };
}

const loginLimiter = rateLimit({ windowMs: 15 * 60 * 1000, max: 10, message: 'Too many sign-in attempts. Try again in 15 minutes.' });
const registerLimiter = rateLimit({ windowMs: 60 * 60 * 1000, max: 8, message: 'Too many registrations from this connection. Please try again later.' });
const publicWriteLimiter = rateLimit({ windowMs: 60 * 60 * 1000, max: 30, message: 'Too many requests. Please try again later.' });

// ---------- What each kind of visitor may see ----------
const publicRegistration = ({ passwordHash, ...rest }) => rest;
const bySort = (a, b) => (Number(a.sort) || 0) - (Number(b.sort) || 0);

// The admin website gets everything except password hashes.
function adminView() {
  return {
    ...Object.fromEntries(Object.keys(COLLECTIONS).map(key => [key, db[key]])),
    registrations: db.registrations.map(publicRegistration)
  };
}

// The resident website gets only what is meant for the public. It never receives the resident list.
function publicView() {
  return {
    announcements: db.announcements,
    facilities: db.facilities,
    equipment: db.equipment,
    officials: [...db.officials].filter(o => o.role !== 'acting').sort(bySort).map(({ id, role, name, lines }) => ({ id, role, name, lines })),
    bookedDates: db.appointments
      .filter(a => a.status === 'Approved' && String(a.item).startsWith('Facility: '))
      .map(({ item, date }) => ({ item, date })),
    stats: { residents: db.residents.length }
  };
}

function residentPayload(resident) {
  return {
    success: true,
    role: 'resident',
    resident,
    needsPassword: !db.credentials[resident.id],
    bookings: db.appointments.filter(a => sameName(a.residentName, resident.fullName)),
    certificates: db.certHistory.filter(c => sameName(c.residentName, resident.fullName)),
    certRequests: db.certRequests.filter(r => r.residentId === resident.id)
  };
}

// ---------- App ----------
const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 'loopback');

app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'same-origin');
  next();
});
app.use(express.json({ limit: '2mb' }));
app.use(sessionMiddleware);
// The admin console is its own page, served separately from the resident website.
app.get('/admin', (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.sendFile(path.join(__dirname, 'public', 'admin', 'index.html'));
});
app.use(express.static(path.join(__dirname, 'public'), { dotfiles: 'ignore' }));

// ----- Authentication -----
app.post('/api/admin/login', loginLimiter, (req, res) => {
  const username = text(req.body.username, 60).toLowerCase();
  const password = String(req.body.password ?? '');
  const admin = db.admin;

  if (username !== String(admin.username).toLowerCase() || !bcrypt.compareSync(password, admin.passwordHash)) {
    return res.status(401).json({ success: false, message: 'Invalid admin username or password.' });
  }
  startSession(res, ADMIN_COOKIE, { role: 'admin' });
  res.json({ success: true, message: 'Signed in successfully.' });
});

app.post('/api/admin/change-password', requireAdmin, (req, res) => {
  const currentPassword = String(req.body.currentPassword ?? '');
  const newPassword = String(req.body.newPassword ?? '');

  if (!bcrypt.compareSync(currentPassword, db.admin.passwordHash)) {
    return res.status(400).json({ success: false, message: 'Current password is incorrect.' });
  }
  if (newPassword.length < MIN_PASSWORD_LENGTH) {
    return res.status(400).json({ success: false, message: `New password must be at least ${MIN_PASSWORD_LENGTH} characters.` });
  }
  db.admin.passwordHash = bcrypt.hashSync(newPassword, 10);
  db.admin.updatedAt = new Date().toISOString();
  saveDB();
  res.json({ success: true, message: 'Admin password updated.' });
});

// Residents sign in with Barangay ID, email or contact number plus their password.
// (Residents enrolled by the office before passwords existed can still use their birthdate, YYYY-MM-DD, until they set one.)
app.post('/api/resident/login', loginLimiter, (req, res) => {
  const identifier = text(req.body.identifier, 120).toLowerCase();
  const secret = String(req.body.secret ?? '').trim().slice(0, 200);

  if (!identifier || !secret) {
    return res.status(400).json({ success: false, message: 'Enter your Resident ID (or email / mobile number) and your password.' });
  }

  const inputDigits = digitsOnly(identifier);
  const matches = record => [record.barangayId, record.id, record.fullName, record.email, record.validationNo]
    .some(value => String(value ?? '').trim().toLowerCase() === identifier) ||
    (inputDigits.length >= 7 && digitsOnly(record.contact) === inputDigits);

  const resident = db.residents.find(matches);
  if (resident) {
    const hash = db.credentials[resident.id];
    const ok = hash ? bcrypt.compareSync(secret, hash) : resident.birthdate === secret;
    if (!ok) return res.status(401).json({ success: false, message: 'Incorrect Resident ID or password.' });
    startSession(res, RESIDENT_COOKIE, { role: 'resident', residentId: resident.id });
    return res.json(residentPayload(resident));
  }

  // Not a verified resident yet: tell registrants where they stand (only if they know their password).
  const registration = db.registrations.find(r => r.status !== 'Verified' && matches(r));
  if (registration && bcrypt.compareSync(secret, registration.passwordHash)) {
    const message = registration.status === 'Rejected'
      ? `Your registration (${registration.validationNo}) was not approved${registration.note ? `: ${registration.note}` : '.'} Please visit the Barangay Hall.`
      : `Your registration (${registration.validationNo}) is waiting for verification. Bring one valid ID to the Barangay Hall with your Validation No., or wait for the office to contact you.`;
    return res.status(403).json({ success: false, pending: registration.status === 'Pending', message });
  }
  res.status(401).json({ success: false, message: 'Incorrect Resident ID or password.' });
});

// Open registration: anyone can apply, but they are not a resident until an admin verifies them.
app.post('/api/register', registerLimiter, (req, res) => {
  const fullName = text(req.body.fullName, 120).replace(/\s+/g, ' ');
  const birthdate = text(req.body.birthdate, 10);
  const address = text(req.body.address, 200);
  const contact = text(req.body.contact, 40);
  const email = text(req.body.email, 120).toLowerCase();
  const password = String(req.body.password ?? '');
  const verifyVia = ['walk-in', 'phone', 'email'].includes(req.body.verifyVia) ? req.body.verifyVia : 'walk-in';

  if (nameTokens(fullName).length < 2) return res.status(400).json({ success: false, message: 'Please enter your full name (first and last name).' });
  if (!isISODate(birthdate) || birthdate > todayISO()) return res.status(400).json({ success: false, message: 'Please enter a valid birthdate.' });
  if (!address) return res.status(400).json({ success: false, message: 'Please enter your address in Barangay Pinya.' });
  if (digitsOnly(contact).length < 7 && !email) return res.status(400).json({ success: false, message: 'Please give a mobile number or an email so the office can reach you.' });
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({ success: false, message: 'That email address does not look right.' });
  if (password.length < MIN_PASSWORD_LENGTH) return res.status(400).json({ success: false, message: `Password must be at least ${MIN_PASSWORD_LENGTH} characters.` });

  const key = nameKey(fullName);
  if (db.residents.some(r => nameKey(r.fullName) === key && r.birthdate === birthdate)) {
    return res.status(409).json({ success: false, message: 'You are already a registered resident. Please log in instead.' });
  }
  if (db.registrations.some(r => r.status === 'Pending' && nameKey(r.fullName) === key && r.birthdate === birthdate)) {
    return res.status(409).json({ success: false, message: 'You already have a registration waiting for verification.' });
  }

  const registration = {
    id: newId('reg'),
    validationNo: newValidationNo(),
    fullName,
    birthdate,
    gender: text(req.body.gender, 20),
    civilStatus: text(req.body.civilStatus, 30) || 'Single',
    address,
    contact,
    email,
    idType: text(req.body.idType, 60),
    verifyVia,
    passwordHash: bcrypt.hashSync(password, 10),
    status: 'Pending',
    dateRegistered: todayISO(),
    note: ''
  };
  db.registrations.unshift(registration);
  saveDB();
  res.json({ success: true, validationNo: registration.validationNo, message: 'Registration received.' });
});

// Lets the page restore a resident's view after a reload without keeping their details in the browser.
app.get('/api/resident/me', (req, res) => {
  const resident = currentResident(req);
  if (!resident) {
    if (req.resident) endSession(req, res, 'resident');
    return res.json({ success: false, message: 'Not signed in as a resident.' });
  }
  res.json(residentPayload(resident));
});

app.post('/api/resident/password', loginLimiter, (req, res) => {
  const resident = currentResident(req);
  if (!resident) return res.status(401).json({ success: false, message: 'Please sign in first.' });
  const current = String(req.body.current ?? '').trim();
  const next = String(req.body.next ?? '');
  const hash = db.credentials[resident.id];
  const ok = hash ? bcrypt.compareSync(current, hash) : resident.birthdate === current;
  if (!ok) return res.status(400).json({ success: false, message: hash ? 'Your current password is incorrect.' : 'For your first password, enter your birthdate (YYYY-MM-DD) as the current password.' });
  if (next.length < MIN_PASSWORD_LENGTH) return res.status(400).json({ success: false, message: `New password must be at least ${MIN_PASSWORD_LENGTH} characters.` });
  db.credentials[resident.id] = bcrypt.hashSync(next, 10);
  saveDB();
  res.json({ success: true, message: 'Password updated.' });
});

app.post('/api/admin/logout', (req, res) => { endSession(req, res, 'admin'); res.json({ success: true }); });
app.post('/api/resident/logout', (req, res) => { endSession(req, res, 'resident'); res.json({ success: true }); });
app.post('/api/logout', (req, res) => { endSession(req, res, 'both'); res.json({ success: true }); });

app.get('/api/session', (req, res) => {
  res.json({ role: isAdmin(req) ? 'admin' : req.resident ? 'resident' : null, admin: isAdmin(req), resident: Boolean(req.resident) });
});

// ----- Data -----
// Public information for the resident website (announcements, facilities, officials). No resident records.
app.get('/api/public', (req, res) => {
  res.json(publicView());
});

// Everything, for the admin website only.
app.get('/api/data', requireAdmin, (req, res) => {
  res.json(adminView());
});

app.put('/api/collections/:key', requireAdmin, (req, res) => {
  const { key } = req.params;
  if (!Object.hasOwn(COLLECTIONS, key)) return res.status(404).json({ success: false, message: 'Unknown collection.' });

  const { items, error } = cleanCollection(key, req.body.items);
  if (error) return res.status(400).json({ success: false, message: error });

  db[key] = items;
  saveDB();
  res.json({ success: true });
});

// ----- Actions (anyone may request a booking; only admins may issue certificates) -----
app.post('/api/appointments', publicWriteLimiter, (req, res) => {
  // Verified residents request for themselves (the name cannot be changed by the client); admins may log walk-in requests.
  const signedInResident = currentResident(req);
  if (!signedInResident && !isAdmin(req)) {
    return res.status(401).json({ success: false, message: 'Please sign in as a verified resident to reserve a facility or equipment.' });
  }
  const residentName = signedInResident && !isAdmin(req) ? signedInResident.fullName : text(req.body.residentName, 120);
  const item = text(req.body.item, 200);
  const date = text(req.body.date, 10);
  const qty = Math.min(Math.max(parseInt(req.body.qty, 10) || 1, 1), 1000);

  if (!residentName || !item || !isISODate(date)) {
    return res.status(400).json({ success: false, message: 'Name, facility/equipment, and a valid date are required.' });
  }
  if (date < todayISO()) {
    return res.status(400).json({ success: false, message: 'Please choose today or a future date.' });
  }

  const appointment = {
    id: newId('app'),
    residentName,
    item,
    qty,
    date,
    purpose: text(req.body.purpose, 300) || 'Community / Personal Event',
    status: 'Pending'
  };
  db.appointments.unshift(appointment);
  saveDB();
  res.json({ success: true, appointment });
});

// Only an admin can decide a request. Residents and visitors can only submit one (status always starts as Pending).
const STATUS_FLOW = {
  Pending: ['Approved', 'Declined'],
  Approved: ['Returned', 'Declined'],
  Declined: [],
  Returned: []
};

function equipmentFor(item) {
  if (!String(item).startsWith('Equipment: ')) return null;
  const name = String(item).slice('Equipment: '.length);
  return db.equipment.find(e => e.name === name) || null;
}

app.put('/api/appointments/:id/status', requireAdmin, (req, res) => {
  const status = text(req.body.status, 20);
  if (!Object.hasOwn(STATUS_FLOW, status)) {
    return res.status(400).json({ success: false, message: 'Invalid status.' });
  }
  const appointment = db.appointments.find(a => a.id === req.params.id);
  if (!appointment) return res.status(404).json({ success: false, message: 'Appointment not found.' });
  if (!STATUS_FLOW[appointment.status]?.includes(status)) {
    return res.status(400).json({ success: false, message: `A ${String(appointment.status).toLowerCase()} request cannot be marked ${status.toLowerCase()}.` });
  }

  const equipment = equipmentFor(appointment.item);
  if (status === 'Approved') {
    if (equipment) {
      if (appointment.qty > equipment.available) {
        return res.status(400).json({ success: false, message: `Only ${equipment.available} of ${equipment.name} available; this request needs ${appointment.qty}.` });
      }
      equipment.available -= appointment.qty;
    } else {
      const clash = db.appointments.find(a => a.id !== appointment.id && a.status === 'Approved' && a.item === appointment.item && a.date === appointment.date);
      if (clash) {
        return res.status(400).json({ success: false, message: `${appointment.item.replace('Facility: ', '')} is already booked and approved for ${appointment.date}.` });
      }
    }
  }
  // Stock held by an approved request goes back when it is returned or later declined.
  if (equipment && appointment.status === 'Approved' && (status === 'Returned' || status === 'Declined')) {
    equipment.available = Math.min(equipment.total, equipment.available + appointment.qty);
  }

  appointment.status = status;
  saveDB();
  res.json({ success: true });
});

// ----- Certificate / document requests: residents ask, only an admin decides and issues -----
const REQUESTABLE_DOCS = [
  'Certificate of Residency',
  'Certificate of Indigency',
  'Barangay Clearance',
  'Barangay Identification Card',
  'Barangay Business Clearance'
];

app.post('/api/certificate-requests', publicWriteLimiter, (req, res) => {
  const resident = currentResident(req);
  if (!resident) {
    return res.status(401).json({ success: false, message: 'Please sign in as a verified resident to request a document.' });
  }

  let docType = text(req.body.docType, 80);
  const purpose = text(req.body.purpose, 200);
  if (docType === 'Other') {
    const otherDoc = text(req.body.otherDoc, 80);
    if (!otherDoc) return res.status(400).json({ success: false, message: 'Please type the name of the document you need.' });
    docType = `Other: ${otherDoc}`;
  } else if (!REQUESTABLE_DOCS.includes(docType)) {
    return res.status(400).json({ success: false, message: 'Please choose a valid document.' });
  }
  if (!purpose) return res.status(400).json({ success: false, message: 'Please state the purpose of your request.' });
  if (db.certRequests.some(r => r.residentId === resident.id && r.docType === docType && ['Pending', 'Approved'].includes(r.status))) {
    return res.status(409).json({ success: false, message: `You already have an open request for ${docType}.` });
  }

  const request = {
    id: newId('req'),
    residentId: resident.id,
    residentName: resident.fullName,
    docType,
    purpose,
    dateRequested: todayISO(),
    status: 'Pending',
    note: '',
    businessName: docType === 'Barangay Business Clearance' ? text(req.body.businessName, 120) : '',
    businessLocation: docType === 'Barangay Business Clearance' ? text(req.body.businessLocation, 160) : ''
  };
  db.certRequests.unshift(request);
  saveDB();
  res.json({ success: true, request });
});

const REQUEST_FLOW = {
  Pending: ['Approved', 'Declined'],
  Approved: ['Issued', 'Declined'], // Issued is set when the admin prints it, or marks it done by hand
  Declined: [],
  Issued: []
};

app.put('/api/certificate-requests/:id/status', requireAdmin, (req, res) => {
  const status = text(req.body.status, 20);
  const request = db.certRequests.find(r => r.id === req.params.id);
  if (!request) return res.status(404).json({ success: false, message: 'Request not found.' });
  if (!REQUEST_FLOW[request.status]?.includes(status)) {
    return res.status(400).json({ success: false, message: `A ${String(request.status).toLowerCase()} request cannot be marked ${status.toLowerCase()}.` });
  }
  request.status = status;
  request.note = text(req.body.note, 200);
  if (status === 'Issued') request.dateIssued = todayISO();
  saveDB();
  res.json({ success: true });
});

// Preparing and printing official documents is for signed-in administrators only.
app.post('/api/certificates', requireAdmin, (req, res) => {
  const docType = text(req.body.docType, 80);
  const residentName = text(req.body.residentName, 120);
  if (!docType || !residentName) {
    return res.status(400).json({ success: false, message: 'Document type and name are required.' });
  }

  // The name on a certificate must belong to a verified resident, unless the admin knowingly overrides it.
  const { exact, similar } = findResidentsByName(residentName);
  const override = req.body.override === true;
  const overrideReason = text(req.body.overrideReason, 200);
  if (!exact && !override) {
    return res.status(409).json({
      success: false,
      code: 'NOT_RESIDENT',
      message: `"${residentName}" is not in the verified resident database.`,
      similar
    });
  }
  if (!exact && override && overrideReason.length < 3) {
    return res.status(400).json({ success: false, code: 'REASON_REQUIRED', message: 'Please give a reason for issuing to someone who is not a verified resident.' });
  }

  const record = {
    id: newId('cert'),
    controlNo: text(req.body.controlNo, 60) || `BP-2026-${Date.now().toString().slice(-4)}`,
    residentName,
    docType,
    purpose: text(req.body.purpose, 200) || 'Official Requirement',
    paperSize: text(req.body.paperSize, 10) || 'A4',
    dateIssued: isISODate(text(req.body.dateIssued, 10)) ? text(req.body.dateIssued, 10) : todayISO(),
    issuedBy: 'Admin Official',
    residentId: exact ? exact.id : '',
    override: !exact,
    overrideReason: exact ? '' : overrideReason
  };
  db.certHistory.unshift(record);
  const linked = db.certRequests.find(r => r.id === text(req.body.requestId, 80) && r.status === 'Approved');
  if (linked) {
    linked.status = 'Issued';
    linked.dateIssued = record.dateIssued;
  }
  saveDB();
  res.json({ success: true, record });
});

// ----- Resident database check (admin) -----
app.get('/api/residents/check', requireAdmin, (req, res) => {
  const { exact, similar } = findResidentsByName(text(req.query.name, 120));
  res.json({ success: true, found: Boolean(exact), resident: exact ? { id: exact.id, fullName: exact.fullName, barangayId: exact.barangayId } : null, similar });
});

// ----- Registration verification (admin) -----
// Verifying creates the resident record. The admin confirms the person by checking one valid ID at the hall,
// or by phone or email using the details they registered with.
app.put('/api/registrations/:id/verify', requireAdmin, (req, res) => {
  const registration = db.registrations.find(r => r.id === req.params.id);
  if (!registration) return res.status(404).json({ success: false, message: 'Registration not found.' });
  if (registration.status !== 'Pending') return res.status(400).json({ success: false, message: `This registration is already ${registration.status.toLowerCase()}.` });

  const method = ['walk-in', 'phone', 'email'].includes(req.body.method) ? req.body.method : '';
  const idChecked = text(req.body.idChecked, 60);
  if (!method) return res.status(400).json({ success: false, message: 'Choose how the person was verified.' });
  if (method === 'walk-in' && !idChecked) return res.status(400).json({ success: false, message: 'Enter the type of valid ID that was presented.' });
  if (db.residents.some(r => nameKey(r.fullName) === nameKey(registration.fullName) && r.birthdate === registration.birthdate)) {
    return res.status(409).json({ success: false, message: 'A resident with this name and birthdate already exists.' });
  }

  const resident = {
    id: newId('res'),
    barangayId: nextBarangayId(),
    fullName: registration.fullName,
    birthdate: registration.birthdate,
    gender: registration.gender,
    civilStatus: registration.civilStatus,
    address: registration.address,
    contact: registration.contact,
    email: registration.email,
    familyHistory: '',
    verifiedOn: todayISO(),
    verifiedVia: method,
    idChecked: method === 'walk-in' ? idChecked : ''
  };
  db.residents.push(resident);
  db.credentials[resident.id] = registration.passwordHash;
  registration.status = 'Verified';
  registration.residentId = resident.id;
  registration.verifiedOn = todayISO();
  registration.verifiedVia = method;
  saveDB();
  res.json({ success: true, resident });
});

app.put('/api/registrations/:id/reject', requireAdmin, (req, res) => {
  const registration = db.registrations.find(r => r.id === req.params.id);
  if (!registration) return res.status(404).json({ success: false, message: 'Registration not found.' });
  if (registration.status !== 'Pending') return res.status(400).json({ success: false, message: `This registration is already ${registration.status.toLowerCase()}.` });
  registration.status = 'Rejected';
  registration.note = text(req.body.note, 200);
  saveDB();
  res.json({ success: true });
});

// ----- Fallbacks -----
app.use('/api', (req, res) => {
  res.status(404).json({ success: false, message: 'Not found.' });
});

app.use((err, req, res, next) => {
  if (err.type === 'entity.parse.failed') return res.status(400).json({ success: false, message: 'Invalid JSON.' });
  if (err.type === 'entity.too.large') return res.status(413).json({ success: false, message: 'Request too large.' });
  console.error(err);
  res.status(500).json({ success: false, message: 'Server error.' });
});

if (require.main === module) {
  loadDB();
  app.listen(PORT, () => {
    console.log(`Barangay Pinya Portal running at http://localhost:${PORT}`);
  });
}

module.exports = { app, loadDB };
