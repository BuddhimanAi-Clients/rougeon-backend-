import { CustomerProfileState } from '@prisma/client';
import { prisma } from '../../configs/database.config.js';
import { membershipYear } from '../../shared/calendar/calendar.service.js';
import { normalizeEmail, sameFirstName } from '../../shared/customers/customer.service.js';
import { mobileOrNull } from '../../shared/customers/order-customer.service.js';
import type { MembershipProgressBody } from './checkout.schemas.js';

/**
 * What a guest has bought this year and the tiers above it. A phone number is
 * no secret, so the amount is given only when the name or email on the profile
 * matches as well. Otherwise the answer is the same as for a new customer.
 */
export async function getMembershipProgress(input: MembershipProgressBody) {
  const normalizedPhone = mobileOrNull(input.phone);
  const profile = normalizedPhone ? await prisma.customerProfile.findUnique({
    where: { normalizedPhone },
    include: { membershipYears: { where: { year: membershipYear() }, include: { activeTierVersion: true } } },
  }) : null;
  const recognised = profile?.state === CustomerProfileState.active
    && ((input.email !== undefined && profile.normalizedEmail === normalizeEmail(input.email)) || sameFirstName(profile.fullName, input.name));
  const year = recognised ? profile.membershipYears[0] : undefined;
  const tier = year?.activeTierVersion;
  const tiers = await prisma.membershipTier.findMany({
    where: { isActive: true, threshold: { gt: year?.eligibleNetSpend ?? 0 }, ...(tier ? { rank: { gt: tier.rank } } : {}) },
    orderBy: { threshold: 'asc' },
    select: { name: true, threshold: true, discountPercent: true },
  });
  return {
    spentThisYear: (year?.eligibleNetSpend ?? 0).toFixed(2),
    tier: tier ? { name: tier.name, discountPercent: tier.discountPercent.toFixed(2) } : null,
    nextTiers: tiers.map((next) => ({ name: next.name, threshold: next.threshold.toFixed(2), discountPercent: next.discountPercent.toFixed(2) })),
  };
}
