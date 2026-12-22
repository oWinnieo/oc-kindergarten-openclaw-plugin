import { execFileSync } from "node:child_process";
import { constants, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

if (process.argv.length !== 3) throw new Error("Usage: npm run pack:release -- <output-directory>");
const root = fileURLToPath(new URL("../", import.meta.url));
const output = resolve(process.argv[2]);
const scratch = mkdtempSync(join(tmpdir(), "kirara-pack-"));

function pack(cwd, ...args) {
  const result = execFileSync("npm", ["pack", "--ignore-scripts", "--json", ...args], {
    cwd, encoding: "utf8",
  });
  return JSON.parse(result)[0];
}

try {
  const stage = join(scratch, "package");
  mkdirSync(stage);
  // Follow npm's file selection, including its default README and license rules.
  for (const { path } of pack(root, "--dry-run").files) {
    if (path === "package.json") continue;
    mkdirSync(dirname(join(stage, path)), { recursive: true });
    copyFileSync(join(root, path), join(stage, path));
  }

  // The host supplies the API. Keep the peer range and the full OpenClaw metadata.
  const { scripts, devDependencies, ...manifest } = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  manifest.peerDependenciesMeta = {
    ...manifest.peerDependenciesMeta,
    openclaw: { ...manifest.peerDependenciesMeta?.openclaw, optional: true },
  };
  writeFileSync(join(stage, "package.json"), JSON.stringify(manifest, null, 2) + "\n");

  const { filename } = pack(stage, "--pack-destination", scratch);
  mkdirSync(output, { recursive: true });
  const target = join(output, filename);
  copyFileSync(join(scratch, filename), target, constants.COPYFILE_EXCL);
  console.log(target);
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
