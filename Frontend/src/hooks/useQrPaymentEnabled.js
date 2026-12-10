import { useEffect, useState } from 'react';
import { configService } from '../services/configService';

// The admin's switch for collecting a booking payment by UPI QR. null while loading; on a failed read it counts as on
// (the server still refuses to make a QR when it is off).
export default function useQrPaymentEnabled() {
  const [enabled, setEnabled] = useState(null);
  useEffect(() => {
    let alive = true;
    configService.getSettings()
      .then(res => { if (alive) setEnabled(res?.settings?.bookingQrPaymentEnabled !== false); })
      .catch(() => { if (alive) setEnabled(true); });
    return () => { alive = false; };
  }, []);
  return enabled;
}
