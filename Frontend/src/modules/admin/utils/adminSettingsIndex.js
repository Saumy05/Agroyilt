// Individual settings that the admin search can jump to.
// `view` is the Settings page view, `field` is the input's `name` attribute.
export const ADMIN_SETTINGS_INDEX = [
  { label: 'Vendor Commission', view: 'financial', field: 'bookingCommissionPercentage', keywords: 'platform cut fee percentage vendor booking' },
  { label: 'Worker Commission', view: 'financial', field: 'workerCommissionPercentage', keywords: 'platform cut fee percentage worker earnings' },
  { label: 'Land Lease Commission', view: 'financial', field: 'landLeaseCommissionPercentage', keywords: 'landowner rent crop share percentage' },
  { label: 'Vendor Booking Platform Fee', view: 'financial', field: 'machineryPlatformFeePercentage', keywords: 'charge percentage machinery vendor rental tractor farmer fee platform' },
  { label: 'Maximum Vendor Offer', view: 'financial', field: 'maxVendorOfferPercentage', keywords: 'vendor offer discount maximum cap percentage promotion' },
  { label: 'Worker Booking Platform Fee', view: 'financial', field: 'workerPlatformChargePercentage', keywords: 'charge percentage worker booking' },
  { label: 'Machinery Booking GST', view: 'financial', field: 'rentalGstPercentage', keywords: 'tax gst rental tractor harvester' },
  { label: 'Cancellation Penalty', view: 'financial', field: 'cancellationPenalty', keywords: 'cancel fine charge' },
  { label: 'Daily Pay By Time Worked', view: 'financial', field: 'workerDailyPayByTime', keywords: 'worker daily fixed rate hours' },
  { label: 'Farmer Pay Full Time', view: 'financial', field: 'workerPayFullEnabled', keywords: 'full payment button hourly daily' },
  { label: 'Full Day Working Hours', view: 'financial', field: 'workerDailyFullDayHours', keywords: 'daily hours worker' },
  { label: 'Worker Late-Arrival Penalty', view: 'financial', field: 'workerPenaltyEnabled', keywords: 'late fine grace period per minute cap hourly' },
  { label: 'Vendor Cash Limit', view: 'financial', field: 'vendorCashLimit', keywords: 'cash wallet limit vendor' },
  { label: 'Worker Dues Limit', view: 'financial', field: 'maxWorkerDues', keywords: 'owes blocked unblocked platform fees' },
  { label: 'Minimum Withdrawal Amount', view: 'financial', field: 'minWithdrawalAmount', keywords: 'withdraw payout minimum paise' },
  { label: 'Worker Routing Mode', view: 'system', field: 'workerRoutingMode', keywords: 'dynamic team leader dispatch routing' },
  { label: 'Team Leader Priority Window (mins)', view: 'system', field: 'teamLeaderPriorityMinutes', keywords: 'fallback timer team leader wait' },
  { label: 'Team Leader Wave 1 Radius (km)', view: 'system', field: 'teamLeaderWave1RadiusKm', keywords: 'distance wave closest team leader radius' },
  { label: 'Team Leader Wave 2 Delay (secs)', view: 'system', field: 'teamLeaderWaveDelaySeconds', keywords: 'distance wave delay expand team leader' },
  { label: 'Max Independent Workers per Request', view: 'system', field: 'maxIndependentWorkerRequest', keywords: 'team leader dispatch routing threshold' },
  { label: 'Worker Search Radius (km)', view: 'system', field: 'workerSearchRadiusKm', keywords: 'dispatch nearby matching distance' },
  { label: 'Extension Expiry (mins)', view: 'system', field: 'extensionExpiryMinutes', keywords: 'extension request accept time' },
  { label: 'Start Journey Opens (minutes before start)', view: 'system', field: 'workerJourneyWindowMinutes', keywords: 'on the way job start timing' },
  { label: 'Start OTP Opens (minutes before start)', view: 'system', field: 'workerEarlyStartMinutes', keywords: 'early start job start timing' },
  { label: 'Open Tickets per Support Agent', view: 'system', field: 'supportMaxOpenClaims', keywords: 'support desk claim limit' },
  { label: 'Payment Methods by Area (cash / online)', view: 'paymentMethods', field: 'paymentMethods', keywords: 'cash online payment state district sub district enable disable region toggle' },
  { label: 'Travel Charge (per km)', view: 'travel', field: 'travelCharge', keywords: 'travel fare distance km return trip worker vendor machinery free distance' },
  { label: 'Terms & Conditions / Privacy Policy', view: 'policies', field: 'policyContent', keywords: 'terms privacy policy legal agree consent farmer vendor worker' },
];

export const settingRoute = (s) => `/admin/settings?view=${s.view}&field=${s.field}`;
