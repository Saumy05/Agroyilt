/**
 * One-off: keep today's behaviour when the "Collect registration fee in cash" permission (fees.collectCash) is introduced.
 *
 * Until now anyone who could add a farmer / worker / vendor could mark the fee as cash. The new permission starts OFF for everybody,
 * so without this script every field admin would suddenly be QR-only. This turns it ON for the admins (and saved roles) that already
 * have any of users.create / workers.create / vendors.create. After running, switch it off for whoever should not hold cash
 * (Admin Management > edit permissions, or Roles). Super admins are never affected.
 *
 * Usage:  node scripts/backfill-fees-collect-cash.js          (lists who would get it)
 *         node scripts/backfill-fees-collect-cash.js --apply  (does it)
 */
require('dotenv').config();
const mongoose = require('mongoose');

const apply = process.argv.includes('--apply');
const CREATE = ['users.create', 'workers.create', 'vendors.create'];
const KEY = 'fees.collectCash';

(async () => {
  await mongoose.connect(process.env.MONGODB_URI || process.env.MONGO_URI || process.env.DATABASE_URL, { serverSelectionTimeoutMS: 15000 });
  console.log(`Database: ${mongoose.connection.name}${apply ? '' : '  (dry run)'}`);
  const Admin = require('../models/Admin');
  const AdminRole = require('../models/AdminRole');

  let admins = 0;
  for (const a of await Admin.find({ role: { $ne: 'super_admin' } })) {
    const hasCreate = CREATE.some((k) => a.permissions?.[k] === true);
    if (!hasCreate || a.permissions?.[KEY] === true) continue;
    admins += 1;
    console.log(`admin  ${a.name} <${a.email}>`);
    if (apply) { a.permissions[KEY] = true; a.markModified('permissions'); await a.save(); }
  }

  let roles = 0;
  for (const r of await AdminRole.find({})) {
    const keys = r.permissionKeys || [];
    if (!CREATE.some((k) => keys.includes(k)) || keys.includes(KEY)) continue;
    roles += 1;
    console.log(`role   ${r.name}`);
    if (apply) { r.permissionKeys = [...keys, KEY]; await r.save(); }
  }

  console.log(`${apply ? 'Updated' : 'Would update'} ${admins} admin(s) and ${roles} role(s).`);
  await mongoose.disconnect();
})().catch((e) => { console.error(e); process.exit(1); });
