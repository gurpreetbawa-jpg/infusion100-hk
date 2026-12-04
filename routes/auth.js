const express = require('express');
const crypto = require('crypto');
const passport = require('passport');
const router = express.Router();

// Dev-only admin login — enabled ONLY when NODE_ENV is explicitly 'development'.
// (An unset NODE_ENV must never expose an unauthenticated admin backdoor.)
if (process.env.NODE_ENV === 'development') {
  router.get('/dev-login', async (req, res) => {
    const db = require('../db');
    const email = 'dev-admin@localhost';
    const existing = await db.query('SELECT * FROM participants WHERE email = $1', [email]);
    let user;
    if (existing.rows.length > 0) {
      user = (await db.query(
        `UPDATE participants SET role = 'admin', profile_complete = TRUE WHERE email = $1 RETURNING *`,
        [email]
      )).rows[0];
    } else {
      user = (await db.query(
        `INSERT INTO participants (email, full_name, role, profile_complete)
         VALUES ($1, $2, 'admin', TRUE) RETURNING *`,
        [email, 'Dev Admin']
      )).rows[0];
    }
    req.login(user, (err) => {
      if (err) return res.status(500).json({ error: 'Dev login failed' });
      res.redirect('/admin/participants');
    });
  });
}

// Google OAuth
router.get('/google', passport.authenticate('google', {
  scope: ['openid', 'email', 'profile'],
}));

router.get('/callback/google', passport.authenticate('google', {
  failureRedirect: '/login?error=google_failed',
}), (req, res) => {
  console.log(`[AUTH] Google login: ${req.user.email} (id:${req.user.id})`);
  if (!req.user.profile_complete) {
    return res.redirect('/register');
  }
  res.redirect('/');
});

// GitHub OAuth
router.get('/github', passport.authenticate('github', {
  scope: ['user:email'],
}));

router.get('/callback/github', passport.authenticate('github', {
  failureRedirect: '/login?error=github_failed',
}), (req, res) => {
  console.log(`[AUTH] GitHub login: ${req.user.email} (id:${req.user.id})`);
  if (!req.user.profile_complete) {
    return res.redirect('/register');
  }
  res.redirect('/');
});

const STRAVA_ELIGIBLE = require('../config/strava-eligible');

// Strava OAuth (login + linking)
router.get('/strava', (req, res) => {
  if (!req.isAuthenticated()) {
    return res.redirect('/login?error=strava_unavailable');
  }
  const eligible = STRAVA_ELIGIBLE.trim();
  if (eligible !== '*' && !eligible.split(',').map(e => e.trim().toLowerCase()).includes(req.user.email.toLowerCase())) {
    return res.redirect('/login?error=strava_unavailable');
  }
  const clientId = process.env.STRAVA_CLIENT_ID;
  const callbackUrl = process.env.STRAVA_CALLBACK_URL;
  const scope = 'read,activity:read';
  const nonce = crypto.randomBytes(16).toString('hex');
  const state = `link:${nonce}`;
  req.session.stravaOAuthState = state;
  const url = `https://www.strava.com/oauth/authorize?client_id=${clientId}&response_type=code&redirect_uri=${encodeURIComponent(callbackUrl)}&scope=${scope}&approval_prompt=auto&state=${encodeURIComponent(state)}`;
  res.redirect(url);
});

router.get('/callback/strava', async (req, res) => {
  // Strava is link-only: the user must already be signed in via Google/GitHub.
  // (Sign-up/login via Strava was unreachable and would have auto-linked accounts by an unverified email.)
  if (!req.isAuthenticated()) {
    return res.redirect('/login?error=strava_unavailable');
  }
  const { code, state } = req.query;
  if (typeof code !== 'string' || !code) {
    return res.redirect('/dashboard?error=strava_denied');
  }

  // Validate CSRF state (constant-time compare)
  const expected = req.session.stravaOAuthState;
  const stateOk = typeof state === 'string' && typeof expected === 'string' &&
    state.length === expected.length &&
    crypto.timingSafeEqual(Buffer.from(state), Buffer.from(expected));
  delete req.session.stravaOAuthState;
  if (!stateOk) {
    return res.redirect('/dashboard?error=invalid_state');
  }

  try {
    const { encrypt } = require('../config/encryption');
    const db = require('../db');

    const response = await fetch('https://www.strava.com/oauth/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_id: process.env.STRAVA_CLIENT_ID,
        client_secret: process.env.STRAVA_CLIENT_SECRET,
        code,
        grant_type: 'authorization_code',
      }),
    });
    const data = await response.json();

    if (!data.access_token || !data.athlete) {
      return res.redirect('/dashboard?error=strava_failed');
    }

    await db.query(
      `UPDATE participants SET strava_token = $1, strava_refresh_token = $2,
       strava_token_expires_at = $3, strava_athlete_id = $4 WHERE id = $5`,
      [encrypt(data.access_token), encrypt(data.refresh_token),
       data.expires_at, data.athlete.id, req.user.id]
    );
    console.log(`[AUTH] Strava linked: ${req.user.email} (athlete:${data.athlete.id})`);
    return res.redirect('/dashboard?strava=connected');
  } catch (err) {
    console.error('Strava OAuth error:', err);
    res.redirect('/dashboard?error=strava_failed');
  }
});

// Logout
router.get('/logout', (req, res) => {
  console.log(`[AUTH] Logout: ${req.user?.email || 'unknown'}`);
  req.logout(() => {
    req.session.destroy(() => {
      res.redirect('/');
    });
  });
});

router.delete('/logout', (req, res) => {
  req.logout(() => {
    req.session.destroy(() => {
      res.json({ success: true });
    });
  });
});

module.exports = router;
