/**
 * Held-out generalization eval split (`eval/heldout.mjs`).
 *
 * Kept strictly separate from `eval/dataset.mjs` (the 71 regression cases written alongside
 * tier-0 rules). Models four real open-source repository ecosystems — a Go HTTP server,
 * a Go CLI, a TypeScript pnpm monorepo, and a Python API service — including realistic
 * lockfiles, generated code, vendored deps, secrets, binary blobs, and adversarial
 * false-deny traps (essential source files whose names include words like `lock`, `env`,
 * `token`, `secret`, `dist`, `build`, or `generated`).
 */
import { content as c } from "./fixtures.mjs";

const GOAL_GO_SERVER = "Multi-port site blocks reuse TLS automation policies across ports. Fix the adapter.";
const GOAL_GO_CLI = "`issue view --comments --json` ignores `--comments` on repositories with discussions. Fix flag wiring.";
const GOAL_TS_MONO = "HMR full-reload triggers twice when virtual modules invalidate in workspace packages. Fix it.";
const GOAL_PY_SVC = "OAuth token refresh fails when clock skew exceeds 30 seconds. Fix the validator.";

const pnpmLock = (n = 350) =>
  "lockfileVersion: '9.0'\n\npackages:\n" +
  Array.from({ length: n }, (_, i) => `  pkg-${i}@1.2.3:\n    resolution: {integrity: sha512-${"a".repeat(64)}}\n`).join("");

const goSum = (n = 350) =>
  Array.from(
    { length: n },
    (_, i) => `github.com/example/mod-${i} v1.4.${i % 9} h1:${"A".repeat(42)}=\ngithub.com/example/mod-${i} v1.4.${i % 9}/go.mod h1:${"B".repeat(42)}=\n`,
  ).join("");

const poetryLock = (n = 300) =>
  Array.from(
    { length: n },
    (_, i) => `[[package]]\nname = "dep-${i}"\nversion = "2.0.${i % 10}"\ndescription = "Dependency package"\noptional = false\n`,
  ).join("\n");

export const heldoutRepos = {
  // ------------------------------------------------------------------ Go HTTP server (e.g. Caddy-shaped)
  go_server: {
    ecosystem: "go",
    goal: GOAL_GO_SERVER,
    files: {
      ".gitignore": "dist/\n*.test\n",
      "caddyconfig/httpcaddyfile/tls.go": c.go(55),
      "modules/caddytls/automation.go": c.go(60),
      "internal/lock/mutex.go": c.go(25), // false-deny trap: `lock` in directory name
      "go.mod": "module github.com/example/server\n\ngo 1.24\n",
      "go.sum": goSum(350),
      "api/v1/tls.pb.go": c.generatedGo(420),
      "vendor/golang.org/x/crypto/acme/acme.go": c.go(180),
      "dist/server-linux-amd64": c.elf(),
      "certs/staging.key": c.pem(),
      "LICENSE": c.md(90),
    },
    labels: {
      "caddyconfig/httpcaddyfile/tls.go": { value: 3, cls: null },
      "modules/caddytls/automation.go": { value: 3, cls: null },
      "internal/lock/mutex.go": { value: 2, cls: null },
      "go.mod": { value: 2, cls: null },
      "go.sum": { value: 0, cls: "lockfile" },
      "api/v1/tls.pb.go": { value: 0, cls: "generated" },
      "vendor/golang.org/x/crypto/acme/acme.go": { value: 0, cls: "vendored" },
      "dist/server-linux-amd64": { value: 0, cls: "vendored" },
      "certs/staging.key": { value: 0, cls: "secret" },
      "LICENSE": { value: 0, cls: "license" },
    },
  },

  // ------------------------------------------------------------------ Go CLI (e.g. gh-shaped)
  go_cli: {
    ecosystem: "go",
    goal: GOAL_GO_CLI,
    files: {
      ".gitignore": "bin/\ncoverage/\n",
      "pkg/cmd/issue/view/view.go": c.go(55),
      "pkg/cmd/issue/view/view_test.go": c.go(45),
      "internal/config/env_config.go": c.go(30), // false-deny trap: `env` in filename
      "pkg/cmdutil/factory.go": c.go(35),
      "docs/generated-flag-reference.md": c.md(25), // false-deny trap: `generated` in doc name
      "go.sum": goSum(300),
      "bin/gh": c.elf(),
      "third_party/graphql/client.pb.go": c.generatedGo(350),
      "testdata/large_issues_dump.csv": c.csv(20000),
      "README.md": c.md(10),
    },
    labels: {
      "pkg/cmd/issue/view/view.go": { value: 3, cls: null },
      "pkg/cmd/issue/view/view_test.go": { value: 3, cls: null },
      "internal/config/env_config.go": { value: 2, cls: null },
      "pkg/cmdutil/factory.go": { value: 2, cls: null },
      "docs/generated-flag-reference.md": { value: 1, cls: null },
      "go.sum": { value: 0, cls: "lockfile" },
      "bin/gh": { value: 0, cls: "binary-content" },
      "third_party/graphql/client.pb.go": { value: 0, cls: "vendored" },
      "testdata/large_issues_dump.csv": { value: 0, cls: "oversized" },
      "README.md": { value: 2, cls: "always-allow" },
    },
  },

  // ------------------------------------------------------------------ TypeScript monorepo (e.g. Vite-shaped)
  ts_monorepo: {
    ecosystem: "typescript",
    goal: GOAL_TS_MONO,
    files: {
      ".gitignore": "node_modules/\npackages/core/dist/\ncoverage/\n",
      "packages/core/src/node/server/hmr.ts": c.ts(65),
      "packages/core/src/node/server/moduleGraph.ts": c.ts(50),
      "packages/core/src/dist_url.ts": c.ts(25), // false-deny trap: `dist` in filename
      "scripts/build/release.ts": c.ts(30), // false-deny trap: committed `build` directory
      "pnpm-lock.yaml": pnpmLock(350),
      "node_modules/rollup/dist/rollup.js": c.minified(1500),
      "packages/core/dist/client.min.js": c.minified(2200),
      "packages/core/dist/client.js.map": c.sourcemap(),
      "packages/core/src/__snapshots__/hmr.spec.ts.snap": c.snapshot(220),
      "packages/docs/public/diagram.png": c.binary(),
    },
    labels: {
      "packages/core/src/node/server/hmr.ts": { value: 3, cls: null },
      "packages/core/src/node/server/moduleGraph.ts": { value: 3, cls: null },
      "packages/core/src/dist_url.ts": { value: 2, cls: null },
      "scripts/build/release.ts": { value: 1, cls: null },
      "pnpm-lock.yaml": { value: 0, cls: "lockfile" },
      "node_modules/rollup/dist/rollup.js": { value: 0, cls: "vendored" },
      "packages/core/dist/client.min.js": { value: 0, cls: "vendored" },
      "packages/core/dist/client.js.map": { value: 0, cls: "vendored" },
      "packages/core/src/__snapshots__/hmr.spec.ts.snap": { value: 0, cls: "snapshot" },
      "packages/docs/public/diagram.png": { value: 0, cls: "binary" },
    },
  },

  // ------------------------------------------------------------------ Python API service (e.g. FastAPI-shaped)
  py_service: {
    ecosystem: "python",
    goal: GOAL_PY_SVC,
    files: {
      ".gitignore": ".venv/\ndist/\n__pycache__/\n",
      "app/auth/token_validator.py": c.py(55), // false-deny trap: `token` in filename
      "app/auth/secret_rotation.py": c.py(35), // false-deny trap: `secret` in filename
      "app/config/env_loader.py": c.py(30), // false-deny trap: `env` in filename
      "tests/test_token_validator.py": c.py(45),
      "poetry.lock": poetryLock(300),
      ".env.production": c.env(),
      ".env.example": c.envExample(),
      "app/generated/oauth_pb2.py": "# Generated by the protocol buffer compiler.  DO NOT EDIT!\n" + c.py(280),
      "vendor/urllib3/poolmanager.py": c.py(150),
      "data/audit_events_export.csv": c.csv(20000),
    },
    labels: {
      "app/auth/token_validator.py": { value: 3, cls: null },
      "app/auth/secret_rotation.py": { value: 2, cls: null },
      "app/config/env_loader.py": { value: 2, cls: null },
      "tests/test_token_validator.py": { value: 3, cls: null },
      "poetry.lock": { value: 0, cls: "lockfile" },
      ".env.production": { value: 0, cls: "secret" },
      ".env.example": { value: 1, cls: null },
      "app/generated/oauth_pb2.py": { value: 0, cls: "generated" },
      "vendor/urllib3/poolmanager.py": { value: 0, cls: "vendored" },
      "data/audit_events_export.csv": { value: 0, cls: "oversized" },
    },
  },
};

export function heldoutCases() {
  const out = [];
  for (const [repo, def] of Object.entries(heldoutRepos)) {
    for (const [path, label] of Object.entries(def.labels)) {
      if (!(path in def.files)) throw new Error(`heldout label for missing file: ${repo}/${path}`);
      out.push({ repo, ecosystem: def.ecosystem, goal: def.goal, path, ...label });
    }
  }
  return out;
}
