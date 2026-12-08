import { restoreHostedFromDir } from '../src/hosted/backup.js';
import { closeDb } from '../src/db/client.js';

const dir = process.argv[2];
if (!dir) { console.error('Usage: pnpm restore-hosted <backup dir>   (with HOSTED_BRAINS_ENABLED=true and HOSTED_BRAINS_DIR set)'); process.exit(2); }
const result = await restoreHostedFromDir(dir);
console.log(`Restored ${result.brains} hosted brains and ${result.members} members from ${dir}`);
await closeDb();
