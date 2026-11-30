/**
 * What a farmer sees for a booking's discount — always the source, never the money behind it:
 *   vendor's own offer  → "Offer by Ram Tractors: 10% off ploughing"
 *   platform coupon     → "AgroYilt coupon (DIWALI)"
 *   plan benefit        → "AgroYilt plan discount"
 * Only one discount ever applies to a booking (offers and coupons are never combined).
 */
export const discountLabel = ({ discountFundedBy, vendorOffer, couponCode, vendorName } = {}, appName = 'AgroYilt') => {
  if (discountFundedBy === 'vendor') {
    const who = vendorOffer?.vendorName || vendorName || 'the vendor';
    return `Offer by ${who}${vendorOffer?.title ? `: ${vendorOffer.title}` : ''}`;
  }
  if (couponCode) return `${appName} coupon (${couponCode})`;
  if (discountFundedBy === 'platform') return `${appName} plan discount`;
  return 'Discount';
};

export default discountLabel;
