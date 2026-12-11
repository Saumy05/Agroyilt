'use strict';
// Admin personal details: what is required of whom, what is stored, and what ever leaves the server.
const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');

const documents = require('../services/adminDocumentService');
const removed = [];
documents.uploadPhoto = async () => ({ url: 'https://img.test/photo.jpg', publicId: 'p' });
let proofNo = 0;
documents.uploadIdProof = async () => ({ publicId: `proof-${++proofNo}`, format: 'jpg' });
documents.idProofLink = (f) => `https://signed.test/${f.publicId}`;
documents.removeIdProof = async (f) => { if (f?.publicId) removed.push(f.publicId); };

const Admin = require('../models/Admin');
const AdminRole = require('../models/AdminRole');
require('../models/City'); // populated by the admin queries; the server loads it at start
const c = require('../controllers/adminControllers/adminManagementController');

let mongod; let boss; let manager;
test.before(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());
  boss = await Admin.create({ name: 'Boss', email: 'boss@a.com', password: 'secret12', role: 'super_admin' });
  manager = await AdminRole.create({ name: 'Site Manager', requiresArea: false, permissionKeys: ['users.create', 'fees.collectCash'] });
});
test.after(async () => { await mongoose.disconnect(); if (mongod) await mongod.stop(); });

const call = async (fn, { params = {}, body = {}, query = {} } = {}) => {
  const out = { code: 200, body: null };
  await fn({ params, body, query, user: boss, headers: {}, ip: '::1' }, { status(x) { out.code = x; return this; }, json(b) { out.body = b; return this; } });
  return out;
};
const IMG = 'data:image/jpeg;base64,AAAA';
const full = { phone: '+91 98765 43210', address: 'Village A', idProofType: 'aadhaar', idNumber: '1234 5678 9012', photoImage: IMG, idProofImage: IMG };
const body = (email, extra = {}) => ({ name: 'New Person', email, password: 'secret12', role: 'admin', scopeType: 'GLOBAL_INDIA', ...extra });

test('create: a mobile number is required, and it must be a real one', async () => {
  assert.equal((await call(c.createAdmin, { body: body('a@a.com') })).code, 400);
  assert.equal((await call(c.createAdmin, { body: body('a@a.com', { personal: { phone: '12345' } }) })).code, 400);
  const ok = await call(c.createAdmin, { body: body('a@a.com', { personal: { phone: '09876543210' } }) });
  assert.equal(ok.code, 201, JSON.stringify(ok.body));
  assert.equal(ok.body.data.phone, '9876543210');
});

test('create: someone who can collect cash needs photo, address and ID', async () => {
  const short = await call(c.createAdmin, { body: body('b@a.com', { roleId: String(manager._id), personal: { phone: '9876543210' } }) });
  assert.equal(short.code, 400);
  assert.match(short.body.message, /Photo, Address, ID number, ID proof photo/);

  const ok = await call(c.createAdmin, { body: body('b@a.com', { roleId: String(manager._id), personal: full }) });
  assert.equal(ok.code, 201, JSON.stringify(ok.body));
  const saved = await Admin.findOne({ email: 'b@a.com' }).select('+kyc').lean();
  assert.deepEqual([saved.phone, saved.kyc.idLast4, saved.kyc.idProofFile.publicId, saved.profilePhoto],
    ['9876543210', '9012', 'proof-1', 'https://img.test/photo.jpg']);
  assert.ok(!JSON.stringify(saved).includes('123456789012'), 'the full ID number is never stored');
});

test('ID details stay out of ordinary queries, and the list never carries the document id', async () => {
  assert.equal((await Admin.findOne({ email: 'b@a.com' }).lean()).kyc, undefined);
  const list = (await call(c.getAllAdmins)).body.data;
  const b = list.find((a) => a.email === 'b@a.com');
  assert.deepEqual([b.kyc.idLast4, b.kyc.hasIdProof, b.detailsMissing], ['9012', true, []]);
  assert.ok(!JSON.stringify(list).includes('proof-1'));
  assert.deepEqual(list.find((a) => a.email === 'boss@a.com').detailsMissing, ['Mobile number']);
});

test('edit: keeps what was not sent, and replaces an old ID photo', async () => {
  const b = await Admin.findOne({ email: 'b@a.com' });
  const keep = await call(c.updateAdmin, { params: { id: String(b._id) }, body: { name: 'Renamed', personal: { phone: '', address: '', idProofType: 'aadhaar', idNumber: '' } } });
  assert.equal(keep.code, 200, JSON.stringify(keep.body));
  let saved = await Admin.findById(b._id).select('+kyc').lean();
  assert.deepEqual([saved.phone, saved.kyc.address, saved.kyc.idLast4, saved.kyc.idProofFile.publicId], ['9876543210', 'Village A', '9012', 'proof-1']);

  const swap = await call(c.updateAdmin, { params: { id: String(b._id) }, body: { personal: { idProofImage: IMG } } });
  assert.equal(swap.code, 200);
  saved = await Admin.findById(b._id).select('+kyc').lean();
  assert.equal(saved.kyc.idProofFile.publicId, 'proof-2');
  assert.deepEqual(removed, ['proof-1']);
});

test('edit: an old admin is not locked out, but cannot be GIVEN cash work without details', async () => {
  const old = await Admin.create({ name: 'Old', email: 'old@a.com', password: 'secret12', role: 'admin' });
  assert.equal((await call(c.updateAdmin, { params: { id: String(old._id) }, body: { name: 'Still old' } })).code, 200);
  const give = await call(c.updateAdmin, { params: { id: String(old._id) }, body: { roleId: String(manager._id), permissions: { 'fees.collectCash': true } } });
  assert.equal(give.code, 400);
  assert.equal((await Admin.findById(old._id)).roleId, null);
  const withDetails = await call(c.updateAdmin, { params: { id: String(old._id) }, body: { roleId: String(manager._id), permissions: { 'fees.collectCash': true }, personal: full } });
  assert.equal(withDetails.code, 200, JSON.stringify(withDetails.body));
});

test('ID proof link, and the document is removed with the admin', async () => {
  const b = await Admin.findOne({ email: 'b@a.com' });
  assert.equal((await call(c.getAdminIdProof, { params: { id: String(b._id) } })).body.url, 'https://signed.test/proof-2');
  assert.equal((await call(c.getAdminIdProof, { params: { id: String(boss._id) } })).code, 404);
  const gone = await call(c.deleteAdmin, { params: { id: String(b._id) }, body: { reason: 'left the company' } });
  assert.equal(gone.code, 200, JSON.stringify(gone.body));
  assert.ok(removed.includes('proof-2'));
});

test('ID back side: optional, saved and opened separately, dropped when the ID type changes, removed with the admin', async () => {
  const made = await call(c.createAdmin, { body: body('c@a.com', { roleId: String(manager._id), personal: { ...full, idProofBackImage: IMG } }) });
  assert.equal(made.code, 201, JSON.stringify(made.body));
  const id = String((await Admin.findOne({ email: 'c@a.com' }))._id);
  const kyc = async () => (await Admin.findById(id).select('+kyc').lean()).kyc;
  const first = await kyc();
  const [front, back] = [first.idProofFile.publicId, first.idProofBackFile.publicId];
  assert.notEqual(front, back);
  assert.equal((await call(c.getAdminIdProof, { params: { id }, query: { side: 'back' } })).body.url, `https://signed.test/${back}`);
  const listed = (await call(c.getAllAdmins)).body.data.find((a) => a.email === 'c@a.com');
  assert.equal(listed.kyc.hasIdProofBack, true);
  assert.ok(!JSON.stringify(listed).includes(back));

  await call(c.updateAdmin, { params: { id }, body: { personal: { idProofBackImage: IMG } } });
  const second = (await kyc()).idProofBackFile.publicId;
  assert.notEqual(second, back);
  assert.equal((await kyc()).idProofFile.publicId, front);
  assert.ok(removed.includes(back) && !removed.includes(front));

  const pan = await call(c.updateAdmin, { params: { id }, body: { personal: { idProofType: 'pan', idNumber: 'ABCDE1234F', idProofImage: IMG } } });
  assert.equal(pan.code, 200, JSON.stringify(pan.body));
  assert.equal((await kyc()).idProofBackFile.publicId, '');
  assert.ok(removed.includes(second) && removed.includes(front));

  await call(c.updateAdmin, { params: { id }, body: { personal: { idProofBackImage: IMG } } });
  const last = await kyc();
  await call(c.deleteAdmin, { params: { id }, body: { reason: 'left the company' } });
  assert.ok(removed.includes(last.idProofFile.publicId) && removed.includes(last.idProofBackFile.publicId));
});
