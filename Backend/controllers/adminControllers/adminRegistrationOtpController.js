const { sendCode, verifyCode } = require('../../services/adminRegistrationOtpService');

const reply = (res, result, okBody) => {
  if (!result.ok) {
    return res.status(result.status || 400).json({ success: false, message: result.message, ...(result.retryAfter ? { retryAfter: result.retryAfter } : {}) });
  }
  return res.json({ success: true, ...okBody(result) });
};

// POST /api/admin/registration-otp/send    body: { phone, role: 'USER' | 'WORKER' | 'VENDOR' }
const send = async (req, res) => {
  try {
    const result = await sendCode({ admin: req.user, phone: req.body.phone, role: req.body.role });
    return reply(res, result, (r) => ({ message: 'Code sent to the number', expiresInSeconds: r.expiresInSeconds, resendInSeconds: r.resendInSeconds }));
  } catch (error) {
    console.error('[registration-otp.send]', error);
    return res.status(500).json({ success: false, message: 'Failed to send the code' });
  }
};

// POST /api/admin/registration-otp/verify  body: { phone, role, otp }
const verify = async (req, res) => {
  try {
    const result = await verifyCode({ admin: req.user, phone: req.body.phone, role: req.body.role, otp: req.body.otp });
    return reply(res, result, (r) => ({ message: 'Phone number verified', verifyToken: r.token, validForSeconds: r.validForSeconds }));
  } catch (error) {
    console.error('[registration-otp.verify]', error);
    return res.status(500).json({ success: false, message: 'Failed to verify the code' });
  }
};

module.exports = { send, verify };
