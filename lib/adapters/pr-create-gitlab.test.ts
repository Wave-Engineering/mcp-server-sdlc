import { describe, test, expect, beforeEach } from 'bun:test';
import {
  installChildProcessMock,
  onExec,
  resetExecMock,
  execCalls,
  mockExecSync,
} from '../test-support/mock-child-process.ts';
import type { AdapterResult, PrCreateResponse } from './types.ts';

// Subprocess-boundary tests for the GitLab pr_create adapter (R-15).
// Integration-level coverage stays in tests/pr_create.test.ts.
//
// The MR is created through `glab api --method POST .../merge_requests` (#624),
// not the `glab mr create` porcelain: the POST's own response carries the iid.

interface ThrowableError extends Error {
  stderr?: string;
  stdout?: string;
  status?: number;
}

function unquote(cmd: string): string {
  return cmd.replace(/'([^']*)'/g, '$1');
}

installChildProcessMock();

const { prCreateGitlab } = await import('./pr-create-gitlab.ts');

// Narrow AdapterResult into the success branch — throws if it's an error or
// platform_unsupported variant. Lets test bodies access `.data` directly.
function expectOk(
  r: AdapterResult<PrCreateResponse>,
): asserts r is { ok: true; data: PrCreateResponse } {
  if (!('ok' in r) || !r.ok) {
    throw new Error(`expected ok result, got ${JSON.stringify(r)}`);
  }
}

function expectErr(
  r: AdapterResult<PrCreateResponse>,
): asserts r is { ok: false; error: string; code: string } {
  if (!('ok' in r) || r.ok) {
    throw new Error(`expected error result, got ${JSON.stringify(r)}`);
  }
}

function findCall(needle: string): string {
  return execCalls().find((c) => c.includes(needle) || unquote(c).includes(needle)) ?? '';
}

function optsForCall(needle: string): { cwd?: string } | undefined {
  const idx = execCalls().findIndex((c) => c.includes(needle) || unquote(c).includes(needle));
  return idx >= 0
    ? (mockExecSync.mock.calls[idx]?.[1] as { cwd?: string } | undefined)
    : undefined;
}

/** A GitLab MR as the create endpoint (and the list endpoint) return it. */
function mrJson(iid: number, source: string, target: string, url = `https://gitlab.com/o/r/-/merge_requests/${iid}`) {
  return JSON.stringify({ iid, web_url: url, state: 'opened', source_branch: source, target_branch: target });
}

const POST = 'glab api --method POST';

beforeEach(() => {
  resetExecMock();
});

describe('prCreateGitlab — subprocess boundary', () => {
  test('creates through the REST API; argv shape (happy path)', async () => {
    onExec('git branch --show-current', 'feature/gl\n');
    // The current user, for assignee_id (#577): the API takes an id.
    onExec('glab api /user', JSON.stringify({ username: 'bj-bots', id: 4242 }));
    onExec(POST, mrJson(9, 'feature/gl', 'main'));

    const result = await prCreateGitlab({ title: 'a title', body: 'a body', base: 'main' });

    expectOk(result);
    expect(result.data.number).toBe(9);
    expect(result.data.created).toBe(true);

    const createCall = findCall(POST);
    expect(unquote(createCall)).toContain('projects/:id/merge_requests');
    expect(unquote(createCall)).toContain('--raw-field source_branch=feature/gl');
    expect(unquote(createCall)).toContain('--raw-field target_branch=main');
    expect(unquote(createCall)).toContain('--raw-field title=a title');
    expect(unquote(createCall)).toContain('--raw-field description=a body');
    // Self-assign at creation (#577): the resolved numeric id.
    expect(unquote(createCall)).toContain('--raw-field assignee_id=4242');
    expect(unquote(createCall)).not.toContain('Draft:');

    // #624: the porcelain is gone, and the response is not re-fetched.
    expect(execCalls().some((c) => unquote(c).includes('glab mr create'))).toBe(false);
    expect(execCalls().some((c) => c.includes('merge_requests?source_branch'))).toBe(false);
    // Regression guard for #383: never `glab mr view -F json`.
    expect(execCalls().some((c) => c.includes('mr view') && c.includes('-F'))).toBe(false);
  });

  test('assignee omitted (not fatal) when glab api /user fails (#577)', async () => {
    onExec('git branch --show-current', 'feature/solo\n');
    // No `glab api /user` stub → unmatched → the id resolves to null. The MR
    // must still be created, just without assignee_id.
    onExec(POST, mrJson(30, 'feature/solo', 'main'));

    const result = await prCreateGitlab({ title: 't', body: 'b', base: 'main' });
    expectOk(result);
    expect(unquote(findCall(POST))).not.toContain('assignee_id');
    expect(result.data.number).toBe(30);
  });

  test('assignee omitted when the /user response carries no numeric id', async () => {
    onExec('git branch --show-current', 'feature/noid\n');
    onExec('glab api /user', JSON.stringify({ username: 'bj-bots' }));
    onExec(POST, mrJson(31, 'feature/noid', 'main'));

    const result = await prCreateGitlab({ title: 't', body: 'b', base: 'main' });
    expectOk(result);
    expect(unquote(findCall(POST))).not.toContain('assignee_id');
  });

  test('self-assigns linked Closes #N issues on MR create (#578)', async () => {
    onExec('git branch --show-current', 'fix/9-y\n');
    onExec('glab api /user', JSON.stringify({ username: 'bj-bots', id: 7 }));
    onExec('glab issue update 12', 'ok\n');
    onExec(POST, mrJson(40, 'fix/9-y', 'main'));

    const result = await prCreateGitlab({ title: 't', body: 'Closes #12', base: 'main' });
    expectOk(result);
    expect(result.data.linked_issues_assigned).toEqual([12]);
    const upd = execCalls().find((c) => c.includes("'glab' 'issue' 'update' '12'")) ?? '';
    expect(upd).toContain("'--assignee' '+bj-bots'");
  });

  test('runs glab in args.cwd when supplied (#453)', async () => {
    onExec('git branch --show-current', 'feature/rooted\n');
    onExec(POST, mrJson(21, 'feature/rooted', 'main'));

    await prCreateGitlab({ title: 't', body: 'b', base: 'main', cwd: '/work/tree' });
    expect(optsForCall('git branch --show-current')?.cwd).toBe('/work/tree');
    expect(optsForCall(POST)?.cwd).toBe('/work/tree');
  });

  test('parses the POST response into PrCreateResponse', async () => {
    onExec('git branch --show-current', 'feature/y\n');
    onExec(POST, mrJson(12, 'feature/y', 'develop'));

    const result = await prCreateGitlab({ title: 't', body: 'b', base: 'develop' });
    expectOk(result);
    expect(result.data).toEqual({
      number: 12,
      url: 'https://gitlab.com/o/r/-/merge_requests/12',
      state: 'open',
      head: 'feature/y',
      base: 'develop',
      created: true,
    });
  });

  test('a source branch whose only existing MR is merged gets a NEW MR (#624)', async () => {
    // The #1545 shape: flight branch with an earlier merged MR. The create
    // never consults earlier MRs; it POSTs and returns the new MR's iid.
    onExec('git branch --show-current', 'chore/44-P2W1-flight\n');
    onExec(POST, mrJson(51, 'chore/44-P2W1-flight', 'kahuna/25-P2W1'));

    const result = await prCreateGitlab({
      title: 'rework',
      body: 'b',
      base: 'kahuna/25-P2W1',
      repo: 'o/r',
    });
    expectOk(result);
    expect(result.data.number).toBe(51);
    expect(result.data.created).toBe(true);
    expect(execCalls().filter((c) => unquote(c).includes(POST)).length).toBe(1);
    expect(execCalls().some((c) => unquote(c).includes('glab mr create'))).toBe(false);
  });

  test('a 0-exit POST whose response has no integer iid is ok:false, never success (#624)', async () => {
    onExec('git branch --show-current', 'feature/ghost\n');
    onExec(POST, JSON.stringify({ message: 'created' }));

    const result = await prCreateGitlab({ title: 't', body: 'b', base: 'main' });
    expectErr(result);
    expect(result.code).toBe('glab_mr_create_no_iid');
    expect(result.error).toContain('source_branch=feature/ghost');
  });

  test('a 0-exit POST with an unparseable response is ok:false (#624)', async () => {
    onExec('git branch --show-current', 'feature/blank\n');
    onExec(POST, '');

    const result = await prCreateGitlab({ title: 't', body: 'b', base: 'main' });
    expectErr(result);
    expect(result.code).toBe('glab_mr_create_no_iid');
  });

  test('glab api exits 0 on an HTTP error (#502): the error body is surfaced, not a success (#624)', async () => {
    onExec('git branch --show-current', 'feature/forbidden\n');
    onExec(POST, JSON.stringify({ message: '403 Forbidden' }));

    const result = await prCreateGitlab({ title: 't', body: 'b', base: 'main' });
    expectErr(result);
    expect(result.code).toBe('glab_mr_create_no_iid');
    expect(result.error).toContain('403 Forbidden');
  });

  test('a 409 "already exists" body on exit 0 still takes the idempotent path', async () => {
    onExec('git branch --show-current', 'feature/dup0\n');
    onExec('merge_requests?source_branch', JSON.stringify([
      {
        iid: 78,
        web_url: 'https://gitlab.com/o/r/-/merge_requests/78',
        state: 'opened',
        source_branch: 'feature/dup0',
        target_branch: 'main',
      },
    ]));
    onExec(POST, JSON.stringify({ message: ['Another open merge request already exists for this source branch: !78'] }));

    const result = await prCreateGitlab({ title: 't', body: 'b', base: 'main' });
    expectOk(result);
    expect(result.data.number).toBe(78);
    expect(result.data.created).toBe(false);
  });

  test('a string iid is not an iid (#624)', async () => {
    onExec('git branch --show-current', 'feature/str\n');
    onExec(POST, JSON.stringify({ iid: '12', web_url: 'https://x' }));

    const result = await prCreateGitlab({ title: 't', body: 'b', base: 'main' });
    expectErr(result);
    expect(result.code).toBe('glab_mr_create_no_iid');
  });

  test('returns AdapterResult{ok:false, code} on API failure (not thrown)', async () => {
    onExec('git branch --show-current', 'feature/z\n');
    onExec(POST, () => {
      const err = new Error('glab: 401 Unauthorized') as ThrowableError;
      err.stderr = 'glab: 401 Unauthorized';
      err.status = 1;
      throw err;
    });

    const result = await prCreateGitlab({ title: 't', body: 'b', base: 'main' });
    expectErr(result);
    expect(result.code).toBe('glab_mr_create_failed');
    expect(result.error).toContain('401 Unauthorized');
  });

  test('idempotent path: 409 "already exists" → looks up the OPEN MR and returns created:false', async () => {
    onExec('git branch --show-current', 'feature/dup\n');
    onExec('merge_requests?source_branch', JSON.stringify([
      {
        iid: 77,
        web_url: 'https://gitlab.com/o/r/-/merge_requests/77',
        state: 'opened',
        source_branch: 'feature/dup',
        target_branch: 'main',
      },
    ]));
    onExec(POST, () => {
      const err = new Error('409 Conflict') as ThrowableError;
      err.stderr = 'glab: 409 {message: ["Another open merge request already exists for this source branch: !77"]}';
      err.status = 1;
      throw err;
    });

    const result = await prCreateGitlab({ title: 't', body: 'b', base: 'main' });
    expectOk(result);
    expect(result.data.number).toBe(77);
    expect(result.data.created).toBe(false);
    // The lookup asks for OPENED MRs only: a merged MR is never the flight's.
    expect(findCall('merge_requests?source_branch')).toContain('state=opened');
  });

  test('409 "already exists" with no opened MR found is mr_exists_lookup_failed', async () => {
    onExec('git branch --show-current', 'feature/dup2\n');
    onExec('merge_requests?source_branch', JSON.stringify([]));
    onExec(POST, () => {
      const err = new Error('409') as ThrowableError;
      err.stderr = 'Another open merge request already exists for this source branch';
      err.status = 1;
      throw err;
    });

    const result = await prCreateGitlab({ title: 't', body: 'b', base: 'main' });
    expectErr(result);
    expect(result.code).toBe('mr_exists_lookup_failed');
  });

  test('the project rides in the URL, URL-encoded; no -R flag when args.repo is provided', async () => {
    onExec('git branch --show-current', 'feature/cross\n');
    onExec(POST, mrJson(5, 'feature/cross', 'main', 'https://gitlab.com/Org/Other/-/merge_requests/5'));

    await prCreateGitlab({ title: 't', body: 'b', base: 'main', repo: 'Org/Other' });
    const create = unquote(findCall(POST));
    expect(create).toContain('projects/Org%2FOther/merge_requests');
    expect(create).not.toContain(' -R ');
  });

  test('default-branch resolution via glab api projects/<encoded> when args.base undefined', async () => {
    onExec('git branch --show-current', 'feature/no-base\n');
    // Registered FIRST so the POST doesn't fall through to the default-branch matcher.
    onExec(POST, mrJson(33, 'feature/no-base', 'main', 'https://gitlab.com/Org/Repo/-/merge_requests/33'));
    onExec('glab api projects/', JSON.stringify({ default_branch: 'main' }));

    const result = await prCreateGitlab({ title: 't', body: 'b', repo: 'Org/Repo' });
    expectOk(result);

    const probe = findCall('glab api projects/Org%2FRepo');
    // GitLab requires URL-encoded slug
    expect(probe).toContain('Org%2FRepo');
    // Confirm the resolved branch flowed into the create.
    expect(unquote(findCall(POST))).toContain('--raw-field target_branch=main');
  });

  test('nested GitLab group path is URL-encoded in the API path (#290)', async () => {
    // Regression guard: the deep group path
    // `example-group/internal/tools/orion/orion-portal-ui`
    // (4 `/` levels) was the exact case that motivated #290's regex fix.
    // The adapter must URL-encode every `/` (→ `%2F`) in the project segment.
    const repo = 'example-group/internal/tools/orion/orion-portal-ui';
    onExec('git branch --show-current', 'feature/nested\n');
    onExec(POST, mrJson(42, 'feature/nested', 'main', `https://gitlab.com/${repo}/-/merge_requests/42`));

    const result = await prCreateGitlab({ title: 't', body: 'b', base: 'main', repo });
    expectOk(result);
    expect(result.data.number).toBe(42);

    const create = unquote(findCall(POST));
    const encoded = repo.replace(/\//g, '%2F');
    expect(create).toContain(`projects/${encoded}/merge_requests`);
    // Belt-and-suspenders: count the encoded separators to make sure no
    // `/` leaked into the api path (which would split the URL segments).
    expect((encoded.match(/%2F/g) ?? []).length).toBe(4);
  });

  test('a draft create sends the "Draft: " title prefix (once)', async () => {
    onExec('git branch --show-current', 'feature/d\n');
    onExec(POST, mrJson(60, 'feature/d', 'main'));

    await prCreateGitlab({ title: 'work in progress', body: 'b', base: 'main', draft: true });
    expect(unquote(findCall(POST))).toContain('--raw-field title=Draft: work in progress');

    resetExecMock();
    onExec('git branch --show-current', 'feature/d\n');
    onExec(POST, mrJson(61, 'feature/d', 'main'));
    await prCreateGitlab({ title: 'Draft: already', body: 'b', base: 'main', draft: true });
    expect(unquote(findCall(POST))).toContain('--raw-field title=Draft: already');
    expect(unquote(findCall(POST))).not.toContain('Draft: Draft:');
  });

  test('titles GitLab already reads as drafts get no second prefix', async () => {
    for (const t of ['WIP: x', '[Draft] x', '(draft) x', 'draft: x']) {
      resetExecMock();
      onExec('git branch --show-current', 'feature/d2\n');
      onExec(POST, mrJson(63, 'feature/d2', 'main'));
      await prCreateGitlab({ title: t, body: 'b', base: 'main', draft: true });
      expect(unquote(findCall(POST))).toContain(`--raw-field title=${t}`);
      expect(unquote(findCall(POST))).not.toContain('Draft: ' + t);
    }
    // a title that merely starts with the word is not a draft marker
    resetExecMock();
    onExec('git branch --show-current', 'feature/d3\n');
    onExec(POST, mrJson(64, 'feature/d3', 'main'));
    await prCreateGitlab({ title: 'Drafting rules', body: 'b', base: 'main', draft: true });
    expect(unquote(findCall(POST))).toContain('--raw-field title=Draft: Drafting rules');
  });

  test('a body that says "already exists" does not turn another failure into the duplicate path', async () => {
    onExec('git branch --show-current', 'feature/echo\n');
    // runArgv's stderr fallback: "Command failed: <whole command>" (the command carries the body).
    onExec(POST, () => {
      const err = new Error(
        "Command failed: 'glab' 'api' '--method' 'POST' '--raw-field' 'description=the 409 already exists answer'",
      ) as ThrowableError;
      err.status = 1; // no stderr: runArgv falls back to err.message
      throw err;
    });
    const result = await prCreateGitlab({ title: 't', body: 'the 409 already exists answer', base: 'main' });
    expectErr(result);
    expect(result.code).toBe('glab_mr_create_failed');
  });

  test('a non-draft create never adds the prefix', async () => {
    onExec('git branch --show-current', 'feature/nd\n');
    onExec(POST, mrJson(62, 'feature/nd', 'main'));

    await prCreateGitlab({ title: 'ready', body: 'b', base: 'main' });
    expect(unquote(findCall(POST))).toContain('--raw-field title=ready');
    expect(unquote(findCall(POST))).not.toContain('Draft:');
  });
});
