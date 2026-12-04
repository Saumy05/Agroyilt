'use strict';

/** Normalize and validate an optional list of quick-tap review tags. */
const normalizeReviewTags = (rawTags) => {
  if (rawTags === undefined || rawTags === null) return { ok: true, tags: [] };
  if (!Array.isArray(rawTags)) return { ok: false, message: 'Tags must be an array.' };

  const seen = new Set();
  const tags = [];
  for (const item of rawTags) {
    if (typeof item !== 'string') return { ok: false, message: 'Each tag must be a string.' };
    const clean = item.trim();
    if (!clean) continue;
    if (clean.length > 60) return { ok: false, message: 'Each tag cannot exceed 60 characters.' };
    if (!seen.has(clean)) {
      seen.add(clean);
      tags.push(clean);
      if (tags.length > 10) return { ok: false, message: 'You can select up to 10 tags.' };
    }
  }
  return { ok: true, tags };
};

module.exports = { normalizeReviewTags };
