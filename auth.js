// Username + password sign-in with Better Auth. Sessions and rate limits live in the app's SQLite database.
// Creating an account needs SETUP_CODE, so a stranger who finds the URL can't sign up.
import crypto from 'node:crypto';
import { betterAuth } from 'better-auth';
import { APIError, createAuthMiddleware } from 'better-auth/api';
import { getMigrations } from 'better-auth/db/migration';
import { fromNodeHeaders, toNodeHandler } from 'better-auth/node';
import { username } from 'better-auth/plugins';

const sha256 = (s) => crypto.createHash('sha256').update(String(s ?? '')).digest();

export async function mountAuth(app, db, { setupCode, origin, secret }) {
  const auth = betterAuth({
    database: db,
    secret,
    baseURL: origin,
    basePath: '/api/auth',
    trustedOrigins: origin ? [origin] : [],
    emailAndPassword: { enabled: true, minPasswordLength: 10, maxPasswordLength: 128 },
    plugins: [username({ minUsernameLength: 3, maxUsernameLength: 30 })],
    session: { expiresIn: 60 * 60 * 24 * 90, updateAge: 60 * 60 * 24 }, // 90 days, renewed daily while she uses it
    rateLimit: {
      enabled: true,
      storage: 'database', // survives the app sleeping
      window: 60,
      max: 100,
      customRules: {
        '/sign-in/username': { window: 15 * 60, max: 5 },
        '/sign-up/email': { window: 60 * 60, max: 5 },
      },
    },
    advanced: {
      useSecureCookies: origin?.startsWith('https:'),
      // Railway's edge sets X-Real-IP to the client address, replacing anything the client sent.
      ipAddress: process.env.RAILWAY_ENVIRONMENT ? { ipAddressHeaders: ['x-real-ip'] } : undefined,
    },
    hooks: {
      before: createAuthMiddleware(async (ctx) => {
        if (ctx.path !== '/sign-up/email') return;
        if (!crypto.timingSafeEqual(sha256(ctx.headers?.get('x-setup-code')), sha256(setupCode))) {
          throw new APIError('FORBIDDEN', { message: 'Wrong setup code' });
        }
      }),
    },
  });

  const { runMigrations } = await getMigrations(auth.options);
  await runMigrations();

  // Writes, including sign-in and sign-up, only come from the app's own page.
  app.use('/api', (req, res, next) => {
    if (req.method === 'GET' || req.method === 'HEAD') return next();
    const expected = origin || `${req.protocol}://${req.get('host')}`;
    if (req.get('origin') !== expected) return res.status(403).json({ error: 'Bad origin' });
    next();
  });

  // Better Auth parses its own request bodies, so it goes before express.json().
  app.all('/api/auth/{*any}', toNodeHandler(auth));

  // Everything else under /api needs a session.
  app.use('/api', async (req, res, next) => {
    try {
      const s = await auth.api.getSession({ headers: fromNodeHeaders(req.headers) });
      if (!s) return res.status(401).json({ error: 'Signed out' });
      req.user = s.user;
      next();
    } catch (e) {
      next(e);
    }
  });
}
