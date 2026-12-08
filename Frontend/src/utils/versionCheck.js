const RELOAD_TARGET_KEY = 'agroyilt_version_reload_target';
const RELOAD_TIME_KEY = 'agroyilt_version_reload_at';
const MIN_CHECK_INTERVAL_MS = 30_000;
const RELOAD_COOLDOWN_MS = 60_000;
const PERIODIC_CHECK_MS = 5 * 60_000;

/** Extracts the Vite entry bundle path (e.g. "/assets/index-Abc123.js") from index.html text. */
export const extractEntryScriptSrc = (html) => {
  if (!html || typeof html !== 'string') return '';
  const match = html.match(/<script\b[^>]*\bsrc=["']([^"']*\/assets\/index-[^"'?#]+(?:\.[a-z0-9]+)?)["']/i);
  return match ? match[1] : '';
};

/** Returns the entry bundle path currently loaded by the active document. */
export const getCurrentEntryScriptSrc = (doc = typeof document !== 'undefined' ? document : null) => {
  if (!doc?.querySelector) return '';
  const el = doc.querySelector('script[type="module"][src*="/assets/index-"]');
  if (!el) return '';
  return String(el.getAttribute('src') || '').split(/[?#]/)[0];
};

/**
 * True when the user has typed something into a non-search form field so an automatic
 * background reload would discard unsaved input.
 */
export const hasActiveFormInput = (doc = typeof document !== 'undefined' ? document : null) => {
  if (!doc?.querySelectorAll) return false;
  const fields = doc.querySelectorAll('form input, form textarea');
  for (const el of fields) {
    if (el.disabled || el.readOnly) continue;
    const type = String(el.type || '').toLowerCase();
    if (['hidden', 'checkbox', 'radio', 'submit', 'button', 'reset', 'file', 'search'].includes(type)) continue;
    if (String(el.placeholder || '').toLowerCase().includes('search')) continue;
    if (String(el.value || '').trim().length > 0) return true;
  }
  return false;
};

/**
 * Checks the server's /index.html entry bundle against the running page and reloads
 * when a newer deploy is live (deferring to a prompt if a form already has user input).
 */
export const checkForAppUpdate = async ({
  fetchFn = typeof fetch === 'function' ? fetch.bind(globalThis) : null,
  doc = typeof document !== 'undefined' ? document : null,
  win = typeof window !== 'undefined' ? window : null,
  storage = typeof sessionStorage !== 'undefined' ? sessionStorage : null,
  nowFn = Date.now,
  reloadFn,
  onUpdateAvailable,
} = {}) => {
  const currentSrc = getCurrentEntryScriptSrc(doc);
  if (!currentSrc) return { updated: false, reason: 'no_entry_script' };
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    return { updated: false, reason: 'offline' };
  }
  if (!fetchFn) return { updated: false, reason: 'no_fetch' };

  let html = '';
  try {
    const res = await fetchFn(`/index.html?v=${nowFn()}`, {
      cache: 'no-store',
      credentials: 'same-origin',
    });
    if (!res?.ok) return { updated: false, reason: 'fetch_failed' };
    html = await res.text();
  } catch {
    return { updated: false, reason: 'network_error' };
  }

  const remoteSrc = extractEntryScriptSrc(html);
  if (!remoteSrc) return { updated: false, reason: 'no_remote_script' };
  if (remoteSrc === currentSrc) return { updated: false, reason: 'up_to_date' };

  const now = nowFn();
  try {
    const prevTarget = storage?.getItem(RELOAD_TARGET_KEY);
    const prevAt = Number(storage?.getItem(RELOAD_TIME_KEY) || 0);
    if (prevTarget === remoteSrc && now - prevAt < RELOAD_COOLDOWN_MS) {
      return { updated: false, reason: 'cooldown', remoteSrc };
    }
  } catch { /* storage blocked */ }

  if (hasActiveFormInput(doc)) {
    onUpdateAvailable?.(remoteSrc);
    return { updated: true, reloaded: false, deferred: true, remoteSrc };
  }

  try {
    storage?.setItem(RELOAD_TARGET_KEY, remoteSrc);
    storage?.setItem(RELOAD_TIME_KEY, String(now));
  } catch { /* storage blocked */ }

  const doReload = reloadFn || (() => win?.location?.reload());
  doReload();
  return { updated: true, reloaded: true, remoteSrc };
};

/**
 * Watches tab resume / bfcache restore / reconnect events so mobile browsers and PWAs
 * pick up new deploys without requiring a manual hard refresh.
 */
export const startVersionWatcher = ({ swRegistrationPromise = null, onUpdateAvailable } = {}) => {
  if (typeof window === 'undefined' || typeof document === 'undefined') return () => {};

  let lastCheckAt = 0;
  let inFlight = false;
  let notifiedVersion = '';

  const runCheck = async (force = false) => {
    const now = Date.now();
    if (inFlight) return;
    if (!force && now - lastCheckAt < MIN_CHECK_INTERVAL_MS) return;
    lastCheckAt = now;
    inFlight = true;
    try {
      if (swRegistrationPromise) {
        swRegistrationPromise.then((reg) => reg?.update?.().catch(() => {})).catch(() => {});
      }
      await checkForAppUpdate({
        onUpdateAvailable: (remoteSrc) => {
          if (notifiedVersion === remoteSrc) return;
          notifiedVersion = remoteSrc;
          onUpdateAvailable?.(remoteSrc);
        },
      });
    } finally {
      inFlight = false;
    }
  };

  const onVisibility = () => {
    if (document.visibilityState === 'visible') runCheck(false);
  };
  const onPageShow = (e) => {
    if (e?.persisted) runCheck(true);
  };
  const onOnline = () => runCheck(true);

  document.addEventListener('visibilitychange', onVisibility);
  window.addEventListener('pageshow', onPageShow);
  window.addEventListener('online', onOnline);
  const intervalId = window.setInterval(() => {
    if (document.visibilityState === 'visible') runCheck(false);
  }, PERIODIC_CHECK_MS);
  const initialTimer = window.setTimeout(() => runCheck(false), 3000);

  return () => {
    document.removeEventListener('visibilitychange', onVisibility);
    window.removeEventListener('pageshow', onPageShow);
    window.removeEventListener('online', onOnline);
    window.clearInterval(intervalId);
    window.clearTimeout(initialTimer);
  };
};
