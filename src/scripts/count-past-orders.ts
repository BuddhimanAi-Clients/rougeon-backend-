/**
 * Count this year's earlier guest and social orders towards membership.
 *
 *   npm run membership:past-orders               preview: changes nothing
 *   npm run membership:past-orders -- --apply
 *
 * See docs/flow.md, "Orders and membership".
 */
import { prisma } from '../configs/database.config.js';
import { countPastOrders } from './past-membership.js';

const apply = process.argv.includes('--apply');

countPastOrders(prisma, { apply })
  .then((result) => {
    console.log(`\n${apply ? 'DONE' : 'PREVIEW, nothing was changed'} (${result.year})`);
    console.log(`  orders counted            ${result.counted} of ${result.orders}, Rs. ${result.amount}`);
    console.log(`  without a mobile number   ${result.noMobileNumber}`);
    console.log(`  customers                 ${result.customers} (${result.newCustomers} new)`);
    for (const [tier, count] of Object.entries(result.tiers)) console.log(`  ${tier.padEnd(25)} ${count}`);
    if (!apply) console.log('\nTo save it: npm run membership:past-orders -- --apply\n');
  })
  .catch((error: Error) => { console.error(`\nNOTHING WAS CHANGED: ${error.message}\n`); process.exitCode = 1; })
  .finally(() => prisma.$disconnect());
