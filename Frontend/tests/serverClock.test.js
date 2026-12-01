import test from 'node:test';
import assert from 'node:assert/strict';
import {
  syncServerClock,
  nowMs,
  getServerOffsetMs,
  resetServerClockForTest,
} from '../src/utils/serverClock.js';
import { workClock, fmtClock } from '../src/utils/workClock.js';

const withMockedNow = (initialNow, fn) => {
  const realNow = Date.now;
  let current = initialNow;
  Date.now = () => current;
  try {
    return fn((ms) => { current += ms; });
  } finally {
    Date.now = realNow;
    resetServerClockForTest();
  }
};

test('repeated syncServerClock calls with stale serverTime never freeze or rewind the timer', () => {
  withMockedNow(1_700_000_000_000, (advance) => {
    const startMs = 1_700_000_000_000 - 534_002; // 00:08:54.002 elapsed on server
    const staleServerTime = new Date(1_700_000_000_000).toISOString();

    syncServerClock(staleServerTime);
    const seen = [];

    for (let i = 0; i < 5; i += 1) {
      // Simulate re-renders attempting to re-sync with the same stale serverTime
      syncServerClock(staleServerTime);
      const c = workClock({ startMs }, nowMs());
      seen.push(fmtClock(c.workMs));
      advance(1000);
    }

    assert.deepEqual(seen, ['00:08:54', '00:08:55', '00:08:56', '00:08:57', '00:08:58']);
  });
});

test('syncServerClock ignores out-of-order older serverTime responses', () => {
  withMockedNow(1_700_000_000_000, (advance) => {
    // Phone clock is 120s behind server
    syncServerClock(new Date(1_700_000_120_000).toISOString());
    assert.equal(getServerOffsetMs(), 120_000);

    advance(10_000);
    // Out-of-order older response (e.g. delayed HTTP response) arrives after newer sync
    syncServerClock(new Date(1_700_000_115_000).toISOString());
    assert.equal(getServerOffsetMs(), 120_000);
  });
});

test('syncServerClock ignores sub-1500ms latency jitter but re-syncs on real clock drift', () => {
  withMockedNow(1_700_000_000_000, (advance) => {
    syncServerClock(new Date(1_700_000_300_000).toISOString()); // +5m skew
    assert.equal(getServerOffsetMs(), 300_000);

    // 15s later, slow response introduces 600ms extra latency (< 1500ms deadband)
    advance(15_000);
    syncServerClock(new Date(1_700_000_314_400).toISOString());
    assert.equal(getServerOffsetMs(), 300_000);

    // Device clock suddenly shifts by 5s (>= 1500ms deadband)
    advance(15_000);
    syncServerClock(new Date(1_700_000_325_000).toISOString());
    assert.equal(getServerOffsetMs(), 295_000);
  });
});

test('worker and farmer phones with skewed local clocks show identical workClock seconds', () => {
  const serverStart = 1_700_000_000_000 - 534_100; // 00:08:54.100
  const serverT0 = 1_700_000_000_000;

  // Worker phone is 10 minutes fast
  const workerOutputs = withMockedNow(serverT0 + 600_000, (advance) => {
    syncServerClock(new Date(serverT0).toISOString());
    const out = [];
    for (let i = 0; i < 4; i += 1) {
      out.push(fmtClock(workClock({ startMs: serverStart }, nowMs()).workMs));
      advance(1000);
    }
    return out;
  });

  // Farmer phone is 7 minutes slow
  const farmerOutputs = withMockedNow(serverT0 - 420_000, (advance) => {
    syncServerClock(new Date(serverT0).toISOString());
    const out = [];
    for (let i = 0; i < 4; i += 1) {
      out.push(fmtClock(workClock({ startMs: serverStart }, nowMs()).workMs));
      advance(1000);
    }
    return out;
  });

  assert.deepEqual(workerOutputs, ['00:08:54', '00:08:55', '00:08:56', '00:08:57']);
  assert.deepEqual(farmerOutputs, workerOutputs);
});

test('a slow first response does not leave the clock behind: faster later responses move it forward', () => {
  withMockedNow(1_700_000_000_000, (advance) => {
    // Phone clock is correct (true offset 0). First response took 1400 ms to arrive.
    const stamp1 = Date.now();
    advance(1400);
    syncServerClock(new Date(stamp1).toISOString());
    assert.equal(getServerOffsetMs(), -1400);

    // A later response arrives in 150 ms: the offset moves forward to the better estimate.
    advance(5000);
    const stamp2 = Date.now();
    advance(150);
    syncServerClock(new Date(stamp2).toISOString());
    assert.equal(getServerOffsetMs(), -150);

    // A slower one afterwards (600 ms) must not pull the clock back.
    advance(5000);
    const stamp3 = Date.now();
    advance(600);
    syncServerClock(new Date(stamp3).toISOString());
    assert.equal(getServerOffsetMs(), -150);
  });
});
