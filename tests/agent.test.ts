import { createServer } from "node:http";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, test, vi } from "vitest";

import { runAgent } from "../src/agent.js";

type CapturedRequest = {
  authorization?: string;
  body: Record<string, unknown>;
  method: string;
  path: string;
};

const cleanupCallbacks: Array<() => Promise<void>> = [];

afterEach(async () => {
  await Promise.all(cleanupCallbacks.splice(0).map((cleanup) => cleanup()));
});

describe("runAgent", () => {
  test("reports start, stage logs, and the failed final state", async () => {
    const visibleStdout: string[] = [];
    const visibleStderr: string[] = [];
    const stdoutSpy = vi
      .spyOn(process.stdout, "write")
      .mockImplementation((chunk) => {
        visibleStdout.push(String(chunk));
        return true;
      });
    const stderrSpy = vi
      .spyOn(process.stderr, "write")
      .mockImplementation((chunk) => {
        visibleStderr.push(String(chunk));
        return true;
      });
    cleanupCallbacks.push(async () => {
      stdoutSpy.mockRestore();
      stderrSpy.mockRestore();
    });
    const requests: CapturedRequest[] = [];
    const server = createServer(async (request, response) => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<
        string,
        unknown
      >;
      requests.push({
        ...(request.headers.authorization
          ? { authorization: request.headers.authorization }
          : {}),
        body,
        method: request.method ?? "",
        path: request.url ?? "",
      });

      response.statusCode =
        request.url === "/api/v1/events/pipeline" ? 202 : 202;
      response.setHeader("content-type", "application/json");
      response.end(
        request.url === "/api/v1/events/pipeline"
          ? JSON.stringify({
              event_id: body.event_id,
              run_id: "00000000-0000-0000-0000-000000000501",
              duplicate: false,
              run_status: body.status,
            })
          : JSON.stringify({
              run_id: "00000000-0000-0000-0000-000000000501",
              accepted_count: 1,
              duplicate_count: 0,
              redaction_count: 0,
            }),
      );
    });
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    cleanupCallbacks.push(
      () =>
        new Promise<void>((resolve, reject) =>
          server.close((error) => (error ? reject(error) : resolve())),
        ),
    );
    const address = server.address();
    if (address === null || typeof address === "string")
      throw new Error("Missing test port");

    const workspace = await mkdtemp(join(tmpdir(), "dataops-agent-"));
    const configPath = join(workspace, "dataops.yaml");
    const report = {
      schema_version: "1.0",
      contract: { name: "customer-orders", version: "1.0.0" },
      scenario: "range",
      success: false,
      summary: { checks: 1, passed: 0, failed: 1 },
      checks: [
        {
          id: "validity.amount_range",
          dimension: "validity",
          success: false,
          expectation: "expect_column_values_to_be_between",
          expected: { min_value: 0, max_value: 10000 },
          observed: { unexpected_count: 2 },
        },
      ],
      dataset: {
        row_count: 20,
        columns: ["customer_id", "age", "amount"],
      },
      generated_at: "2026-08-26T15:01:00Z",
    };
    await mkdir(join(workspace, "artifacts"));
    await writeFile(
      join(workspace, "artifacts", "data-quality-report.json"),
      JSON.stringify(report),
    );
    await writeFile(
      configPath,
      [
        "version: 1",
        "reports:",
        "  data_quality: artifacts/data-quality-report.json",
        "pipeline:",
        "  stages:",
        "    - name: quality",
        "      run: node -e \"console.log('quality-ok'); console.error('quality-warning')\"",
        "    - name: deploy",
        "      run: node -e \"console.error('deploy-failed'); process.exit(7)\"",
      ].join("\n"),
    );

    const result = await runAgent({
      configPath,
      controlPlaneUrl: `http://127.0.0.1:${address.port}`,
      token: "agent-secret",
      workspace,
      context: {
        attempt: 2,
        branch: "main",
        commitSha: "a51e092",
        externalRunId: "501",
        jobName: "dataops",
        projectRef: "example/demo",
        provider: "github",
      },
    });

    expect(result).toEqual({
      exitCode: 7,
      failedStage: "deploy",
      runId: "00000000-0000-0000-0000-000000000501",
      status: "FAILED",
    });
    expect(requests.map(({ method, path }) => `${method} ${path}`)).toEqual([
      "POST /api/v1/events/pipeline",
      "POST /api/v1/runs/00000000-0000-0000-0000-000000000501/logs",
      "POST /api/v1/runs/00000000-0000-0000-0000-000000000501/reports/data-quality",
      "POST /api/v1/runs/00000000-0000-0000-0000-000000000501/logs",
      "POST /api/v1/events/pipeline",
    ]);
    expect(
      requests.every(
        ({ authorization }) => authorization === "Bearer agent-secret",
      ),
    ).toBe(true);
    expect(requests[0]?.body).toMatchObject({
      attempt: 2,
      branch: "main",
      commit_sha: "a51e092",
      event_id: "github:501:2:agent-started",
      event_type: "pipeline.started",
      external_run_id: "501",
      project_ref: "example/demo",
      provider: "github",
      status: "RUNNING",
    });
    expect(requests[1]?.body).toMatchObject({
      entries: [
        {
          job_name: "dataops",
          level: "INFO",
          message: "quality-ok",
          sequence: 0,
          stage: "quality",
          stream: "stdout",
        },
        {
          job_name: "dataops",
          level: "WARN",
          message: "quality-warning",
          sequence: 1,
          stage: "quality",
          stream: "stderr",
        },
      ],
    });
    expect(requests[2]?.body).toEqual(report);
    expect(requests[4]?.body).toMatchObject({
      event_id: "github:501:2:agent-completed",
      event_type: "pipeline.completed",
      failed_stage: "deploy",
      status: "FAILED",
    });
    expect(visibleStdout.join("")).toContain("quality-ok");
    expect(visibleStderr.join("")).toContain("quality-warning");
    expect(visibleStderr.join("")).toContain("deploy-failed");
  });

  test("batches large successful stage output within the Control Plane limit", async () => {
    const stdoutSpy = vi
      .spyOn(process.stdout, "write")
      .mockImplementation(() => true);
    cleanupCallbacks.push(async () => stdoutSpy.mockRestore());
    const batchSizes: number[] = [];
    const finalStatuses: unknown[] = [];
    const server = createServer(async (request, response) => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<
        string,
        unknown
      >;
      response.setHeader("content-type", "application/json");

      if (request.url?.endsWith("/logs")) {
        const entries = body.entries as unknown[];
        batchSizes.push(entries.length);
        if (entries.length > 500) {
          response.statusCode = 422;
          response.end(
            JSON.stringify({ detail: "At most 500 entries are allowed" }),
          );
          return;
        }
        response.statusCode = 202;
        response.end(
          JSON.stringify({
            run_id: "00000000-0000-0000-0000-000000000502",
            accepted_count: entries.length,
            duplicate_count: 0,
            redaction_count: 0,
          }),
        );
        return;
      }

      if (body.event_type === "pipeline.completed")
        finalStatuses.push(body.status);
      response.statusCode = 202;
      response.end(
        JSON.stringify({
          event_id: body.event_id,
          run_id: "00000000-0000-0000-0000-000000000502",
          duplicate: false,
          run_status: body.status,
        }),
      );
    });
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    cleanupCallbacks.push(
      () =>
        new Promise<void>((resolve, reject) =>
          server.close((error) => (error ? reject(error) : resolve())),
        ),
    );
    const address = server.address();
    if (address === null || typeof address === "string")
      throw new Error("Missing test port");

    const workspace = await mkdtemp(join(tmpdir(), "dataops-agent-batch-"));
    const configPath = join(workspace, "dataops.yaml");
    await writeFile(
      configPath,
      [
        "version: 1",
        "pipeline:",
        "  stages:",
        "    - name: bulk-output",
        "      run: node -e \"for (let i = 0; i < 501; i++) console.log('line-' + i)\"",
      ].join("\n"),
    );

    const result = await runAgent({
      configPath,
      controlPlaneUrl: `http://127.0.0.1:${address.port}`,
      workspace,
      context: {
        attempt: 1,
        branch: "main",
        commitSha: "b62f103",
        externalRunId: "502",
        jobName: "dataops",
        projectRef: "example/demo",
        provider: "github",
      },
    });

    expect(result).toEqual({
      exitCode: 0,
      runId: "00000000-0000-0000-0000-000000000502",
      status: "SUCCESS",
    });
    expect(batchSizes).toEqual([500, 1]);
    expect(finalStatuses).toEqual(["SUCCESS"]);
  });
});
