/**
 * Complete MPIN setup or reset and immediately sign in with the newly saved MPIN.
 * Separates resetMpin error handling from executeMpinLogin so a post-save login
 * gate (such as pending approval or network failure) never tells the user that
 * saving the MPIN failed or leaves the wizard stuck on the setup stage.
 */
export const submitMpinResetAndLogin = async ({
  phone,
  detectedRole,
  newMpin,
  confirmMpin,
  verificationToken,
  resetMpinByRole,
  executeMpinLogin,
  onFormError,
  onInvalidContext,
  onLoadingChange,
  onResetSuccess,
}) => {
  onFormError('');

  const cleanPhone = String(phone || '').replace(/\D/g, '');
  if (cleanPhone.length !== 10 || !detectedRole) {
    onInvalidContext();
    return false;
  }

  if (!/^\d{4}$/.test(newMpin)) {
    onFormError('MPIN must be exactly 4 digits');
    return false;
  }
  if (newMpin !== confirmMpin) {
    onFormError('MPINs do not match. Please re-enter.');
    return false;
  }

  const resetFn = resetMpinByRole?.[detectedRole];
  if (!resetFn) {
    onInvalidContext();
    return false;
  }

  onLoadingChange(true);
  let response;
  try {
    response = await resetFn({ verificationToken, mpin: newMpin, confirmMpin });
  } catch (err) {
    onFormError(err?.response?.data?.message || 'Failed to update MPIN. Please try again.');
    onLoadingChange(false);
    return false;
  }

  if (!response?.success) {
    onFormError(response?.message || 'Failed to update MPIN. Please try again.');
    onLoadingChange(false);
    return false;
  }

  const mpinToLogin = newMpin;
  onResetSuccess(detectedRole);
  await executeMpinLogin(cleanPhone, mpinToLogin, detectedRole);
  return true;
};
