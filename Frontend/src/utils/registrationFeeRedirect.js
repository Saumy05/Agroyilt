import api from '../services/api';
import authStorage from './authStorage';

/**
 * After a brand-new signup, send the person to the registration fee screen if an
 * active fee (> 0) is configured for their role. Signup issues a normal access token,
 * which the fee endpoints accept as the pre-auth token.
 * Returns true when it navigated to the fee screen.
 */
export const redirectToFeeIfDue = async (role, navigate) => {
  try {
    const feeRole = String(role).toUpperCase();
    const token = authStorage.getAccessToken(String(role).toLowerCase());
    if (!token) return false;

    const res = await api.get(`/fees/config/${feeRole}`);
    const amount = Number(res.data?.config?.amount);
    if (!(amount > 0)) return false;

    sessionStorage.setItem('preAuthToken', token);
    sessionStorage.setItem('pendingRole', feeRole);
    localStorage.setItem('preAuthToken', token);
    localStorage.setItem('pendingRole', feeRole);
    navigate('/app/registration-fee', { replace: true });
    return true;
  } catch (err) {
    console.warn('Registration fee check failed:', err);
    return false;
  }
};
