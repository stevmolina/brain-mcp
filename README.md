# brain-mcp

Remote second brains served over MCP.

Any user brings any git repo of markdown and registers it as a brain. The repo is
canonical; everything else is a disposable copy.

```
brain repo (markdown in git)  -- the truth
     | push webhook
INDEXER                       -- full rebuild per push, no incremental diffing
     |
POSTGRES                      -- searchable copy; drop it, rebuild it, lose nothing
     |
MCP SERVER                    -- reads from Postgres, writes to git (a PR, or a direct commit for an opted-in owner)
```

Reads come from the copy because it's fast. Writes go to the truth because it's
reviewable: a write opens a pull request, never a merge, and never touches a
brain's `sources/`. The one exception is opt-in: a brain whose profile sets
`directWrites: true` lets its owner commit straight to the default branch. Everyone
else still gets a pull request.

Seven tools: `list_brains`, `search`, `get_claim`, `explain_claim`, `remember`,
`update_fact`, `forget`. Every returned claim carries where it came from, when it was verified,
and its authority.

Each brain can also keep private files (spreadsheets, exports, anything that is
not markdown) in a Cloudflare R2 bucket, through three more tools: `list_files`,
`get_file` and `add_file`. Reading needs read access to the brain repo; adding
needs push access. Adding is not a git write and opens no pull request. Instead
it is add-only: an existing path is refused, and there is no overwrite or delete.
The tools appear only when `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`,
`R2_SECRET_ACCESS_KEY` and `R2_BUCKET` are set. `pnpm upload-files <brain id>
<local dir>` loads a folder the same way.

## How agents use it

An agent with only this server connected, and no rules of its own, should use it
without being told. The server instructions say when, and every tool description
repeats its own trigger, because some clients (Composio, for one) pass only tool
names, descriptions and schemas.

- **Before answering** about a project, client, person or past decision, the agent
  calls `search` on the matching brain and cites the page and date. If it does not
  know the brain id, it calls `list_brains` first.
- **Before asking for a file**, it looks with `list_files` and `get_file`.
- **When a file worth keeping** is shared or produced, it stores it with
  `add_file`, named date first (`inputs/2026-09-01-report.xlsx`), without asking.
- **When a decision is settled**, it records it with `remember` and tells the user
  what the result says: a pull request a person merges, or, for an owner with
  direct writes on, a commit already on the default branch. `update_fact` and
  `forget` do the same for claims that are out of date.
- It picks the brain by the project or client the user names, and says which one
  it used when several match.

See [AGENTS.md](AGENTS.md) for the rules, the claim format and how to run it, and
[docs/plan-multi-org.md](docs/plan-multi-org.md) for where multi-user brains go next.

## REST API

Base URL: `https://brain.mcpbox.dev/api/v1`.
[OpenAPI 3.1](https://brain.mcpbox.dev/api/v1/openapi.json) is public and uses the
same input schemas as the MCP tools. Optional file and session operations appear
in that document only when their stores are configured. An unconfigured operation
returns `503` with code `not_configured`.

Send `Authorization: Bearer <WorkOS access token>`. Use the same OAuth token as
`/mcp`, with audience `https://brain.mcpbox.dev/mcp`. No new token, scope, or
permission list is needed. Browser cookies do not grant REST access. The existing
cookie API under `/api` still serves `/sessions`.

GitHub access checks and their cache are shared with MCP. A reader can read a
brain and propose a claim change by PR, just as in MCP. File uploads need push
access because they take effect at once. A registered owner has the same owner
access as MCP. Direct commits also need the owner's opt-in and a current GitHub
push check. Sessions remain private to their owner or to the verified email of an
active share. Sharing returns a preview unless `confirm` is `true`.

All paths below are relative to `/api/v1`. GET inputs are query fields; POST
inputs are JSON fields. Names and defaults match the corresponding MCP tool.
Pass the full `brain=owner/repo` value, URL-encoded in a query. Omit it only when
you have exactly one accessible brain, except for session filters.

| Method | Path | Operation |
| --- | --- | --- |
| GET | `/brains` | `list_brains` |
| GET | `/search` | `search`, including `limit`, `include_superseded`, `include_sessions` |
| GET | `/claims/get` | `get_claim` with `claim_id` |
| GET | `/claims/explain` | `explain_claim`, with commit, sources and replacement history |
| GET | `/files` | `list_files`, with folder, cursor and limit |
| GET | `/files/get` | `get_file`, with path; returns a signed download link |
| POST | `/files` | `add_file`; add-only base64 content or signed PUT link |
| POST | `/remember` | `remember` |
| POST | `/update-fact` | `update_fact` |
| POST | `/forget` | `forget` |
| GET | `/sessions` | `search_sessions`, with query, brain, tool, since, until and limit |
| GET | `/sessions/show` | `show_session`, with session, source, from_turn and max_turns |
| POST | `/sessions/save-to-brain` | `save_to_brain` |
| POST | `/shares` | `share_session`; preview, then confirm |
| GET | `/shares` | `list_my_shares` |
| GET | `/shares/received` | `list_shared_with_me` |
| POST | `/shares/revoke` | `revoke_share` with share id |
| GET | `/brains/overview` | Page list and 20 recent commits on the default branch |
| GET | `/pages/get` | Whole markdown page by path on the default branch |

Successful responses are the domain JSON object, without an MCP text envelope.
Claim writes and save-to-brain return `mode: "pull_request"`, `recorded: false`
and `pull_request.url`, or `mode: "commit"`, `recorded: true` and `commit.url`.
Session reads include visible turns, omit the internal owner id, and return
`next_from_turn` for paging. Files remain add-only. No file delete route exists.
Overview and page reads use GitHub and can be ahead of the search index. Overview
refuses a truncated GitHub tree; page reads use the GitHub contents size limit.

Errors have a stable shape:

```json
{"error":{"code":"not_found","message":"The requested brain is not available."}}
```

Codes: `unauthorized` (401), `auth_failed` (auth service error), `not_found` (404),
`invalid_request` or `invalid_json` (400), `body_too_large` (413),
`operation_refused` (422), `not_configured` (503), `internal_error` (500).
An inaccessible brain and a missing brain return the same 404 object. Expected
domain refusals, including missing private sessions, use `operation_refused`.
Responses use `Cache-Control: no-store`. Request bodies are limited to 16 MB and
are parsed only after authentication. Upstream failure details are not returned.

```sh
# TOKEN is an OAuth access token obtained from AuthKit for the MCP resource.
curl -H "Authorization: Bearer $TOKEN" https://brain.mcpbox.dev/api/v1/brains
curl -G -H "Authorization: Bearer $TOKEN" \
  --data-urlencode 'brain=example/notes' --data-urlencode 'query=launch' \
  https://brain.mcpbox.dev/api/v1/search
```

Run checks with `pnpm typecheck` and `pnpm test --maxWorkers=1`. Tests need a
throwaway PostgreSQL database in `DATABASE_URL` and the placeholder auth settings
shown in `.github/workflows/test.yml`. REST tests sign local JWTs and supply a
test JWKS. GitHub and R2 adapters are test doubles; no client repo is changed.

## Hosted brains

With HOSTED_BRAINS_ENABLED=true and HOSTED_BRAINS_DIR set to a folder on a
persistent volume, a signed-in user with no GitHub account can create a
hosted brain with create_brain (MCP), POST /api/v1/brains/hosted (REST), or
the /brains web page. The brain is a bare git repo on that volume; writes
commit directly to the default branch. Owners invite members by email with
invite_member; a viewer reads, an editor writes, and removal takes effect
on the next request. Limits: HOSTED_MAX_BRAINS_PER_USER,
HOSTED_MAX_MEMBERS_PER_BRAIN, HOSTED_MAX_STORAGE_MB_PER_BRAIN and
HOSTED_MAX_PAGE_KB. Production setup: mount the volume, set those variables,
enable email sign-in in WorkOS AuthKit, run pnpm migrate, and schedule the
hosted backup. The production image installs git, and HOSTED_BRAINS_DIR
must be a mounted persistent volume so hosted repos survive a restart.
With the switch off, nothing changes: the hosted, token and upload tools
and routes are not registered.

## Chat upload and tokens

Only with the hosted switch on: a person signed in with WorkOS (not with
a token) can make their own token with create_my_token (MCP) or POST
/api/v1/tokens (REST), list it with list_my_tokens, and revoke it with
revoke_my_token. Token-authenticated calls cannot manage tokens, members
or brains. The sessions CLI can then upload chats with POST
/api/v1/sessions/upload or the upload_sessions tool, with no database
login: the owner is taken from the caller, at most 50 chats and 256 KB
per chat, and a scoped token cannot upload. The direct database mode of
the CLI keeps working unchanged.

## Limits and backups

RATE_LIMIT_PER_MINUTE (default 600) caps REST requests per account, and
RATE_LIMIT_SENSITIVE_PER_MINUTE caps token creation, invites, uploads and
brain creation on REST and MCP. MAX_TOKENS_PER_USER and
CHAT_STORAGE_MAX_BYTES_PER_OWNER cap tokens and chat storage per person.
Hosted caps are in the Hosted brains section above. Back up hosted brains
with pnpm backup-hosted <dir> on a schedule (cron or Dokploy); with R2
set, the same run also uploads to R2_BACKUP_BUCKET (else R2_BUCKET) under
_backups/<date>/, a prefix no brain id can claim. Restore with
pnpm restore-hosted <dir> or pnpm restore-hosted --from-r2 <date> into an
empty database with HOSTED_BRAINS_DIR on a fresh volume; it reindexes and
restores token rows. The restore path is covered by
test/hosted-backup.test.ts, which deletes the repo and the rows and
restores both.

### Pokebots sign-in

Set `POKEBOTS_INTEGRATION_PUBLIC_KEY` to the account API's public RSA PEM to
accept short-lived Pokebots credentials at `/mcp` and `/api/v1`. The account
service can include a verified WorkOS link. Brain checks the link issuer
against its own WorkOS issuer and checks that the WorkOS user still exists.
Brain and session permissions apply to that existing WorkOS ID. A Pokebots
account without a link can sign in, and its resource list includes only
resources permitted for its own account.

## License

MIT. See [LICENSE](LICENSE).
