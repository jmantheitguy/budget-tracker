// Username + password sign-in with Better Auth. Sessions and rate limits live in the app's SQLite database.
// Public sign-up is off: only the admin adds accounts, from Settings. The admin can view the budget but not change it.
import { betterAuth } from 'better-auth';
import { APIError, createAuthMiddleware } from 'better-auth/api';
import { getMigrations } from 'better-auth/db/migration';
import { fromNodeHeaders, toNodeHandler } from 'better-auth/node';
import { admin, username } from 'better-auth/plugins';
import { createAccessControl } from 'better-auth/plugins/access';

// Admin powers, minus anything that would let the admin act as her: no impersonating, no role changes, no editing her profile.
const ac = createAccessControl({
  user: ['create', 'list', 'ban', 'delete', 'set-password', 'get'],
  session: ['list', 'revoke'],
});
const roles = {
  admin: ac.newRole({ user: ['create', 'list', 'ban', 'delete', 'set-password', 'get'], session: ['list', 'revoke'] }),
  user: ac.newRole({ user: [], session: [] }),
};
const BLOCKED_PATHS = ['/admin/impersonate-user', '/admin/set-role', '/admin/update-user'];


// Auth actions that go in the audit log.
// "iPhone · Safari" from a user-agent string, for the audit log.
const device = (ua = '') => {
  const os = [['iPhone', 'iPhone'], ['iPad', 'iPad'], ['Android', 'Android'], ['Mac OS X', 'Mac'], ['Windows', 'Windows'], ['Linux', 'Linux']].find(([k]) => ua.includes(k))?.[1];
  const browser = [['Edg', 'Edge'], ['FxiOS', 'Firefox'], ['Firefox', 'Firefox'], ['CriOS', 'Chrome'], ['Chrome', 'Chrome'], ['Safari', 'Safari']].find(([k]) => ua.includes(k))?.[1];
  return [os, browser].filter(Boolean).join(' · ') || 'Unknown device';
};
const AUDITED = {
  '/sign-in/username': 'Signed in',
  '/change-password': 'Changed own password',
  '/revoke-other-sessions': 'Signed out other devices',
  '/admin/create-user': 'Added account',
  '/admin/set-user-password': 'Reset password',
  '/admin/revoke-user-sessions': 'Signed out account',
  '/admin/remove-user': 'Removed account',
  '/admin/ban-user': 'Banned account',
  '/admin/unban-user': 'Unbanned account',
};

export async function mountAuth(app, db, { origin, secret, audit }) {
  const usernameOf = (id) => (id ? db.prepare('SELECT username FROM user WHERE id = ?').get(String(id))?.username : undefined);
  const targets = new Map(); // userId → username, looked up before a removal deletes the row
  const userCount = () => {
    try {
      return db.prepare('SELECT COUNT(*) AS n FROM user').get().n;
    } catch {
      return 0; // table not created yet
    }
  };
  const auth = betterAuth({
    database: db,
    secret,
    baseURL: origin,
    basePath: '/api/auth',
    trustedOrigins: origin ? [origin] : [],
    emailAndPassword: { enabled: true, minPasswordLength: 10, maxPasswordLength: 128 },
    plugins: [username({ minUsernameLength: 3, maxUsernameLength: 30 }), admin({ ac, roles, defaultRole: 'user', adminRoles: ['admin'] })],
    databaseHooks: {
      user: {
        create: {
          before: async (user) => ({ data: { ...user, role: userCount() === 0 ? 'admin' : 'user' } }),
        },
      },
    },
    session: { expiresIn: 60 * 60 * 24 * 90, updateAge: 60 * 60 * 24 }, // 90 days, renewed daily while she uses it
    rateLimit: {
      enabled: true,
      storage: 'database', // survives the app sleeping
      window: 60,
      max: 100,
      customRules: {
        '/sign-in/username': { window: 15 * 60, max: 5 },
      },
    },
    advanced: {
      useSecureCookies: origin?.startsWith('https:'),
      // Railway's edge sets X-Real-IP to the client address, replacing anything the client sent.
      ipAddress: process.env.RAILWAY_ENVIRONMENT ? { ipAddressHeaders: ['x-real-ip'] } : undefined,
    },
    hooks: {
      before: createAuthMiddleware(async (ctx) => {
        if (BLOCKED_PATHS.includes(ctx.path)) throw new APIError('FORBIDDEN', { message: 'Not allowed' });
        if (ctx.path === '/sign-up/email') throw new APIError('FORBIDDEN', { message: 'Sign-up is closed. Ask your admin for an account.' });
        if (AUDITED[ctx.path] && ctx.body?.userId) targets.set(ctx.body.userId, usernameOf(ctx.body.userId));
      }),
      after: createAuthMiddleware(async (ctx) => {
        const action = AUDITED[ctx.path];
        if (!action) return;
        const failed = ctx.context.returned instanceof APIError;
        const actor = ctx.context.newSession?.user?.username ?? ctx.context.session?.user?.username ?? ctx.body?.username;
        if (ctx.path === '/sign-in/username') {
          audit(String(actor ?? '').slice(0, 40) || null, failed ? 'Failed sign-in' : action, device(ctx.request?.headers.get('user-agent') ?? ''));
          return;
        }
        if (failed) return;
        const target = ctx.body?.userId ? (targets.get(ctx.body.userId) ?? ctx.body.userId) : ctx.body?.username;
        targets.delete(ctx.body?.userId);
        audit(actor, action, target ?? '');
      }),
    },
  });

  const { runMigrations } = await getMigrations(auth.options);
  await runMigrations();
  // Accounts made before roles existed: the oldest one becomes the admin.
  if (!db.prepare("SELECT 1 FROM user WHERE role = 'admin'").get()) {
    db.prepare("UPDATE user SET role = 'admin' WHERE id = (SELECT id FROM user ORDER BY createdAt LIMIT 1)").run();
    db.prepare("UPDATE user SET role = 'user' WHERE role IS NULL").run();
  }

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
      // The admin can look at her budget but not change it.
      // The admin config (categories, cards, tax rates) is the one thing the admin may change.
      if (s.user.role === 'admin' && req.method !== 'GET' && req.method !== 'HEAD' && req.path !== '/admin/config') {
        return res.status(403).json({ error: "view only: the admin account can't change the budget" });
      }
      next();
    } catch (e) {
      next(e);
    }
  });
}
