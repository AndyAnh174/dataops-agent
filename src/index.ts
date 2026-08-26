import { isAbsolute, resolve } from "node:path";

import * as core from "@actions/core";

import { runAgent } from "./agent.js";
import { contextFromEnvironment } from "./context.js";

async function main(): Promise<void> {
  const controlPlaneUrl =
    core.getInput("control-plane-url").trim() ||
    process.env.DATAOPS_URL?.trim();
  if (!controlPlaneUrl) {
    throw new Error(
      "Set the control-plane-url input or DATAOPS_URL environment variable",
    );
  }

  const token =
    core.getInput("token").trim() || process.env.DATAOPS_TOKEN?.trim();
  if (token) core.setSecret(token);

  const repositoryWorkspace = process.env.GITHUB_WORKSPACE ?? process.cwd();
  const workingDirectoryInput =
    core.getInput("working-directory").trim() || ".";
  const workspace = resolve(repositoryWorkspace, workingDirectoryInput);
  const configInput = core.getInput("config").trim() || "dataops.yaml";
  const configPath = isAbsolute(configInput)
    ? configInput
    : resolve(repositoryWorkspace, configInput);

  core.info(`DataOps Agent is using ${configPath}`);
  const result = await runAgent({
    configPath,
    context: contextFromEnvironment(process.env),
    controlPlaneUrl,
    ...(token ? { token } : {}),
    workspace,
  });

  core.setOutput("run-id", result.runId);
  core.setOutput("status", result.status);
  core.setOutput("failed-stage", result.failedStage ?? "");
  if (result.exitCode !== 0) {
    core.setFailed(
      `Pipeline stage ${result.failedStage ?? "unknown"} exited with ${result.exitCode}`,
    );
  }
}

main().catch((error: unknown) => {
  core.setFailed(error instanceof Error ? error.message : String(error));
});
