import assert from "node:assert/strict";
import test from "node:test";

import {
  SAVED_ANALYSIS_REUSE_MS,
  buildEvidenceDiagnostics,
  isReusableAnalysis,
  markSavedCopyStale,
  readSavedAnalysis,
  reconcileProjectEvidenceFreshness,
  saveAnalysis,
} from "../build/src/evidence-source.js";

const repository = "moritzbrantner/maps";
const revision = "0123456789abcdef0123456789abcdef01234567";
const savedAt = new Date("2026-12-24T12:00:00Z");
const source = {
  id: "coding-tooling",
  label: "Repository verification",
  kind: "coding-tooling-analysis-v1",
  url: `https://moritzbrantner.github.io/coding-tooling/analysis.json/?repo=${repository}`,
};

function memoryStorage() {
  const items = new Map<string, string>();
  return {
    items,
    getItem: (key: string) => items.get(key) ?? null,
    setItem: (key: string, value: string) => void items.set(key, value),
  };
}

function analysis(kpis = { findings: { status: "complete", total: 2 } }) {
  return { schemaVersion: 1, repository: { fullName: repository, revision }, kpis, extra: "large" };
}

test("a saved analysis is reused for an hour and then only as a fallback", () => {
  const storage = memoryStorage();
  saveAnalysis(storage, repository, analysis(), savedAt);
  const saved = readSavedAnalysis(storage, repository);

  assert.ok(saved);
  assert.equal(saved.savedAt, savedAt.toISOString());
  assert.equal(saved.analysis.kpis.findings.total, 2);
  assert.equal(saved.analysis.extra, undefined);
  assert.equal(readSavedAnalysis(storage, "moritzbrantner/other"), null);

  const after = (ms: number) => new Date(savedAt.getTime() + ms);
  assert.equal(isReusableAnalysis(saved, after(SAVED_ANALYSIS_REUSE_MS - 1)), true);
  assert.equal(isReusableAnalysis(saved, after(SAVED_ANALYSIS_REUSE_MS)), false);
  assert.equal(isReusableAnalysis(saved, after(-1)), false);
});

test("an analysis with requests GitHub refused is not saved", () => {
  const storage = memoryStorage();
  const refused = { findings: { status: "unavailable", total: 0, reason: "github-http-403" } };
  saveAnalysis(storage, repository, analysis(refused), savedAt);
  assert.equal(storage.items.size, 0);
});

test("unusable storage never breaks the page", () => {
  const blocked = {
    getItem: () => {
      throw new Error("blocked");
    },
    setItem: () => {
      throw new Error("full");
    },
  };
  saveAnalysis(blocked, repository, analysis(), savedAt);
  assert.equal(readSavedAnalysis(blocked, repository), null);
  assert.equal(readSavedAnalysis({ getItem: () => "{not json" }, repository), null);
  assert.equal(readSavedAnalysis(null, repository), null);
});

test("a rate-limited source says so", () => {
  const [row] = buildEvidenceDiagnostics(
    [
      {
        source,
        state: "unavailable",
        error: "GitHub rejected the anonymous request, usually because the public API rate limit was reached.",
      },
    ],
    repository,
  );
  assert.equal(row?.diagnostic.code, "rate-limited");
});

test("a fallback copy is stale and cannot confirm the current revision", () => {
  const normalized = markSavedCopyStale({
    state: "current",
    repository,
    revision,
    producer: "coding-tooling",
    metrics: [
      { label: "Findings", value: 2, state: "complete · current" },
      { label: "Coverage", state: "unavailable" },
    ],
    accomplishments: [],
  });
  assert.deepEqual(normalized.metrics.map((metric) => metric.state), ["stale", "unavailable"]);

  const runtime = {
    source: { id: "runtime", label: "Runtime", kind: "project-evidence-v1", url: "/maps/runtime.json" },
    payload: { schemaVersion: 1, repository, revision, metrics: [] },
    normalized: {
      state: "passed",
      repository,
      revision,
      producer: "runtime-profiler",
      metrics: [],
      accomplishments: [],
    },
  };
  const results = reconcileProjectEvidenceFreshness(
    [{ source, normalized, state: normalized.state, fallback: true }, runtime],
    repository,
  );
  const rows = buildEvidenceDiagnostics(results, repository);
  assert.deepEqual(
    rows.map((row) => row.diagnostic.code),
    ["saved-copy", "current-revision-unavailable"],
  );
});
