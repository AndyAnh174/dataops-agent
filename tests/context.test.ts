import { describe, expect, test } from "vitest";

import { contextFromEnvironment } from "../src/context.js";

describe("contextFromEnvironment", () => {
  test("normalizes GitHub Actions metadata without user configuration", () => {
    const context = contextFromEnvironment({
      GITHUB_ACTIONS: "true",
      GITHUB_JOB: "quality",
      GITHUB_REF_NAME: "main",
      GITHUB_REPOSITORY: "AndyAnh174/dataops-demo-app",
      GITHUB_RUN_ATTEMPT: "3",
      GITHUB_RUN_ID: "99881",
      GITHUB_SHA: "24bc039469aef99b4d9b3d567f268d804e364250",
    });

    expect(context).toEqual({
      attempt: 3,
      branch: "main",
      commitSha: "24bc039469aef99b4d9b3d567f268d804e364250",
      externalRunId: "99881",
      jobName: "quality",
      projectRef: "AndyAnh174/dataops-demo-app",
      provider: "github",
    });
  });

  test("supports another CI provider through the portable DATAOPS variables", () => {
    const context = contextFromEnvironment({
      DATAOPS_ATTEMPT: "2",
      DATAOPS_BRANCH: "develop",
      DATAOPS_COMMIT_SHA: "a51e092",
      DATAOPS_EXTERNAL_RUN_ID: "gitlab-501",
      DATAOPS_JOB_NAME: "test-build",
      DATAOPS_PROJECT_REF: "example/portable-pipeline",
      DATAOPS_PROVIDER: "gitlab",
    });

    expect(context).toEqual({
      attempt: 2,
      branch: "develop",
      commitSha: "a51e092",
      externalRunId: "gitlab-501",
      jobName: "test-build",
      projectRef: "example/portable-pipeline",
      provider: "gitlab",
    });
  });
});
