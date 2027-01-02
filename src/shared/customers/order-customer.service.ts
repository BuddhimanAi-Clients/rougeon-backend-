import { CustomerProfileState, MembershipAccrualSource, Prisma } from '@prisma/client';
import { AppError } from '../errors/app-error.js';
import { returnsNet } from '../orders/returns.js';
import { accrueMembership } from '../membership/membership.service.js';
import type { CustomerBirthday } from './customer.schemas.js';
import { normalizeEmail, normalizeNepalPhone, resolvedDob } from './customer.service.js';

export type OrderCustomer = { name: string; phone: string; email?: string | null | undefined; birthday?: CustomerBirthday | undefined };

/** A website guest may have typed a number that is no Nepali mobile number. Their order still goes on. */
export function mobileOrNull(phone: string) {
  try { return normalizeNepalPhone(phone); } catch (error) { if (error instanceof AppError) return null; throw error; }
}

/**
 * The customer an order belongs to, found by phone number and otherwise by
 * email. Someone new gets a profile from the order's own details. An existing
 * profile only gains what it did not have; nothing on it is replaced.
 */
export async function findOrCreateOrderCustomer(transaction: Prisma.TransactionClient, input: OrderCustomer) {
  const normalizedPhone = mobileOrNull(input.phone);
  if (!normalizedPhone) return null;
  const normalizedEmail = input.email ? normalizeEmail(input.email) : null;
  const birthday = input.birthday ? resolvedDob(input.birthday) : null;
  const byPhone = () => transaction.customerProfile.findUnique({ where: { normalizedPhone } });
  const byEmail = normalizedEmail ? await transaction.customerProfile.findUnique({ where: { normalizedEmail } }) : null;

  let profile = await byPhone() ?? byEmail;
  if (!profile) {
    // Two orders of one new customer at once: the second insert does nothing and finds the first.
    await transaction.customerProfile.createMany({ data: [{ fullName: input.name, normalizedPhone, normalizedEmail, ...birthday }], skipDuplicates: true });
    profile = await byPhone();
  }
  if (!profile || profile.state !== CustomerProfileState.active) return null;
  const missing = {
    ...(!profile.normalizedEmail && normalizedEmail && !byEmail ? { normalizedEmail } : {}),
    ...(!profile.birthDate && birthday ? birthday : {}),
  };
  return Object.keys(missing).length ? transaction.customerProfile.update({ where: { id: profile.id }, data: missing }) : profile;
}

type PaidOrder = { id: string; userId: string | null; customerProfileId: string | null; guestName: string | null; guestPhone: string | null; guestEmail: string | null; subtotal: Prisma.Decimal; merchandiseDiscount: Prisma.Decimal; manualDiscountAmount: Prisma.Decimal };

/** Counts a paid order towards its customer's membership, whoever placed it and however. */
export async function countOrderForMembership(transaction: Prisma.TransactionClient, order: PaidOrder, now: Date) {
  let profile = order.customerProfileId ? await transaction.customerProfile.findUnique({ where: { id: order.customerProfileId } }) : null;
  if (!profile) {
    const user = order.userId ? await transaction.user.findUnique({ where: { id: order.userId }, include: { customerProfile: true } }) : null;
    const phone = user?.phone ?? order.guestPhone;
    profile = user?.customerProfile
      ?? (phone ? await findOrCreateOrderCustomer(transaction, { name: order.guestName ?? 'Customer', phone, email: user?.email ?? order.guestEmail }) : null);
    if (!profile) return null;
    await transaction.order.update({ where: { id: order.id }, data: { customerProfileId: profile.id } });
  }
  const { membership } = await accrueMembership({
    transaction, customerProfileId: profile.id, source: MembershipAccrualSource.web_order, orderId: order.id,
    netMerchandiseAmount: order.subtotal.minus(order.merchandiseDiscount).minus(order.manualDiscountAmount).plus(await returnsNet(transaction, { orderId: order.id })), now,
  });
  return { profile, eligibleNetSpend: membership.eligibleNetSpend };
}
