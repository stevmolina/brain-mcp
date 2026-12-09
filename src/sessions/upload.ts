/**
 * Chat upload over HTTP. The sessions CLI normally writes straight to
 * Postgres; outsiders have no database login, so they POST here instead.
 * The owner is always the token's user, never a payload field.
 */
import { sessionsDb } from './db.js';
import { ToolRefusal } from '../tools/shared.js';

export const MAX_UPLOAD_SESSIONS = 50;
export const MAX_SESSION_BYTES = 256 * 1024;
export const MAX_TURNS = 500;
export function maxChatStorageBytesPerOwner(): number { const n = Number(process.env.CHAT_STORAGE_MAX_BYTES_PER_OWNER || String(100 * 1024 * 1024)); return Number.isFinite(n) && n > 0 ? n : 100 * 1024 * 1024; }
export function storedSessionBytes(body: string, turnsJson: string): number { return Buffer.byteLength(body, 'utf8') + Buffer.byteLength(turnsJson, 'utf8'); }
export const STORED_BYTES_SQL = '(octet_length(body) + octet_length(turns::text))';

export interface UploadItem {
  source: string; id: string; provider?: string; machine?: string; title?: string;
  cwd?: string; brain?: string; started_at?: string; updated_at?: string;
  turns: Array<{ role: string; text: string }>;
  owner?: string;
}

export async function uploadSessions(owner: string, items: UploadItem[]): Promise<{ uploaded: number; ids: string[] }> {
  if (!Array.isArray(items) || items.length === 0) throw new ToolRefusal('Give at least one chat to upload.');
  if (items.length > MAX_UPLOAD_SESSIONS) throw new ToolRefusal(`At most ${MAX_UPLOAD_SESSIONS} chats per upload. Split the batch.`);
  for (const item of items) {
    if (!item.source || !item.id || !Array.isArray(item.turns)) throw new ToolRefusal('Each chat needs source, id and turns.');
    if (item.source.length > 64 || item.id.length > 256 || /[\u0000-\u001f]/.test(item.source + item.id)) throw new ToolRefusal('Chat source or id is invalid.');
    if ((item.title?.length ?? 0) > 500 || (item.cwd?.length ?? 0) > 1000 || (item.provider?.length ?? 0) > 64 || (item.machine?.length ?? 0) > 128 || (item.brain?.length ?? 0) > 200) throw new ToolRefusal(`Chat ${item.id} has a field that is too long.`);
    if (item.turns.length > MAX_TURNS) throw new ToolRefusal(`Chat ${item.id} has over ${MAX_TURNS} turns.`);
    for (const turn of item.turns) {
      if (!turn || typeof turn.role !== 'string' || typeof turn.text !== 'string') throw new ToolRefusal('Each turn needs a role and text.');
      if (turn.role.length > 32) throw new ToolRefusal(`Chat ${item.id} has a turn role that is too long.`);
    }
    const body0 = item.turns.map((t) => t.text).join('\n');
    if (Buffer.byteLength(body0, 'utf8') > MAX_SESSION_BYTES) throw new ToolRefusal(`Chat ${item.id} is over the ${MAX_SESSION_BYTES} byte limit.`);
  }
  const lastById = new Map<string, UploadItem>();
  for (const item of items) lastById.set(`${item.source}\u0000${item.id}`, item);
  items = [...lastById.values()];
  const quota = maxChatStorageBytesPerOwner();
  const client = await sessionsDb().connect();
  try {
    await client.query('begin');
    await client.query('select pg_advisory_xact_lock(hashtext($1))', [`chat-upload:${owner}`]);
    const existingBytes = Number((await client.query<{ bytes: string }>(`select coalesce(sum(${STORED_BYTES_SQL}),0) as bytes from sessions where owner = $1`, [owner])).rows[0]?.bytes ?? 0);
    let batchBytes = 0;
    const prepared = items.map((item) => {
      const body = item.turns.map((t) => t.text).join('\n');
      const turnsJson = JSON.stringify(item.turns);
      // Replacing an own chat frees its old stored size.
      batchBytes += storedSessionBytes(body, turnsJson);
      return { item, body, turnsJson };
    });
    // Subtract size of own chats that will be replaced.
    let replacedBytes = 0;
    for (const { item } of prepared) {
      const { rows } = await client.query<{ bytes: string; owner: string | null }>(`select owner, coalesce(${STORED_BYTES_SQL},0) as bytes from sessions where source = $1 and id = $2`, [item.source, item.id]);
      if (rows[0] && rows[0].owner !== owner) throw new ToolRefusal(`Chat ${item.id} already belongs to another account. Nothing was uploaded.`);
      if (rows[0]) replacedBytes += Number(rows[0].bytes ?? 0);
    }
    if (existingBytes - replacedBytes + batchBytes > quota) throw new ToolRefusal(`You are over your chat storage quota of ${quota} bytes. Nothing was uploaded.`);
    const ids: string[] = [];
    for (const { item, body, turnsJson } of prepared) {
      await client.query(
        `insert into sessions (source, id, machine, provider, cwd, title, started_at, updated_at, body, turns, owner, brain)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11,$12)
         on conflict (source, id) do update set machine = excluded.machine, provider = excluded.provider, cwd = excluded.cwd,
           title = excluded.title, updated_at = excluded.updated_at, body = excluded.body, turns = excluded.turns, brain = excluded.brain
         where sessions.owner = excluded.owner`,
        [item.source, item.id, item.machine ?? 'upload', item.provider ?? item.source, item.cwd ?? null, item.title ?? null,
         item.started_at ?? null, item.updated_at ?? null, body, turnsJson, owner, item.brain ?? null],
      );
      ids.push(`${item.source}:${item.id}`);
    }
    await client.query('commit');
    return { uploaded: ids.length, ids };
  } catch (error) {
    await client.query('rollback').catch(() => undefined);
    throw error;
  } finally { client.release(); }
}
