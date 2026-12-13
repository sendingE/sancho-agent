import { execFileSync } from "node:child_process";
import { appendFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const owner = "sendingE";
const repository = `${owner}/sancho-agent`;
const repoPath = `repos/${repository}`;
const workflowPath = ".github/workflows/source-checks.yml";
const requiredJobs = ["source (Ubuntu)", "source (macOS Apple Silicon)"];
const shaPattern = /^[a-f0-9]{40}$/;
const idPattern = /^[1-9][0-9]*$/;

export function validatePreviewContext(env, checkoutSha) {
  if (env.GITHUB_ACTIONS !== "true" ||
      env.GITHUB_REPOSITORY !== repository ||
      env.GITHUB_REF !== "refs/heads/main" ||
      env.GITHUB_EVENT_NAME !== "workflow_dispatch" ||
      env.GITHUB_ACTOR !== owner ||
      env.GITHUB_TRIGGERING_ACTOR !== owner ||
      !idPattern.test(env.GITHUB_REPOSITORY_ID ?? "") ||
      !shaPattern.test(env.GITHUB_SHA ?? "") ||
      checkoutSha !== env.GITHUB_SHA) {
    throw new Error("Expected an owner-dispatched GitHub Actions checkout of the official public main branch.");
  }
  return { sha: env.GITHUB_SHA, repositoryId: env.GITHUB_REPOSITORY_ID };
}

function validId(value) {
  return Number.isSafeInteger(value) && value > 0;
}

function verifyMain(repo, ref, sha, repositoryId) {
  if (String(repo.id) !== repositoryId ||
      repo.full_name !== repository ||
      repo.private !== false ||
      repo.default_branch !== "main" ||
      ref.ref !== "refs/heads/main" ||
      ref.object?.type !== "commit" ||
      ref.object.sha !== sha) {
    throw new Error("Expected the current default branch of the official public repository. Dispatch again from main.");
  }
}

function isSourceRun(run, workflowId, sha, repositoryId) {
  return validId(run.id) &&
    validId(run.run_attempt) &&
    run.workflow_id === workflowId &&
    run.path === workflowPath &&
    run.event === "push" &&
    run.head_branch === "main" &&
    run.head_sha === sha &&
    String(run.head_repository?.id) === repositoryId &&
    run.head_repository?.full_name === repository &&
    run.status === "completed" &&
    run.conclusion === "success";
}

async function getAllJobs(get, runPath) {
  const jobs = [];
  let expectedTotal;
  for (let page = 1; ; page++) {
    const result = await get(`${runPath}/jobs?filter=all&per_page=100&page=${page}`);
    expectedTotal ??= result.total_count;
    if (!Number.isSafeInteger(expectedTotal) || expectedTotal < 0 ||
        result.total_count !== expectedTotal || !Array.isArray(result.jobs)) {
      throw new Error("Source checks job history changed during verification.");
    }
    jobs.push(...result.jobs);
    if (jobs.length === expectedTotal) return jobs;
    if (jobs.length > expectedTotal || !result.jobs.length) {
      throw new Error("Source checks job history was incomplete.");
    }
  }
}

/**
 * A partial rerun can leave one passing job in an older attempt. Require the
 * newest execution of each exact job name in the same successful workflow run.
 */
export async function verifyPreviewSourceChecks(get, { sha, repositoryId }) {
  if (!shaPattern.test(sha ?? "") || !idPattern.test(repositoryId ?? "")) {
    throw new Error("Expected a full commit SHA and repository ID.");
  }

  const refPath = `${repoPath}/git/ref/heads/main`;
  const workflowApi = `${repoPath}/actions/workflows/source-checks.yml`;
  const [repo, ref, workflow] = await Promise.all([
    get(repoPath), get(refPath), get(workflowApi),
  ]);
  verifyMain(repo, ref, sha, repositoryId);
  if (workflow.path !== workflowPath || workflow.state !== "active" || !validId(workflow.id)) {
    throw new Error("The official Source checks workflow is not available.");
  }

  const params = new URLSearchParams({ branch: "main", event: "push", head_sha: sha, status: "success", per_page: "100" });
  const { workflow_runs: runs } = await get(`${workflowApi}/runs?${params}`);
  if (!Array.isArray(runs)) throw new Error("Source checks workflow runs could not be listed.");
  const [selected] = runs.filter(run => isSourceRun(run, workflow.id, sha, repositoryId))
    .sort((left, right) => right.id - left.id);
  if (!selected) throw new Error("Both public main Source checks must pass for this exact commit before building a preview.");

  const runPath = `${repoPath}/actions/runs/${selected.id}`;
  const initial = await get(runPath);
  if (!isSourceRun(initial, workflow.id, sha, repositoryId) ||
      initial.id !== selected.id || initial.run_attempt !== selected.run_attempt) {
    throw new Error("Source checks changed during workflow selection. Try again after they complete.");
  }

  const jobs = await getAllJobs(get, runPath);
  for (const name of requiredJobs) {
    const named = jobs.filter(job => job.name === name);
    if (!named.length || named.some(job => job.run_id !== selected.id || job.head_sha !== sha ||
        !validId(job.run_attempt) || job.run_attempt > initial.run_attempt)) {
      throw new Error(`No valid Source checks job evidence for ${name} on this commit.`);
    }
    const latestAttempt = Math.max(...named.map(job => job.run_attempt));
    const latest = named.filter(job => job.run_attempt === latestAttempt);
    if (latest.length !== 1 || latest[0].status !== "completed" || latest[0].conclusion !== "success") {
      throw new Error(`Required job ${name} did not pass for this commit.`);
    }
  }

  const [current, currentRef, currentRepo] = await Promise.all([get(runPath), get(refPath), get(repoPath)]);
  if (!isSourceRun(current, workflow.id, sha, repositoryId) ||
      current.id !== initial.id || current.run_attempt !== initial.run_attempt) {
    throw new Error("Source checks changed during verification. Dispatch again after the checks complete.");
  }
  verifyMain(currentRepo, currentRef, sha, repositoryId);
  return {
    publicSha: sha,
    sourceChecksRunId: String(current.id),
    sourceChecksAttempt: current.run_attempt,
    url: `https://github.com/${repository}/actions/runs/${current.id}`,
  };
}

async function main() {
  const { GITHUB_TOKEN: token, GITHUB_OUTPUT: outputPath, PATH: path } = process.env;
  if (!token || !outputPath) throw new Error("The source gate requires a read-only job token and an Actions output file.");
  const root = fileURLToPath(new URL("../", import.meta.url));
  const checkoutSha = execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: root, encoding: "utf8", env: { PATH: path },
  }).trim();
  const context = validatePreviewContext(process.env, checkoutSha);
  const result = await verifyPreviewSourceChecks(async endpoint => {
    const response = await fetch(`https://api.github.com/${endpoint}`, {
      headers: { accept: "application/vnd.github+json", authorization: `Bearer ${token}`, "user-agent": "Sancho preview source gate" },
      redirect: "error",
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) throw new Error(`GitHub API request failed (HTTP ${response.status}).`);
    return response.json();
  }, context);
  await appendFile(outputPath, `public_sha=${result.publicSha}\nsource_run_id=${result.sourceChecksRunId}\nsource_attempt=${result.sourceChecksAttempt}\n`);
  console.log(JSON.stringify(result));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
