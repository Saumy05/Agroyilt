import axios from 'axios';
import { apiCache } from '../utils/apiCache';
import authStorage, { normalizeRole, getCurrentPortalRole } from '../utils/authStorage';
import { syncServerClock } from '../utils/serverClock';

// API Base URL
const API_BASE_URL = import.meta.env.VITE_API_BASE_URL || 'http://localhost:5000/api';

// Create axios instance
const api = axios.create({
  baseURL: API_BASE_URL,
  headers: {
    'Content-Type': 'application/json'
  },
  withCredentials: true // For cookies
});

/**
 * Determine the canonical role for an API request based on endpoint and current portal
 * @param {string} url 
 * @returns {'user' | 'worker' | 'vendor' | 'admin'}
 */
export const getRoleForRequest = (url, config = null) => {
  // 1. Explicit role override in config
  if (config?.role) {
    return normalizeRole(config.role);
  }
  if (config?.headers?.['X-Auth-Role']) {
    return normalizeRole(config.headers['X-Auth-Role']);
  }

  // 2. Explicitly detect endpoint prefix
  if (url) {
    if (url.includes('/admin/') || url.startsWith('/admin')) return 'admin';
    if (url.includes('/vendors/') || url.startsWith('/vendors') || url.includes('/vendor/')) return 'vendor';
    if (url.includes('/workers/') || url.startsWith('/workers') || url.includes('/worker/')) return 'worker';
    if (url.includes('/users/') || url.startsWith('/users') || url.includes('/user/')) return 'user';
    if (url.includes('/farmer/') || url.startsWith('/farmer')) return 'user';
  }

  // 3. Otherwise prioritize current portal/session role in this browser tab
  return getCurrentPortalRole();
};

// Request interceptor - Add tab-isolated auth token
api.interceptors.request.use(
  (config) => {
    // If uploading FormData, delete Content-Type to let browser/Axios compute boundary dynamically
    if (config.data instanceof FormData) {
      if (config.headers) {
        delete config.headers['Content-Type'];
      }
    }

    // Check if an Authorization header was already explicitly provided by caller (e.g. preAuthToken)
    const hasExplicitAuth = Boolean(
      (typeof config.headers?.Authorization === 'string' && config.headers.Authorization.trim()) ||
      (typeof config.headers?.authorization === 'string' && config.headers.authorization.trim()) ||
      (typeof config.headers?.get === 'function' && (config.headers.get('Authorization') || config.headers.get('authorization')))
    );

    if (hasExplicitAuth) {
      config._hasExplicitAuth = true;
    } else {
      const role = getRoleForRequest(config.url, config);
      const token = authStorage.getAccessToken(role);

      if (token) {
        config.headers.Authorization = `Bearer ${token}`;
      }
    }
    return config;
  },
  (error) => {
    return Promise.reject(error);
  }
);

// Track if we're currently refreshing
let isRefreshing = false;
let failedQueue = [];

const processQueue = (error, token = null) => {
  failedQueue.forEach(prom => {
    if (error) {
      prom.reject(error);
    } else {
      prom.resolve(token);
    }
  });
  failedQueue = [];
};

// Response interceptor - Handle role-scoped token refresh
api.interceptors.response.use(
  (response) => {
    const serverTime =
      response?.data?.data?.serverTime ||
      response?.data?.serverTime ||
      response?.data?.data?.serverTimestamp ||
      response?.data?.serverTimestamp;
    if (serverTime) syncServerClock(serverTime);
    return response;
  },
  async (error) => {
    const originalRequest = error.config;

    // The farmer has unpaid dues from a payment default: tell the app so it can offer to pay them right there
    if (error.response?.status === 403 && error.response?.data?.code === 'FARMER_DUES_PENDING' && typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('farmer-dues-blocked', { detail: { dues: error.response.data.dues, message: error.response.data.message } }));
    }

    // Check if the request is an authentication/login endpoint or public/pre-auth endpoint
    const reqUrl = (originalRequest?.url || '').toLowerCase();
    const isAuthRequest = [
      '/auth/login',
      '/auth/login-mpin',
      '/auth/login-with-mpin',
      '/auth/verify-login',
      '/auth/send-otp',
      '/auth/verify-otp',
      '/auth/register',
      '/auth/refresh-token',
      '/auth/set-mpin',
      '/auth/reset-mpin',
      '/auth/forgot-mpin',
      '/auth/mpin-status',
      '/app/identify-role',
      '/fees/'
    ].some(pattern => reqUrl.includes(pattern));

    // If an auth, login, or fees request returned 401, or if request used an explicit caller auth token (like preAuthToken),
    // NEVER attempt session token refresh or trigger logout. Let the caller catch block handle it gracefully!
    if (isAuthRequest || originalRequest?._hasExplicitAuth) {
      return Promise.reject(error);
    }

    const currentPath = typeof window !== 'undefined' ? window.location.pathname.toLowerCase() : '';
    const isOnLoginPage = currentPath.includes('/login') || currentPath.includes('/app') || currentPath.includes('/signup');

    // If error is 401 and we haven't tried to refresh yet
    if (error.response?.status === 401 && originalRequest && !originalRequest._retry) {
      const role = getRoleForRequest(originalRequest.url);

      if (isRefreshing) {
        // If already refreshing, queue this request
        return new Promise((resolve, reject) => {
          failedQueue.push({ resolve, reject });
        })
          .then(token => {
            originalRequest.headers.Authorization = `Bearer ${token}`;
            return api(originalRequest);
          })
          .catch(err => {
            return Promise.reject(err);
          });
      }

      originalRequest._retry = true;
      isRefreshing = true;

      const refreshToken = authStorage.getRefreshToken(role);

      if (!refreshToken) {
        // No refresh token in tab session, logout this role only if not already on login/auth page
        isRefreshing = false;
        if (!isOnLoginPage) {
          handleLogout(role);
        }
        return Promise.reject(error);
      }

      try {
        // Determine correct refresh endpoint based on role
        let refreshEndpoint = '/users/auth/refresh-token';
        if (role === 'vendor') refreshEndpoint = '/vendors/auth/refresh-token';
        else if (role === 'worker') refreshEndpoint = '/workers/auth/refresh-token';
        else if (role === 'admin') refreshEndpoint = '/admin/auth/refresh-token';

        // Try to refresh the token
        const response = await axios.post(`${API_BASE_URL}${refreshEndpoint}`, {
          refreshToken
        });

        const { accessToken, refreshToken: newRefreshToken } = response.data;

        // The user may have logged out while this refresh was in flight. Saving the new tokens now would sign
        // that account back in (the refresh token is still valid server-side), so drop them instead.
        if (authStorage.getRefreshToken(role) !== refreshToken) {
          processQueue(error, null);
          isRefreshing = false;
          return Promise.reject(error);
        }

        // Save new access token into current tab's role session
        const currentSession = authStorage.getAuthSession(role) || { role };
        authStorage.setAuthSession(role, {
          ...currentSession,
          accessToken,
          refreshToken: newRefreshToken || refreshToken
        });

        originalRequest.headers.Authorization = `Bearer ${accessToken}`;

        // Process queued requests
        processQueue(null, accessToken);
        isRefreshing = false;

        // Retry original request
        return api(originalRequest);
      } catch (refreshError) {
        console.error(`[API] RefreshToken failed for ${role}:`, refreshError);
        processQueue(refreshError, null);
        isRefreshing = false;
        if (!isOnLoginPage) {
          handleLogout(role);
        }
        return Promise.reject(refreshError);
      }
    }

    // Handle 403 Forbidden - Role mismatch or Invalid Token
    if (error.response?.status === 403) {
      console.error('Access Denied (403):', error.response.data?.message);

      // Account deactivated / suspended by admin while signed in: end this role's session
      const role = getRoleForRequest(originalRequest?.url, originalRequest);
      if (role !== 'admin' && /deactivated|suspended/i.test(error.response.data?.message || '')) {
        authStorage.clearAuthSession(role);
        if (!isOnLoginPage) {
          handleLogout(role);
        }
      }
    }

    return Promise.reject(error);
  }
);

// Handle role-specific tab logout
export const handleLogout = (role = null) => {
  const targetRole = role ? normalizeRole(role) : getCurrentPortalRole();

  // Clear all role sessions and tokens
  authStorage.clearAllAuthData();

  // If already on a login/auth page, DO NOT reload or redirect via window.location!
  const currentPath = typeof window !== 'undefined' ? window.location.pathname.toLowerCase() : '';
  if (currentPath.includes('/login') || currentPath.includes('/app') || currentPath.includes('/signup')) {
    return;
  }

  // Replace history entry to prevent back-loop traps into protected pages
  if (targetRole === 'admin') {
    window.location.replace('/admin/login');
  } else {
    window.location.replace('/app/login');
  }
};

export { apiCache };
export default api;

