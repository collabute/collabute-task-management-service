import { existsSync, readFileSync } from "node:fs";

const packageJson = JSON.parse(readFileSync("package.json", "utf8"));
const tsconfigBuild = JSON.parse(readFileSync("tsconfig.build.json", "utf8"));
const testPath = "src/suggestions/resolve-transcript-citation.test.ts";
const testSource = existsSync(testPath) ? readFileSync(testPath, "utf8") : "";

// #region agent log
fetch("http://127.0.0.1:7383/ingest/40f86fb0-f1cc-4c60-bbf6-4074bd8292b7", {
  method: "POST",
  headers: {
    "Content-Type": "application/json",
    "X-Debug-Session-Id": "bd3616",
  },
  body: JSON.stringify({
    sessionId: "bd3616",
    runId: "pre-fix",
    hypothesisId: "A,B,C,D",
    location: "scripts/debug-build-config.mjs:7",
    message: "Build config before Nest compile",
    data: {
      buildExclude: tsconfigBuild.exclude,
      jestTestRegex: packageJson.jest?.testRegex,
      testPath,
      testFileExists: existsSync(testPath),
      testImportsBunTest: testSource.includes('"bun:test"') || testSource.includes("'bun:test'"),
    },
    timestamp: Date.now(),
  }),
}).catch(() => {});
// #endregion

// #region agent log
console.error(
  JSON.stringify({
    sessionId: "bd3616",
    runId: "pre-fix",
    hypothesisId: "A,B,C,D",
    location: "scripts/debug-build-config.mjs:38",
    message: "Build config before Nest compile console mirror",
    data: {
      buildExclude: tsconfigBuild.exclude,
      jestTestRegex: packageJson.jest?.testRegex,
      testPath,
      testFileExists: existsSync(testPath),
      testImportsBunTest: testSource.includes('"bun:test"') || testSource.includes("'bun:test'"),
    },
    timestamp: Date.now(),
  })
);
// #endregion
