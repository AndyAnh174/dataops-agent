import type { AgentContext } from "./agent.js";

export function contextFromEnvironment(
  environment: NodeJS.ProcessEnv,
): AgentContext {
  if (environment.GITHUB_ACTIONS === "true") {
    return {
      attempt: positiveInteger(
        environment.GITHUB_RUN_ATTEMPT ?? "1",
        "GITHUB_RUN_ATTEMPT",
      ),
      branch: required(environment, "GITHUB_REF_NAME"),
      commitSha: required(environment, "GITHUB_SHA"),
      externalRunId: required(environment, "GITHUB_RUN_ID"),
      jobName: required(environment, "GITHUB_JOB"),
      projectRef: required(environment, "GITHUB_REPOSITORY"),
      provider: "github",
    };
  }

  return {
    attempt: positiveInteger(
      environment.DATAOPS_ATTEMPT ?? "1",
      "DATAOPS_ATTEMPT",
    ),
    branch: required(environment, "DATAOPS_BRANCH"),
    commitSha: required(environment, "DATAOPS_COMMIT_SHA"),
    externalRunId: required(environment, "DATAOPS_EXTERNAL_RUN_ID"),
    jobName: required(environment, "DATAOPS_JOB_NAME"),
    projectRef: required(environment, "DATAOPS_PROJECT_REF"),
    provider: required(environment, "DATAOPS_PROVIDER"),
  };
}

function required(environment: NodeJS.ProcessEnv, name: string): string {
  const value = environment[name]?.trim();
  if (!value) throw new Error(`${name} is required`);
  return value;
}

function positiveInteger(value: string, name: string): number {
  const parsed = Number.parseInt(value, 10);
  if (!Number.isInteger(parsed) || parsed < 1) {
    throw new Error(`${name} must be a positive integer`);
  }
  return parsed;
}
