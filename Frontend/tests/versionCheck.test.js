import test from 'node:test';
import assert from 'node:assert/strict';
import {
  extractEntryScriptSrc,
  getCurrentEntryScriptSrc,
  hasActiveFormInput,
  checkForAppUpdate,
} from '../src/utils/versionCheck.js';

const makeDoc = ({ currentSrc = '/assets/index-OLD111.js', fields = [] } = {}) => ({
  querySelector(sel) {
    if (sel.includes('script[type="module"]') && currentSrc) {
      return { getAttribute: () => currentSrc };
    }
    return null;
  },
  querySelectorAll() {
    return fields;
  },
});

const makeStorage = () => {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
  };
};

test('extractEntryScriptSrc finds Vite entry module script', () => {
  const html = '<html><head><script type="module" crossorigin src="/assets/index-E0ngoKtw.js"></script></head></html>';
  assert.equal(extractEntryScriptSrc(html), '/assets/index-E0ngoKtw.js');
  assert.equal(extractEntryScriptSrc('<script src="/src/main.jsx"></script>'), '');
  assert.equal(extractEntryScriptSrc(''), '');
});

test('hasActiveFormInput ignores checkboxes/search boxes and detects typed text', () => {
  const searchAndCheck = makeDoc({
    fields: [
      { type: 'checkbox', value: 'on' },
      { type: 'search', value: 'worker' },
      { type: 'text', placeholder: 'Search workers...', value: 'ram' },
      { type: 'text', placeholder: 'Enter name', value: '   ' },
    ],
  });
  assert.equal(hasActiveFormInput(searchAndCheck), false);

  const dirtyModal = makeDoc({
    fields: [{ type: 'tel', placeholder: 'Enter 10-digit mobile number', value: '9876543210' }],
  });
  assert.equal(hasActiveFormInput(dirtyModal), true);
});

test('checkForAppUpdate reloads once when remote entry script changed and respects cooldown', async () => {
  const doc = makeDoc({ currentSrc: '/assets/index-OLD111.js' });
  const storage = makeStorage();
  let reloads = 0;
  let clock = 1_000_000;
  const fetchNew = async (url, opts) => {
    assert.match(url, /^\/index\.html\?v=/);
    assert.equal(opts.cache, 'no-store');
    return { ok: true, text: async () => '<script type="module" crossorigin src="/assets/index-NEW222.js"></script>' };
  };

  const first = await checkForAppUpdate({
    fetchFn: fetchNew,
    doc,
    storage,
    nowFn: () => clock,
    reloadFn: () => { reloads += 1; },
  });
  assert.deepEqual(first, { updated: true, reloaded: true, remoteSrc: '/assets/index-NEW222.js' });
  assert.equal(reloads, 1);

  // Within 60s cooldown for the same remoteSrc, never reload-loop
  clock += 5_000;
  const second = await checkForAppUpdate({
    fetchFn: fetchNew,
    doc,
    storage,
    nowFn: () => clock,
    reloadFn: () => { reloads += 1; },
  });
  assert.equal(second.reason, 'cooldown');
  assert.equal(reloads, 1);
});

test('checkForAppUpdate defers reload and prompts when a form has unsaved input', async () => {
  const doc = makeDoc({
    currentSrc: '/assets/index-OLD111.js',
    fields: [{ type: 'text', placeholder: 'Full Name', value: 'Ramesh' }],
  });
  let reloads = 0;
  let prompted = '';

  const res = await checkForAppUpdate({
    fetchFn: async () => ({ ok: true, text: async () => '<script type="module" src="/assets/index-NEW222.js"></script>' }),
    doc,
    storage: makeStorage(),
    reloadFn: () => { reloads += 1; },
    onUpdateAvailable: (src) => { prompted = src; },
  });

  assert.deepEqual(res, { updated: true, reloaded: false, deferred: true, remoteSrc: '/assets/index-NEW222.js' });
  assert.equal(reloads, 0);
  assert.equal(prompted, '/assets/index-NEW222.js');
});

test('checkForAppUpdate ignores error pages and matching versions', async () => {
  const doc = makeDoc({ currentSrc: '/assets/index-SAME.js' });
  assert.equal(getCurrentEntryScriptSrc(doc), '/assets/index-SAME.js');

  const same = await checkForAppUpdate({
    fetchFn: async () => ({ ok: true, text: async () => '<script type="module" src="/assets/index-SAME.js"></script>' }),
    doc,
    storage: makeStorage(),
  });
  assert.deepEqual(same, { updated: false, reason: 'up_to_date' });

  const badHtml = await checkForAppUpdate({
    fetchFn: async () => ({ ok: false }),
    doc,
    storage: makeStorage(),
  });
  assert.deepEqual(badHtml, { updated: false, reason: 'fetch_failed' });
});
