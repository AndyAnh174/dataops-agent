# DataOps Agent

Cross-platform GitHub Action that runs a repository-defined pipeline, preserves its exit code,
and streams correlated events and logs to
[DataOps Control Plane](https://github.com/AndyAnh174/dataops-control-plane).

The action uses GitHub's Node 24 runtime, so projects do not need to install Python, Node.js,
or Docker specifically for the agent. Pipeline commands still require their own project tools.

## Usage

Create `dataops.yaml`:

```yaml
version: 1

reports:
  data_quality: artifacts/data-quality-report.json
  anomaly_gate: true # optional: stop when the anomaly model holds the batch

pipeline:
  stages:
    - name: test-backend
      working_directory: backend
      run: |
        uv sync --frozen --group dev
        uv run pytest

    - name: build-frontend
      working_directory: frontend
      run: |
        npm ci
        npm test
        npm run build
```

Call the action after checkout:

```yaml
steps:
  - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1

  - uses: AndyAnh174/dataops-agent@v0
    env:
      DATAOPS_URL: https://dataops.example.com
      DATAOPS_TOKEN: ${{ secrets.DATAOPS_TOKEN }}
```

GitHub metadata such as repository, commit SHA, branch, run ID, attempt, and job name is detected
automatically. Other CI providers can provide the portable `DATAOPS_PROVIDER`,
`DATAOPS_PROJECT_REF`, `DATAOPS_EXTERNAL_RUN_ID`, `DATAOPS_ATTEMPT`, `DATAOPS_COMMIT_SHA`,
`DATAOPS_BRANCH`, and `DATAOPS_JOB_NAME` variables.

## Behavior

- Executes stages sequentially and stops at the first non-zero exit code.
- Mirrors stdout/stderr in the CI log while shipping structured batches to the Control Plane.
- Reports `RUNNING`, then `SUCCESS` or `FAILED` with the failed stage.
- Uploads a configured JSON data-quality report as soon as it exists, including when its stage exits non-zero.
- Batches at most 500 log entries per request.
- Sends `DATAOPS_TOKEN` as a Bearer token and masks it in GitHub Actions output.

`reports.data_quality` is optional and resolved from the action workspace on Linux, macOS, and
Windows. The report must be a JSON object no larger than 100,000 bytes. The Control Plane validates
its contract, redacts recognized secrets, and deduplicates retries by SHA-256 checksum.

`reports.anomaly_gate` (default `false`) turns the platform's anomaly verdict into a gate. When the
project has a trained model and the upload answers `anomaly.is_anomaly: true`, the agent logs the
verdict as an `ERROR` line, marks the stage that produced the report as failed with exit code `3`
(the same code as `dataops-cli report --gate`) and skips the later stages, so a batch that passed
every rule but looks unlike the project's normal batches is not built or deployed. Without a trained
model, or with the gate off, the verdict is only recorded on the platform.

The Control Plane also redacts recognized secrets before Elasticsearch persistence. Keep using the
CI provider's secret masking and never print credentials intentionally.

## Development

```bash
npm ci
npm test
npm run typecheck
npm run format:check
npm run build
```

`dist/index.js` is committed because GitHub downloads JavaScript actions as complete packages at
runtime.

## License

MIT
