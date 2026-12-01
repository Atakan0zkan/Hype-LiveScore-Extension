import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import {
  createGitHub, evaluateChecks, evaluateFiles, runAutomerge, DEPENDABOT,
} from "../tools/dependabot-automerge.mjs";

const read = path => readFile(new URL(`../${path}`, import.meta.url), "utf8");
const SHA = "a".repeat(40);
const pass = (name, id = 1) => ({ id, name, status: "completed", conclusion: "success" });
const greenChecks = () => [pass("offline-tests"), pass("e2e"), pass("Workers Builds: live-score-football"),
  { id: 2, name: "live-smoke", status: "completed", conclusion: "skipped" }];
const pull = (number, overrides = {}) => ({
  number, title: `bump ${number}`, draft: false, user: { login: DEPENDABOT },
  base: { ref: "main", repo: { full_name: "o/r" } }, head: { sha: SHA, repo: { full_name: "o/r" } }, ...overrides,
});

// In-memory GitHub API: routes are matched on the path without query string.
function fakeGitHub(state = {}) {
  const calls = [];
  const s = {
    mainRuns: [{ head_branch: "main", event: "push", conclusion: "success", html_url: "run" }],
    pulls: [pull(14)], commits: [{ author: { login: DEPENDABOT } }],
    files: [{ filename: "package.json" }, { filename: "package-lock.json" }],
    checks: greenChecks(), detail: { state: "open", head: { sha: SHA }, mergeable: true, mergeable_state: "clean" },
    comparison: { ahead_by: 0, files: [] }, comments: [], ...state,
  };
  const route = (method, path) => {
    const bare = path.split("?")[0];
    calls.push(`${method} ${bare}`);
    if (bare.startsWith("/actions/workflows/")) return { workflow_runs: s.mainRuns };
    if (bare === "/pulls") return s.pulls;
    if (/^\/pulls\/\d+\/commits$/.test(bare)) return s.commits;
    if (/^\/pulls\/\d+\/files$/.test(bare)) return s.files;
    if (/^\/commits\/[a-f0-9]+\/check-runs$/.test(bare)) return { check_runs: s.checks };
    if (/^\/pulls\/\d+$/.test(bare)) return s.detail;
    if (bare.startsWith("/compare/")) return s.comparison;
    if (/^\/issues\/\d+\/comments$/.test(bare)) return method === "POST" ? {} : s.comments;
    if (/^\/pulls\/\d+\/merge$/.test(bare)) return { merged: true, sha: "b".repeat(40) };
    throw new Error(`unexpected ${method} ${bare}`);
  };
  return {
    calls,
    request: async (path, { method = "GET" } = {}) => route(method, path),
    list: async (path, key) => { const data = route("GET", path); return key ? data[key] : data; },
  };
}
const quiet = () => {};

describe("Dependabot auto-merge", () => {
  it("requires both test jobs and rejects any failing or running check", () => {
    assert.deepEqual(evaluateChecks(greenChecks()), { ok: true });
    assert.equal(evaluateChecks([pass("offline-tests")]).ok, false);
    assert.equal(evaluateChecks([...greenChecks(), { id: 9, name: "e2e", status: "in_progress" }]).ok, false);
    assert.equal(evaluateChecks([...greenChecks(), { id: 9, name: "lint", status: "completed", conclusion: "failure" }]).ok, false);
    // A newer successful re-run replaces an older failure of the same check.
    assert.equal(evaluateChecks([{ id: 1, name: "e2e", status: "completed", conclusion: "failure" },
      pass("offline-tests"), pass("e2e", 5)]).ok, true);
  });

  it("accepts only dependency files, and workflow files only with the dedicated token", () => {
    assert.equal(evaluateFiles([{ filename: "package-lock.json" }], { canMergeWorkflows: false }).ok, true);
    const workflow = [{ filename: ".github/workflows/daily-test.yml" }];
    assert.match(evaluateFiles(workflow, { canMergeWorkflows: false }).reason, /DEPENDABOT_MERGE_TOKEN/);
    assert.equal(evaluateFiles(workflow, { canMergeWorkflows: true }).ok, true);
    assert.equal(evaluateFiles([{ filename: "worker/index.js" }], { canMergeWorkflows: true }).ok, false);
    assert.equal(evaluateFiles([], { canMergeWorkflows: true }).ok, false);
  });

  it("merges one green Dependabot pull request against its tested head", async () => {
    const gh = fakeGitHub({ pulls: [pull(14), pull(15)] });
    const result = await runAutomerge({ gh, log: quiet });
    assert.equal(result.merged.number, 14);
    assert.equal(gh.calls.filter(call => call.endsWith("/merge")).length, 1);
  });

  it("does not merge while main is red or has never been validated", async () => {
    for (const mainRuns of [[{ head_branch: "main", event: "schedule", conclusion: "failure", html_url: "x" }], []]) {
      const gh = fakeGitHub({ mainRuns });
      assert.equal((await runAutomerge({ gh, log: quiet })).merged, null);
      assert.ok(!gh.calls.some(call => call.startsWith("GET /pulls")));
    }
  });

  it("ignores cancelled and pull request runs when judging main", async () => {
    const gh = fakeGitHub({ mainRuns: [
      { head_branch: "main", event: "push", conclusion: "cancelled" },
      { head_branch: "main", event: "pull_request", conclusion: "failure" },
      { head_branch: "main", event: "workflow_dispatch", conclusion: "success" }] });
    assert.equal((await runAutomerge({ gh, log: quiet })).merged.number, 14);
  });

  it("skips pull requests with foreign commits, pending checks or unknown mergeability", async () => {
    const cases = [
      { commits: [{ author: { login: DEPENDABOT } }, { author: { login: "someone" } }] },
      { checks: [pass("offline-tests"), { id: 3, name: "e2e", status: "queued" }] },
      { detail: { state: "open", head: { sha: SHA }, mergeable: null, mergeable_state: "unknown" } },
      { detail: { state: "open", head: { sha: "c".repeat(40) }, mergeable: true } },
      { pulls: [pull(14, { draft: true })] },
      { pulls: [pull(14, { head: { sha: SHA, repo: { full_name: "fork/r" } } })] },
    ];
    for (const state of cases) {
      const gh = fakeGitHub(state);
      assert.equal((await runAutomerge({ gh, log: quiet })).merged, null, JSON.stringify(state));
      assert.ok(!gh.calls.some(call => call.endsWith("/merge")));
    }
  });

  it("leaves semver-major updates to the weekly Claude review", async () => {
    const message = "chore(deps): bump happy-dom from 21.0.4 to 22.0.0\n\n---\nupdated-dependencies:\n" +
      "- dependency-name: happy-dom\n  dependency-version: 22.0.0\n  dependency-type: direct:development\n" +
      "  update-type: version-update:semver-major\n...\n";
    const gh = fakeGitHub({ commits: [{ author: { login: DEPENDABOT }, commit: { message } }] });
    const result = await runAutomerge({ gh, log: quiet });
    assert.equal(result.merged, null);
    assert.match(result.skipped[0].reason, /semver-major/);
    const minor = fakeGitHub({ commits: [{ author: { login: DEPENDABOT },
      commit: { message: message.replace("semver-major", "semver-minor") } }] });
    assert.equal((await runAutomerge({ gh: minor, log: quiet })).merged.number, 14);
  });

  it("merges a branch behind main only when main did not touch the same files", async () => {
    const unrelated = fakeGitHub({ comparison: { ahead_by: 2, files: [{ filename: "README.md" }] } });
    assert.equal((await runAutomerge({ gh: unrelated, log: quiet })).merged.number, 14);

    const overlapping = fakeGitHub({ comparison: { ahead_by: 1, files: [{ filename: "package-lock.json" }] } });
    assert.equal((await runAutomerge({ gh: overlapping, canRequestRebase: true, log: quiet })).merged, null);
    assert.ok(overlapping.calls.includes("POST /issues/14/comments"));

    const alreadyAsked = fakeGitHub({ comparison: { ahead_by: 1, files: [{ filename: "package-lock.json" }] },
      comments: [{ body: `@dependabot rebase\n\n<!-- hype-automerge-rebase:${SHA} -->` }] });
    await runAutomerge({ gh: alreadyAsked, canRequestRebase: true, log: quiet });
    assert.ok(!alreadyAsked.calls.includes("POST /issues/14/comments"));
  });

  it("does not merge in a dry run", async () => {
    const gh = fakeGitHub();
    assert.equal((await runAutomerge({ gh, dryRun: true, log: quiet })).merged.number, 14);
    assert.ok(!gh.calls.some(call => call.endsWith("/merge")));
  });

  it("validates its configuration and surfaces API errors without response bodies", async () => {
    assert.throws(() => createGitHub({ repository: "o/r", token: "" }));
    assert.throws(() => createGitHub({ repository: "bad repo", token: "t" }));
    const gh = createGitHub({ repository: "o/r", token: "t",
      fetchImpl: async () => new Response("secret body", { status: 502 }) });
    await assert.rejects(gh.request("/pulls?state=open"), error =>
      error.message === "GitHub API GET /pulls returned HTTP 502");
  });

  it("keeps the workflow metadata-only, pinned and limited to upstream", async () => {
    const text = await read(".github/workflows/dependabot-automerge.yml");
    for (const match of text.matchAll(/^\s*- uses:\s+([^\s#]+)/gm)) assert.match(match[1], /@[a-f0-9]{40}$/);
    assert.match(text, /persist-credentials: false/);
    assert.match(text, /ref: main/);
    assert.match(text, /github.repository_id == '1289871978'/);
    assert.ok(!text.includes("pull_request_target"));
    assert.ok(!text.includes("head_sha"), "never checks out the pull request head");
    assert.ok(!/npm (ci|install)/.test(text), "never installs dependencies from a pull request");
    assert.match(text, /workflows: \[Daily tests\]/);
    assert.match(text, /gh workflow run daily-test.yml --ref main/);
    const daily = await read(".github/workflows/daily-test.yml");
    assert.match(daily, /github.event_name == 'push' \|\| github.event_name == 'workflow_dispatch'/);
  });

  it("delays fresh releases before they can be merged automatically", async () => {
    const config = await read(".github/dependabot.yml");
    assert.equal((config.match(/cooldown:/g) || []).length, 2);
    assert.match(config, /semver-major-days: 7/);
  });
});
