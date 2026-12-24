import {
  acceptCodingToolingAnalysisMessage,
  buildEvidenceDiagnostics,
  isRateLimitError,
  isReusableAnalysis,
  markSavedCopyStale,
  readJsonEvidenceResponse,
  readSavedAnalysis,
  reconcileProjectEvidenceFreshness,
  saveAnalysis,
} from "./evidence-source.js";
import type {
  EvidenceAccomplishment,
  EvidenceDiagnostic,
  EvidenceDiagnosticRow,
  EvidenceMetric,
  EvidenceResult,
  EvidenceSource,
  NormalizedEvidence,
} from "./evidence-source.js";
import { applyTranslations, translate } from "./site-localization.js";
import {
  LOCALE_SETTING_ID,
  installSitePreferences,
  type SitePreferencesConfig,
} from "./site-preferences.js";

type RuntimeConfig = SitePreferencesConfig & {
  project: {
    name: string;
    repository: string;
    basePath: string;
  };
  evidenceSources?: EvidenceSource[];
};

declare global {
  interface Window {
    __PROJECT_PAGES_CONFIG__?: RuntimeConfig;
  }
}

const config = window.__PROJECT_PAGES_CONFIG__;
const page = document.body.dataset.page;
let preferenceController: ReturnType<typeof installSitePreferences> | null = null;
let renderedResults: EvidenceResult[] = [];
let evidenceLoaded = false;
let rateLimitReset: Date | null = null;

if (config) {
  preferenceController = installSitePreferences(config, {
    onChange({ effective }) {
      applyPageLocalization(effective[LOCALE_SETTING_ID]);
      syncLanguageFlag(effective[LOCALE_SETTING_ID]);
      if (evidenceLoaded) rerenderEvidence();
    },
  });
  applyPageLocalization(preferenceController.current()[LOCALE_SETTING_ID]);
}

if (config && (page === "stats" || page === "evidence")) {
  document
    .querySelector<HTMLButtonElement>("#evidence-retry")
    ?.addEventListener("click", () => void retryEvidence());
  void loadEvidence();
}

function currentLocale(): string {
  return preferenceController?.current()[LOCALE_SETTING_ID] ?? document.documentElement.lang ?? "en";
}

function t(key: string, values: Readonly<Record<string, unknown>> = {}): string {
  return translate(config, currentLocale(), key, values);
}

function applyPageLocalization(locale: string): void {
  applyTranslations(document, config, locale);
  if (!config?.project) return;
  const pageLabel =
    page === "stats"
      ? translate(config, locale, "stats.title")
      : page === "evidence"
        ? translate(config, locale, "evidence.title")
        : page === "preferences"
          ? translate(config, locale, "preferences.summary")
          : null;
  document.title = pageLabel ? `${pageLabel} · ${config.project.name}` : config.project.name;
}

function syncLanguageFlag(locale: string): void {
  const select = document.querySelector<HTMLSelectElement>(
    '.quick-control--language select[data-preference-id="localization.locale"]',
  );
  const flag = document.querySelector<HTMLElement>("[data-language-flag]");
  if (!select || !flag) return;
  const option = [...select.options].find((candidate) => candidate.value === locale);
  flag.textContent = option?.dataset.flag ?? "🌐";
}

async function loadEvidence(forceLive = false): Promise<void> {
  const sources = await Promise.all(
    (config?.evidenceSources ?? []).map((source) => readSource(source, forceLive)),
  );
  if (!config) return;
  rateLimitReset = sources.some((result) => isRateLimitError(result.error))
    ? await readRateLimitReset()
    : null;
  evidenceLoaded = true;
  renderedResults = reconcileProjectEvidenceFreshness(sources, config.project.repository);
  renderCurrentEvidence();
}

async function retryEvidence(): Promise<void> {
  const button = document.querySelector<HTMLButtonElement>("#evidence-retry");
  const status = document.querySelector<HTMLElement>("#stats-status, #evidence-status");
  // aria-disabled keeps keyboard focus on the button while the request runs.
  if (!button || button.getAttribute("aria-disabled") === "true") return;
  button.setAttribute("aria-disabled", "true");
  if (status) status.textContent = t(page === "stats" ? "stats.loading" : "evidence.loading");
  try {
    await loadEvidence(true);
  } finally {
    button.removeAttribute("aria-disabled");
  }
}

/** GitHub does not count this request against the limit. */
async function readRateLimitReset(): Promise<Date | null> {
  try {
    const response = await fetch("https://api.github.com/rate_limit", {
      cache: "no-store",
      signal: AbortSignal.timeout(5_000),
    });
    const core = (await response.json())?.resources?.core;
    return core?.remaining === 0 && Number.isFinite(core.reset)
      ? new Date(core.reset * 1000)
      : null;
  } catch {
    return null;
  }
}

function rerenderEvidence(): void {
  if (!config) return;
  renderedResults = renderedResults.map((result) => {
    if (!result.payload) return result;
    return loadedResult(result.source, result.payload, result);
  });
  renderedResults = reconcileProjectEvidenceFreshness(renderedResults, config.project.repository);
  renderCurrentEvidence();
}

function renderCurrentEvidence(): void {
  renderNotice(renderedResults);
  if (page === "stats") renderStats(renderedResults);
  if (page === "evidence") renderEvidence(renderedResults);
}

async function readSource(source: EvidenceSource, forceLive: boolean): Promise<EvidenceResult> {
  try {
    if (source.kind === "coding-tooling-analysis-v1") {
      return await readCodingToolingSource(source, forceLive);
    }
    return loadedResult(source, await fetchJsonSource(source));
  } catch (error) {
    return { source, state: "unavailable", error: errorMessage(error) };
  }
}

/**
 * One live analysis costs about 30 of the 60 anonymous GitHub requests a network gets per hour, so
 * a recent result is reused across page views and an older one is the fallback when GitHub refuses.
 */
async function readCodingToolingSource(
  source: EvidenceSource,
  forceLive: boolean,
): Promise<EvidenceResult> {
  const repository = new URL(source.url, location.href).searchParams.get("repo") ?? "";
  const storage = browserStorage();
  const saved = readSavedAnalysis(storage, repository);
  if (saved && !forceLive && isReusableAnalysis(saved)) {
    return loadedResult(source, saved.analysis, { savedAt: saved.savedAt });
  }
  try {
    const analysis = await readCodingToolingBrowserSource(source);
    saveAnalysis(storage, repository, analysis);
    return loadedResult(source, analysis);
  } catch (error) {
    if (!saved) throw error;
    return loadedResult(source, saved.analysis, {
      savedAt: saved.savedAt,
      fallback: true,
      error: errorMessage(error),
    });
  }
}

function loadedResult(
  source: EvidenceSource,
  payload: any,
  origin: Pick<EvidenceResult, "savedAt" | "fallback" | "error"> = {},
): EvidenceResult {
  const loaded = normalizeSource(source, payload);
  const normalized = origin.fallback ? markSavedCopyStale(loaded) : loaded;
  return {
    source,
    state: normalized.state,
    payload,
    normalized,
    ...(origin.savedAt ? { savedAt: origin.savedAt } : {}),
    ...(origin.fallback ? { fallback: true } : {}),
    ...(origin.error ? { error: origin.error } : {}),
  };
}

function browserStorage(): Storage | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function fetchJsonSource(source: EvidenceSource): Promise<any> {
  const response = await fetch(source.url, { cache: "no-store" });
  return readJsonEvidenceResponse(response);
}

function readCodingToolingBrowserSource(source: EvidenceSource): Promise<any> {
  const url = new URL(source.url, location.href);
  const repository = url.searchParams.get("repo");
  if (!repository) {
    return Promise.reject(
      new Error("coding-tooling analysis source requires ?repo=owner/repository"),
    );
  }
  const requestedRepository = repository;

  const expectedOrigin = url.origin;
  url.searchParams.set("postMessage", "1");

  return new Promise<any>((resolve, reject) => {
    const iframe = document.createElement("iframe");
    iframe.hidden = true;
    iframe.setAttribute("aria-hidden", "true");
    iframe.title = "coding-tooling analysis transport";

    const timeout = window.setTimeout(() => {
      finish(new Error("Timed out waiting for coding-tooling analysis evidence."));
    }, 30_000);

    function onMessage(event: MessageEvent): void {
      const accepted = acceptCodingToolingAnalysisMessage(event, {
        sourceWindow: iframe.contentWindow,
        expectedOrigin,
        repository: requestedRepository,
      });
      if (!accepted) return;
      if ("error" in accepted) {
        finish(new Error(accepted.error));
        return;
      }
      finish(null, accepted.analysis);
    }

    function finish(error: Error | null, payload?: any): void {
      window.clearTimeout(timeout);
      window.removeEventListener("message", onMessage);
      iframe.remove();
      if (error) reject(error);
      else resolve(payload);
    }

    window.addEventListener("message", onMessage);
    iframe.src = url.href;
    document.body.append(iframe);
  });
}

function normalizeSource(source: EvidenceSource, payload: any): NormalizedEvidence {
  if (source.kind === "coding-tooling-analysis-v1") return normalizeCodingTooling(payload);
  if (source.kind === "project-evidence-v1") return normalizeProjectEvidence(payload);
  return {
    state: "incomplete",
    revision: payload?.revision ?? null,
    producer: source.producer ?? source.kind,
    metrics: [],
    accomplishments: [],
  };
}

function normalizeProjectEvidence(payload: any): NormalizedEvidence {
  if (payload?.schemaVersion !== 1 || !Array.isArray(payload?.metrics)) {
    return {
      state: "incomplete",
      repository: payload?.repository ?? null,
      revision: payload?.revision ?? null,
      producer: payload?.producer ?? "project-evidence-v1",
      metrics: [],
      accomplishments: [],
    };
  }
  const status = payload.status ?? "unknown";
  return {
    state: status,
    repository: payload.repository ?? null,
    revision: payload.revision ?? null,
    producer: payload.producer ?? "project-evidence-v1",
    metrics: payload.metrics.map((metric: any) => ({
      label: metric.label ?? metric.id ?? t("common.unnamedMetric"),
      value: formatMetricValue(metric),
      state: metric.state ?? status,
    })),
    accomplishments: Array.isArray(payload.accomplishments) ? payload.accomplishments : [],
  };
}

function normalizeCodingTooling(payload: any): NormalizedEvidence {
  const kpis = payload?.kpis ?? {};
  const rows: EvidenceMetric[] = [];
  const checklist = kpis?.work?.checklist;
  rows.push({
    label: t("coding.checklist"),
    value:
      checklist?.remaining == null || checklist?.total == null
        ? t("common.unavailable")
        : t("coding.checklistValue", {
            remaining: formatNumber(checklist.remaining),
            completed: formatNumber(checklist.completed),
            total: formatNumber(checklist.total),
          }),
    state: kpiState(checklist),
  });
  rows.push({
    label: t("coding.publicContracts"),
    value: ratioValue(
      kpis?.publicContracts?.contracts?.verified,
      kpis?.publicContracts?.contracts?.discovered,
    ),
    state: kpiState(kpis?.publicContracts),
  });
  rows.push({
    label: t("coding.httpEndpoints"),
    value: ratioValue(
      kpis?.publicContracts?.httpEndpoints?.verified,
      kpis?.publicContracts?.httpEndpoints?.discovered,
    ),
    state: kpiState(kpis?.publicContracts),
  });
  rows.push({
    label: t("coding.functionsCovered"),
    value: coverageValue(kpis?.testCoverage?.functions),
    state: kpiState(kpis?.testCoverage),
  });
  rows.push({
    label: t("coding.linesCovered"),
    value: coverageValue(kpis?.testCoverage?.lines),
    state: kpiState(kpis?.testCoverage),
  });
  rows.push({
    label: t("coding.verificationPassed"),
    value: ratioValue(kpis?.verification?.checks?.passed, kpis?.verification?.checks?.planned),
    state: kpiState(kpis?.verification),
  });
  rows.push({
    label: t("coding.actionableFindings"),
    value:
      kpis?.findings?.total == null
        ? t("common.unavailable")
        : t("coding.findingsValue", {
            total: formatNumber(kpis.findings.total),
            highPriority: formatNumber(kpis.findings.highPriority ?? 0),
          }),
    state: kpiState(kpis?.findings),
  });

  const sourceStates = [
    checklist,
    kpis?.publicContracts,
    kpis?.testCoverage,
    kpis?.verification,
    kpis?.findings,
  ].map(kpiState);

  return {
    state: aggregateState(sourceStates),
    repository: payload?.repository?.fullName ?? null,
    revision: payload?.repository?.revision ?? null,
    producer: "coding-tooling",
    metrics: rows,
    accomplishments: [],
  };
}

/** Says why data is missing or old, and offers the actions that still work. */
function renderNotice(results: EvidenceResult[]): void {
  const notice = document.querySelector<HTMLElement>("#evidence-notice");
  const title = document.querySelector<HTMLElement>("#evidence-notice-title");
  const detail = document.querySelector<HTMLElement>("#evidence-notice-detail");
  if (!notice || !title || !detail) return;

  const failed = results.filter((result) => result.error);
  const saved = results.find((result) => result.savedAt);
  notice.hidden = failed.length === 0 && !saved;
  if (notice.hidden) return;
  notice.dataset.kind = failed.length > 0 ? "problem" : "saved";

  const time = saved?.savedAt ? formatDateTime(new Date(saved.savedAt)) : "";
  if (failed.length === 0) {
    title.textContent = t("notice.saved.title", { time });
    detail.textContent = t("notice.saved.detail");
    return;
  }

  const rateLimited = failed.some((result) => isRateLimitError(result.error));
  title.textContent = rateLimited
    ? t("notice.rateLimit.title")
    : t("notice.failed.title", {
        sources: new Intl.ListFormat(currentLocale()).format(
          failed.map((result) => result.source.label),
        ),
      });
  const sentences: string[] = [];
  if (rateLimited) sentences.push(t("notice.rateLimit.detail"));
  if (failed.some((result) => result.fallback)) {
    sentences.push(t("notice.fallback.detail", { time }));
  }
  sentences.push(
    rateLimited && rateLimitReset
      ? t("notice.rateLimit.reset", { time: formatDateTime(rateLimitReset) })
      : t("notice.retry.detail"),
  );
  detail.textContent = sentences.join(" ");
}

function formatDateTime(date: Date): string {
  return new Intl.DateTimeFormat(currentLocale(), {
    dateStyle: "medium",
    timeStyle: "short",
  }).format(date);
}

function renderStats(results: EvidenceResult[]): void {
  const table = document.querySelector<HTMLElement>("#stats-table");
  const status = document.querySelector<HTMLElement>("#stats-status");
  const accomplishments = document.querySelector<HTMLElement>("#accomplishments");
  if (!table || !status || !accomplishments) return;

  const rows = results.reduce<Array<EvidenceMetric & { source: EvidenceSource }>>((items, result) => {
    if (!result.normalized) {
      items.push({
        label: result.source.label,
        value: t("common.unavailable"),
        ...(result.state === undefined ? {} : { state: result.state }),
        source: result.source,
      });
      return items;
    }
    items.push(
      ...result.normalized.metrics.map((metric) => ({ ...metric, source: result.source })),
    );
    return items;
  }, []);

  table.replaceChildren(...rows.map(metricRow));
  hideEmptyTable(table);
  delete status.dataset.i18n;
  const loaded = results.filter((result) => result.normalized);
  const measurements = loaded.reduce(
    (total, result) => total + (result.normalized?.metrics.length ?? 0),
    0,
  );
  if (results.length === 0) {
    status.textContent = t("stats.status.notConfigured");
  } else if (loaded.length === 0) {
    status.textContent = t("stats.status.noneLoaded");
  } else {
    status.textContent = t(
      loaded.length === 1 ? "stats.status.oneSource" : "stats.status.manySources",
      { measurements: formatNumber(measurements), sources: formatNumber(loaded.length) },
    );
  }

  const published = results.flatMap((result) =>
    (result.normalized?.accomplishments ?? []).map((item) => ({ ...item, source: result.source })),
  );
  if (!published.length) {
    accomplishments.replaceChildren(paragraph(t("stats.noAccomplishments")));
    return;
  }
  const list = document.createElement("ol");
  list.className = "accomplishment-list";
  for (const item of published) {
    const li = document.createElement("li");
    const heading = document.createElement("strong");
    heading.textContent = item.title ?? t("stats.recordedAccomplishment");
    const detail = document.createElement("p");
    detail.textContent = item.detail ?? "";
    const meta = document.createElement("small");
    meta.textContent = [
      item.state,
      item.revision ? shortRevision(item.revision) : null,
      item.source.label,
    ]
      .filter(Boolean)
      .join(" · ");
    li.append(heading, detail, meta);
    list.append(li);
  }
  accomplishments.replaceChildren(list);
}

function renderEvidence(results: EvidenceResult[]): void {
  if (!config) return;
  const tableBody = document.querySelector<HTMLElement>("#evidence-table");
  const status = document.querySelector<HTMLElement>("#evidence-status");
  if (!tableBody || !status) return;

  const diagnostics = buildEvidenceDiagnostics(results, config.project.repository);
  tableBody.replaceChildren(...diagnostics.map(evidenceRow));
  hideEmptyTable(tableBody);

  const attention = diagnostics.filter((item) => item.diagnostic.code !== "current").length;
  delete status.dataset.i18n;
  if (diagnostics.length === 0) {
    status.textContent = t("evidence.status.notConfigured");
    return;
  }
  status.textContent = attention
    ? t("evidence.status.attention", {
        attention: formatNumber(attention),
        total: formatNumber(diagnostics.length),
      })
    : t(
        diagnostics.length === 1 ? "evidence.status.currentOne" : "evidence.status.currentMany",
        { total: formatNumber(diagnostics.length) },
      );
}

function evidenceRow(item: EvidenceDiagnosticRow): HTMLTableRowElement {
  const row = document.createElement("tr");
  row.id = evidenceAnchor(item.source.id);

  const sourceCell = document.createElement("th");
  sourceCell.scope = "row";
  const link = document.createElement("a");
  link.href = item.source.url;
  link.textContent = item.source.label;
  sourceCell.append(link);

  row.append(
    sourceCell,
    cell(item.repository ?? t("common.unknown")),
    cell(item.producer),
    stateCell(item.state),
    timeCell(item.generatedAt),
    revisionCell(item.evidenceRevision),
    revisionCell(item.currentRevision),
    diagnosticCell(item.diagnostic),
  );
  return labelCells(row, [
    "evidence.table.source",
    "evidence.table.repository",
    "evidence.table.producer",
    "evidence.table.state",
    "evidence.table.generated",
    "evidence.table.evidenceRevision",
    "evidence.table.currentRevision",
    "evidence.table.diagnostic",
  ]);
}

/**
 * Phones show each row as a block, so every cell carries its column name. That layout removes the
 * table semantics in some browsers, so the roles are stated.
 */
function labelCells(row: HTMLTableRowElement, columnKeys: string[]): HTMLTableRowElement {
  row.setAttribute("role", "row");
  for (const [index, item] of [...row.cells].entries()) {
    item.dataset.label = t(columnKeys[index] ?? "");
    item.setAttribute("role", index === 0 ? "rowheader" : "cell");
  }
  return row;
}

function hideEmptyTable(body: HTMLElement): void {
  const wrapper = body.closest<HTMLElement>(".table-scroll");
  if (wrapper) wrapper.hidden = body.childElementCount === 0;
}

function metricRow(metric: EvidenceMetric & { source: EvidenceSource }): HTMLTableRowElement {
  const row = document.createElement("tr");
  const labelCell = document.createElement("th");
  labelCell.scope = "row";
  labelCell.textContent = metric.label ?? t("common.unnamedMetric");
  const sourceLink = document.createElement("a");
  sourceLink.href = metric.source.url;
  sourceLink.textContent = metric.source.label;
  const sourceCell = document.createElement("td");
  sourceCell.append(sourceLink);
  row.append(labelCell, cell(metric.value), metricStateCell(metric), sourceCell);
  return labelCells(row, [
    "stats.table.metric",
    "stats.table.value",
    "stats.table.state",
    "stats.table.source",
  ]);
}

function metricStateCell(metric: EvidenceMetric & { source: EvidenceSource }): HTMLTableCellElement {
  if (!config) return stateCell(metric.state);
  const td = stateCell(metric.state);
  if (stateKey(metric.state) === "current" || !metric.source?.id) return td;

  const link = document.createElement("a");
  link.href = `${config.project.basePath}evidence/#${evidenceAnchor(metric.source.id)}`;
  link.textContent = td.textContent;
  link.setAttribute(
    "aria-label",
    t("evidence.inspectDiagnostics", { state: td.textContent, source: metric.source.label }),
  );
  td.replaceChildren(link);
  return td;
}

function diagnosticCell(diagnostic: EvidenceDiagnostic): HTMLTableCellElement {
  const td = document.createElement("td");
  const strong = document.createElement("strong");
  strong.textContent = diagnostic.code;
  const detail = document.createElement("small");
  detail.textContent = diagnostic.message;
  td.append(strong, document.createElement("br"), detail);
  return td;
}

function timeCell(value: string | null): HTMLTableCellElement {
  const td = document.createElement("td");
  if (!value) {
    td.textContent = t("common.unknown");
    return td;
  }
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    td.textContent = value;
    return td;
  }
  const time = document.createElement("time");
  time.dateTime = value;
  time.title = value;
  time.textContent = date.toLocaleString(currentLocale());
  td.append(time);
  return td;
}

function revisionCell(value: string | null | undefined): HTMLTableCellElement {
  const td = document.createElement("td");
  if (!value) {
    td.textContent = t("common.unknown");
    return td;
  }
  const code = document.createElement("code");
  code.title = String(value);
  code.textContent = shortRevision(value);
  td.append(code);
  return td;
}

function evidenceAnchor(sourceId: unknown): string {
  return `source-${String(sourceId ?? "unknown").replace(/[^A-Za-z0-9_-]/g, "-")}`;
}

function cell(value: unknown): HTMLTableCellElement {
  const td = document.createElement("td");
  td.textContent = value == null ? t("common.unavailable") : String(value);
  return td;
}

function stateCell(value: unknown): HTMLTableCellElement {
  const td = cell(value ?? "unavailable");
  td.dataset.state = stateKey(value);
  return td;
}

function paragraph(text: string): HTMLParagraphElement {
  const p = document.createElement("p");
  p.className = "muted";
  p.textContent = text;
  return p;
}

function formatMetricValue(metric: EvidenceMetric): string {
  if (metric.value == null) return t("common.unavailable");
  const value = typeof metric.value === "number" ? formatNumber(metric.value) : String(metric.value);
  const unit = metric.unit ? ` ${metric.unit}` : "";
  const baseline =
    metric.baseline == null
      ? ""
      : ` · ${t("common.baseline", { value: `${formatNumber(metric.baseline)}${unit}` })}`;
  return `${value}${unit}${baseline}`;
}

function coverageValue(metric: any): string {
  if (!metric || metric.covered == null || metric.total == null) return t("common.unavailable");
  return `${formatNumber(metric.covered)}/${formatNumber(metric.total)} · ${formatPercent(metric.percent)}`;
}

function ratioValue(numerator: unknown, denominator: unknown): string {
  if (numerator == null || denominator == null) return t("common.unavailable");
  const numericNumerator = Number(numerator);
  const numericDenominator = Number(denominator);
  if (numericDenominator === 0) return t("coding.discoveredZero");
  return `${formatNumber(numerator)}/${formatNumber(denominator)} · ${formatPercent((numericNumerator / numericDenominator) * 100)}`;
}

function kpiState(kpi: any): string {
  if (!kpi) return "unavailable";
  return joinState(kpi.status ?? "unavailable", kpi.freshness ?? "unknown");
}

function joinState(status: string, freshness: string): string {
  return freshness && freshness !== "unknown" ? `${status} · ${freshness}` : status;
}

function aggregateState(states: string[]): string {
  if (states.some((value) => stateKey(value) === "unavailable")) return "incomplete";
  if (states.some((value) => stateKey(value) === "incomplete")) return "incomplete";
  if (states.some((value) => String(value).includes("stale"))) return "incomplete · stale";
  return "current";
}

function stateKey(value: unknown): string {
  const normalized = String(value ?? "unavailable").toLowerCase();
  if (normalized.includes("unavailable")) return "unavailable";
  if (
    normalized.includes("incomplete") ||
    normalized.includes("stale") ||
    normalized.includes("unverified") ||
    normalized.includes("revision missing") ||
    normalized.includes("repository mismatch")
  )
    return "incomplete";
  if (normalized.includes("failed") || normalized.includes("regression")) return "failed";
  if (normalized.includes("current") || normalized.includes("passed")) return "current";
  return "unknown";
}

function formatPercent(value: unknown): string {
  if (!Number.isFinite(Number(value))) return "n/a";
  return new Intl.NumberFormat(currentLocale(), {
    style: "percent",
    maximumFractionDigits: 2,
  }).format(Number(value) / 100);
}

function formatNumber(value: unknown): string {
  return Number.isFinite(Number(value))
    ? new Intl.NumberFormat(currentLocale()).format(Number(value))
    : String(value);
}

function shortRevision(value: unknown): string {
  return String(value).slice(0, 12);
}
