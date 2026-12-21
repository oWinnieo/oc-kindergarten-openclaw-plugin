import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import test from "node:test";

test("the npm package includes a PNG icon for the ClawHub catalog", () => {
  const [pkg] = JSON.parse(
    execFileSync("npm", ["pack", "--dry-run", "--ignore-scripts", "--json"], {
      cwd: new URL("../", import.meta.url),
      encoding: "utf8",
    }),
  );
  const icon = pkg.files.find((file) => file.path === "assets/icon.png");
  assert.ok(icon, "missing assets/icon.png in npm package");
  assert.ok(icon.size <= 512 * 1024, "ClawHub icon exceeds 512 KiB");
  const png = readFileSync(new URL("../assets/icon.png", import.meta.url));
  assert.equal(png.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
});
