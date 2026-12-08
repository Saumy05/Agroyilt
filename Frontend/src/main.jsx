import React, { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { HelmetProvider } from 'react-helmet-async'
import { LanguageProvider } from './context/LanguageContext'
import './index.css'
import App from './App.jsx'
import { toast } from 'react-hot-toast'
import { reloadForNewVersion } from './utils/chunkReload'
import { startVersionWatcher } from './utils/versionCheck'

import { gsap } from 'gsap';
import { ScrollTrigger } from 'gsap/ScrollTrigger';

// ─── GSAP GLOBAL SAFETY CONFIG ───────────────────────────────────────────────
// Safely patch Node.prototype.removeChild to prevent third-party library crashes
if (typeof window !== 'undefined') {
  const originalRemoveChild = Node.prototype.removeChild;
  Node.prototype.removeChild = function (child) {
    if (child && child.parentNode !== this) {
      // Silently ignore to prevent the app from freezing on NotFoundError
      return child;
    }
    return originalRemoveChild.apply(this, arguments);
  };

  gsap.registerPlugin(ScrollTrigger);
  ScrollTrigger.config({
    ignoreMobileResize: true,         // Prevents 100vh div injection on mobile
    autoRefreshEvents: 'visibilitychange,DOMContentLoaded,load', // No resize event
  });
}

// A code file from an older version is gone after a deploy: load the new version instead of showing an error
window.addEventListener('vite:preloadError', (event) => {
  event.preventDefault();
  reloadForNewVersion();
});

// Registers the worker that shows a friendly offline page (instead of the browser's error page) when the site is
// opened or reloaded with no internet. It is the same worker file and scope the push notifications use.
let swRegistrationPromise = null;
if ('serviceWorker' in navigator && import.meta.env.PROD) {
  window.addEventListener('load', () => {
    swRegistrationPromise = navigator.serviceWorker
      .register('/firebase-messaging-sw.js', { scope: '/', updateViaCache: 'none' })
      .then((reg) => {
        reg.update().catch(() => {});
        return reg;
      })
      .catch(() => null);
  });
}

if (import.meta.env.PROD) {
  startVersionWatcher({
    swRegistrationPromise: {
      then: (cb) => (swRegistrationPromise ? swRegistrationPromise.then(cb) : Promise.resolve(null)),
    },
    onUpdateAvailable: () => {
      toast(
        (t) => (
          <div className="flex items-center gap-3 text-sm">
            <span>New app update is available.</span>
            <button
              type="button"
              onClick={() => {
                toast.dismiss(t.id);
                window.location.reload();
              }}
              className="px-3 py-1 rounded-lg bg-emerald-600 text-white text-xs font-bold shrink-0 cursor-pointer"
            >
              Update
            </button>
          </div>
        ),
        { id: 'app-update-available', duration: Infinity }
      );
    },
  });
}

createRoot(document.getElementById('root')).render(
  <StrictMode>
    <HelmetProvider>
      <LanguageProvider>
        <App />
      </LanguageProvider>
    </HelmetProvider>
  </StrictMode>,
)
