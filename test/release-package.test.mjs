import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

test("the release archive installs offline without SDK tooling or a second host", async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "kirara-consumer-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const root = new URL("../", import.meta.url);
  const source = readFileSync(new URL("package.json", root), "utf8");
  const { scripts, devDependencies, ...expected } = JSON.parse(source);
  assert.ok(devDependencies.openclaw && devDependencies.typescript);
  assert.ok(expected.peerDependencies.openclaw);
  const archive = execFileSync("npm", ["run", "--silent", "pack:release", "--", cwd], {
    cwd: root, encoding: "utf8",
  }).trim();
  assert.equal(readFileSync(new URL("package.json", root), "utf8"), source);

  writeFileSync(join(cwd, "package.json"), '{"private":true}\n');
  execFileSync("npm", [
    "install", "--offline", "--cache", join(cwd, "cache"), "--ignore-scripts",
    "--no-audit", "--no-fund", "--package-lock", archive,
  ], { cwd });
  const lock = JSON.parse(readFileSync(join(cwd, "package-lock.json"), "utf8"));
  const dir = "node_modules/" + expected.name;
  assert.deepEqual(Object.keys(lock.packages).sort(), ["", dir]);
  const installed = join(cwd, dir);
  const manifest = JSON.parse(readFileSync(join(installed, "package.json"), "utf8"));
  assert.deepEqual(manifest, {
    ...expected, peerDependenciesMeta: { openclaw: { optional: true } },
  });
  const files = [
    "CHANGELOG.md", "LICENSE", "README.md", "SECURITY.md", "assets/icon.png",
    "dist/index.d.ts", "dist/index.js", "dist/index.js.map", "openclaw.plugin.json",
  ];
  const contents = readdirSync(installed, { recursive: true, withFileTypes: true })
    .filter((entry) => !entry.isDirectory())
    .map((entry) => join(entry.parentPath, entry.name).slice(installed.length + 1).replaceAll("\\", "/"));
  assert.deepEqual(contents.sort(), [...files, "package.json"].sort());
  for (const file of files) {
    assert.deepEqual(readFileSync(join(installed, file)), readFileSync(new URL(file, root)));
  }
  const entry = pathToFileURL(join(installed, manifest.openclaw.extensions[0]));
  assert.equal((await import(entry)).default.id, "kirara");
});
