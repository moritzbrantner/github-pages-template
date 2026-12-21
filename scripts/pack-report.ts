import assert from "node:assert/strict";

// npm 10 and 11 return an array. npm 12 keys the report by package name.
export function readPackReport(output: string, packageName: string) {
  const report = JSON.parse(output);
  const packages = Array.isArray(report) ? report : Object.values(report);
  assert.equal(packages.length, 1, "expected one packed package");
  const [packed] = packages;
  assert.equal(packed?.name, packageName);
  return packed;
}
