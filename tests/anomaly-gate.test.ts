import { createServer } from "node:http";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, test, vi } from "vitest";

import { ANOMALY_EXIT_CODE, runAgent } from "../src/agent.js";

type CapturedRequest = { body: Record<string, unknown>; path: string };

const cleanupCallbacks: Array<() => Promise<void>> = [];

afterEach(async () => {
  await Promise.all(cleanupCallbacks.splice(0).map((cleanup) => cleanup()));
});

const RUN_ID = "00000000-0000-0000-0000-000000000601";

const heldVerdict = {
  is_anomaly: true,
  score: -0.589588,
  max_robust_z: 96.853,
  triggered_by: ["isolation_forest", "robust_z"],
  model_version: "iforest-test",
};

const report = {
  schema_version: "1.1",
  contract: { name: "customer-orders", version: "1.0.0" },
  scenario: "unit_shift",
  success: true,
  summary: { checks: 1, passed: 1, failed: 0 },
  checks: [
    {
      id: "validity.amount_range",
      dimension: "validity",
      success: true,
      expectation: "expect_column_values_to_be_between",
      expected: { min_value: 0, max_value: 10000 },
      observed: { unexpected_count: 0 },
    },
  ],
  dataset: { row_count: 210, columns: ["customer_id", "age", "amount"] },
  profile: { "log10_amount.std": 1.29745 },
  generated_at: "2026-12-11T05:49:36Z",
};

async function startPlatform(
  verdict: Record<string, unknown> | null,
): Promise<{ requests: CapturedRequest[]; url: string }> {
  const requests: CapturedRequest[] = [];
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<
      string,
      unknown
    >;
    const path = request.url ?? "";
    requests.push({ body, path });
    response.statusCode = 202;
    response.setHeader("content-type", "application/json");
    if (path === "/api/v1/events/pipeline") {
      response.end(JSON.stringify({ run_id: RUN_ID, duplicate: false }));
    } else if (path.endsWith("/reports/data-quality")) {
      response.end(
        JSON.stringify({
          report_id: "00000000-0000-0000-0000-000000000602",
          run_id: RUN_ID,
          checksum: "abc",
          duplicate: false,
          anomaly: verdict,
        }),
      );
    } else {
      response.end(JSON.stringify({ run_id: RUN_ID, accepted_count: 1 }));
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanupCallbacks.push(
    () =>
      new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      ),
  );
  const address = server.address();
  if (address === null || typeof address === "string")
    throw new Error("Missing test port");
  return { requests, url: `http://127.0.0.1:${address.port}` };
}

async function workspaceWith(gate: string | undefined): Promise<string> {
  const workspace = await mkdtemp(join(tmpdir(), "dataops-agent-gate-"));
  await mkdir(join(workspace, "artifacts"));
  await writeFile(
    join(workspace, "artifacts", "data-quality-report.json"),
    JSON.stringify(report),
  );
  await writeFile(
    join(workspace, "dataops.yaml"),
    [
      "version: 1",
      "reports:",
      "  data_quality: artifacts/data-quality-report.json",
      ...(gate === undefined ? [] : [`  anomaly_gate: ${gate}`]),
      "pipeline:",
      "  stages:",
      "    - name: data-quality",
      "      run: node -e \"console.log('6/6 checks passed')\"",
      "    - name: deploy",
      "      run: node -e \"console.log('deployed')\"",
    ].join("\n"),
  );
  return workspace;
}

function silenceOutput(): void {
  const stdout = vi.spyOn(process.stdout, "write").mockReturnValue(true);
  const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
  cleanupCallbacks.push(async () => {
    stdout.mockRestore();
    stderr.mockRestore();
  });
}

async function run(workspace: string, url: string) {
  return await runAgent({
    configPath: join(workspace, "dataops.yaml"),
    controlPlaneUrl: url,
    token: "agent-secret",
    workspace,
    context: {
      attempt: 1,
      branch: "main",
      commitSha: "a".repeat(40),
      externalRunId: "ci#43",
      jobName: "test-build-deploy",
      projectRef: "AndyAnh174/dataops-demo-app",
      provider: "github",
    },
  });
}

function stagesLogged(requests: CapturedRequest[]): string[] {
  return requests
    .filter((request) => request.path.endsWith("/logs"))
    .flatMap((request) => request.body.entries as Array<{ stage: string }>)
    .map((entry) => entry.stage);
}

describe("anomaly gate", () => {
  test("holds a batch the model flags even though every check passed", async () => {
    silenceOutput();
    const platform = await startPlatform(heldVerdict);
    const workspace = await workspaceWith("true");

    const result = await run(workspace, platform.url);

    expect(result).toEqual({
      exitCode: ANOMALY_EXIT_CODE,
      failedStage: "data-quality",
      runId: RUN_ID,
      status: "FAILED",
    });
    expect(stagesLogged(platform.requests)).not.toContain("deploy");
    const gateLine = platform.requests
      .filter((request) => request.path.endsWith("/logs"))
      .flatMap(
        (request) =>
          request.body.entries as Array<{ level: string; message: string }>,
      )
      .find((entry) => entry.message.startsWith("DataOps anomaly gate"));
    expect(gateLine).toMatchObject({ level: "ERROR" });
    expect(gateLine?.message).toContain("max robust z 96.853");
    const completed = platform.requests.at(-1);
    expect(completed?.body).toMatchObject({
      event_type: "pipeline.completed",
      status: "FAILED",
      failed_stage: "data-quality",
    });
  });

  test("lets a normal batch through", async () => {
    silenceOutput();
    const platform = await startPlatform({ ...heldVerdict, is_anomaly: false });
    const workspace = await workspaceWith("true");

    const result = await run(workspace, platform.url);

    expect(result.status).toBe("SUCCESS");
    expect(stagesLogged(platform.requests)).toContain("deploy");
  });

  test("lets the batch through when no model is trained yet", async () => {
    silenceOutput();
    const platform = await startPlatform(null);
    const workspace = await workspaceWith("true");

    expect((await run(workspace, platform.url)).status).toBe("SUCCESS");
  });

  test("only reports the verdict when the gate is off (default)", async () => {
    silenceOutput();
    const platform = await startPlatform(heldVerdict);
    const workspace = await workspaceWith(undefined);

    const result = await run(workspace, platform.url);

    expect(result.status).toBe("SUCCESS");
    expect(stagesLogged(platform.requests)).toContain("deploy");
  });

  test("rejects a non-boolean anomaly_gate", async () => {
    const platform = await startPlatform(null);
    const workspace = await workspaceWith('"yes"');

    await expect(run(workspace, platform.url)).rejects.toThrow(
      "reports.anomaly_gate must be true or false",
    );
  });
});
