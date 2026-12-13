import { describe, expect, it } from "vitest";
import { validatePreviewContext, verifyPreviewSourceChecks } from "../scripts/verify-preview-source-checks.mjs";

const repo = "sendingE/sancho-agent";
const repoPath = `repos/${repo}`;
const sha = "a".repeat(40);
const nextSha = "b".repeat(40);
const repository = { id: 123, full_name: repo, private: false, default_branch: "main" };
const workflow = { id: 456, path: ".github/workflows/source-checks.yml", state: "active" };
const source = {
  id: 789,
  workflow_id: workflow.id,
  path: workflow.path,
  event: "push",
  head_branch: "main",
  head_sha: sha,
  head_repository: { id: repository.id, full_name: repo },
  status: "completed",
  conclusion: "success",
  run_attempt: 2,
};
const workflowApi = `${repoPath}/actions/workflows/source-checks.yml`;
const runPath = `${repoPath}/actions/runs/${source.id}`;
const refPath = `${repoPath}/git/ref/heads/main`;
const ref = { ref: "refs/heads/main", object: { type: "commit", sha } };
const context = { sha, repositoryId: String(repository.id) };

const environment = {
  GITHUB_ACTIONS: "true",
  GITHUB_REPOSITORY: repo,
  GITHUB_REPOSITORY_ID: String(repository.id),
  GITHUB_REF: "refs/heads/main",
  GITHUB_EVENT_NAME: "workflow_dispatch",
  GITHUB_ACTOR: "sendingE",
  GITHUB_TRIGGERING_ACTOR: "sendingE",
  GITHUB_SHA: sha,
};

function job(name: string, attempt: number, conclusion: string) {
  return {
    name,
    run_id: source.id,
    head_sha: sha,
    status: "completed",
    conclusion,
    run_attempt: attempt,
  };
}

const ubuntu = "source (Ubuntu)";
const macos = "source (macOS Apple Silicon)";
const passingJobs = [job(ubuntu, 1, "success"), job(macos, 1, "cancelled"), job(macos, 2, "success")];

function fixture({
  selected = source,
  initial = source,
  current = source,
  finalRef = ref,
  jobs = passingJobs,
  repositoryInfo = repository,
}: {
  selected?: typeof source;
  initial?: typeof source;
  current?: typeof source;
  finalRef?: typeof ref;
  jobs?: typeof passingJobs;
  repositoryInfo?: typeof repository;
} = {}) {
  let runReads = 0;
  let refReads = 0;
  return async (path: string) => {
    if (path === repoPath) return repositoryInfo;
    if (path === refPath) return refReads++ === 0 ? ref : finalRef;
    if (path === workflowApi) return workflow;
    if (path.startsWith(`${workflowApi}/runs?`)) return { workflow_runs: [selected] };
    if (path === runPath) return runReads++ === 0 ? initial : current;
    if (path === `${runPath}/jobs?filter=all&per_page=100&page=1`) return { jobs: jobs.slice(0, 100), total_count: jobs.length };
    if (path === `${runPath}/jobs?filter=all&per_page=100&page=2`) return { jobs: jobs.slice(100, 200), total_count: jobs.length };
    throw new Error(`Unexpected GitHub API request ${path}.`);
  };
}

describe("public preview source gate", () => {
  it("requires the owner, workflow_dispatch and a main checkout", () => {
    expect(validatePreviewContext(environment, sha)).toEqual(context);
    expect(() => validatePreviewContext({ ...environment, GITHUB_REF: "refs/tags/main" }, sha)).toThrow(/owner-dispatched/);
    expect(() => validatePreviewContext({ ...environment, GITHUB_EVENT_NAME: "pull_request_target" }, sha)).toThrow(/owner-dispatched/);
    expect(() => validatePreviewContext({ ...environment, GITHUB_ACTOR: "reviewer" }, sha)).toThrow(/owner-dispatched/);
    expect(() => validatePreviewContext({ ...environment, GITHUB_TRIGGERING_ACTOR: "reviewer" }, sha)).toThrow(/owner-dispatched/);
    expect(() => validatePreviewContext(environment, nextSha)).toThrow(/owner-dispatched/);
  });

  it("accepts the two exact jobs across successful partial reruns", async () => {
    await expect(verifyPreviewSourceChecks(fixture(), context)).resolves.toEqual({
      publicSha: sha,
      sourceChecksRunId: String(source.id),
      sourceChecksAttempt: 2,
      url: `https://github.com/${repo}/actions/runs/${source.id}`,
    });
  });

  it("paginates the full run instead of discarding prior attempts", async () => {
    const jobs = [...Array.from({ length: 101 }, (_, index) => job(`non-required job ${index}`, 2, "success")), ...passingJobs];
    await expect(verifyPreviewSourceChecks(fixture({ jobs }), context)).resolves.toMatchObject({ sourceChecksAttempt: 2 });
  });

  it.each([
    { ...source, event: "pull_request" },
    { ...source, head_sha: nextSha },
    { ...source, workflow_id: 458 },
    { ...source, head_repository: { id: 32, full_name: "fork/sancho-agent" } },
    { ...source, conclusion: "cancelled" },
  ])("rejects a source run outside the exact successful main push", async selected => {
    await expect(verifyPreviewSourceChecks(fixture({ selected }), context)).rejects.toThrow(/this exact commit/);
  });

  it.each(["cancelled", "skipped", "failure"])("rejects a required job whose newest attempt was %s", async conclusion => {
    const jobs = [job(ubuntu, 1, "success"), job(macos, 1, "success"), job(macos, 2, conclusion)];
    await expect(verifyPreviewSourceChecks(fixture({ jobs }), context)).rejects.toThrow(/macOS Apple Silicon/);
  });

  it("rejects stale or ambiguous job evidence", async () => {
    const staleJobs = [...passingJobs, { ...job(macos, 2, "success"), head_sha: nextSha }];
    await expect(verifyPreviewSourceChecks(fixture({ jobs: staleJobs }), context)).rejects.toThrow(/No valid/);
    const duplicateJobs = [...passingJobs, job(macos, 2, "success")];
    await expect(verifyPreviewSourceChecks(fixture({ jobs: duplicateJobs }), context)).rejects.toThrow(/did not pass/);
  });

  it("rejects a rerun begun during selection or verification", async () => {
    const newer = { ...source, run_attempt: 3 };
    await expect(verifyPreviewSourceChecks(fixture({ initial: newer }), context)).rejects.toThrow(/during workflow selection/);
    await expect(verifyPreviewSourceChecks(fixture({ current: newer }), context)).rejects.toThrow(/during verification/);
  });

  it("rejects a changed default branch or main advancing during verification", async () => {
    const repositoryInfo = { ...repository, default_branch: "next" };
    const finalRef = { ...ref, object: { ...ref.object, sha: nextSha } };
    await expect(verifyPreviewSourceChecks(fixture({ repositoryInfo }), context)).rejects.toThrow(/current default branch/);
    await expect(verifyPreviewSourceChecks(fixture({ finalRef }), context)).rejects.toThrow(/current default branch/);
  });
});
