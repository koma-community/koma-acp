#!/usr/bin/env node
/**
 * Rebuilds `@koma-community/sdk` from `../koma-sdk` inside a temporary
 * directory (leaving `../koma` clean) and updates `./vendor/koma-community-sdk-0.1.0.tgz`.
 */
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const defaultSource = resolve(projectRoot, "..", "koma-sdk");
const sdkSource = process.argv[2] ? resolve(process.argv[2]) : defaultSource;
const vendorDir = join(projectRoot, "vendor");

if (!existsSync(join(sdkSource, "package.json"))) {
  console.error(`Cannot find Koma TypeScript SDK at: ${sdkSource}`);
  process.exit(1);
}

mkdirSync(vendorDir, { recursive: true });
const tempDir = mkdtempSync(join(tmpdir(), "koma-sdk-pack-"));

try {
  cpSync(sdkSource, tempDir, { recursive: true });
  execFileSync("npm", ["ci"], { cwd: tempDir, stdio: "inherit" });
  const packed = execFileSync("npm", ["pack", "--json", "--pack-destination", vendorDir], {
    cwd: tempDir,
    encoding: "utf8",
  });
  const [sdk] = JSON.parse(packed);
  const lockPath = join(projectRoot, "package-lock.json");
  const lock = JSON.parse(readFileSync(lockPath, "utf8"));
  const entry = lock.packages[`node_modules/${sdk.name}`];
  entry.version = sdk.version;
  entry.license = JSON.parse(readFileSync(join(sdkSource, "package.json"), "utf8")).license;
  entry.resolved = `file:vendor/${sdk.filename}`;
  entry.integrity = sdk.integrity;
  writeFileSync(lockPath, JSON.stringify(lock, null, 2) + "\n");
  console.log(`\nUpdated Koma SDK tarball in ${vendorDir}`);
} finally {
  rmSync(tempDir, { recursive: true, force: true });
}
