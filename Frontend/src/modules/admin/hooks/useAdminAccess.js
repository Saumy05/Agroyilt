import { useEffect, useState } from 'react';
import authStorage from '../../../utils/authStorage';
import { getAdminProfile } from '../services/settingsService';

/**
 * The admin's role and permissions are saved on the device at login. These hooks fetch them again, so a change made by the
 * super admin reaches a signed-in admin without logging out. The server still checks every request; this is what the screens show.
 */

const CHANGED_EVENT = 'agroyilt-admin-access-changed';
const MIN_GAP_MS = 10000;

const accessOf = (admin) => JSON.stringify([
  admin?.role || '',
  admin?.scopeType || '',
  Object.keys(admin?.permissions || {}).filter((key) => admin.permissions[key] === true).sort()
]);

/** Fetch on open and whenever the admin comes back to the tab. Mount once, in the admin layout. */
export const useAdminAccessRefresh = () => {
  useEffect(() => {
    let lastRun = 0;

    const refresh = async () => {
      if (document.visibilityState === 'hidden' || Date.now() - lastRun < MIN_GAP_MS) return;
      lastRun = Date.now();
      try {
        const res = await getAdminProfile();
        const fresh = res?.success ? res.data : null;
        const stored = authStorage.getUserData('admin');
        // Ignore a reply for someone else (another account signed in while the request was on its way)
        if (!fresh?.permissions || !stored || String(fresh.id) !== String(stored.id || stored._id)) return;
        if (accessOf(fresh) === accessOf(stored)) return;
        authStorage.updateUserData('admin', { role: fresh.role, scopeType: fresh.scopeType, permissions: fresh.permissions });
        window.dispatchEvent(new Event(CHANGED_EVENT));
      } catch {
        // Offline or a server hiccup: keep what is saved and try again next time
      }
    };

    refresh();
    document.addEventListener('visibilitychange', refresh);
    window.addEventListener('focus', refresh);
    return () => {
      document.removeEventListener('visibilitychange', refresh);
      window.removeEventListener('focus', refresh);
    };
  }, []);
};

/** Re-renders the caller when the saved access changes. Returns a number that goes up each time. */
export const useAdminAccessVersion = () => {
  const [version, setVersion] = useState(0);
  useEffect(() => {
    const bump = () => setVersion((v) => v + 1);
    window.addEventListener(CHANGED_EVENT, bump);
    return () => window.removeEventListener(CHANGED_EVENT, bump);
  }, []);
  return version;
};
