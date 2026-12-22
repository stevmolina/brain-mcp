# brain-mcp

Remote second brains served over MCP. Any user brings any git repo of markdown and
registers it as a brain. This is not anyone's brain: Steven's own repo and the
Resorsi client brains are tenants like any other, so the engine carries no client
names, no fixed page names and no house conventions.

## Three rules

1. **No tenant data in this repo.** No client names, no brain content, no fixtures
   copied out of a real brain, no ids that identify an engagement. Tests use
   invented brains. If you need a real example, point at the live brain by id.
2. **The database is always rebuildable from git.** Every row in Postgres is derived.
   The test for a new column: if it cannot be regenerated from a commit, it belongs
   in markdown instead, not here.
3. **Writes produce a pull request, unless the owner opted in.** A brain whose
   profile sets `directWrites: true` lets its owner (the registered WorkOS user
   or GitHub login, whose own login GitHub says can push right now) commit
   straight to the default branch; everyone else, and
   every brain without the switch, gets a branch and a pull request. A direct
   write is one contents commit guarded by the page's blob sha; on a conflict it
   re-applies once, then falls back to a PR. No merge call belongs in this
   codebase. Nothing writes to a brain's `sources/`, in either mode. A new row
   appears only after the indexer reprocesses the commit on the default branch.
   File adds (`add_file`, `pnpm upload-files`) are not git writes: they go to R2,
   not the repo, and are add-only instead of reviewed. See Files below.

4. **Chats are private to their owner.** Brains are shared and follow GitHub.
   Sessions (a person's agent chats) belong to one person: a session row is
   returned only when `owner = caller`, or when an active share grants the
   caller's verified email that chat. All of it lives in
   `src/sessions/store.ts`; `test/sessions-isolation.test.ts` and
   `test/web.test.ts` hold it. Keep them passing.

## Shape

```
brain repo (markdown in git)  -- the truth
     | push webhook
INDEXER   src/indexer/        -- parses claims; full rebuild per push, no diffing
     |
POSTGRES  db/migrations/      -- searchable copy; drop it, rebuild it, lose nothing
     |
MCP       src/index.ts        -- reads from Postgres, writes to git as a branch + PR
                                 (or a direct commit for an opted-in owner)
```

The asymmetry is the design: reads come from the copy because it's fast, writes go
to the truth because it's reviewable.

## Claim format

Two fields, deliberately minimal. No `profile.yaml` in a tenant repo until a real
failure demands one; per-brain settings live on the `brains` row (`profile`
jsonb, e.g. `{"directWrites": true}`; only a literal `true` turns that on).

```markdown
- Production runs in the client's Vercel account.
  <!-- authority: live | verified_at: 2026-08-19 -->
```

An unmarked claim is durable and is never chased. `authority` says whether the line
is truth or a summary of something else; only a human knows that, which is why it
is never derived. `supersedes:` and `source:` are also recognised.

Each body row of a markdown table is a claim too, with the header cells paired to
the row cells (`Date: 2026-09-08; Status: Active; Decision: ...`). A marker in any
cell of the row works the same way. `update_fact` and `forget` only edit list
items, so they refuse a table-row claim.

Claim id is `sha256(brain_id + page path + normalized text)`, so it is stable
across reflows and changes when the claim changes.

## Search

`src/search/claims.ts`, in two tiers. First every query word (in the claim, its
heading or its page path, weighted A, B, C). When that returns fewer than the
limit, any word: stopwords dropped, prefixes, and a claim must cover 1 of 1-2
words, 2 of 3-5, 3 of 6+. Filler a question carries and Postgres keeps
in English or Spanish ("still", "currently", "che", "tengo", `src/search/words.ts`)
is dropped first. Ranking in the
any-word tier: the share of query words covered, each weighted by how rare it
is in these brains (so "22" or a client name outweighs "open"), in quarters;
then rows from the brain's register pages (profile `registerPages`); then more
words; then `verified_at`, then the page's last commit date (`pages`, filled by
the indexer). Each hit says which tier found it (`match`).

## Context

`context` (MCP tool, REST `GET|POST /api/v1/context`) answers "what should I
read before answering this question" in one call, within a character budget
(default 6000). `src/context/build.ts` walks four levels and stops when the
budget is spent or claims already answer (3+ all-words hits, unless `depth: 4`
was asked for): 1 the caller's own me card, 2 the target brain's index page,
3 claims, 4 the caller's own chats in that brain. Every line carries a date.

Brain choice: explicit `brain` (through `requireBrain`), else a reachable
brain named in the question or `cwd` by a profile alias or its repo name, else
the brains whose claims match best. At most two. Never a brain outside
`accessibleBrains`.

**Long questions are split by topic** (`src/search/segments.ts`: sentences,
commas, "and", "y"; a part needs two words that are not filler; `CONTEXT_SPLIT=off`
turns it off). Claims and chats are searched for the whole question and for each
topic and fused: exact whole-question matches first, then one hit per topic in
turn. Each topic keeps its two best chats, a two-word topic must match both
words, and several topics never stop early as "answered". Claims that cover
under 40% of a question of 6+ words are dropped (`CONTEXT_MIN_COVER`, 0 turns
it off), so a question about something the brain does not hold says "Nothing
in the brain matches". A claim that answers a long question with only 3 of its
9 words is lost to this cut: the trade was measured on the private set.

**Answers come first.** The text is the header, the brains line, claims, chats,
then the index and the me card (`CONTEXT_ORDER=pages-first` restores the old
order). The first three chats carry their card, later ones a short excerpt.
Long questions keep 30% of the budget for chats. A page is cut at the end of a
section, never right after a heading. A live-state question ("is it working",
"has it been confirmed yet", "when is the next demo") gets a line that says
which system to check (`src/context/hints.ts`).

When claims matched, the me card and the index are cut to a short head (1,200
characters, or a tenth of the budget when that is more) so claims get most of
the budget; with no match they keep their full share. A claim row over 700
characters is cut in the output (its id opens the rest), and a row that does
not fit is skipped, not allowed to hide the shorter rows after it.

Profile keys it reads, all on the `brains` row: `meCard` (path of the owner's
me card; only on a personal brain, used only for its owner), `indexPage`
(default `wiki/index.md`), `aliases` (string array: client and product names).
`registerPages` (string array of paths: a brain's asks, facts and other lookup
tables) ranks their rows ahead of rows with the same coverage, in `search` and
`context`. Default none. Aliases and register pages are tenant data, so they
live in the database, never in this repo.

Chats: `card` and `card_updated_at` on `sessions` come from the sessions CLI.
When both columns exist, `search_sessions` and `context` search title + card
first, then the body; without them, everything works as before.

## Cold start (the warmer)

`context` runs at the start of every chat, often after a quiet spell, and a
cold call used to cost 2.7 s (4.3 s when Neon was asleep) against 0.7 s warm,
measured from the Resorsi VPS on 2026-11-26. Callers cap the wait at 3 to 4.5 s,
so a cold first call lost its context without a trace. Three changes:

- **Pages keyed by commit.** `src/context/pages.ts` caches a me card or index
  page per brain and path, keyed by `brains.last_indexed_commit`. A page cannot
  change without a commit, and the indexer moves that column after each push, so
  a hit needs no GitHub read and lives until the next push (one hour at most;
  one minute before a brain has been indexed). Concurrent misses share one read.
- **The warmer, `src/warm.ts`.** Every 20 s it runs one light query on each
  database pool, renews the GitHub install token, and re-reads the pages (a no-op
  until a push). Every 5 minutes it refreshes the owner's WorkOS profile and GitHub
  login (keeping the old answer if the refresh fails), the token signing keys
  and the sessions column check. Pool idle timeouts are unchanged: the 20 s query
  keeps one connection of each pool hot.
- **The brain database is on Contabo Postgres since 2026-12-21** (`pg-eu.stevmolina.com`,
  database `brain`, role `brain_app`, in the same server as the sessions database;
  runbook in `srv-stacks`, branch `contabo`, `sessions-db/README.md`). It was on
  Neon, billed while awake: with `WARM_DB_MINUTES` at 30 and agents calling all
  day, it stayed awake 440 hours in December and hit the free quota, which took
  every brain lookup down. Production now sets `WARM_DB_MINUTES=720`, since an
  awake database costs nothing there. If it ever returns to a database billed by
  awake time, lower that first. The old URL is in Doppler as `NEON_DATABASE_URL`.
  `WARM_ACTIVE_MINUTES` (default 720) covers the steps that do not touch it, and
  `WARM_INTERVAL_MS=0` turns the warmer off.
- **Not everything is rebuildable from git:** the `brains` rows (owner, profile) and
  hosted members and invites are not. The daily dump on Contabo covers them, with
  a copy in R2 under `_backups/brain-db/<date>/`.

`test/warm.test.ts` holds the cache and the loop, with fakes.

## Auth

WorkOS AuthKit is the authorization server; this is a **resource server only**.
Use `requireBearerAuth`, `mcpAuthMetadataRouter` and `OAuthTokenVerifier` from
`@modelcontextprotocol/express`. The v1 AS helpers (`mcpAuthRouter`,
`ProxyOAuthServerProvider`) are frozen in `@modelcontextprotocol/server-legacy`;
do not use them.

Callers that cannot do OAuth (hooks on a laptop, bots on a server) send a
personal access token instead: `bmt_` plus 32 random bytes, made with
`pnpm create-token`, stored only as a SHA-256 in the sessions database
(`brain_mcp.access_tokens`, not the brain database: a token cannot be rebuilt
from git). An unscoped token acts as its WorkOS user. A token made with
`--brains` acts as `pat:<token id>`, and `src/auth/access.ts` resolves that on
every brain lookup to its user plus an allow list: it reaches only those brains,
and only while the user can; it owns no chats and has no email. Revoking deletes
the row and takes effect on the next request. `test/tokens.test.ts` holds the
scoping; keep it passing beside `test/isolation.test.ts`. Pokebots bots keep their
own signed JWTs (`src/auth/pokebots.ts`).

WorkOS answers *who this is*. The GitHub API answers *which brains they may read*.
There is no second permission list in this database, and there must not be one.
Repo access is cached for a minute so removal takes effect without a deploy.

## Multi-tenancy

Every tenant-scoped row carries `brain_id`, and every query filters on it. All
brain resolution goes through `requireBrain` in `src/auth/access.ts`; nothing else
loads a brain row for a request. `test/isolation.test.ts` asks a brain-A question
while scoped to brain-B and asserts nothing leaks. Keep it passing.

## Files

Each brain also has a private file space for inputs that are not markdown (a
spreadsheet a client sent, an export). It lives in one Cloudflare R2 bucket owned
by the service, never in the brain repo and never in Postgres.

- Object key is `<brain id>/<relative path>`, e.g. `owner/repo/inputs/2026-09-01-x.xlsx`.
  Only brain ids of the form `owner/repo` get a file space, so the first two
  segments of a key always name exactly one brain.
- Tools: `list_files` and `get_file` need read access to the brain repo,
  `add_file` needs push access. All three resolve the brain through `requireBrain`
  (`requireBrainWriter` for adds), so GitHub stays the only permission list.
- `get_file` returns a presigned download link (15 minutes), plus the text inline
  for csv, md, txt and json under 200 KB.
- `add_file` takes base64 content up to 10 MB, or returns a presigned PUT for
  bigger files. **Add-only:** every put carries `If-None-Match: *`, including the
  signed upload URL, so an existing file is refused, never replaced. There is no
  overwrite and no delete tool, on purpose. Do not add one without asking.
- Paths with `..`, `.`, a leading `/`, an empty segment or a backslash are refused.
- Env, all four or the file tools are not registered and the server still starts:
  `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_BUCKET`.
  `R2_ENDPOINT` optionally points at a local S3-compatible server in development.
- `test/files.test.ts` fakes the bucket in memory and asks for brain-A files while
  scoped to brain-B. Keep it passing alongside `test/isolation.test.ts`.

## Sessions

The second store. The `sessions` CLI (repo `stevmolina/agent-sessions`) cleans
each person's Claude Code, Codex, Cursor and T3 chats, plus imported ChatGPT,
Claude.ai and Grok exports, and pushes them to its own Postgres. Each row
carries `owner` (the pusher's WorkOS user id) and `brain` (a brain id derived
from the folder the chat ran in). brain-mcp reads that database through
`SESSIONS_DATABASE_URL`, as a role that can SELECT `sessions` and owns the
`brain_mcp` schema there, which holds share grants (`db/sessions-migrations`,
applied by `pnpm migrate`). That role also needs `CREATE` on the database,
because the migrate runs `create schema if not exists brain_mcp`.

Since 2026-11-24 that database is Postgres 17 on the Contabo VPS
(`pg-eu.stevmolina.com:5432`, database `sessions`, TLS only, Let's Encrypt
cert, so the URL uses `sslmode=verify-full`). The runbook is
`/srv/stacks/sessions-db/README.md` on that box (repo `stevmolina/srv-stacks`,
branch `contabo`). Before that it was Neon project `sessions`, which ran out of
free compute; its URL stays in Doppler as `NEON_SESSIONS_DATABASE_URL`. Share
grants made on Neon were not copied: Neon refused every connection at the time.

It is a separate database on purpose: the brain database is derived from git
(rule 2), chats and shares are not.

- Tools: `search_sessions`, `show_session`, `save_to_brain` (a claim citing the
  chat, through the same write path as `remember`), `share_session` (preview
  unless `confirm`), `revoke_share`, `list_my_shares`, `list_shared_with_me`.
  `search` takes `include_sessions` to add the caller's own chats for that
  brain, in their own labeled section.
- A share is one chat, or a turn range, for one email, 30 days by default.
  Its id is the link `/s/<id>`, but the link alone grants nothing: the reader
  signs in, and WorkOS must have verified that email.
- Web: `/sessions` (search, filters, share, revoke) and `/s/<id>`. The browser
  signs in through the same AuthKit as a CIMD client
  (`/oauth/client-metadata.json`), the token is verified like an MCP token and
  dropped, and a cookie signed with `WEB_SESSION_SECRET` holds the user id.
- Without `SESSIONS_DATABASE_URL` the tools are not registered; without
  `WEB_SESSION_SECRET` (32+ chars) the pages are not mounted. Tests point
  `SESSIONS_DATABASE_URL` at `DATABASE_URL` and create a fixture `sessions` table.

## Chat search

`context` level 4 and `search_sessions` find past chats through an index in
the sessions database, schema `brain_mcp` (`src/sessions/search-index.ts`).
It is derived from `sessions` and rebuildable: drop the tables and the next
sync writes them again. Bumping `INDEX_VERSION` does that on deploy.

- **Clean first** (`src/sessions/clean.ts`). Agent apps paste 10-30k
  characters of instructions in front of the person's message. A Pokebots turn
  keeps what follows its last `--- current message ---`; tagged blocks go,
  except `<user_query>`-style wrappers, which are unwrapped; a line found in 4+
  of the same person's chats is pasted text and goes too.
- **Automated chats are empty shells.** A chat of 3 turns or fewer whose first
  line is pasted into 30 or more chats (a title writer, a memory writer) is
  indexed with no words and no passages, so it never matches and never
  outranks the real chat it echoes. Chats keep their row, so they are not
  re-indexed every cycle.
- **Names.** A question word of 4+ letters found in at most 5 index rows also
  matches the words that start with it, at most 30 (`prefixMax`, `prefixRare`):
  "manu" finds "manuel". A range on the primary key, under 1 ms.
- **Keywords: BM25F in plain Postgres.** Words come from a text search config
  (`chat_words`): Spanish stopwords dropped, accents removed, English stemming.
  Postings (word, field, chat, count) for three fields: title and card, the
  person's messages, the agent's answers. `src/sessions/rank.ts` scores them
  in SQL: rare words count more, repeats saturate, long chats are corrected.
  The question loses filler in both languages first (`src/search/words.ts`).
- **Meaning: local embeddings, pgvector.** Multilingual E5 small runs inside
  the server (`src/sessions/embed.ts`, ONNX via transformers.js), so no chat
  text leaves the box. Each chat has a few passages (title and card, each user
  message with the start of its answer); a chat scores its best passage.
  Vectors are cached by model and text hash in `brain_mcp.session_embeddings`.
- **Filler.** Chat questions drop English asks too ("can you check"); claim
  queries keep those words (`CLAIM_FILLER_WORDS`), since "help" or "show" can
  be the subject of a claim.
- **Fusion.** Reciprocal rank fusion of the two lists, one SQL round trip. A
  chat is returned only when it covers enough of the question's
  rarity-weighted words (`minKeyword`) or its best passage is close enough
  (`minMeaning`); otherwise nothing comes back rather than a wrong chat.
- **Freshness.** The sessions CLI writes straight to the database, so the
  server compares fingerprints every 2 minutes (`src/sessions/index-loop.ts`,
  `SESSION_INDEX_INTERVAL_MS`, 0 turns it off) and indexes what changed,
  vectors first (a failed embed leaves the chat stale for the next cycle).
  Until a sync has put all of a person's chats in the index (a `ready:<owner>`
  row in `session_index_meta`), the old word search answers. A new embedding
  model marks every chat stale. `context` gives chat search 1.5 s at most.
- **Model** lives in the image (`MODEL_DIR=/app/models`, offline). It takes
  about 650 MB of memory, so the container cap is 1.25 GB. `SESSION_EMBEDDINGS=off`
  runs on keywords alone. pgvector is installed on the sessions database
  server (Contabo, built image); `unaccent` is added by the index itself.
- **Scratch index for an experiment.** `doppler run -- pnpm eval:sessions
  --schema brain_mcp_xx --build` builds a copy of the index; then
  `SESSION_INDEX_SCHEMA=brain_mcp_xx pnpm eval:context` scores `context` against
  it (the live index is never touched). `show_session` leaves out the
  instructions an app pasted in front of a person's turn (`raw=true` shows them).
- **Backfill or rebuild** from a laptop: `doppler run -- pnpm index-sessions
  [--rebuild]` (vectors land in the shared cache, so the server embeds nothing).

### Evaluation

`pnpm eval:sessions` scores chat search on labeled real questions:
recall@5 and MRR@10, plus how often a question with no matching chat gets
nothing. The questions quote real chats, so they live in the sessions database
(`brain_mcp.search_eval_cases`, loaded with `--load cases.json --owner <id>`),
never in this public repo; the script prints aggregates only unless
`--verbose`. It scores only chats started before the cases were written, so new
chats do not move the numbers. `eval/sessions-baseline.json` holds the floor;
the `eval` CI job builds a scratch index (`brain_mcp_ci_<hash of the indexing
code>`) and fails a pull request that scores below it. Raise the floor when a
change scores higher; never lower it to pass.

`pnpm eval:context` scores the `context` tool the same way, on real questions
agents asked (or got wrong), each with the folder it was asked from and
patterns the right answer must and must not contain. Per case: hit (every
`must` pattern appears), rank of the answering line (MRR, counted in fact
lines, so scaffolding does not count), stale (a `must_not` pattern appears),
whether a live-state question was told to check live, whether the right brain
was picked, and the budget used. The source of truth is a private brain file
(`stevmolina/brain` `evals/context/questions.jsonl`); `--load <file> --owner
<id>` copies it into `brain_mcp.context_eval_cases`. The script calls
`buildContext` from the checkout against the live data, with both database
sessions set read-only, and prints aggregates only unless `--verbose`
(`--dump file.json` keeps the per-case text locally). `eval/context-baseline.json`
holds the floor; the `context-eval` CI job fails a pull request below it.
From a laptop, set `SESSIONS_CONNECT_TIMEOUT_MS=40000`: the sessions
database is far away.

**Every correction becomes a case.** When Steven corrects an agent, or a bot
finds the wrong chat or page, add a case for that question to the private
file before fixing it (a long multi-topic question, a first name only, a
Spanish and English mix, or a question with no answer; about 30% get
`"holdout": true`). Change one thing behind a switch, rerun `eval:sessions`
and `eval:context`, keep the change only if its target metric rises and no
other falls past the tolerance, and check the held-out row stays within 0.03
of the tuning row. Held-out failures are never printed: do not tune on them.

`context` times itself (`ms` in the result and one log line per call) and
lists in `degraded` every step that ran weaker than intended (`meaning_not_loaded`,
`meaning_off`, `chats_legacy`, `chats_timeout`, `chats_failed`); the text says so
too. `eval:context` prints p50, p95 and the degraded counts. From a laptop the
times include the trip to the sessions database, so the server's own p95 is
read from the log line, not from the laptop run. Keep one `MODEL_DIR` for the
embedding model: two runs downloading it into one folder at once leave a
half-written file and meaning search silently off.

## Running

Secrets live in Doppler project `brain-mcp`, configs `dev` and `prd`. Never write
a `.env`, on the box or here.

```sh
doppler run -- pnpm migrate
doppler run -- pnpm dev
doppler run -- pnpm test
doppler run -- pnpm register-brain <owner/repo> --workos-user <id>
doppler run -- pnpm reindex [<brain id>]
doppler run -- pnpm reconcile [<brain id>]
doppler run -- pnpm offboard-brain <brain id> [--confirm]
doppler run -- pnpm upload-files <brain id> <local dir>
doppler run -- pnpm create-token --workos-user <id> --name <label> [--brains a/b,c/d]
doppler run -- pnpm list-tokens [--workos-user <id>]
doppler run -- pnpm revoke-token <tok_...>
```

`create-token` prints the token alone on stdout, once. Pipe it into a secret
store; never paste it into a chat, a log or a commit.

`upload-files` copies a local folder into a brain's file space and skips any path
that already exists, then prints how many it added, skipped and refused.

Deployed to the OVH VPS under Dokploy (lane 1), behind Traefik at
`brain.mcpbox.dev`. The container binds `0.0.0.0` because Dokploy publishes no host
port and Traefik reaches it over the docker network; nothing on the box binds a
public port but Traefik. Memory-cap the container.

The container reads its env from the Dokploy app, not from Doppler. After a
Doppler change (for example `SESSIONS_DATABASE_URL`), read the app with
`application.one`, change that one line in its `env`, and send the whole `env`
back with `application.saveEnvironment` (plus its current `buildArgs`,
`buildSecrets` and `createEnvFile`): the call replaces the env, so a partial
one drops every other variable. Then redeploy with `application.deploy` on the
OVH Dokploy API. `SESSIONS_DATABASE_URL` is set in
`prd` only: in `dev` the tests fall back to `DATABASE_URL` and write fixture
rows, so never point `dev` at the real sessions database.

## Self-serve brains

A signed-in user registers their own repo with `register_brain` (`src/brains/register.ts`,
`test/register.test.ts`). Two facts are asked of GitHub: the `mcpbox-brain` App is
installed on the repo, and the caller's login has `admin` there. A refusal that is a
GitHub question says so and, for the App, gives the install link. A repo someone else
already registered is never taken over; a caller without admin gets the same "need admin"
answer whether or not the repo is a brain. Caps are config: `MAX_BRAINS_PER_USER` (5) and
`MAX_BRAIN_REPO_KB` (51200, GitHub's `size`). A failed first index deletes the row.
Tokens scoped to brains and bots cannot register.

GitHub App installation can also register repos for the signed-in web account,
including accounts that signed in with Google. Set `GITHUB_APP_CLIENT_ID` and
`GITHUB_APP_CLIENT_SECRET` to the GitHub App's OAuth credentials. Web sign-in
requires the existing `WEB_SESSION_SECRET`.

In the GitHub App settings, set **Setup URL** and add **Callback URL**
`https://brain.mcpbox.dev/github/setup`. Leave **Request user authorization
(OAuth) during installation** off so GitHub sends the installation ID to the
Setup URL. The server starts its own user authorization to bind the callback
to that installation and web session. The GitHub token is used only for that
request. Registration uses the same admin check, caps and first index as
`register_brain`.

Uninstall: the `installation` (`deleted`) and `installation_repositories` (`removed`)
webhooks remove the brains that installation covers (`src/brains/offboard.ts`,
`test/installation-webhook.test.ts`). R2 files are kept; nothing sweeps them yet.
These events arrive only if the App subscribes to them: the App's event list must
include Installation and Installation repositories, which is a setting in the App's
GitHub page, not in this repo.

## Hosted brains (off by default)

A hosted brain is a bare git repo under HOSTED_BRAINS_DIR on a persistent
volume, with id hosted/<slug>. Claims stay rebuildable from git. Members and
invites are not: they live in brain_members and brain_invites in the brain
database and are covered by the hosted backup. Roles are owner, editor and
viewer. An invite grants access only to a signed-in user whose verified
WorkOS email matches, checked on every request, so removal is immediate.
Scoped tokens and Pokebots principals cannot write or manage members.
A Pokebots token that carries a linked WorkOS user is delegated, not the
person: it is marked viaToken and delegated, so token management, member
and invite management, create_brain and register_brain all refuse it, the
same as a personal access token. Any personal access token (scoped or
not) is marked viaToken: those same calls need a real WorkOS sign-in,
because a leaked hook token must not be able to mint more tokens or invite
itself back after revocation. Tokens may still read, search and (unscoped
only) upload chats; a scoped token owns no chats, cannot upload, and cannot
write to any brain, hosted or GitHub (add_file and direct writes included).
A scoped token does list hosted brains its user is a member of, cut to its
allow list. With HOSTED_BRAINS_ENABLED unset, the token, upload and hosted
tools and routes are not registered at all.
GitHub brains keep GitHub as their only permission list. Turn it on with
HOSTED_BRAINS_ENABLED=true plus the limits in README. Production also needs
git in the image (the final stage installs it), a persistent volume mounted
at HOSTED_BRAINS_DIR (hosted repos live only there; a restart without the
volume loses them; the volume must be writable by the node user), WorkOS email sign-in enabled, and the backup schedule
running. Backups go to R2_BACKUP_BUCKET when set, else R2_BUCKET, always
under the reserved prefix _backups/<date>/, which no brain id can claim:
only the owner segment of a brain id is refused for a leading underscore
(GitHub logins cannot start with one), so a repo named _notes and a file
named _index.md both work, and no file key can start with _backups/.
Restore (pnpm restore-hosted <dir>, or --from-r2 <date>) refuses a target
that already holds hosted brains unless --force-empty-target is passed.
It never writes into a tokens table that has rows, even when forced (a
revoked token would come back, and newer tokens would be lost), so users make
new tokens after a disaster restore. It fails loudly when a bare repo already exists on disk, nulls
last_indexed_commit and reindexes, and restores access token rows
(hashes only). Chat upload counts body plus turns jsonb against the
quota, in one transaction, and the token cap is checked under the same
lock that inserts. New env: R2_BACKUP_BUCKET,
MAX_TOKENS_PER_USER, CHAT_STORAGE_MAX_BYTES_PER_OWNER,
RATE_LIMIT_SENSITIVE_PER_MINUTE (MCP and REST sensitive calls).

## Open, deliberately

- **No embedding provider.** Sending tenant text to an outside embedding API
  is a subprocessor question, sharper because this runs on a personal box.
  Chat search embeds with a model that runs inside this server (see Chat
  search); claims still use Postgres full-text only. Do not send text to an
  outside provider without asking.
- The reconciler records findings only. Turning a finding into a proposed edit
  goes through the write path, which opens a pull request.

## Hosted brains in production (live since 2026-12-09)

On: `HOSTED_BRAINS_ENABLED=true` and `HOSTED_BRAINS_DIR=/data/hosted` in the Dokploy app
env, a Dokploy volume `brain-hosted` mounted at `/data/hosted` (the image creates that
folder owned by the node user). Backups: `~/bin/brain-hosted-backup.sh` on the OVH host
runs daily at 04:30 UTC from the user crontab, log `~/brain-hosted-backup.log`; it runs
`dist/scripts/backup-hosted.js` inside the container and uploads to R2 under
`_backups/<date>/`. Sign-in is still the WorkOS staging environment, so sign-in emails
say [STAGING] and the consent page calls Agent Brain "unverified".
