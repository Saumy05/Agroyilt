export const REVIEW_CRITERIA = {
  farmer: [
    ['payment', 'Paid on time'],
    ['behaviour', 'Behaviour'],
    ['workAsDescribed', 'Work was as described']
  ],
  vendorFarmer: [
    ['payment', 'Paid on time'],
    ['behaviour', 'Behaviour'],
    ['workAsDescribed', 'Site / work as described']
  ],
  worker: [
    ['punctuality', 'On-time arrival'],
    ['workQuality', 'Work quality'],
    ['behaviour', 'Behaviour']
  ],
  vendor: [
    ['punctuality', 'On-time arrival'],
    ['equipmentQuality', 'Machine & operator quality'],
    ['behaviour', 'Behaviour & billing']
  ]
};

export const SCORE_LABELS = {
  payment: 'Paid on time',
  behaviour: 'Behaviour',
  workAsDescribed: 'Work as described',
  punctuality: 'On-time arrival',
  workQuality: 'Work quality',
  equipmentQuality: 'Machine & operator'
};

export const averageCriteriaRating = (questions, values) => {
  const nums = questions.map(([k]) => Number(values?.[k] || 0));
  if (!nums.every((n) => n >= 1 && n <= 5)) return 0;
  return Math.round((nums.reduce((s, n) => s + n, 0) / nums.length) * 10) / 10;
};
