import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";

import { parse } from "yaml";

export type AgentContext = {
  attempt: number;
  branch: string;
  commitSha: string;
  externalRunId: string;
  jobName: string;
  projectRef: string;
  provider: string;
};

export type AgentOptions = {
  configPath: string;
  context: AgentContext;
  controlPlaneUrl: string;
  token?: string;
  workspace: string;
};

export type AgentResult = {
  exitCode: number;
  failedStage?: string;
  runId: string;
  status: "SUCCESS" | "FAILED";
};

type PipelineStage = {
  name: string;
  run: string;
  shell?: string;
  workingDirectory?: string;
};

type PipelineConfig = {
  version: number;
  reports?: {
    dataQuality?: string;
    anomalyGate?: boolean;
  };
  pipeline: {
    stages: PipelineStage[];
  };
};

type PipelineLogEntry = {
  occurred_at: string;
  job_name: string;
  stage: string;
  level: "INFO" | "WARN" | "ERROR";
  stream: "stdout" | "stderr";
  sequence: number;
  message: string;
  tags: string[];
  metadata: Record<string, string | number>;
};

type AnomalyVerdict = {
  is_anomaly: boolean;
  score?: number;
  max_robust_z?: number | null;
  triggered_by?: string[];
  model_version?: string;
};

type ReportUpload = {
  uploaded: boolean;
  anomaly?: AnomalyVerdict;
};

/** Same code as `dataops-cli report --gate`: the batch was held by the anomaly model. */
export const ANOMALY_EXIT_CODE = 3;

type StageOutput = {
  exitCode: number;
  lines: Array<{ message: string; stream: "stdout" | "stderr" }>;
};

export async function runAgent(options: AgentOptions): Promise<AgentResult> {
  const config = await loadConfig(options.configPath);
  const baseEvent = {
    provider: options.context.provider,
    project_ref: options.context.projectRef,
    external_run_id: options.context.externalRunId,
    attempt: options.context.attempt,
    commit_sha: options.context.commitSha,
    branch: options.context.branch,
  };
  const eventPrefix = `${options.context.provider}:${options.context.externalRunId}:${options.context.attempt}`;
  const started = await postJson(options, "/api/v1/events/pipeline", {
    ...baseEvent,
    event_id: `${eventPrefix}:agent-started`,
    event_type: "pipeline.started",
    occurred_at: new Date().toISOString(),
    status: "RUNNING",
  });
  const runId = requireString(started, "run_id");
  let sequence = 0;
  let failedStage: string | undefined;
  let exitCode = 0;
  let dataQualityReportUploaded = false;

  for (const stage of config.pipeline.stages) {
    const stageOutput = await runStage(stage, options.workspace);
    const entries: PipelineLogEntry[] = stageOutput.lines.map((line) => ({
      occurred_at: new Date().toISOString(),
      job_name: options.context.jobName,
      stage: stage.name,
      level:
        line.stream === "stdout"
          ? "INFO"
          : stageOutput.exitCode === 0
            ? "WARN"
            : "ERROR",
      stream: line.stream,
      sequence: sequence++,
      message: line.message,
      tags: ["ci", options.context.provider],
      metadata: { exit_code: stageOutput.exitCode },
    }));

    for (let offset = 0; offset < entries.length; offset += 500) {
      await postJson(options, `/api/v1/runs/${runId}/logs`, {
        entries: entries.slice(offset, offset + 500),
      });
    }

    if (!dataQualityReportUploaded && config.reports?.dataQuality) {
      const upload = await uploadDataQualityReport(
        options,
        runId,
        config.reports.dataQuality,
      );
      dataQualityReportUploaded = upload.uploaded;
      if (
        config.reports.anomalyGate &&
        upload.anomaly?.is_anomaly === true &&
        stageOutput.exitCode === 0
      ) {
        const message = describeHeldBatch(upload.anomaly);
        process.stderr.write(`${message}\n`);
        await postJson(options, `/api/v1/runs/${runId}/logs`, {
          entries: [
            {
              occurred_at: new Date().toISOString(),
              job_name: options.context.jobName,
              stage: stage.name,
              level: "ERROR",
              stream: "stderr",
              sequence: sequence++,
              message,
              tags: ["ci", options.context.provider, "anomaly-gate"],
              metadata: { exit_code: ANOMALY_EXIT_CODE },
            },
          ],
        });
        exitCode = ANOMALY_EXIT_CODE;
        failedStage = stage.name;
        break;
      }
    }

    if (stageOutput.exitCode !== 0) {
      exitCode = stageOutput.exitCode;
      failedStage = stage.name;
      break;
    }
  }

  const status = failedStage === undefined ? "SUCCESS" : "FAILED";
  await postJson(options, "/api/v1/events/pipeline", {
    ...baseEvent,
    event_id: `${eventPrefix}:agent-completed`,
    event_type: "pipeline.completed",
    occurred_at: new Date().toISOString(),
    status,
    ...(failedStage === undefined ? {} : { failed_stage: failedStage }),
  });

  return {
    exitCode,
    ...(failedStage === undefined ? {} : { failedStage }),
    runId,
    status,
  };
}

async function loadConfig(configPath: string): Promise<PipelineConfig> {
  const raw = parse(await readFile(configPath, "utf8")) as unknown;
  if (!isRecord(raw) || raw.version !== 1 || !isRecord(raw.pipeline)) {
    throw new Error("dataops.yaml must declare version 1 and a pipeline");
  }
  const stages = raw.pipeline.stages;
  if (!Array.isArray(stages) || stages.length === 0) {
    throw new Error("dataops.yaml must contain at least one pipeline stage");
  }

  return {
    version: 1,
    ...normalizeReports(raw.reports),
    pipeline: {
      stages: stages.map((stage, index) => normalizeStage(stage, index)),
    },
  };
}

function normalizeReports(value: unknown): Pick<PipelineConfig, "reports"> {
  if (value === undefined) return {};
  if (!isRecord(value) || typeof value.data_quality !== "string") {
    throw new Error(
      "dataops.yaml reports.data_quality must be a report file path",
    );
  }
  if (value.data_quality.trim().length === 0) {
    throw new Error("dataops.yaml reports.data_quality cannot be empty");
  }
  if (
    value.anomaly_gate !== undefined &&
    typeof value.anomaly_gate !== "boolean"
  ) {
    throw new Error("dataops.yaml reports.anomaly_gate must be true or false");
  }
  return {
    reports: {
      dataQuality: value.data_quality,
      ...(value.anomaly_gate === true ? { anomalyGate: true } : {}),
    },
  };
}

function describeHeldBatch(verdict: AnomalyVerdict): string {
  const details = [
    typeof verdict.score === "number" ? `score ${verdict.score}` : undefined,
    typeof verdict.max_robust_z === "number"
      ? `max robust z ${verdict.max_robust_z}`
      : undefined,
    verdict.triggered_by?.length
      ? `triggered by ${verdict.triggered_by.join(", ")}`
      : undefined,
    verdict.model_version ? `model ${verdict.model_version}` : undefined,
  ].filter((part): part is string => part !== undefined);
  return `DataOps anomaly gate held the batch${
    details.length ? ` (${details.join("; ")})` : ""
  }; later stages are skipped.`;
}

function normalizeStage(value: unknown, index: number): PipelineStage {
  if (
    !isRecord(value) ||
    typeof value.name !== "string" ||
    typeof value.run !== "string"
  ) {
    throw new Error(
      `Pipeline stage ${index + 1} must define string name and run fields`,
    );
  }
  return {
    name: value.name,
    run: value.run,
    ...(typeof value.shell === "string" ? { shell: value.shell } : {}),
    ...(typeof value.working_directory === "string"
      ? { workingDirectory: value.working_directory }
      : {}),
  };
}

async function runStage(
  stage: PipelineStage,
  workspace: string,
): Promise<StageOutput> {
  const cwd = stage.workingDirectory
    ? isAbsolute(stage.workingDirectory)
      ? stage.workingDirectory
      : resolve(workspace, stage.workingDirectory)
    : workspace;

  return await new Promise<StageOutput>((resolvePromise, reject) => {
    const child = spawn(stage.run, {
      cwd,
      env: process.env,
      shell: stage.shell ?? true,
      windowsHide: true,
    });
    const lines: StageOutput["lines"] = [];
    const stdout = collectLines("stdout", lines);
    const stderr = collectLines("stderr", lines);
    child.stdout.on("data", stdout.onData);
    child.stderr.on("data", stderr.onData);
    child.once("error", reject);
    child.once("close", (code) => {
      stdout.flush();
      stderr.flush();
      resolvePromise({ exitCode: code ?? 1, lines });
    });
  });
}

async function uploadDataQualityReport(
  options: AgentOptions,
  runId: string,
  configuredPath: string,
): Promise<ReportUpload> {
  const reportPath = isAbsolute(configuredPath)
    ? configuredPath
    : resolve(options.workspace, configuredPath);
  let raw: string;
  try {
    raw = await readFile(reportPath, "utf8");
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT")
      return { uploaded: false };
    throw error;
  }
  if (Buffer.byteLength(raw, "utf8") > 100_000) {
    throw new Error(`Data quality report ${reportPath} exceeds 100000 bytes`);
  }
  const report = JSON.parse(raw) as unknown;
  if (!isRecord(report)) {
    throw new Error(
      `Data quality report ${reportPath} must contain a JSON object`,
    );
  }
  const receipt = await postJson(
    options,
    `/api/v1/runs/${runId}/reports/data-quality`,
    report,
  );
  const anomaly = receipt.anomaly;
  return isRecord(anomaly) && typeof anomaly.is_anomaly === "boolean"
    ? { uploaded: true, anomaly: anomaly as AnomalyVerdict }
    : { uploaded: true };
}

function collectLines(
  stream: "stdout" | "stderr",
  target: StageOutput["lines"],
): { flush: () => void; onData: (chunk: Buffer) => void } {
  let buffered = "";
  const appendCompleteLines = (): void => {
    const parts = buffered.split(/\r?\n/);
    buffered = parts.pop() ?? "";
    for (const message of parts) {
      if (message.length > 0) target.push({ message, stream });
    }
  };
  return {
    onData(chunk: Buffer): void {
      if (stream === "stdout") process.stdout.write(chunk);
      else process.stderr.write(chunk);
      buffered += chunk.toString("utf8");
      appendCompleteLines();
    },
    flush(): void {
      appendCompleteLines();
      if (buffered.length > 0) target.push({ message: buffered, stream });
      buffered = "";
    },
  };
}

async function postJson(
  options: AgentOptions,
  path: string,
  body: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    "user-agent": "dataops-agent/0.1.0",
  };
  if (options.token) headers.authorization = `Bearer ${options.token}`;
  const response = await fetch(
    `${options.controlPlaneUrl.replace(/\/$/, "")}${path}`,
    {
      method: "POST",
      headers,
      body: JSON.stringify(body),
    },
  );
  if (!response.ok) {
    throw new Error(
      `DataOps API ${path} returned ${response.status}: ${await response.text()}`,
    );
  }
  return (await response.json()) as Record<string, unknown>;
}

function requireString(value: Record<string, unknown>, key: string): string {
  const field = value[key];
  if (typeof field !== "string" || field.length === 0) {
    throw new Error(`DataOps API response is missing ${key}`);
  }
  return field;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
