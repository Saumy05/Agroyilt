import { useEffect, useState } from 'react';
import api from '../services/api';

// Which payment methods (cash / online) the admin allows where this farmer is booking.
// `type` is 'worker' (labour hiring) or 'machinery'. Starts with `loaded: false` and methods hidden
// so Cash never flashes before the area rule arrives; on network failure falls back to ALL_ON (the
// server still enforces the area rule on submit).
const ALL_ON = { cash: true, online: true, wallet: true, walletEnabled: true };
const LOADING = { cash: false, online: false, wallet: false, walletEnabled: false, loaded: false };

const locationParams = (loc) => {
  if (!loc || typeof loc !== 'object') return {};
  const params = {};
  for (const key of ['stateId', 'districtId', 'subDistrictId', 'city', 'district', 'districtName', 'subDistrictName', 'state', 'stateName']) {
    const val = loc[key];
    if (val !== undefined && val !== null && String(val).trim() !== '') {
      params[key] = String(val).trim();
    }
  }
  return params;
};

export function usePaymentMethods(type, location = null, { enabled = true } = {}) {
  const [state, setState] = useState(LOADING);
  const params = locationParams(location);
  const paramKey = JSON.stringify(params);

  useEffect(() => {
    if (!enabled) {
      setState(LOADING);
      return undefined;
    }
    let alive = true;
    setState(LOADING);
    api.get('/users/payment-methods', { params: JSON.parse(paramKey) })
      .then(res => {
        const t = res.data?.[type];
        // walletEnabled = the admin's wallet switch; wallet = may be offered for a new payment here (online allowed too)
        const walletEnabled = res.data?.walletEnabled !== false;
        if (alive && t) setState({ cash: t.cash !== false, online: t.online !== false, wallet: walletEnabled && t.online !== false, walletEnabled, loaded: true });
        else if (alive) setState({ ...ALL_ON, loaded: true });
      })
      .catch(() => { if (alive) setState({ ...ALL_ON, loaded: true }); });
    return () => { alive = false; };
  }, [type, paramKey, enabled]);

  return state;
}

export default usePaymentMethods;
