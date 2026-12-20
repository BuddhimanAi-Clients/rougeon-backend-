/**
 * Clear test data before launch while keeping the catalogue.
 *
 *   npm run reset:launch                      dry run: shows what would happen, changes nothing
 *   npm run reset:launch -- --apply --confirm=<database name> [--courier-bookings-cancelled]
 *
 * Add --catalog (to the dry run and to --apply) to also delete every category, product,
 * variant and product photo, for a completely fresh start.
 *
 * Take a database backup first. See docs/flow.md, "Launch reset".
 */
import { Queue } from 'bullmq';
import { Redis } from 'ioredis';
import { prisma } from '../configs/database.config.js';
import { envVariables } from '../configs/env.config.js';
import { deleteObject, deleteObjectNow } from '../shared/media/media.service.js';
import { CATALOG_TABLES, ResetRefused, WIPED_TABLES, applyReset, planReset, type ResetPlan } from './launch-reset.js';

const args = process.argv.slice(2);
const flag = (name: string) => args.includes(`--${name}`);
const value = (name: string) => args.find((arg) => arg.startsWith(`--${name}=`))?.slice(name.length + 3);

const catalog = flag('catalog');

function show(plan: ResetPlan) {
  const host = (() => { try { return new URL(envVariables.DATABASE_URL).host; } catch { return 'unknown host'; } })();
  console.log(`\nDatabase: ${plan.database} on ${host}\n`);
  console.log('WILL BE EMPTIED');
  for (const table of WIPED_TABLES) if (plan.tables[table]) console.log(`  ${table.padEnd(28)} ${plan.tables[table]}`);
  console.log(`  ${'customer accounts'.padEnd(28)} ${plan.customers}`);
  console.log(`  ${'payment screenshots (R2)'.padEnd(28)} ${plan.paymentProofKeys.length}`);
  if (catalog) {
    console.log(`  ${'categories'.padEnd(28)} ${plan.catalog.categories}`);
    console.log(`  ${'products'.padEnd(28)} ${plan.catalog.products}`);
    console.log(`  ${'variants (and their stock)'.padEnd(28)} ${plan.catalog.variants} (${plan.unitsInStock} units)`);
    console.log(`  ${'product photos'.padEnd(28)} ${plan.catalog.photos}`);
    console.log(`  ${'photo files (R2)'.padEnd(28)} ${plan.catalogPhotoKeys.length}`);
    console.log('\nKEPT');
    console.log('  website photos/text/theme, payment QR, membership tiers');
  } else {
    console.log('\nWILL CHANGE');
    console.log(`  active products -> draft      ${plan.products.active} (already draft ${plan.products.draft}, archived stay archived ${plan.products.archived})`);
    console.log(`  stock -> 0                    ${plan.variantsWithStock} variants, ${plan.unitsInStock} units`);
    console.log('\nKEPT');
    console.log('  categories, products, variants, photos, website photos/text/theme, payment QR, membership tiers');
  }
  console.log(`  staff logins: ${plan.staff.map((user) => `${user.email} (${user.role})`).join(', ') || 'none'}`);
  if (plan.courierBookings.length) {
    console.log('\n!! LIVE NEPAL CAN MOVE BOOKINGS: cancel these with the courier before applying');
    for (const booking of plan.courierBookings) console.log(`  ${booking.orderNumber}  NCM ${booking.carrierOrderId ?? '?'}  ${booking.carrierStatus ?? ''}`);
  }
  if (plan.blockedCustomers.length) {
    console.log('\n!! THESE CUSTOMER ACCOUNTS BLOCK THE RESET');
    for (const row of plan.blockedCustomers) console.log(`  ${row.email}: ${row.reason}`);
  }
}

/** Gives up after a few seconds: an unreachable Redis must not leave the script hanging after the database is done. */
async function clearEmailQueue() {
  if (!envVariables.REDIS_URL) return 'no Redis configured';
  const connection = new Redis(envVariables.REDIS_URL, { lazyConnect: true, connectTimeout: 5_000, maxRetriesPerRequest: null, retryStrategy: () => null });
  connection.on('error', () => undefined);
  const queue = new Queue('rogueon-email-outbox', { connection });
  queue.on('error', () => undefined);
  const timeout = new Promise<never>((_resolve, reject) => setTimeout(() => reject(new Error('Redis did not answer within 10 seconds')), 10_000).unref());
  try {
    await Promise.race([queue.obliterate({ force: true }), timeout]);
    return 'cleared';
  } finally {
    await Promise.race([queue.close(), new Promise((resolve) => setTimeout(resolve, 2_000).unref())]);
    connection.disconnect();
  }
}

async function main() {
  if (!flag('apply')) {
    show(await planReset(prisma));
    console.log('\nDry run: nothing was changed. To apply:');
    console.log(`  npm run reset:launch -- --apply --confirm=<database name>${catalog ? ' --catalog' : ''}  [--courier-bookings-cancelled]\n`);
    return;
  }
  const confirmDatabase = value('confirm');
  if (!confirmDatabase) throw new ResetRefused('Add --confirm=<database name> to apply.');
  const result = await applyReset(prisma, { confirmDatabase, courierBookingsCancelled: flag('courier-bookings-cancelled'), catalog });
  show(result.plan);
  console.log(result.catalogRemoved
    ? `\nDATABASE RESET COMMITTED. Removed ${result.removedCustomers} customers and the whole catalogue (${CATALOG_TABLES.join(', ')}).`
    : `\nDATABASE RESET COMMITTED. Removed ${result.removedCustomers} customers, moved ${result.productsMovedToDraft} products to draft, set ${result.variantsZeroed} variants to 0 stock.`);

  // Files and queues sit outside the database, so they are cleared after it commits.
  let failed = 0;
  for (const key of result.plan.paymentProofKeys) {
    try { await deleteObject(key); } catch { failed += 1; console.log(`  could not delete payment screenshot ${key} from R2; remove it by hand`); }
  }
  console.log(`Payment screenshots deleted from R2: ${result.plan.paymentProofKeys.length - failed} of ${result.plan.paymentProofKeys.length}`);
  if (result.catalogRemoved) {
    let photoFailed = 0;
    for (const key of result.plan.catalogPhotoKeys) {
      try { await deleteObjectNow(key); } catch { photoFailed += 1; }
    }
    console.log(`Product and category photo files deleted from R2: ${result.plan.catalogPhotoKeys.length - photoFailed} of ${result.plan.catalogPhotoKeys.length}${photoFailed ? ' (the rest are unused files; harmless)' : ''}`);
  }
  try { console.log(`Email queue: ${await clearEmailQueue()}`); } catch (error) { console.log(`Email queue could not be cleared (${(error as Error).message}); harmless, emails for deleted records are skipped.`); }
  console.log(result.catalogRemoved
    ? '\nDONE. Next: add categories and products again (Products > Import from Excel), then photos, then make them live.\n'
    : '\nDONE. Next: restock (Purchasing > receive, or Stock > restock), then make products live from Products.\n');
}

main()
  .catch((error) => {
    console.error(`\nRESET NOT APPLIED: ${error instanceof ResetRefused ? error.message : (error as Error).message}\n`);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
