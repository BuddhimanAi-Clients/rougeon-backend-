import { Prisma, type PrismaClient } from '@prisma/client';

/**
 * Launch reset: clears everything created while testing and keeps the catalogue.
 *
 * Kept: categories, products, variants, product and category photos, website photos,
 * text and theme, the payment QR, membership tiers, and staff (admin and cashier) logins.
 * Products all become drafts (archived ones stay archived) and every variant's stock
 * becomes 0 without writing a log entry, so the stock log starts with the first real restock.
 *
 * With `catalog`, the catalogue goes too (categories, products, variants and their photos),
 * for a completely fresh start where the shop re-enters every product.
 */

/** Emptied completely. Listed children before parents; TRUNCATE without CASCADE fails if a kept table points at one. */
export const WIPED_TABLES = [
  'membership_accruals', 'customer_membership_years', 'membership_signup_claims',
  'admin_notification_reads', 'admin_notifications',
  'site_visit_events', 'site_visits',
  'discount_changes', 'order_return_items', 'order_returns',
  'shipment_events', 'shipments', 'payments', 'order_items', 'orders',
  'pos_sale_items', 'pos_sales',
  'cart_items', 'carts', 'wishlist_items', 'addresses', 'customer_profiles',
  'inventory_logs', 'product_imports',
  'supplier_payments', 'supplier_return_items', 'supplier_returns', 'goods_receipt_items', 'goods_receipts', 'purchase_order_items', 'purchase_orders', 'suppliers',
  '_CategoryToSaleCampaign', '_ProductToSaleCampaign', 'sale_campaign_variant_percents', 'sale_campaign_percents', 'sale_campaigns',
  'email_outbox', 'verifications',
] as const;

/** Also emptied by a catalogue reset. Everything that points at these is in WIPED_TABLES. */
export const CATALOG_TABLES = ['product_images', 'product_variants', 'products', 'categories'] as const;

export type ResetPlan = {
  database: string;
  tables: Record<string, number>;
  customers: number;
  /** Customers that something kept still points at; the reset would fail, so it stops first. */
  blockedCustomers: Array<{ email: string; reason: string }>;
  staff: Array<{ email: string; role: string }>;
  products: { active: number; draft: number; archived: number };
  variantsWithStock: number;
  unitsInStock: number;
  /** Courier bookings that are live at Nepal Can Move. Wiping our copy does not cancel them. */
  courierBookings: Array<{ orderNumber: string; carrierOrderId: string | null; carrierStatus: string | null }>;
  paymentProofKeys: string[];
  catalog: { categories: number; products: number; variants: number; photos: number };
  /** Product and category photos in R2, removed after a catalogue reset commits. */
  catalogPhotoKeys: string[];
};

type Db = PrismaClient | Prisma.TransactionClient;

export async function planReset(db: Db): Promise<ResetPlan> {
  const [current] = await db.$queryRaw<Array<{ database: string }>>`SELECT current_database() AS "database"`;
  const database = current!.database;
  const tables: Record<string, number> = {};
  for (const table of WIPED_TABLES) {
    const [row] = await db.$queryRaw<Array<{ count: number }>>(Prisma.sql`SELECT COUNT(*)::int AS "count" FROM ${Prisma.raw(`"${table}"`)}`);
    tables[table] = row?.count ?? 0;
  }
  const [customers, staff, statuses, stock, bookings, proofs, uploaders, actors, categories, variants, photos, categoryPhotos] = await Promise.all([
    db.user.count({ where: { role: 'customer' } }),
    db.user.findMany({ where: { role: { not: 'customer' } }, select: { email: true, role: true }, orderBy: { email: 'asc' } }),
    db.product.groupBy({ by: ['status'], _count: true }),
    db.productVariant.aggregate({ where: { stockQty: { not: 0 } }, _count: true, _sum: { stockQty: true } }),
    db.shipment.findMany({ where: { bookingStatus: 'booked' }, select: { carrierOrderId: true, carrierStatus: true, order: { select: { orderNumber: true } } } }),
    db.payment.findMany({ where: { screenshotObjectKey: { not: null } }, select: { screenshotObjectKey: true } }),
    db.paymentQrConfiguration.findMany({ where: { uploadedBy: { role: 'customer' } }, select: { uploadedBy: { select: { email: true } } } }),
    db.paymentQrConfigurationEvent.findMany({ where: { actor: { role: 'customer' } }, select: { actor: { select: { email: true } } } }),
    db.category.count(),
    db.productVariant.count(),
    db.productImage.findMany({ select: { objectKey: true } }),
    db.category.findMany({ where: { imageObjectKey: { not: null } }, select: { imageObjectKey: true } }),
  ]);
  const count = (status: string) => statuses.find((row) => row.status === status)?._count ?? 0;
  return {
    database,
    tables,
    customers,
    blockedCustomers: [
      ...uploaders.map((row) => ({ email: row.uploadedBy.email, reason: 'uploaded a payment QR' })),
      ...actors.map((row) => ({ email: row.actor.email, reason: 'changed a payment QR' })),
    ],
    staff,
    products: { active: count('active'), draft: count('draft'), archived: count('archived') },
    variantsWithStock: stock._count,
    unitsInStock: stock._sum.stockQty ?? 0,
    courierBookings: bookings.map((row) => ({ orderNumber: row.order.orderNumber, carrierOrderId: row.carrierOrderId, carrierStatus: row.carrierStatus })),
    paymentProofKeys: proofs.map((row) => row.screenshotObjectKey!),
    catalog: { categories, products: statuses.reduce((sum, row) => sum + row._count, 0), variants, photos: photos.length },
    catalogPhotoKeys: [
      ...photos.flatMap((row) => (row.objectKey ? [row.objectKey] : [])),
      ...categoryPhotos.map((row) => row.imageObjectKey!),
    ],
  };
}

export class ResetRefused extends Error {}

export type ResetOptions = {
  /** The database name, typed by the person running it, so the wrong database is never wiped. */
  confirmDatabase: string;
  /** Live courier bookings must be cancelled with Nepal Can Move first. */
  courierBookingsCancelled?: boolean;
  /** Also delete every category, product, variant and product photo. */
  catalog?: boolean;
};

/** Runs the whole reset in one transaction: it all happens, or nothing does. */
export async function applyReset(prisma: PrismaClient, options: ResetOptions) {
  return prisma.$transaction(async (tx) => {
    // Give up rather than wait behind a busy checkout; run it again a moment later.
    await tx.$executeRawUnsafe(`SET LOCAL lock_timeout = '15s'`);
    // Hold off checkouts, POS sales and stock changes until the reset commits.
    await tx.$executeRawUnsafe('LOCK TABLE "orders", "carts", "pos_sales", "product_variants", "products", "users" IN SHARE ROW EXCLUSIVE MODE');
    const plan = await planReset(tx);
    if (options.confirmDatabase !== plan.database) {
      throw new ResetRefused(`Confirmation "${options.confirmDatabase}" does not match the database "${plan.database}".`);
    }
    if (plan.courierBookings.length > 0 && !options.courierBookingsCancelled) {
      throw new ResetRefused(`${plan.courierBookings.length} order(s) are booked with Nepal Can Move. Cancel them there first, then add --courier-bookings-cancelled.`);
    }
    if (plan.blockedCustomers.length > 0) {
      throw new ResetRefused(`These customer accounts are linked to the payment QR history and cannot be removed: ${plan.blockedCustomers.map((row) => `${row.email} (${row.reason})`).join(', ')}.`);
    }
    const tables = options.catalog ? [...WIPED_TABLES, ...CATALOG_TABLES] : WIPED_TABLES;
    await tx.$executeRawUnsafe(`TRUNCATE TABLE ${tables.map((table) => `"${table}"`).join(', ')}`);
    const customers = await tx.user.deleteMany({ where: { role: 'customer' } });
    await tx.user.updateMany({ where: { pendingMembershipProfile: { not: null } }, data: { pendingMembershipProfile: null } });
    const products = await tx.product.updateMany({ where: { status: 'active' }, data: { status: 'draft' } });
    const variants = await tx.productVariant.updateMany({ where: { stockQty: { not: 0 } }, data: { stockQty: 0 } });
    return { plan, catalogRemoved: options.catalog === true, removedCustomers: customers.count, productsMovedToDraft: products.count, variantsZeroed: variants.count };
  }, { timeout: 120_000, maxWait: 20_000 });
}
