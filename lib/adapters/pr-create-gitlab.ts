/**
 * GitLab `pr_create` adapter implementation.
 *
 * Lifted from `handlers/pr_create.ts` per Story 1.3. Mirrors `pr-create-github.ts`
 * — the handler dispatches to either depending on cwd platform.
 *
 * GitLab divergences from the GitHub flow:
 * - The MR is created with `glab api --method POST projects/<encoded>/merge_requests`
 *   (#624), not the `glab mr create` porcelain, which once exited 0 and created
 *   nothing. The POST's own response carries the IID + web_url; a 0-exit response
 *   without an IID is a failure. Only the idempotent "already exists" path
 *   re-fetches, via `glab api projects/<encoded>/merge_requests?source_branch=<head>`
 *   (was `glab mr view <head> -F json` until #383, but `-F` is not a valid flag
 *   on any glab subcommand in 1.36.0; see the `lib/gitlab-api.ts` header comment
 *   for the broader rationale).
 * - `glab api projects/<encoded>` for default branch (no `--jq` flag — parse
 *   the JSON in-process).
 */

import { execSync } from 'child_process';
import { runArgv } from '../shared/error-norm.js';
import { resolveDefaultBranchGitlabSync } from './resolve-default-branch-gitlab.js';
import { resolveGitlabSelfIdSync } from './resolve-gitlab-self.js';
import { selfAssignLinkedIssuesGitlab, withLinkedAssign } from './self-assign-linked-issues.js';
import type {
  AdapterResult,
  PrCreateArgs,
  PrCreateResponse,
} from './types.js';

function projectDir(): string {
  return process.env.CLAUDE_PROJECT_DIR ?? process.cwd();
}

function getCurrentBranch(cwd: string): string {
  const result = runArgv(['git', 'branch', '--show-current'], cwd);
  if (result.exitCode !== 0) {
    throw new Error(`git branch --show-current failed: ${result.stderr.trim()}`);
  }
  return result.stdout.trim();
}

function projectSlugEncoded(repo: string | undefined): string {
  return repo !== undefined ? repo.replace(/\//g, '%2F') : ':id';
}

function fetchOpenedMrBySourceBranch(
  head: string,
  cwd: string,
  repo: string | undefined,
): PrCreateResponse | null {
  // `glab api projects/.../merge_requests?source_branch=<head>&state=opened`
  // — the only reliable way to get JSON for an MR by source branch in
  // glab 1.36.0. Replaces the broken `glab mr view <head> -F json` (#383).
  const project = projectSlugEncoded(repo);
  const query = `source_branch=${encodeURIComponent(head)}&state=opened`;
  const result = runArgv(['glab', 'api', `projects/${project}/merge_requests?${query}`], cwd);
  if (result.exitCode !== 0 || result.stdout.trim().length === 0) return null;
  try {
    const arr = JSON.parse(result.stdout) as Array<{
      iid: number;
      web_url: string;
      state: string;
      source_branch: string;
      target_branch: string;
    }>;
    const mr = arr.find((m) => m.state === 'opened');
    if (!mr) return null;
    return {
      number: mr.iid,
      url: mr.web_url,
      state: 'open',
      head: mr.source_branch,
      base: mr.target_branch,
      created: false,
    };
  } catch {
    return null;
  }
}

/** A title GitLab already reads as a draft: `Draft:`/`WIP:`, `[Draft]`, `(Draft)`. */
const DRAFT_TITLE = /^\s*(?:(?:draft|wip)\s*:|\[\s*(?:draft|wip)\s*\]|\(\s*(?:draft|wip)\s*\))/i;

/** The MR the create call returned: an integer iid is required, the rest is read when present. */
function parseCreatedMr(stdout: string): {
  iid: number;
  web_url: string;
  source_branch?: string;
  target_branch?: string;
} | null {
  try {
    const mr = JSON.parse(stdout) as Record<string, unknown>;
    if (typeof mr.iid !== 'number' || !Number.isInteger(mr.iid)) return null;
    return {
      iid: mr.iid,
      web_url: typeof mr.web_url === 'string' ? mr.web_url : '',
      source_branch: typeof mr.source_branch === 'string' ? mr.source_branch : undefined,
      target_branch: typeof mr.target_branch === 'string' ? mr.target_branch : undefined,
    };
  } catch {
    return null;
  }
}

function lookupGitlabMr(
  head: string,
  cwd: string,
  repo: string | undefined,
): PrCreateResponse | null {
  return fetchOpenedMrBySourceBranch(head, cwd, repo);
}

export async function prCreateGitlab(
  args: PrCreateArgs,
): Promise<AdapterResult<PrCreateResponse>> {
  try {
    const cwd = args.cwd ?? projectDir();
    const head = args.head ?? getCurrentBranch(cwd);
    const base = args.base && args.base.length > 0
      ? args.base
      : resolveDefaultBranchGitlabSync(args.repo, cwd);

    // Create through the REST API, not the `glab mr create` porcelain (#624).
    // The porcelain once exited 0 and created nothing for a rework branch whose
    // earlier MR had merged (claudecode-workflow #1545), leaving no MR and no
    // error text to act on. The API either returns the new MR (with its iid) or
    // an error body, and it creates whenever no OPEN MR exists for the source
    // branch. The project rides in the URL (`:id` resolves from the cwd's
    // remote when no repo is given), so there is no `-R`.
    const project = projectSlugEncoded(args.repo);
    // GitLab models a draft as the `Draft: ` title prefix.
    const title =
      args.draft && !DRAFT_TITLE.test(args.title) ? `Draft: ${args.title}` : args.title;
    const createCmd = [
      'glab', 'api', '--method', 'POST', `projects/${project}/merge_requests`,
      '--raw-field', `source_branch=${head}`,
      '--raw-field', `target_branch=${base}`,
      '--raw-field', `title=${title}`,
      '--raw-field', `description=${args.body}`,
    ];
    // Self-assign at creation (#577). The API takes `assignee_id` (a number), so
    // resolve the current user's id first. Non-fatal: if resolution returns null
    // (unauthed/offline), the MR is created unassigned rather than failing — a
    // comfort must never block the create.
    const selfId = resolveGitlabSelfIdSync(cwd);
    if (selfId !== null) createCmd.push('--raw-field', `assignee_id=${selfId}`);

    const result = runArgv(createCmd, cwd);
    // `glab api` can exit 0 on an HTTP error and print the error body (#502), so
    // a success is decided by the response carrying an MR (an integer iid), never
    // by the exit code alone.
    const created = result.exitCode === 0 ? parseCreatedMr(result.stdout) : null;
    if (created === null) {
      const out = `${result.stderr}\n${result.stdout}`.trim();
      // runArgv's stderr falls back to "Command failed: <the whole command>" when
      // the process wrote none, and that echo carries the title and description.
      // Match the duplicate text only outside the echo, so an MR body that says
      // "already exists" cannot send an unrelated failure down the duplicate path.
      const theirs = `${result.stderr.startsWith('Command failed:') ? '' : result.stderr}\n${result.stdout}`;
      // GitLab answers 409 "Another open merge request already exists for this
      // source branch" on a duplicate (on either exit path). Treat as the
      // idempotent path: look up + return the existing OPEN MR.
      if (theirs.toLowerCase().includes('already exists')) {
        const existing = lookupGitlabMr(head, cwd, args.repo);
        if (existing) return { ok: true, data: existing };
        return {
          ok: false,
          code: 'mr_exists_lookup_failed',
          error: `merge request create: an open MR already exists for branch '${head}' but could not be found via lookup`,
        };
      }
      if (result.exitCode !== 0) {
        return {
          ok: false,
          code: 'glab_mr_create_failed',
          error: `glab api merge request create failed: ${out}`,
        };
      }
      // Exit 0 with no MR in the response: there is nothing to report created,
      // so this is a failure, never a success (#624). The body is GitLab's own
      // message when it refused.
      return {
        ok: false,
        code: 'glab_mr_create_no_iid',
        error: `glab api merge request create for source_branch=${head} exited 0 but its response carried no merge request iid; no MR was reported created (response: ${out.slice(0, 300) || 'empty'})`,
      };
    }
    const found: PrCreateResponse = {
      number: created.iid,
      url: created.web_url,
      state: 'open',
      head: created.source_branch ?? head,
      base: created.target_branch ?? base,
      created: false,
    };
    // Additively self-assign the author to the issues this MR closes (#578).
    // Non-fatal — the MR already exists; a failed assign is a warning, not an error.
    const linked = selfAssignLinkedIssuesGitlab(args.body, cwd, args.repo);
    return {
      ok: true,
      data: withLinkedAssign({ ...found, created: true }, linked),
    };
  } catch (err) {
    return {
      ok: false,
      code: 'unexpected_error',
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

// See pr-create-github.ts for the rationale.
void execSync;
