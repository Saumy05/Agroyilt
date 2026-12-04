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

export const RATING_SENTIMENTS = {
  1: { label: 'Terrible', isPositive: false },
  2: { label: 'Poor', isPositive: false },
  3: { label: 'Okay', isPositive: false },
  4: { label: 'Good', isPositive: true },
  5: { label: 'Excellent', isPositive: true }
};

export const REVIEW_TAGS = {
  vendor: {
    positive: [
      ['on_time', 'On-time arrival'],
      ['good_machine', 'Machine worked well'],
      ['skilled_operator', 'Skilled operator'],
      ['fair_billing', 'Fair billing'],
      ['polite_behaviour', 'Vendor was nice']
    ],
    concerns: [
      ['late_arrival', 'Long wait time'],
      ['machine_issue', 'Machine issue'],
      ['asked_extra_cash', 'Asked for extra cash'],
      ['poor_work', 'Poor work quality'],
      ['rude_behaviour', 'Vendor was rude']
    ]
  },
  worker: {
    positive: [
      ['on_time', 'On-time arrival'],
      ['good_work', 'Great work quality'],
      ['hardworking', 'Hardworking & fast'],
      ['polite_behaviour', 'Worker was nice'],
      ['fair_billing', 'Fair & transparent']
    ],
    concerns: [
      ['late_arrival', 'Long wait time'],
      ['poor_work', 'Poor work quality'],
      ['incomplete_work', 'Work left incomplete'],
      ['asked_extra_cash', 'Asked for extra cash'],
      ['rude_behaviour', 'Worker was rude']
    ]
  },
  farmer: {
    positive: [
      ['paid_on_time', 'Paid on time'],
      ['polite_behaviour', 'Farmer was nice'],
      ['work_as_described', 'Work as described'],
      ['good_support', 'Helpful at site']
    ],
    concerns: [
      ['payment_delay', 'Payment delayed'],
      ['rude_behaviour', 'Farmer was rude'],
      ['work_mismatch', 'Work mismatch'],
      ['long_wait', 'Long wait time'],
      ['difficult_site', 'Difficult site conditions']
    ]
  },
  vendorFarmer: {
    positive: [
      ['paid_on_time', 'Paid on time'],
      ['polite_behaviour', 'Farmer was nice'],
      ['work_as_described', 'Site / work as described'],
      ['good_support', 'Helpful at site']
    ],
    concerns: [
      ['payment_delay', 'Payment delayed'],
      ['rude_behaviour', 'Farmer was rude'],
      ['work_mismatch', 'Site / work mismatch'],
      ['long_wait', 'Long wait time'],
      ['difficult_site', 'Difficult site conditions']
    ]
  }
};

export const TAG_LABELS = Object.values(REVIEW_TAGS).reduce((acc, group) => {
  [...group.positive, ...group.concerns].forEach(([key, label]) => {
    if (!acc[key]) acc[key] = label;
  });
  return acc;
}, {});

export const getSentimentMeta = (rating) => RATING_SENTIMENTS[Number(rating)] || null;

export const getReviewTagBucket = (tagGroups, rating) => {
  const num = Number(rating);
  if (!tagGroups || !Number.isInteger(num) || num < 1 || num > 5) return null;
  const isPositive = num >= 4;
  return {
    isPositive,
    heading: isPositive ? 'What did you like?' : 'Select your concerns',
    tags: isPositive ? (tagGroups.positive || []) : (tagGroups.concerns || [])
  };
};

export const averageCriteriaRating = (questions, values) => {
  const nums = questions.map(([k]) => Number(values?.[k] || 0));
  if (!nums.every((n) => n >= 1 && n <= 5)) return 0;
  return Math.round((nums.reduce((s, n) => s + n, 0) / nums.length) * 10) / 10;
};
