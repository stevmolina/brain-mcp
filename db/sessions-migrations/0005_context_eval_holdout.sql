-- A held-out case is scored in its own row and its failures are never printed:
-- tuning on it would make the number meaningless (AGENTS.md, Evaluation).
alter table brain_mcp.context_eval_cases add column if not exists holdout boolean not null default false;
