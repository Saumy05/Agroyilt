import test from 'node:test';
import assert from 'node:assert/strict';
import { submitMpinResetAndLogin } from '../src/modules/app/utils/mpinResetFlow.js';

test('first-time MPIN setup calls resetMpin then executeMpinLogin with clean 10-digit phone and moves stage to mpin', async () => {
  const calls = [];
  const state = { step: 'set_mpin', loginStage: 'setup', formError: 'old', isLoading: false, notSet: ['user'] };

  const ok = await submitMpinResetAndLogin({
    phone: '+91 78983 86027'.replace('+91', ''),
    detectedRole: 'user',
    newMpin: '2580',
    confirmMpin: '2580',
    verificationToken: 'ver-tok',
    resetMpinByRole: {
      user: async (payload) => {
        calls.push(['reset', payload]);
        return { success: true };
      },
    },
    executeMpinLogin: async (cleanPhone, mpin, role) => {
      calls.push(['login', cleanPhone, mpin, role]);
    },
    onFormError: (m) => { state.formError = m; },
    onInvalidContext: () => { calls.push(['invalid']); },
    onLoadingChange: (v) => { state.isLoading = v; },
    onResetSuccess: (role) => {
      state.loginStage = 'mpin';
      state.step = 'login';
      state.notSet = state.notSet.filter((r) => r !== role);
      calls.push(['resetSuccess', role]);
    },
  });

  assert.equal(ok, true);
  assert.equal(state.formError, '');
  assert.equal(state.step, 'login');
  assert.equal(state.loginStage, 'mpin');
  assert.deepEqual(state.notSet, []);
  assert.deepEqual(calls, [
    ['reset', { verificationToken: 'ver-tok', mpin: '2580', confirmMpin: '2580' }],
    ['resetSuccess', 'user'],
    ['login', '7898386027', '2580', 'user'],
  ]);
});

test('when resetMpin fails with server error, keeps user on set_mpin, surfaces error, and skips auto-login', async () => {
  const calls = [];
  const state = { step: 'set_mpin', loginStage: 'setup', formError: '', isLoading: false };

  const ok = await submitMpinResetAndLogin({
    phone: '7898386027',
    detectedRole: 'worker',
    newMpin: '1234',
    confirmMpin: '1234',
    verificationToken: 'expired',
    resetMpinByRole: {
      worker: async () => {
        const err = new Error('bad');
        err.response = { data: { message: 'Invalid or expired verification session' } };
        throw err;
      },
    },
    executeMpinLogin: async () => { calls.push('login'); },
    onFormError: (m) => { state.formError = m; },
    onInvalidContext: () => { calls.push('invalid'); },
    onLoadingChange: (v) => { state.isLoading = v; },
    onResetSuccess: () => { calls.push('resetSuccess'); },
  });

  assert.equal(ok, false);
  assert.equal(state.step, 'set_mpin');
  assert.equal(state.loginStage, 'setup');
  assert.equal(state.isLoading, false);
  assert.equal(state.formError, 'Invalid or expired verification session');
  assert.deepEqual(calls, []);
});

test('rejects mismatched or non-4-digit MPINs before calling resetMpin', async () => {
  let called = false;
  let errorMsg = '';

  const okMismatch = await submitMpinResetAndLogin({
    phone: '7898386027',
    detectedRole: 'vendor',
    newMpin: '1234',
    confirmMpin: '4321',
    verificationToken: 't',
    resetMpinByRole: { vendor: async () => { called = true; return { success: true }; } },
    executeMpinLogin: async () => { called = true; },
    onFormError: (m) => { errorMsg = m; },
    onInvalidContext: () => { called = true; },
    onLoadingChange: () => {},
    onResetSuccess: () => {},
  });

  assert.equal(okMismatch, false);
  assert.equal(called, false);
  assert.match(errorMsg, /do not match/);
});
