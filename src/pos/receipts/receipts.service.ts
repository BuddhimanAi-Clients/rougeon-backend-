import { envVariables } from '../../configs/env.config.js';
import { AppError } from '../../shared/errors/app-error.js';
import { serializePrDelivery } from '../../shared/shipping/pr-delivery.js';
import { getReceiptBySaleIdAndStaffId } from './receipts.repository.js';

export async function getReceiptForStaff(
  saleId: string,
  /** Undefined for an admin, who may open any sale. */
  staffId: string | undefined,
) {
  const receipt = await getReceiptBySaleIdAndStaffId(saleId, staffId);

  if (!receipt) {
    throw new AppError(
      404,
      'POS_RECEIPT_NOT_FOUND',
      'Receipt not found',
    );
  }

  const snapshot = receipt.membershipTierSnapshot;
  const tierName = snapshot && typeof snapshot === 'object' && !Array.isArray(snapshot) && typeof snapshot.name === 'string' ? snapshot.name : null;

  return {
    saleNumber: receipt.saleNumber,
    cashierName: receipt.cashierName,
    createdAt: receipt.createdAt,
    items: receipt.items.map((item) => ({
      name: `${item.productName}, Size ${item.variantSize}, ${item.variantColor}`,
      productName: item.productName,
      size: item.variantSize,
      color: item.variantColor,
      sku: item.variantSku,
      qty: item.qty,
      price: item.price.toFixed(2),
      originalPrice: item.originalPrice?.toFixed(2) ?? null,
      saleName: item.saleName,
      lineTotal: item.price.mul(item.qty).toFixed(2),
      membershipDiscountEligible: item.membershipDiscountEligible,
      discountAmount: item.discountAmount.toFixed(2),
    })),
    itemCount: receipt.items.reduce((count, item) => count + item.qty, 0),
    subtotal: receipt.subtotal.toFixed(2),
    discount: {
      amount: receipt.merchandiseDiscount.toFixed(2),
      percent: receipt.membershipDiscountPercent.toFixed(2),
      tierName,
      waived: receipt.membershipDiscountWaived,
    },
    manualDiscount: receipt.manualDiscountKind
      ? { kind: receipt.manualDiscountKind, percent: receipt.manualDiscountPercent.toFixed(2), amount: receipt.manualDiscountAmount.toFixed(2), recipient: receipt.prRecipient }
      : null,
    total: receipt.total.toFixed(2),
    paymentMethod: receipt.paymentMethod,
    cashAmount: receipt.cashAmount.toFixed(2),
    qrAmount: receipt.qrAmount.toFixed(2),
    customer: receipt.customerProfile
      ? { name: receipt.customerProfile.fullName, phone: receipt.customerProfile.normalizedPhone }
      : receipt.walkInName
        ? { name: receipt.walkInName, phone: receipt.walkInPhone }
        : null,
    // A PR giveaway sent by courier: printed as the slip to pack by.
    delivery: serializePrDelivery(receipt.delivery),
    storeInfo: {
      name: envVariables.STORE_NAME,
      address: envVariables.STORE_ADDRESS,
      ...(envVariables.STORE_PHONE ? { phone: envVariables.STORE_PHONE } : {}),
      ...(envVariables.STORE_PAN ? { pan: envVariables.STORE_PAN } : {}),
    },
    footerNote: envVariables.RECEIPT_FOOTER_NOTE ?? null,
  };
}
