const AFFILIATE_SHARE_BPS = 6000;
const BASIS_POINTS = 10000;

function toMinorUnits(value) {
  const amount = Number(value);
  if (!Number.isFinite(amount) || amount < 0) throw new TypeError('Financial amounts must be finite and non-negative');
  const minorUnits = Math.round((amount + Number.EPSILON) * 100);
  if (!Number.isSafeInteger(minorUnits)) throw new TypeError('Financial amount exceeds the safe accounting range');
  return BigInt(minorUnits);
}

function roundRatio(numerator, denominator) {
  return (numerator + denominator / 2n) / denominator;
}

function calculateMerchantCommission(lines, rate) {
  if (!Number.isFinite(rate) || rate < 0 || rate > 1) throw new TypeError('Commission rate must be between zero and one');
  const rateBps = BigInt(Math.round(rate * BASIS_POINTS));
  let cumulativeBasisMinor = 0n;
  let priorCommission = 0n;
  return lines.map((line) => {
    const unitPriceMinor = toMinorUnits(line.price);
    const basisMinor = unitPriceMinor * BigInt(line.quantity);
    cumulativeBasisMinor += basisMinor;
    const cumulativeCommission = roundRatio(cumulativeBasisMinor * rateBps, 100n * BigInt(BASIS_POINTS));
    const commissionKsh = cumulativeCommission - priorCommission;
    priorCommission = cumulativeCommission;
    const affiliateKsh = roundRatio(commissionKsh * BigInt(AFFILIATE_SHARE_BPS), BigInt(BASIS_POINTS));
    return {
      basisKsh: Number(basisMinor) / 100,
      commissionKsh: Number(commissionKsh),
      affiliateKsh: Number(affiliateKsh),
      dvepoKsh: Number(commissionKsh - affiliateKsh),
    };
  });
}

function calculateProportionalReversal(originalAmount, alreadyRefunded, refundAmount, originalQuantity = 0, alreadyRefundedQuantity = 0, refundQuantity = 0) {
  const original = BigInt(originalAmount);
  const refunded = BigInt(alreadyRefunded);
  const quantity = BigInt(originalQuantity);
  const refundedQty = BigInt(alreadyRefundedQuantity);
  const addQty = BigInt(refundQuantity);
  const newRefundedQty = refundedQty + addQty;
  const amount = quantity > 0n
    ? (newRefundedQty >= quantity ? original : roundRatio(original * newRefundedQty, quantity))
    : BigInt(refundAmount);
  return Number(amount - refunded);
}

module.exports = { AFFILIATE_SHARE_BPS, toMinorUnits, calculateMerchantCommission, calculateProportionalReversal };
