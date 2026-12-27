/**
 * Company names that wait for HPX Eigen: banks, public offices and anything with "HPX" (isHeldName in src/domain/identity.ts).
 *
 *   npx tsx scripts/review-firm-names.ts                            lists them, changes nothing
 *   npx tsx scripts/review-firm-names.ts approve <firm id> "<name>"  the name goes live, or a closed portal opens
 *   npx tsx scripts/review-firm-names.ts refuse <firm id> "<name>"   the firm keeps the name it has
 *
 * Take id and name from the list. Every answer is written to the firm's activity log.
 */
import 'dotenv/config';
import { PrismaClient } from '@prisma/client';
import { FirmService } from '../src/services/firm.service';

const HOW = 'npx tsx scripts/review-firm-names.ts [approve|refuse <firm id> "<name>"]';

async function main([answer, id, name, ...more]: string[]) {
  if (answer !== undefined && (!['approve', 'refuse'].includes(answer) || !/^[0-9a-f-]{36}$/i.test(id ?? '') || !name || more.length)) throw new Error(`Use it like this, with the name in quotes:\n  ${HOW}`);
  const db = new URL(process.env.DATABASE_URL ?? '');
  console.log(`Database: ${db.hostname}${db.pathname}`);

  const prisma = new PrismaClient(), firms = new FirmService(prisma);
  try {
    if (answer) {
      await firms.review(id!, name!, answer === 'approve');
      return console.log(answer === 'approve' ? `Approved: "${name}". Staff and clients see it within a minute.` : `Refused: "${name}". The firm keeps the name it has.`);
    }
    const waiting = await firms.waitingNames();
    console.log(waiting.length ? `${waiting.length} name(s) waiting:` : 'No name is waiting.');
    for (const firm of waiting) {
      console.log(`\n  ${firm.asked}\n    ${firm.now ? `now called: ${firm.now}` : 'new firm, its client portal is closed until you approve'}\n    contact:    ${[firm.contactEmail, firm.contactPhone].filter(Boolean).join(', ') || 'none saved'}\n    to approve: npx tsx scripts/review-firm-names.ts approve ${firm.id} "${firm.asked}"\n    to refuse:  npx tsx scripts/review-firm-names.ts refuse ${firm.id} "${firm.asked}"`);
    }
  } finally {
    await prisma.$disconnect();
  }
}

main(process.argv.slice(2)).catch((err: Error) => { console.error(err.message); process.exitCode = 1; });
