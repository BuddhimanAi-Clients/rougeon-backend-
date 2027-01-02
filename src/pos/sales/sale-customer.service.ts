import { MembershipAccrualSource } from '@prisma/client';
import { prisma } from '../../configs/database.config.js';
import { logger } from '../../configs/logger.config.js';
import { walkInPhone } from '../../shared/customers/customer.service.js';
import { AppError } from '../../shared/errors/app-error.js';
import { accrueMembership } from '../../shared/membership/membership.service.js';
import { returnsNet } from '../../shared/orders/returns.js';
import { lockSale } from './sales.repository.js';
import type { SaleCustomerBody } from './sales.schemas.js';

/**
 * Adds the customer to a sale made without one, for someone who was in a hurry
 * and gives their details later. The amount paid never changes: they get no
 * discount afterwards, but the sale counts towards their membership spend in
 * the year it happened.
 */
export async function setSaleCustomer(saleId: string, actor: { id: string; name: string }, input: SaleCustomerBody) {
  return prisma.$transaction(async (transaction) => {
    // Two admins at once: the second waits here and then sees the first one's customer.
    await lockSale(transaction, saleId);
    const sale = await transaction.posSale.findUnique({ where: { id: saleId }, select: { id: true, customerProfileId: true, manualDiscountKind: true, total: true, createdAt: true } });
    if (!sale) throw new AppError(404, 'POS_SALE_NOT_FOUND', 'Sale not found');
    if (sale.manualDiscountKind === 'pr') throw new AppError(422, 'POS_SALE_IS_PR', 'A PR giveaway has a receiver, not a customer');
    if (sale.customerProfileId) throw new AppError(409, 'POS_SALE_HAS_CUSTOMER', 'This sale already has a customer');
    const by = { customerAddedAt: new Date(), customerAddedByName: actor.name };

    if (!('customerProfileId' in input)) {
      await transaction.posSale.update({ where: { id: saleId }, data: { walkInName: input.walkInName || null, walkInPhone: walkInPhone(input.walkInPhone), ...by } });
      return { id: saleId, customer: null, newTier: null };
    }

    const customer = await transaction.customerProfile.findFirst({ where: { id: input.customerProfileId, state: 'active' }, select: { id: true, fullName: true } });
    if (!customer) throw new AppError(422, 'POS_CUSTOMER_REQUIRED', 'That customer profile is not active. Select another customer.');
    await transaction.posSale.update({ where: { id: saleId }, data: { customerProfileId: customer.id, walkInName: null, walkInPhone: null, ...by } });
    await transaction.order.updateMany({ where: { customerProfileId: null, replacementFor: { is: { rootPosSaleId: saleId } } }, data: { customerProfileId: customer.id } });
    // What they kept: items given back since do not count.
    const netMerchandiseAmount = sale.total.plus(await returnsNet(transaction, { posSaleId: saleId }));
    const accrual = await accrueMembership({ transaction, customerProfileId: customer.id, source: MembershipAccrualSource.pos_sale, posSaleId: saleId, netMerchandiseAmount, now: sale.createdAt });
    logger.info('Customer added to a POS sale afterwards', { saleId, customerProfileId: customer.id, staffId: actor.id });
    return { id: saleId, customer, newTier: accrual.newlyUnlocked?.name ?? null };
  });
}
