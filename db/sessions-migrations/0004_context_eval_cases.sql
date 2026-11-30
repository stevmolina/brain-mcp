-- Labeled questions for scoring the `context` tool (scripts/eval-context.ts).
-- They name real clients, people and machines, so they live here, next to the
-- chat search cases, and never in this public repository. The source of truth
-- is a private brain file (evals/context/questions.jsonl); `--load` copies it in.
create table if not exists brain_mcp.context_eval_cases (
  owner      text not null,
  id         text not null,
  category   text not null,
  question   text not null,
  -- The folder the agent asks from; passed to `context` as its cwd hint.
  cwd        text,
  -- The brain that should hold the answer.
  brain      text,
  -- Case-insensitive patterns the right answer must contain, all of them.
  must       text[] not null default '{}',
  -- Patterns of a known stale or wrong answer.
  must_not   text[] not null default '{}',
  -- The brain page that should hold the fact; null when it must be checked live.
  page       text,
  -- For live-state questions: the system to check. The right context says so.
  live_check text,
  -- missing, stale or conflict when the brain did not hold the truth when written.
  gap        text,
  source     text,
  note       text,
  created_at timestamptz not null default now(),
  primary key (owner, id)
);
