/**
 * Bundles src/ into two single-file ESM outputs with no runtime dependencies.
 *
 * dist/snout.mjs is committed to the repository on purpose: a hook has to run the moment
 * the plugin is installed, and asking a non-technical user to run a build step first is
 * an install failure. CI verifies the committed bundle matches src/.
 */
import { build, transform } from "esbuild";
import { readFileSync, statSync } from "node:fs";
import { spawnSync } from "node:child_process";

const common = {
  bundle: true,
  platform: "node",
  target: "node20",
  format: "esm",
  minify: false, // a user should be able to read the code that gates their files
  legalComments: "none",
  // The UI's brand marks and self-hosted fonts ship inside the bundle and are served from loopback, never fetched.
  loader: { ".md": "text", ".png": "binary", ".woff2": "binary" },
  logLevel: "warning",
  plugins: [{
    name: "inline-ui-assets",
    setup({ onLoad }) {
      onLoad({ filter: /(?:\.browser\.js|\.css)$/ }, async ({ path }) => {
        const loader = path.endsWith(".css") ? "css" : "js";
        const { code } = await transform(readFileSync(path, "utf8").replace(/\r\n/g, "\n"), {
          loader, minify: true, target: "es2020", ...(loader === "js" ? { format: "iife" } : {}),
        });
        return { contents: code, loader: "text" };
      });
    },
  }],
};

await build({ ...common, entryPoints: ["src/cli.ts"], outfile: "dist/snout.mjs", banner: { js: "#!/usr/bin/env node" } });
await build({ ...common, entryPoints: ["src/index.ts"], outfile: "dist/lib.mjs" });

const cli = readFileSync("dist/snout.mjs", "utf8");

if (/console\.log\(/.test(cli)) {
  // stdout is the hook protocol; a stray console.log silently breaks every hook.
  throw new Error("dist/snout.mjs contains console.log — stdout is reserved for the hook protocol");
}

// Node accepts a shebang only on line 1. A second one anywhere is a syntax error that
// unit tests never see, because they import the library bundle rather than run the CLI.
const shebangs = cli.split("\n").filter((l) => l.startsWith("#!")).length;
if (shebangs !== 1 || !cli.startsWith("#!")) {
  throw new Error(`dist/snout.mjs has ${shebangs} shebang line(s); exactly one, on line 1, is required`);
}

// Prove the artifact actually loads and speaks the protocol before we ship it.
const smoke = spawnSync(process.execPath, ["dist/snout.mjs", "version"], { encoding: "utf8" });
const { version } = JSON.parse(readFileSync("package.json", "utf8"));
if (smoke.status !== 0 || smoke.stdout.trim() !== `snout ${version}`) {
  throw new Error(`Expected the built CLI to report snout ${version}: ${smoke.stderr || smoke.stdout}`);
}

for (const f of ["dist/snout.mjs", "dist/lib.mjs"]) {
  console.error(`built ${f} — ${(statSync(f).size / 1024).toFixed(1)} KB`);
}
