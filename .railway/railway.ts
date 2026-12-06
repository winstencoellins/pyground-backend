import { defineRailway, github, project, service } from "railway/iac";
// This repository manages only its own resources in the environment. Other
// repositories export their own partial name.
// See https://docs.railway.com/infrastructure-as-code#multi-repo-projects
export const partial = "pyground-backend";
export default defineRailway(() => {
  const pygroundBackend = service("pyground-backend", {
    source: github("winstencoellins/pyground-backend", { branch: "staging", checkSuites: false }),
    build: { buildEnvironment: "V3", builder: "DOCKERFILE", dockerfilePath: "Dockerfile" },
    healthcheck: "/health",
    healthcheckTimeout: 120,
    preDeploy: "bunx --bun prisma migrate deploy",
    replicas: { "asia-southeast1-eqsg3a": 1 },
  });

  return project("pyground", {
    variables: { managed: false },
    resources: [pygroundBackend],
  });
});
