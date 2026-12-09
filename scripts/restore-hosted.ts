import { restoreHostedFromDir, restoreHostedFromR2 } from '../src/hosted/backup.js';
import { closeDb } from '../src/db/client.js';

const args = process.argv.slice(2);
const force = args.includes('--force-empty-target');
const r2At = args.indexOf('--from-r2');
if (r2At >= 0 && args[r2At + 1]) {
  const result = await restoreHostedFromR2(args[r2At + 1]!, { forceEmptyTarget: force });
  console.log(`Restored ${result.brains} hosted brains, ${result.members} members and ${result.tokens} tokens from R2 backup ${args[r2At + 1]}`);
} else if (args[0] && !args[0].startsWith('--')) {
  const result = await restoreHostedFromDir(args[0], { forceEmptyTarget: force });
  console.log(`Restored ${result.brains} hosted brains, ${result.members} members and ${result.tokens} tokens from ${args[0]}`);
} else {
  console.error('Usage: pnpm restore-hosted <backup dir> [--force-empty-target]  |  pnpm restore-hosted --from-r2 <YYYY-MM-DD> [--force-empty-target]');
  process.exit(2);
}
await closeDb();
