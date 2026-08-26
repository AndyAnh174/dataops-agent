import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { writeFile, mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const requests = [];
const server = createServer(async (request, response) => {
  const chunks = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk));
  const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  requests.push({ body, path: request.url });
  response.statusCode = 202;
  response.setHeader("content-type", "application/json");
  response.end(
    request.url === "/api/v1/events/pipeline"
      ? JSON.stringify({
          event_id: body.event_id,
          run_id: "00000000-0000-0000-0000-000000000777",
          duplicate: false,
          run_status: body.status,
        })
      : JSON.stringify({
          run_id: "00000000-0000-0000-0000-000000000777",
          accepted_count: 1,
          duplicate_count: 0,
          redaction_count: 0,
        }),
  );
});
await new Promise((resolvePromise) =>
  server.listen(0, "127.0.0.1", resolvePromise),
);
const address = server.address();
if (address === null || typeof address === "string")
  throw new Error("Missing smoke test port");

const workspace = await mkdtemp(join(tmpdir(), "dataops-agent-bundle-"));
const configPath = join(workspace, "dataops.yaml");
await writeFile(
  configPath,
  [
    "version: 1",
    "pipeline:",
    "  stages:",
    "    - name: smoke",
    "      run: node -e \"console.log('bundle-ok')\"",
  ].join("\n"),
);

try {
  const child = spawn(process.execPath, [resolve("dist/index.js")], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      DATAOPS_TOKEN: "bundle-smoke-token",
      DATAOPS_URL: `http://127.0.0.1:${address.port}`,
      GITHUB_ACTIONS: "true",
      GITHUB_JOB: "bundle-smoke",
      GITHUB_REF_NAME: "main",
      GITHUB_REPOSITORY: "example/dataops-agent",
      GITHUB_RUN_ATTEMPT: "1",
      GITHUB_RUN_ID: "bundle-777",
      GITHUB_SHA: "7777777",
      GITHUB_WORKSPACE: workspace,
      INPUT_CONFIG: configPath,
    },
    windowsHide: true,
  });
  const stdout = [];
  const stderr = [];
  child.stdout.on("data", (chunk) => stdout.push(Buffer.from(chunk)));
  child.stderr.on("data", (chunk) => stderr.push(Buffer.from(chunk)));
  const exitCode = await new Promise((resolvePromise, reject) => {
    child.once("error", reject);
    child.once("close", resolvePromise);
  });

  assert.equal(
    exitCode,
    0,
    `Bundle failed:\n${Buffer.concat(stdout).toString("utf8")}\n${Buffer.concat(stderr).toString("utf8")}`,
  );
  assert.deepEqual(
    requests.map(({ path }) => path),
    [
      "/api/v1/events/pipeline",
      "/api/v1/runs/00000000-0000-0000-0000-000000000777/logs",
      "/api/v1/events/pipeline",
    ],
  );
  assert.equal(requests.at(-1)?.body.status, "SUCCESS");
} finally {
  await new Promise((resolvePromise, reject) =>
    server.close((error) => (error ? reject(error) : resolvePromise())),
  );
  await rm(workspace, { recursive: true, force: true });
}
