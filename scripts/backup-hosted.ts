import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { backupHostedToDir } from '../src/hosted/backup.js';
import { closeDb } from '../src/db/client.js';
import { loadR2Config, BACKUP_PREFIX, backupBucket } from '../src/config.js';

const dir = process.argv[2];
if (!dir) { console.error('Usage: pnpm backup-hosted <output dir>   (with HOSTED_BRAINS_ENABLED=true and HOSTED_BRAINS_DIR set)'); process.exit(2); }
const manifest = await backupHostedToDir(dir);
console.log(`Backed up ${manifest.brains.length} hosted brains and ${manifest.members.length} members to ${dir}`);

// With R2 configured, the same files also go to the backup bucket under _backups/<date>/
// (R2_BACKUP_BUCKET when set, else R2_BUCKET), so a schedule keeps an off-box copy.
const r2 = loadR2Config();
if (r2) {
  const { S3Client, PutObjectCommand } = await import('@aws-sdk/client-s3');
  const client = new S3Client({ region: 'auto', endpoint: r2.endpoint ?? `https://${r2.accountId}.r2.cloudflarestorage.com`, credentials: { accessKeyId: r2.accessKeyId, secretAccessKey: r2.secretAccessKey }, forcePathStyle: true, requestChecksumCalculation: 'WHEN_REQUIRED', responseChecksumValidation: 'WHEN_REQUIRED' });
  const stamp = new Date().toISOString().slice(0, 10);
  const files = ['membership.json', ...manifest.brains.map((b) => `bundles/${b.bundle}`)];
  for (const file of files) {
    await client.send(new PutObjectCommand({ Bucket: backupBucket() ?? r2.bucket, Key: `${BACKUP_PREFIX}${stamp}/${file}`, Body: await readFile(path.join(dir, file)) }));
  }
  console.log(`Also uploaded ${files.length} files to R2 bucket ${backupBucket() ?? r2.bucket} under ${BACKUP_PREFIX}${stamp}/`);
}
await closeDb();
