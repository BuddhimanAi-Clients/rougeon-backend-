import { prisma } from '../../configs/database.config.js';
import { prDeliverySelect } from '../../shared/shipping/pr-delivery.js';

export function getReceiptBySaleIdAndStaffId(
  saleId: string,
  staffId: string | undefined,
) {
  return prisma.posSale.findFirst({
    where: {
      id: saleId,
      ...(staffId ? { staffId } : {}),
    },
    select: {
      saleNumber: true,
      cashierName: true,
      createdAt: true,
      paymentMethod: true,
      cashAmount: true,
      qrAmount: true,
      subtotal: true,
      merchandiseDiscount: true,
      membershipDiscountPercent: true,
      membershipTierSnapshot: true,
      membershipDiscountWaived: true,
      manualDiscountKind: true,
      manualDiscountPercent: true,
      manualDiscountAmount: true,
      prRecipient: true,
      total: true,
      walkInName: true,
      walkInPhone: true,
      delivery: { select: prDeliverySelect },
      customerProfile: { select: { fullName: true, normalizedPhone: true } },
      items: {
        orderBy: { id: 'asc' },
        select: {
          productName: true,
          variantSku: true,
          variantSize: true,
          variantColor: true,
          qty: true,
          price: true,
          originalPrice: true,
          saleName: true,
          membershipDiscountEligible: true,
          discountAmount: true,
        },
      },
    },
  });
}
