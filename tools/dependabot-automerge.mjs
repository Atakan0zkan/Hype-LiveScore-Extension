#!/usr/bin/env node
// Merges at most one green Dependabot pull request per run.
// It never checks out or executes pull request code: every decision is made from
// GitHub API metadata (author, changed files, check results, main branch health).
import { appendFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

export const DEPENDABOT = "dependabot[bot]";
export const REQUIRED_CHECKS = ["offline-tests", "e2e"];
export const VALIDATION_WORKFLOW = "daily-test.yml";
const PACKAGE_FILES = new Set(["package.json", "package-lock.json"]);
const WORKFLOW_FILE = /^\.github\/workflows\/[A-Za-z0-9_.-]+\.ya?ml$/;
const FAILED = new Set(["failure", "timed_out", "cancelled", "action_required", "startup_failure", "stale"]);
const REPOSITORY = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}\/[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/;
const REBASE_MARKER = "hype-automerge-rebase";
const MAJOR_UPDATE = /^\s*update-type:\s*version-update:semver-major\s*$/m;

export function createGitHub({ repository, token, fetchImpl = globalThis.fetch }) {
  if (!token || !REPOSITORY.test(repository || "")) throw new Error("Invalid auto-merge configuration");
  async function request(path, { method = "GET", body } = {}) {
    const response = await fetchImpl(`https://api.github.com/repos/${repository}${path}`, {
      method, redirect: "error", signal: AbortSignal.timeout(15000),
      headers: { Accept: "application/vnd.github+json", Authorization: `Bearer ${token}`,
        "X-GitHub-Api-Version": "2022-11-28", ...(body ? { "Content-Type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (!response.ok) throw new Error(`GitHub API ${method} ${path.split("?")[0]} returned HTTP ${response.status}`);
    return response.status === 204 ? null : response.json();
  }
  async function list(path, key) {
    const items = [];
    for (let page = 1; page <= 10; page++) {
      const separator = path.includes("?") ? "&" : "?";
      const data = await request(`${path}${separator}per_page=100&page=${page}`);
      const batch = key ? data[key] : data;
      if (!Array.isArray(batch)) throw new Error(`Invalid GitHub API list response for ${path.split("?")[0]}`);
      items.push(...batch);
      if (batch.length < 100) break;
    }
    return items;
  }
  return { request, list };
}

// Latest attempt per check name decides; any other failing check also blocks the merge.
export function evaluateChecks(checkRuns) {
  const latest = new Map();
  for (const run of checkRuns) {
    const previous = latest.get(run.name);
    if (!previous || run.id > previous.id) latest.set(run.name, run);
  }
  for (const name of REQUIRED_CHECKS) {
    const run = latest.get(name);
    if (!run) return { ok: false, reason: `required check ${name} has not run yet` };
    if (run.status !== "completed") return { ok: false, reason: `required check ${name} is still running` };
    if (run.conclusion !== "success") return { ok: false, reason: `required check ${name} concluded ${run.conclusion}` };
  }
  for (const run of latest.values()) {
    if (run.status !== "completed") return { ok: false, reason: `check ${run.name} is still running` };
    if (FAILED.has(run.conclusion)) return { ok: false, reason: `check ${run.name} concluded ${run.conclusion}` };
  }
  return { ok: true };
}

export function evaluateFiles(files, { canMergeWorkflows }) {
  if (!files.length) return { ok: false, reason: "pull request changes no files" };
  for (const { filename } of files) {
    if (PACKAGE_FILES.has(filename)) continue;
    if (WORKFLOW_FILE.test(filename)) {
      if (canMergeWorkflows) continue;
      return { ok: false, reason: `${filename} needs the DEPENDABOT_MERGE_TOKEN secret (GITHUB_TOKEN cannot merge workflow changes)` };
    }
    return { ok: false, reason: `unexpected file ${filename}` };
  }
  return { ok: true };
}

export async function mainIsHealthy(gh) {
  const data = await gh.request(`/actions/workflows/${VALIDATION_WORKFLOW}/runs?branch=main&status=completed&per_page=30`);
  const runs = (data.workflow_runs || [])
    .filter(run => run.head_branch === "main" && run.event !== "pull_request" && run.conclusion !== "cancelled");
  if (!runs.length) return { ok: false, reason: "no completed validation run on main" };
  const [latest] = runs;
  return latest.conclusion === "success"
    ? { ok: true }
    : { ok: false, reason: `latest validation on main (${latest.html_url}) concluded ${latest.conclusion}` };
}

async function requestRebase(gh, pr, log) {
  const comments = await gh.list(`/issues/${pr.number}/comments`);
  const marker = `<!-- ${REBASE_MARKER}:${pr.head.sha} -->`;
  if (comments.some(comment => comment.body?.includes(marker))) return;
  await gh.request(`/issues/${pr.number}/comments`, { method: "POST", body: { body: `@dependabot rebase\n\n${marker}` } });
  log(`#${pr.number}: asked Dependabot to rebase onto the current main`);
}

export async function evaluatePullRequest(gh, pr, { canMergeWorkflows, canRequestRebase, log = () => {} }) {
  if (pr.user?.login !== DEPENDABOT || pr.draft || pr.base?.ref !== "main" ||
      pr.head?.repo?.full_name !== pr.base?.repo?.full_name) return { ok: false, reason: "not an eligible Dependabot pull request" };
  const commits = await gh.list(`/pulls/${pr.number}/commits`);
  if (!commits.length || commits.some(commit => commit.author?.login !== DEPENDABOT)) {
    return { ok: false, reason: "contains commits not authored by Dependabot" };
  }
  // Dependabot records the semver level in each commit's metadata block.
  if (commits.some(commit => MAJOR_UPDATE.test(commit.commit?.message || ""))) {
    return { ok: false, reason: "semver-major update: left for the weekly Claude review" };
  }
  const files = await gh.list(`/pulls/${pr.number}/files`);
  const fileCheck = evaluateFiles(files, { canMergeWorkflows });
  if (!fileCheck.ok) return fileCheck;
  const checks = evaluateChecks(await gh.list(`/commits/${pr.head.sha}/check-runs?filter=latest`, "check_runs"));
  if (!checks.ok) return checks;
  const detail = await gh.request(`/pulls/${pr.number}`);
  if (detail.state !== "open" || detail.head?.sha !== pr.head.sha) return { ok: false, reason: "pull request changed during evaluation" };
  if (detail.mergeable !== true) return { ok: false, reason: `not mergeable yet (${detail.mergeable_state})` };
  // A branch behind main was tested against an older main. Merge it only when main
  // has not touched the same files since; otherwise wait for Dependabot to rebase.
  const comparison = await gh.request(`/compare/${pr.head.sha}...main`);
  if (comparison.ahead_by > 0) {
    const changed = new Set(files.map(file => file.filename));
    const overlap = (comparison.files || []).filter(file => changed.has(file.filename)).map(file => file.filename);
    if (overlap.length || (comparison.files || []).length >= 300) {
      if (canRequestRebase) await requestRebase(gh, pr, log);
      return { ok: false, reason: `behind main and main also changed ${overlap.join(", ") || "too many files to compare"}` };
    }
  }
  return { ok: true };
}

export async function runAutomerge({ gh, canMergeWorkflows = false, canRequestRebase = false, dryRun = false, log = console.log }) {
  const health = await mainIsHealthy(gh);
  if (!health.ok) {
    log(`Skipped: ${health.reason}`);
    return { merged: null, skipped: [{ number: null, reason: health.reason }] };
  }
  const pulls = (await gh.list("/pulls?state=open&base=main&sort=created&direction=asc"))
    .filter(pr => pr.user?.login === DEPENDABOT);
  const skipped = [];
  for (const pr of pulls) {
    const verdict = await evaluatePullRequest(gh, pr, { canMergeWorkflows, canRequestRebase, log });
    if (!verdict.ok) {
      skipped.push({ number: pr.number, reason: verdict.reason });
      log(`#${pr.number} waits: ${verdict.reason}`);
      continue;
    }
    if (dryRun) {
      log(`#${pr.number} would be merged (dry run)`);
      return { merged: { number: pr.number, sha: null, title: pr.title }, skipped };
    }
    const result = await gh.request(`/pulls/${pr.number}/merge`, { method: "PUT",
      body: { merge_method: "squash", sha: pr.head.sha } });
    if (!result?.merged) throw new Error(`GitHub refused to merge #${pr.number}`);
    log(`#${pr.number} merged as ${result.sha}: ${pr.title}`);
    return { merged: { number: pr.number, sha: result.sha, title: pr.title }, skipped };
  }
  log(pulls.length ? "No Dependabot pull request is ready to merge" : "No open Dependabot pull request");
  return { merged: null, skipped };
}

async function writeGitHubFiles({ merged, skipped }, viaPat) {
  if (process.env.GITHUB_OUTPUT) {
    await appendFile(process.env.GITHUB_OUTPUT, `merged=${merged?.number ?? ""}\nvia-pat=${viaPat}\n`);
  }
  if (process.env.GITHUB_STEP_SUMMARY) {
    const lines = ["## Dependabot auto-merge", "",
      merged ? `Merged #${merged.number}: ${merged.title}` : "Nothing merged in this run.", ""];
    for (const { number, reason } of skipped) lines.push(`- ${number ? `#${number}` : "main"}: ${reason}`);
    await appendFile(process.env.GITHUB_STEP_SUMMARY, `${lines.join("\n")}\n`);
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const viaPat = process.env.HYPE_MERGE_TOKEN_IS_PAT === "true";
  const gh = createGitHub({ repository: process.env.GITHUB_REPOSITORY, token: process.env.GITHUB_TOKEN });
  runAutomerge({ gh, canMergeWorkflows: viaPat, canRequestRebase: viaPat,
    dryRun: process.env.HYPE_AUTOMERGE_DRY_RUN === "true" })
    .then(result => writeGitHubFiles(result, viaPat))
    .catch(error => {
      console.error(error.message);
      process.exitCode = 1;
    });
}
