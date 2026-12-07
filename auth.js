// Passkey (Face ID / Touch ID) sign-in with revocable server-side sessions.
// SETUP_CODE is only used to enroll a passkey on a new device; it never signs anyone in by itself.
import crypto from 'node:crypto';
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from '@simplewebauthn/server';

const COOKIE = 'mm_session';
const SESSION_DAYS = 180; // sliding: every visit pushes this out again
const DAY = 864e5;
const USER_ID = new TextEncoder().encode('monthly-money-owner');
const sha256 = (s) => crypto.createHash('sha256').update(s).digest();

export function mountAuth(app, db, { setupCode, origin: fixedOrigin }) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS passkeys (
      id TEXT PRIMARY KEY,
      public_key BLOB NOT NULL,
      counter INTEGER NOT NULL,
      transports TEXT,
      name TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      last_used_at INTEGER
    );
    CREATE TABLE IF NOT EXISTS sessions (
      token_hash TEXT PRIMARY KEY,
      passkey_id TEXT,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL
    );
  `);
  db.prepare('DELETE FROM sessions WHERE expires_at < ?').run(Date.now());

  const originOf = (req) => fixedOrigin || `${req.protocol}://${req.get('host')}`;
  const rpIdOf = (req) => new URL(originOf(req)).hostname;

  // --- sessions ---
  const readCookie = (req) =>
    Object.fromEntries((req.headers.cookie || '').split(';').map((p) => p.trim().split('=')).filter((p) => p[0]))[COOKIE];
  const hashToken = (t) => sha256(String(t)).toString('hex');
  const setCookie = (req, res, token) =>
    res.cookie(COOKIE, token, { httpOnly: true, secure: req.secure, sameSite: 'strict', maxAge: SESSION_DAYS * DAY, path: '/' });

  function startSession(req, res, passkeyId) {
    const token = crypto.randomBytes(32).toString('base64url');
    const now = Date.now();
    db.prepare('INSERT INTO sessions (token_hash, passkey_id, created_at, expires_at) VALUES (?, ?, ?, ?)').run(
      hashToken(token), passkeyId, now, now + SESSION_DAYS * DAY
    );
    setCookie(req, res, token);
  }

  function currentSession(req, res) {
    const token = readCookie(req);
    if (!token) return null;
    const row = db.prepare('SELECT * FROM sessions WHERE token_hash = ?').get(hashToken(token));
    if (!row || row.expires_at < Date.now()) return null;
    if (row.expires_at - Date.now() < (SESSION_DAYS - 1) * DAY) {
      db.prepare('UPDATE sessions SET expires_at = ? WHERE token_hash = ?').run(Date.now() + SESSION_DAYS * DAY, row.token_hash);
      setCookie(req, res, token);
    }
    return row;
  }

  // --- one-time WebAuthn challenges, held server-side for 5 minutes ---
  const flows = new Map(); // flowId -> { kind, challenge, expires }
  const newFlow = (kind, challenge) => {
    for (const [k, f] of flows) if (f.expires < Date.now()) flows.delete(k);
    const flowId = crypto.randomBytes(16).toString('base64url');
    flows.set(flowId, { kind, challenge, expires: Date.now() + 5 * 60e3 });
    return flowId;
  };
  const takeFlow = (flowId, kind) => {
    const f = flows.get(String(flowId));
    flows.delete(String(flowId));
    return f && f.kind === kind && f.expires > Date.now() ? f : null;
  };

  // --- setup code guessing limits: per IP and overall ---
  const failures = new Map(); // ip -> { count, until }
  let globalFails = { count: 0, until: 0 };
  const lockedOut = (ip) => {
    const f = failures.get(ip);
    return (f && f.count >= 5 && f.until > Date.now()) || (globalFails.count >= 20 && globalFails.until > Date.now());
  };
  const recordFailure = (ip) => {
    const now = Date.now();
    const f = failures.get(ip);
    failures.set(ip, { count: f && f.until > now ? f.count + 1 : 1, until: now + 15 * 60e3 });
    globalFails = { count: globalFails.until > now ? globalFails.count + 1 : 1, until: now + 60 * 60e3 };
  };
  const setupCodeMatches = (given) => crypto.timingSafeEqual(sha256(String(given ?? '')), sha256(setupCode));

  // Browsers always send Origin on cross-site and same-site POSTs; refuse writes that don't come from the app itself.
  app.use('/api', (req, res, next) => {
    if (req.method === 'GET' || req.method === 'HEAD') return next();
    if (req.get('origin') !== originOf(req)) return res.status(403).json({ error: 'Bad origin' });
    next();
  });

  const passkeyCount = () => db.prepare('SELECT COUNT(*) AS n FROM passkeys').get().n;
  const deviceName = (req) => {
    const ua = req.get('user-agent') || '';
    const d = ua.match(/iPhone|iPad|Android|Macintosh|Windows|Linux/)?.[0] ?? 'device';
    return `${d === 'Macintosh' ? 'Mac' : d} · ${new Date().toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })}`;
  };

  app.get('/api/session', (req, res) => res.json({ signedIn: !!currentSession(req, res), hasPasskeys: passkeyCount() > 0 }));

  // Enroll a passkey: allowed for a signed-in device, or with the setup code.
  app.post('/api/passkey/register/options', async (req, res) => {
    if (!currentSession(req, res)) {
      if (lockedOut(req.ip)) return res.status(429).json({ error: 'Too many tries, wait a bit and try again' });
      if (!setupCodeMatches(req.body?.setupCode)) {
        recordFailure(req.ip);
        return res.status(401).json({ error: 'Wrong setup code' });
      }
      failures.delete(req.ip);
    }
    const options = await generateRegistrationOptions({
      rpName: 'my money',
      rpID: rpIdOf(req),
      userID: USER_ID,
      userName: 'my money',
      attestationType: 'none',
      excludeCredentials: db.prepare('SELECT id, transports FROM passkeys').all().map((p) => ({ id: p.id, transports: JSON.parse(p.transports || '[]') })),
      authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
    });
    res.json({ flowId: newFlow('register', options.challenge), options });
  });

  app.post('/api/passkey/register/verify', async (req, res) => {
    const flow = takeFlow(req.body?.flowId, 'register');
    if (!flow) return res.status(400).json({ error: 'That took too long, try again' });
    let result;
    try {
      result = await verifyRegistrationResponse({
        response: req.body.response,
        expectedChallenge: flow.challenge,
        expectedOrigin: originOf(req),
        expectedRPID: rpIdOf(req),
        requireUserVerification: true,
      });
    } catch (e) {
      return res.status(400).json({ error: `Couldn't save the passkey: ${e.message}` });
    }
    if (!result.verified) return res.status(400).json({ error: "Couldn't save the passkey" });
    const { credential } = result.registrationInfo;
    db.prepare('INSERT INTO passkeys (id, public_key, counter, transports, name, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(
      credential.id, Buffer.from(credential.publicKey), credential.counter, JSON.stringify(credential.transports || []), deviceName(req), Date.now()
    );
    if (!currentSession(req, res)) startSession(req, res, credential.id);
    res.json({ signedIn: true });
  });

  app.post('/api/passkey/login/options', async (req, res) => {
    const options = await generateAuthenticationOptions({ rpID: rpIdOf(req), userVerification: 'required' });
    res.json({ flowId: newFlow('login', options.challenge), options });
  });

  app.post('/api/passkey/login/verify', async (req, res) => {
    const flow = takeFlow(req.body?.flowId, 'login');
    if (!flow) return res.status(400).json({ error: 'That took too long, try again' });
    const pk = db.prepare('SELECT * FROM passkeys WHERE id = ?').get(String(req.body?.response?.id ?? ''));
    if (!pk) return res.status(401).json({ error: "That passkey isn't set up for this app anymore" });
    let result;
    try {
      result = await verifyAuthenticationResponse({
        response: req.body.response,
        expectedChallenge: flow.challenge,
        expectedOrigin: originOf(req),
        expectedRPID: rpIdOf(req),
        credential: { id: pk.id, publicKey: new Uint8Array(pk.public_key), counter: pk.counter, transports: JSON.parse(pk.transports || '[]') },
        requireUserVerification: true,
      });
    } catch (e) {
      return res.status(401).json({ error: `Sign-in failed: ${e.message}` });
    }
    if (!result.verified) return res.status(401).json({ error: 'Sign-in failed' });
    db.prepare('UPDATE passkeys SET counter = ?, last_used_at = ? WHERE id = ?').run(result.authenticationInfo.newCounter, Date.now(), pk.id);
    startSession(req, res, pk.id);
    res.json({ signedIn: true });
  });

  app.post('/api/logout', (req, res) => {
    const token = readCookie(req);
    if (token) db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(hashToken(token));
    res.clearCookie(COOKIE, { path: '/' });
    res.json({ signedIn: false });
  });

  // Everything below needs a session.
  app.use('/api', (req, res, next) => {
    const s = currentSession(req, res);
    if (!s) return res.status(401).json({ error: 'Signed out' });
    req.session = s;
    next();
  });

  app.get('/api/passkeys', (req, res) =>
    res.json(
      db.prepare('SELECT id, name, created_at, last_used_at FROM passkeys ORDER BY created_at').all()
        .map((p) => ({ ...p, current: p.id === req.session.passkey_id }))
    )
  );

  app.delete('/api/passkeys/:id', (req, res) => {
    if (passkeyCount() <= 1) return res.status(400).json({ error: "Can't remove your only passkey" });
    db.prepare('DELETE FROM passkeys WHERE id = ?').run(req.params.id);
    db.prepare('DELETE FROM sessions WHERE passkey_id = ?').run(req.params.id);
    res.status(204).end();
  });

  app.post('/api/sessions/sign-out-others', (req, res) => {
    db.prepare('DELETE FROM sessions WHERE token_hash != ?').run(req.session.token_hash);
    res.json({ ok: true });
  });
}
