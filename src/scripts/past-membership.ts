import { Prisma, type PrismaClient } from '@prisma/client';
import { localDayBounds, membershipYear } from '../shared/calendar/calendar.service.js';
import { returnsNet } from '../shared/orders/returns.js';
import { countOrderForMembership } from '../shared/customers/order-customer.service.js';

export type PastMembershipResult = { year: number; orders: number; counted: number; noMobileNumber: number; amount: string; newCustomers: number; customers: number; tiers: Record<string, number> };

class Undo extends Error {}

/**
 * Counts this year's paid guest and social orders from before every order
 * counted by itself. Leaves out cancelled orders, PR giveaways and whatever was
 * counted already, so running it again changes nothing. Sends no email.
 * Without `apply` the same work is done and undone, so its numbers are exact.
 */
export async function countPastOrders(prisma: PrismaClient, { apply }: { apply: boolean }): Promise<PastMembershipResult> {
  const year = membershipYear();
  const start = localDayBounds({ year, month: 1, day: 1 }).start;
  let result: PastMembershipResult | undefined;
  try {
    await prisma.$transaction(async (transaction) => {
      // Locked, so an order cannot be cancelled while it is being counted.
      const rows = await transaction.$queryRaw<Array<{ id: string }>>(Prisma.sql`
        SELECT o."id" FROM "orders" o
        WHERE o."paymentStatus" = 'paid' AND o."status" <> 'cancelled' AND o."userId" IS NULL AND o."posSaleId" IS NULL
          AND EXISTS (SELECT 1 FROM "payments" p WHERE p."orderId" = o."id" AND p."status" = 'success' AND p."paidAt" >= ${start})
          AND NOT EXISTS (SELECT 1 FROM "order_returns" r WHERE r."replacementOrderId" = o."id")
          AND NOT EXISTS (SELECT 1 FROM "membership_accruals" a WHERE a."orderId" = o."id")
        ORDER BY o."id" FOR UPDATE OF o`);
      const orders = await transaction.order.findMany({ where: { id: { in: rows.map((row) => row.id) } }, include: { payments: { where: { status: 'success', paidAt: { not: null } } } } });
      const paid = orders.map((order) => ({ order, paidAt: order.payments[0]!.paidAt! })).sort((a, b) => a.paidAt.getTime() - b.paidAt.getTime());
      const profilesBefore = await transaction.customerProfile.count();
      const customers = new Set<string>();
      let amount = new Prisma.Decimal(0);
      let counted = 0;
      for (const { order, paidAt } of paid) {
        // Returned items do not count.
        const kept = await returnsNet(transaction, { orderId: order.id });
        const done = await countOrderForMembership(transaction, order, paidAt);
        if (!done) continue;
        counted += 1;
        customers.add(done.profile.id);
        amount = amount.plus(order.subtotal).minus(order.merchandiseDiscount).minus(order.manualDiscountAmount).plus(kept);
      }
      const years = await transaction.customerMembershipYear.findMany({ where: { year, customerProfileId: { in: [...customers] } }, include: { activeTierVersion: true } });
      const tiers: Record<string, number> = {};
      for (const { activeTierVersion } of years) { const name = activeTierVersion?.name ?? 'No tier yet'; tiers[name] = (tiers[name] ?? 0) + 1; }
      result = { year, orders: orders.length, counted, noMobileNumber: orders.length - counted, amount: amount.toFixed(2), newCustomers: await transaction.customerProfile.count() - profilesBefore, customers: customers.size, tiers };
      if (!apply) throw new Undo();
    }, { timeout: 120_000, maxWait: 10_000 });
  } catch (error) {
    if (!(error instanceof Undo)) throw error;
  }
  return result!;
}
