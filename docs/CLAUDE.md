# Conventions

- pnpm workspaces, Node 22, ESM only, TypeScript strict. No CommonJS.
- Do not add dependencies. The approved list is in docs/BUILD-MANIFEST.md section 1.
- Validate every external input with Zod at the boundary. Never cast.
- Worker owns all Graph mutations and all LLM calls. apps/web never imports @anthropic-ai/sdk.
- Database access: `postgres` (porsager) only. No ORM. No supabase-js.
- Web queries run as role app_web with `set local app.user_id`. RLS is load-bearing.
- Never log message bodies, subjects, addresses, tokens, or draft text.
- Every queue task must be idempotent and use a job_key.
- Migrations are forward-only. Never edit a merged migration.
- Prompts live in apps/worker/src/llm/prompts/ and are versioned. Never edit in place; add a version.
- Run `pnpm check` (typecheck, lint, test) before declaring a task complete.
