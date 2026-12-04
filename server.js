require('dotenv').config();
const express = require('express');
const session = require('express-session');
const PgSession = require('connect-pg-simple')(session);
const helmet = require('helmet');
const cors = require('cors');
const rateLimit = require('express-rate-limit');
const path = require('path');
const { pool } = require('./db');
const passport = require('./config/passport');
const webpush = require('web-push');
const { runEngagementNotifications } = require('./jobs/engagement-notifications');

// Fail fast if critical secrets are missing
if (!process.env.SESSION_SECRET || process.env.SESSION_SECRET.length < 16) {
  console.error('FATAL: SESSION_SECRET is missing or too short. Set it in your environment.');
  process.exit(1);
}
if (!process.env.ENCRYPTION_KEY || process.env.ENCRYPTION_KEY.length < 16) {
  console.error('FATAL: ENCRYPTION_KEY is missing or too short. Set it in your environment.');
  process.exit(1);
}

const app = express();
const PORT = process.env.PORT || 3000;

// Web Push
if (process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY) {
  webpush.setVapidDetails(
    process.env.VAPID_SUBJECT || 'mailto:noreply@example.com',
    process.env.VAPID_PUBLIC_KEY,
    process.env.VAPID_PRIVATE_KEY
  );
  app.locals.webpush = webpush;
}

// Trust Render's reverse proxy for secure cookies
if (process.env.NODE_ENV === 'production') {
  app.set('trust proxy', 1);
}

// Security
app.use(helmet({
  hsts: process.env.NODE_ENV === 'production',
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      styleSrc: ["'self'", "'unsafe-inline'", "https://unpkg.com", "https://fonts.googleapis.com"],
      scriptSrc: ["'self'", "'unsafe-inline'", "https://unpkg.com"],
      scriptSrcAttr: ["'unsafe-inline'"],
      fontSrc: ["'self'", "https://fonts.gstatic.com"],
      imgSrc: ["'self'", "data:", "https://server.arcgisonline.com", "https://*.googleapis.com", "https://*.googleusercontent.com", "https://dgalywyr863hv.cloudfront.net"],
      connectSrc: ["'self'"],
      workerSrc: ["'self'"],
      upgradeInsecureRequests: process.env.NODE_ENV === 'production' ? [] : null,
    },
  },
}));
app.use(cors({ origin: false }));
// Defense in depth: no client sends compressed request bodies, so refuse them
// before body parsing (avoids exposing the zlib/brotli decoders to untrusted input).
app.use((req, res, next) => {
  const enc = req.headers['content-encoding'];
  if (enc && enc.trim().toLowerCase() !== 'identity') {
    return res.status(415).json({ error: 'Compressed request bodies are not supported' });
  }
  next();
});
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// CSRF defense in depth (cookies are SameSite=Lax): browsers tag every request with
// Sec-Fetch-Site. Refuse cross-site state changes, including the two GET endpoints with side effects.
const SIDE_EFFECT_GETS = new Set(['/api/strava/sync', '/auth/logout']);
app.use((req, res, next) => {
  if (req.headers['sec-fetch-site'] === 'cross-site') {
    const safeMethod = req.method === 'GET' || req.method === 'HEAD';
    if (!safeMethod || SIDE_EFFECT_GETS.has(req.path)) {
      return res.status(403).json({ error: 'Cross-site request blocked' });
    }
  }
  next();
});

// Rate limiting for location endpoint
const locationLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 10,
  message: { error: 'Too many requests' },
});

// Brute-force / abuse limits
const apiLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 300,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many requests' },
});
const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 60,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many requests' },
});
const deletionLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 5,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many requests' },
});

// Session
app.use(session({
  store: new PgSession({ pool, tableName: 'session' }),
  secret: process.env.SESSION_SECRET,
  resave: false,
  saveUninitialized: false,
  cookie: {
    maxAge: 30 * 24 * 60 * 60 * 1000, // 30 days
    secure: process.env.NODE_ENV === 'production',
    httpOnly: true,
    sameSite: 'lax',
  },
}));

// Passport
app.use(passport.initialize());
app.use(passport.session());

// Make user available to all responses
app.use((req, res, next) => {
  res.locals.user = req.user || null;
  next();
});

// Request logging
app.use((req, res, next) => {
  // Skip static files and noisy endpoints
  if (req.path.match(/\.(css|js|ico|png|jpg|webp|svg|woff2?)$/) || req.path === '/api/locations/live') {
    return next();
  }
  const start = Date.now();
  res.on('finish', () => {
    const ms = Date.now() - start;
    const user = req.user ? req.user.full_name || req.user.email : 'anonymous';
    const status = res.statusCode;
    const color = status >= 500 ? '\x1b[31m' : status >= 400 ? '\x1b[33m' : '\x1b[32m';
    console.log(`${color}${req.method} ${req.path} ${status}\x1b[0m ${ms}ms [${user}]`);
  });
  next();
});

// Static files
app.use(express.static(path.join(__dirname, 'public')));
app.use('/uploads/images', express.static(path.join(__dirname, 'uploads', 'images')));

// Routes
app.use('/auth', authLimiter, require('./routes/auth'));
app.post('/api/location', locationLimiter);
app.post('/api/deletion-request', deletionLimiter);
app.use('/api', apiLimiter, require('./routes/api'));
app.use('/admin', require('./routes/admin'));
app.use('/', require('./routes/pages'));

// Error handler
app.use((err, req, res, next) => {
  // Client errors (bad JSON, oversized upload, rejected file type) must not surface as 500s
  const status = err.status || err.statusCode || (err.name === 'MulterError' ? 400 : 500);
  if (status >= 500) {
    console.error(err.stack);
    return res.status(500).json({ error: 'Something went wrong' });
  }
  let message = 'Bad request';
  if (err.code === 'LIMIT_FILE_SIZE') message = 'File too large (max 10MB)';
  else if (err.expose || err.name === 'MulterError' || err.status) message = err.type === 'entity.parse.failed' ? 'Invalid JSON' : err.message;
  res.status(status).json({ error: message });
});

app.listen(PORT, async () => {
  console.log('');
  console.log('  ╔══════════════════════════════════════╗');
  console.log('  ║         Infusion100 Server           ║');
  console.log('  ╚══════════════════════════════════════╝');
  console.log('');
  console.log(`  URL:          http://localhost:${PORT}`);
  console.log(`  Environment:  ${process.env.NODE_ENV || 'development'}`);
  console.log(`  Node:         ${process.version}`);
  console.log('');

  // Database check
  try {
    const dbResult = await pool.query('SELECT NOW() AS time, current_database() AS db');
    const row = dbResult.rows[0];
    console.log(`  Database:     ${row.db} (connected)`);
  } catch (err) {
    console.log(`  Database:     FAILED - ${err.message}`);
  }

  // Table check
  try {
    const tables = await pool.query(`
      SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename
    `);
    console.log(`  Tables:       ${tables.rows.map(r => r.tablename).join(', ')}`);

    const pCount = await pool.query('SELECT COUNT(*) FROM participants');
    const bCount = await pool.query('SELECT COUNT(*) FROM bridges');
    const wCount = await pool.query('SELECT COUNT(*) FROM walks');
    console.log(`  Participants: ${pCount.rows[0].count}`);
    console.log(`  Bridges:      ${bCount.rows[0].count}`);
    console.log(`  Walks:        ${wCount.rows[0].count}`);
  } catch {}

  // OAuth config check
  console.log('');
  console.log('  OAuth:');
  console.log(`    Google:     ${process.env.GOOGLE_CLIENT_ID ? 'configured' : 'not configured'}`);
  console.log(`    GitHub:     ${process.env.GITHUB_CLIENT_ID ? 'configured' : 'not configured'}`);
  console.log(`    Strava:     ${process.env.STRAVA_CLIENT_ID ? 'configured' : 'not configured'}`);
  console.log('');

  // Engagement notification scheduler (every 5 minutes)
  if (app.locals.webpush) {
    const FIVE_MINUTES = 5 * 60 * 1000;
    setInterval(() => runEngagementNotifications(app.locals.webpush), FIVE_MINUTES);
    console.log('  Engagement notifications: every 5 minutes');
    console.log('');
  }
});
