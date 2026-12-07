const { authenticate } = require('./authMiddleware');
const { isAdmin, requireAnyPermission } = require('./roleMiddleware');

/**
 * Permission gate for the admin modules whose route files have no permission check of their own.
 * One table, one place to read: which permission opens a module for viewing and which one it takes to change it.
 * Mounted once in front of the admin routers (server.js), so a hidden menu item is not the only lock.
 *
 * view = needed for GET / HEAD, edit = needed for POST / PUT / PATCH / DELETE. Either can be one key or a list (any one is enough):
 * the machinery screens also read the catalogue (categories, services, products), so machinery roles are let in there.
 * `open` lists routes the gate leaves alone: { method, path } for an exact route or { method, re } for a pattern. They keep whatever
 * check their own route file has (screens elsewhere read them; /plans is read by farmers and vendors too).
 * `overrides` pick other keys for part of a module (first match wins).
 * Super admin always passes. Farmers, Workers, Vendors, Bookings, Disputes, Machinery, Roles, Admins, Payroll,
 * Field Collections and Registration OTP already carry their own checks in their route files.
 */
const MODULES = [
  { prefix: '/dashboard', view: 'dashboard.view', edit: 'dashboard.view' },
  {
    prefix: '/reports', view: 'reports.view', edit: 'reports.view',
    // the Farmers / Workers / Vendors analytics cards read these
    overrides: [
      { re: /export/i, view: 'reports.export', edit: 'reports.export' },
      { re: /\/vendors$/, view: ['reports.view', 'vendors.view'], edit: 'reports.view' },
      { re: /\/workers$/, view: ['reports.view', 'workers.view'], edit: 'reports.view' },
      { re: /\/customers$/, view: ['reports.view', 'users.view'], edit: 'reports.view' }
    ]
  },
  { prefix: '/categories', view: ['categories.view', 'machinery.view', 'machinery.approvals.view'], edit: 'categories.edit' },
  { prefix: '/brands', view: ['brands.view', 'machinery.view', 'machinery.approvals.view'], edit: 'brands.edit' },
  { prefix: '/services', view: ['services.view', 'machinery.view', 'machinery.approvals.view'], edit: 'services.edit' },
  { prefix: '/products', view: ['products.view', 'machinery.view'], edit: ['products.edit', 'machinery.edit'] },
  { prefix: '/plans', view: 'plans.view', edit: 'plans.edit', open: [{ method: 'GET', re: /^\/plans(\/[^/]+)?$/ }] },
  { prefix: '/home-content', view: ['website.view', 'machinery.view'], edit: 'website.edit' },
  { prefix: '/website', view: 'website.view', edit: 'website.edit' },
  { prefix: '/kisan-suvidha', view: 'website.view', edit: 'website.edit' },
  { prefix: '/payments', view: 'payments.view', edit: 'payments.view' },
  { prefix: '/transactions', view: 'payments.view', edit: 'payments.view', overrides: [{ re: /export/i, view: 'reports.export', edit: 'reports.export' }] },
  {
    prefix: '/settlements', view: 'settlements.view', edit: 'settlements.process',
    overrides: [{ re: /^\/settlements\/withdrawals/, view: 'payouts.view', edit: 'payouts.approve' }]
  },
  { prefix: '/land-leases', view: 'payments.view', edit: 'settlements.process' },
  { prefix: '/agreements', view: 'payments.view', edit: 'settlements.process' },
  { prefix: '/reviews', view: 'reviews.view', edit: 'reviews.moderate' },
  { prefix: '/farmer-reviews', view: 'reviews.view', edit: 'reviews.moderate' },
  { prefix: '/vendor-submissions', view: ['vendors.view', 'machinery.view'], edit: ['vendors.approve', 'machinery.edit', 'machinery.approvals.manage'] },
  { prefix: '/soil-tests', view: 'soiltest.view', edit: 'soiltest.edit' },
  { prefix: '/languages', view: 'settings.view', edit: 'settings.edit' },
  { prefix: '/coupons', view: 'offers.view', edit: 'offers.manage' },
  { prefix: '/vendor-offers', view: 'offers.view', edit: 'offers.manage' },
  { prefix: '/referrals', view: 'referrals.view', edit: 'referrals.manage' },
  { prefix: '/support', view: 'support.view', edit: 'support.reply' },
  // Who paid the registration fee (names, phones, amounts): the people-management roles and finance
  { prefix: '/registration-fees', view: ['users.view', 'workers.view', 'vendors.view', 'payments.view'], edit: 'settings.edit' },
  // Platform settings: reading /settings and the registration fees is open (the add forms and many screens use them); the rest needs the settings keys
  { prefix: '/settings', view: 'settings.view', edit: 'settings.edit', open: [{ method: 'GET', path: '/settings' }, { method: 'GET', path: '/settings/fees' }] }
];

const READ = new Set(['GET', 'HEAD']);
const norm = (p) => (p.length > 1 && p.endsWith('/') ? p.slice(0, -1) : p);

/** The permission a request needs, or null when no rule applies or the route is open to any admin. */
const requiredPermission = (method, rawPath) => {
  const path = norm(rawPath);
  const mod = MODULES.find((m) => path === m.prefix || path.startsWith(`${m.prefix}/`));
  if (!mod) return null;
  const m = String(method).toUpperCase();
  if ((mod.open || []).some((o) => o.method === m && (o.path ? o.path === path : o.re.test(path)))) return null;
  const read = READ.has(m);
  const hit = (mod.overrides || []).find((o) => o.re.test(path));
  const rule = hit || mod;
  return read ? rule.view : rule.edit;
};

const adminModuleGate = (req, res, next) => {
  if (req.method === 'OPTIONS') return next();
  const key = requiredPermission(req.method, req.path);
  if (!key) return next();
  // The route's own authenticate runs again afterwards; this one is needed to know who is asking
  const keys = Array.isArray(key) ? key : [key];
  return authenticate(req, res, () => isAdmin(req, res, () => requireAnyPermission(...keys)(req, res, next)));
};

module.exports = { adminModuleGate, requiredPermission, MODULES };
