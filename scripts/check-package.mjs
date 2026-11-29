import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { posix } from "node:path";

const manifest = JSON.parse(readFileSync("package.json", "utf8"));
const packed = JSON.parse(execFileSync("npm", ["pack", "--dry-run", "--json"], { encoding: "utf8" }));
const files = new Set(packed[0].files.map(({ path }) => path));
const testFile = /\.(?:test|fixture)\.ts$/;
function sourceFiles(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (testFile.test(entry.name) || entry.name === ".npmignore" || entry.name === ".DS_Store") return [];
    const path = posix.join(dir, entry.name);
    return entry.isDirectory() ? sourceFiles(path) : [path];
  });
}
const required = ["package.json", "README.md", "LICENSE", ...manifest.pi.extensions.map((path) => path.replace(/^\.\//, "")), ...sourceFiles("subagents")];
const missing = [...new Set(required)].filter((path) => !files.has(path));
if (missing.length) {
  throw new Error(`Missing from npm package: ${missing.join(", ")}`);
}
const includedTests = [...files].filter(path => testFile.test(path));
if (includedTests.length) {
  throw new Error(`Test files in npm package: ${includedTests.join(", ")}`);
}
console.log(`Package includes ${new Set(required).size} required files.`);
