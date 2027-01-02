import { Prisma, type MembershipAccrualSource } from '@prisma/client';
import { membershipYear } from '../calendar/calendar.service.js';
import { AppError } from '../errors/app-error.js';

type Transaction = Prisma.TransactionClient;
type TierVersion = { id: string; tierId: string; version: number; name: string; threshold: Prisma.Decimal; discountPercent: Prisma.Decimal; benefits: string; birthdayGiftDescription: string; rank: number; isActive: boolean };

export type MembershipQuote = { year: number; membershipYearId: string; tier: TierVersion | null; discountPercent: Prisma.Decimal; eligibleNetSpend: Prisma.Decimal };

function snapshot(tier: TierVersion | null): Prisma.JsonObject | null {
  return tier ? { tierId: tier.tierId, versionId: tier.id, version: tier.version, name: tier.name, threshold: tier.threshold.toFixed(2), discountPercent: tier.discountPercent.toFixed(2), benefits: tier.benefits, birthdayGiftDescription: tier.birthdayGiftDescription, rank: tier.rank } : null;
}

async function lockCustomerYear(transaction: Transaction, customerProfileId: string, year: number) {
  // pg_advisory_xact_lock returns PostgreSQL's void type. $queryRaw attempts to
  // deserialize that return value, while $executeRaw correctly ignores it.
  await transaction.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtextextended(${`membership:${customerProfileId}:${year}`}, 0))`);
}

async function currentYear(transaction: Transaction, customerProfileId: string, year: number) {
  await lockCustomerYear(transaction, customerProfileId, year);
  await transaction.customerMembershipYear.upsert({ where: { customerProfileId_year: { customerProfileId, year } }, create: { customerProfileId, year }, update: {} });
  await transaction.$executeRaw(Prisma.sql`SELECT "id" FROM "customer_membership_years" WHERE "customerProfileId" = ${customerProfileId} AND "year" = ${year} FOR UPDATE`);
  return transaction.customerMembershipYear.findUniqueOrThrow({ where: { customerProfileId_year: { customerProfileId, year } }, include: { activeTierVersion: true } });
}

export async function quoteMembership(transaction: Transaction, customerProfileId: string, now = new Date()): Promise<MembershipQuote> {
  const year = membershipYear(now);
  const record = await currentYear(transaction, customerProfileId, year);
  return { year, membershipYearId: record.id, tier: record.activeTierVersion as TierVersion | null, discountPercent: record.activeTierVersion?.discountPercent ?? new Prisma.Decimal(0), eligibleNetSpend: record.eligibleNetSpend };
}

/** The better tier this yearly spend reaches, or null when it stays as it is. */
async function reachedTier(transaction: Transaction, spend: Prisma.Decimal, before: TierVersion | null) {
  const candidate = await transaction.membershipTier.findFirst({
    where: { isActive: true, threshold: { lte: spend } },
    orderBy: [{ rank: 'desc' }],
    include: { versions: { orderBy: { version: 'desc' }, take: 1 } },
  });
  const version = candidate?.versions[0] as TierVersion | undefined;
  return version && (!before || version.rank > before.rank) ? version : null;
}

export async function accrueMembership(input: { transaction: Transaction; customerProfileId: string; source: MembershipAccrualSource; posSaleId?: string; orderId?: string; netMerchandiseAmount: Prisma.Decimal; now?: Date }) {
  const { transaction, customerProfileId, source, posSaleId, orderId, netMerchandiseAmount } = input;
  if (netMerchandiseAmount.isNegative()) throw new AppError(422, 'INVALID_MEMBERSHIP_AMOUNT', 'Membership amount cannot be negative');
  const year = membershipYear(input.now);
  const existing = posSaleId ? await transaction.membershipAccrual.findUnique({ where: { posSaleId } }) : orderId ? await transaction.membershipAccrual.findUnique({ where: { orderId } }) : null;
  if (existing) return { replayed: true, newlyUnlocked: null as TierVersion | null, membership: await quoteMembership(transaction, customerProfileId, input.now) };
  const record = await currentYear(transaction, customerProfileId, year);
  const before = record.activeTierVersion as TierVersion | null;
  const newSpend = record.eligibleNetSpend.plus(netMerchandiseAmount);
  const upgraded = await reachedTier(transaction, newSpend, before);
  const updated = await transaction.customerMembershipYear.update({
    where: { id: record.id },
    data: { eligibleNetSpend: newSpend, ...(upgraded ? { activeTierId: upgraded.tierId, activeTierVersionId: upgraded.id, activatedAt: input.now ?? new Date() } : {}) },
    include: { activeTierVersion: true },
  });
  await transaction.membershipAccrual.create({ data: { customerProfileId, membershipYearId: record.id, source, ...(posSaleId ? { posSaleId } : {}), ...(orderId ? { orderId } : {}), netMerchandiseAmount, tierBeforeSnapshot: snapshot(before) ?? Prisma.JsonNull, tierAfterSnapshot: snapshot(updated.activeTierVersion as TierVersion | null) ?? Prisma.JsonNull } });
  return { replayed: false, newlyUnlocked: upgraded, membership: { year, membershipYearId: updated.id, tier: updated.activeTierVersion as TierVersion | null, discountPercent: updated.activeTierVersion?.discountPercent ?? new Prisma.Decimal(0), eligibleNetSpend: updated.eligibleNetSpend } satisfies MembershipQuote };
}

/**
 * Takes a cancelled or returned order back out of the year it counted in. A
 * tier that is no longer reached is lost. Does nothing the second time.
 */
export async function reverseOrderMembership(transaction: Transaction, orderId: string) {
  const accrual = await transaction.membershipAccrual.findUnique({ where: { orderId }, include: { membershipYear: true } });
  if (!accrual) return;
  const record = await currentYear(transaction, accrual.customerProfileId, accrual.membershipYear.year);
  // Someone else took it back while this waited for the lock.
  if ((await transaction.membershipAccrual.deleteMany({ where: { id: accrual.id } })).count === 0) return;
  await lowerSpend(transaction, record, record.eligibleNetSpend.minus(accrual.netMerchandiseAmount));
}

/** Writes a smaller yearly spend. A tier it no longer reaches is lost. */
async function lowerSpend(transaction: Transaction, record: Awaited<ReturnType<typeof currentYear>>, spend: Prisma.Decimal) {
  const tier = record.activeTierVersion;
  if (!tier || tier.threshold.lte(spend)) {
    await transaction.customerMembershipYear.update({ where: { id: record.id }, data: { eligibleNetSpend: spend } });
    return;
  }
  const lower = await transaction.membershipTier.findFirst({
    where: { isActive: true, threshold: { lte: spend }, rank: { lt: tier.rank } },
    orderBy: { rank: 'desc' },
    include: { versions: { orderBy: { version: 'desc' }, take: 1 } },
  });
  await transaction.customerMembershipYear.update({
    where: { id: record.id },
    data: { eligibleNetSpend: spend, activeTierId: lower?.id ?? null, activeTierVersionId: lower?.versions[0]?.id ?? null, ...(lower ? {} : { activatedAt: null }) },
  });
}

/**
 * A paid order or counter sale is now worth another amount. Corrects the year it
 * counted in, and the tier with it. Does nothing when it never counted.
 */
export async function changeOrderMembership(transaction: Transaction, sale: { orderId: string } | { posSaleId: string }, netMerchandiseAmount: Prisma.Decimal) {
  const accrual = await transaction.membershipAccrual.findUnique({ where: sale, include: { membershipYear: true } });
  if (!accrual || accrual.netMerchandiseAmount.equals(netMerchandiseAmount)) return;
  const record = await currentYear(transaction, accrual.customerProfileId, accrual.membershipYear.year);
  const spend = record.eligibleNetSpend.minus(accrual.netMerchandiseAmount).plus(netMerchandiseAmount);
  await transaction.membershipAccrual.update({ where: { id: accrual.id }, data: { netMerchandiseAmount } });
  if (spend.lt(record.eligibleNetSpend)) return lowerSpend(transaction, record, spend);
  const upgraded = await reachedTier(transaction, spend, record.activeTierVersion as TierVersion | null);
  await transaction.customerMembershipYear.update({ where: { id: record.id }, data: { eligibleNetSpend: spend, ...(upgraded ? { activeTierId: upgraded.tierId, activeTierVersionId: upgraded.id, activatedAt: new Date() } : {}) } });
}

export function membershipSnapshot(tier: TierVersion | null) { return snapshot(tier); }
