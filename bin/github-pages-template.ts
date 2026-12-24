#!/usr/bin/env node

import { constants, copyFile, lstat, mkdir, readFile, readdir, rm, rmdir, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, posix, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { translate } from "../src/site-localization.js";
import {
  COLOR_SCHEME_SETTING_ID,
  COLOR_SCHEME_VALUES,
  CONTRAST_SETTING_ID,
  CONTRAST_VALUES,
  LOCALE_SETTING_ID,
  PREFERENCE_STORAGE_KEY,
  configuredLocales,
  isRtlLocale,
  preferenceDefaults,
} from "../src/site-preferences.js";

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const managedBy = "@moritzbrantner/github-pages-template";
const [, , command, ...rawArgs] = process.argv;
if (command !== "build") {
  fail("Usage: github-pages-template build --config <file> --out <dir> [--augment]");
}

const args = parseArgs(rawArgs);
if (!args.config || !args.out) {
  fail("Both --config and --out are required.");
}

const configPath = resolve(args.config);
const configDir = dirname(configPath);
const outDir = resolve(args.out);
const config = JSON.parse(await readFile(configPath, "utf8"));
validateConfig(config);

const mode = args.augment ? "augment" : "full";
const pages = new Map([
  ["stats/index.html", renderPage(config, "stats")],
  ["evidence/index.html", renderPage(config, "evidence")],
  ["preferences/index.html", renderPage(config, "preferences")],
  ["agent.json", `${JSON.stringify(renderAgentManifest(config, mode), null, 2)}\n`],
]);
if (!args.augment) pages.set("index.html", renderPage(config, "overview"));

const plan = await planOutputs(config.copy ?? []);
pages.set("project-pages.json", `${JSON.stringify({
  schemaVersion: 1,
  managedBy,
  mode,
  generatedFrom: config.project.repository,
  managedPaths: [...plan.files].sort(),
  managedDirectories: [...plan.directories].sort(),
  config,
}, null, 2)}\n`);

if (args.augment) {
  await prepareAugment(plan);
} else {
  checkCopyInputs(plan);
  await rm(outDir, { recursive: true, force: true });
}

const parents = new Set([...plan.files].map((path) => dirname(resolve(outDir, path))));
for (const path of plan.directories) parents.add(resolve(outDir, path));
for (const path of parents) await mkdir(path, { recursive: true });
for (const [path, source] of plan.copies) {
  await copyFile(source, resolve(outDir, path), constants.COPYFILE_EXCL);
}
for (const [path, content] of pages) {
  await writeFile(resolve(outDir, path), content, { flag: "wx" });
}

type CliArguments = {
  augment: boolean;
  config?: string;
  out?: string;
};

function parseArgs(values: string[]): CliArguments {
  const result: CliArguments = { augment: false };
  for (let index = 0; index < values.length; index += 1) {
    const value = values[index];
    if (value === "--augment") {
      result.augment = true;
      continue;
    }
    if (value === "--config" || value === "--out") {
      const next = values[index + 1];
      if (!next) fail(`${value} requires a value.`);
      result[value.slice(2) as "config" | "out"] = next;
      index += 1;
      continue;
    }
    fail(`Unknown argument: ${value}`);
  }
  return result;
}

function validateConfig(config: any): void {
  if (config?.schemaVersion !== 1) fail("pages config schemaVersion must be 1.");
  if (!config?.project?.name) fail("project.name is required.");
  if (!config?.project?.repository) fail("project.repository is required.");
  if (!config?.project?.basePath?.startsWith("/")) fail("project.basePath must start with '/'.");
  const { icon, image } = config.project;
  if (icon != null && (typeof icon !== "string" || !icon.trim())) {
    fail("project.icon must be a path or URL when configured.");
  }
  if (image != null && (typeof image !== "string" || !/^https:\/\/\S+$/.test(image))) {
    fail("project.image must be an absolute https URL, because link previews do not resolve paths.");
  }
  for (const source of config.evidenceSources ?? []) {
    if (!source?.id || !source?.label || !source?.kind || !source?.url) {
      fail("Each evidence source requires id, label, kind, and url.");
    }
  }
  validateAgentConfig(config);
  validateRelatedRepositories(config);
  validatePreferences(config);
}

function validateRelatedRepositories(config: any): void {
  const repositories = config.relatedRepositories;
  if (repositories == null) return;
  if (!Array.isArray(repositories)) {
    fail("relatedRepositories must be an array when configured.");
  }

  const seen = new Set<string>();
  for (const repository of repositories) {
    if (
      typeof repository !== "string" ||
      !/^[^/\s]+\/[^/\s]+$/.test(repository)
    ) {
      fail("Each relatedRepositories entry must be an owner/repository string.");
    }
    if (seen.has(repository)) fail(`related repository '${repository}' is duplicated.`);
    seen.add(repository);
  }
}

function validateAgentConfig(config: any): void {
  const agent = config.agent;
  if (agent == null) return;
  if (typeof agent !== "object" || Array.isArray(agent)) {
    fail("agent must be an object.");
  }

  if (agent.routes != null) {
    if (!Array.isArray(agent.routes)) {
      fail("agent.routes must be an array when configured.");
    }
    const ids = new Set(["overview", "stats", "evidence", "preferences"]);
    for (const route of agent.routes) {
      if (!route?.id || !route?.label || !route?.href) {
        fail("Each agent route requires id, label, and href.");
      }
      if (ids.has(route.id)) fail(`agent route '${route.id}' is duplicated.`);
      ids.add(route.id);
      for (const field of ["id", "label", "href", "description", "kind", "mediaType"]) {
        if (route[field] != null && typeof route[field] !== "string") {
          fail(`agent.routes.${route.id}.${field} must be a string.`);
        }
      }
    }
  }
}

function validatePreferences(config: any): void {
  const preferences = config.preferences;
  if (preferences == null) return;
  if (typeof preferences !== "object" || Array.isArray(preferences)) {
    fail("preferences must be an object.");
  }

  if (preferences.locales != null) {
    if (!Array.isArray(preferences.locales) || preferences.locales.length === 0) {
      fail("preferences.locales must be a non-empty array when configured.");
    }
    const ids = new Set();
    for (const locale of preferences.locales) {
      if (!locale?.id || !locale?.label) {
        fail("Each preferences locale requires id and label.");
      }
      try {
        Intl.getCanonicalLocales(locale.id);
      } catch {
        fail(`preferences locale '${locale.id}' is not a valid locale identifier.`);
      }
      if (ids.has(locale.id)) fail(`preferences locale '${locale.id}' is duplicated.`);
      ids.add(locale.id);
    }
  }

  if (preferences.defaults != null &&
      (typeof preferences.defaults !== "object" || Array.isArray(preferences.defaults))) {
    fail("preferences.defaults must be an object.");
  }

  const defaults = preferences.defaults ?? {};
  if (
    COLOR_SCHEME_SETTING_ID in defaults &&
    !COLOR_SCHEME_VALUES.includes(defaults[COLOR_SCHEME_SETTING_ID])
  ) {
    fail(`preferences.defaults.${COLOR_SCHEME_SETTING_ID} must be system, light, or dark.`);
  }
  if (
    CONTRAST_SETTING_ID in defaults &&
    !CONTRAST_VALUES.includes(defaults[CONTRAST_SETTING_ID])
  ) {
    fail(`preferences.defaults.${CONTRAST_SETTING_ID} must be system, normal, high, or low.`);
  }

  const localeIds = new Set(configuredLocales(config).map((locale) => locale.id));
  if (LOCALE_SETTING_ID in defaults && !localeIds.has(defaults[LOCALE_SETTING_ID])) {
    fail(`preferences.defaults.${LOCALE_SETTING_ID} must name a configured locale.`);
  }

  if (preferences.messages != null) {
    if (typeof preferences.messages !== "object" || Array.isArray(preferences.messages)) {
      fail("preferences.messages must be an object keyed by configured locale.");
    }
    for (const [locale, messages] of Object.entries(preferences.messages)) {
      if (!localeIds.has(locale)) {
        fail(`preferences.messages.${locale} does not name a configured locale.`);
      }
      if (!messages || typeof messages !== "object" || Array.isArray(messages)) {
        fail(`preferences.messages.${locale} must be an object.`);
      }
      for (const [key, value] of Object.entries(messages)) {
        if (!key || typeof value !== "string") {
          fail(`preferences.messages.${locale} must contain string message values.`);
        }
      }
    }
  }
}

async function readPreviousManifest(outDir: string) {
  const manifestPath = resolve(outDir, "project-pages.json");
  let manifest;
  try {
    manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  } catch (error) {
    if (isNodeError(error) && error.code === "ENOENT") return null;
    fail(
      `Cannot safely augment because existing project-pages.json is unreadable: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }

  const legacy = manifest?.managedBy === undefined && manifest?.managedPaths === undefined;
  if (
    manifest?.schemaVersion !== 1 ||
    manifest.generatedFrom !== config.project.repository ||
    manifest.config?.project?.repository !== manifest.generatedFrom ||
    (!legacy && manifest.managedBy !== managedBy)
  ) {
    fail("Cannot safely augment because project-pages.json is not template output for this repository.");
  }

  // Before ownership lists, these were the only files every build generated.
  const legacyFiles = [
    "assets/site.css", "assets/site-runtime.js", "assets/evidence-source.js",
    "stats/index.html", "evidence/index.html", "project-pages.json",
  ];
  function paths(values: unknown): string[] {
    if (!Array.isArray(values)) fail("Invalid ownership list in project-pages.json.");
    return values.map((path) => resolveManagedOutputPath(outDir, path, "previous managed output").relativePath);
  }
  return {
    managedPaths: paths(legacy ? legacyFiles : manifest.managedPaths),
    managedDirectories: paths(legacy ? [] : manifest.managedDirectories ?? []),
  };
}

type CopyEntry = { from: string; to: string };
type OutputPlan = {
  files: Set<string>;
  directories: Set<string>;
  copies: Map<string, string>;
};

async function planOutputs(entries: CopyEntry[]): Promise<OutputPlan> {
  const files = new Set([...pages.keys(), "project-pages.json"]);
  const directories = new Set<string>();
  const copies = new Map<string, string>();

  // Inspect the entire copy tree before cleanup. Copy only these exact files.
  async function include(source: string, path: string): Promise<void> {
    const info = await inspect(source);
    if (!info) fail(`copy.from '${source}' does not exist.`);
    if (files.has(path) || directories.has(path) || path === "index.html") {
      fail(`copy.to '${path}' conflicts with another output.`);
    }
    if (info.isDirectory()) {
      directories.add(path);
      for (const name of await readdir(source)) {
        await include(resolve(source, name), `${path}/${name}`);
      }
    } else if (info.isFile()) {
      files.add(path);
      copies.set(path, source);
    } else {
      fail(`copy.from '${source}' must be a regular file or directory.`);
    }
  }

  await include(resolve(packageRoot, "src/site.css"), "assets/site.css");
  for (const name of ["site-runtime", "site-preferences", "site-localization", "evidence-source"]) {
    await include(resolve(packageRoot, `build/src/${name}.js`), `assets/${name}.js`);
  }

  for (const entry of entries) {
    if (!entry?.from || !entry?.to) fail("Each copy entry needs from and to.");
    const path = resolveManagedOutputPath(outDir, entry.to, "copy.to").relativePath;
    await include(resolve(configDir, entry.from), path);
  }
  for (const path of [...files, ...directories]) {
    for (let parent = posix.dirname(path); parent !== "."; parent = posix.dirname(parent)) {
      if (files.has(parent) || parent === "index.html") {
        fail(`Output '${path}' conflicts with file '${parent}'.`);
      }
    }
  }
  return { files, directories, copies };
}

async function inspect(path: string) {
  try {
    return await lstat(path);
  } catch (error) {
    if (isNodeError(error) && error.code === "ENOENT") return undefined;
    throw error;
  }
}

// A full build clears the output tree. Augmentation removes only old files.
function checkCopyInputs(plan: OutputPlan, oldFiles?: Set<string>): void {
  for (const source of plan.copies.values()) {
    const path = relative(outDir, source);
    if (path === ".." || path.startsWith(`..${sep}`) || isAbsolute(path)) continue;
    if (!oldFiles || oldFiles.has(path.split(sep).join("/"))) {
      fail(`Output cleanup would remove copy input '${source}'.`);
    }
  }
}

async function prepareAugment(plan: OutputPlan): Promise<void> {
  const root = await inspect(outDir);
  if (root && !root.isDirectory()) fail("Augment output must be a directory.");
  const previous = await readPreviousManifest(outDir);
  const oldFiles = new Set<string>(previous?.managedPaths ?? []);
  oldFiles.delete("index.html");
  checkCopyInputs(plan, oldFiles);
  const oldDirectories = new Set<string>(previous?.managedDirectories ?? []);
  oldDirectories.delete("index.html");
  const checked = new Set<string>();

  async function checkDirectory(path: string): Promise<void> {
    if (path === "." || checked.has(path)) return;
    await checkDirectory(posix.dirname(path));
    const info = await inspect(resolve(outDir, path));
    if (info && !info.isDirectory()) {
      fail(`Expected directory '${path}'; refusing to overwrite consumer output.`);
    }
    if (info && plan.directories.has(path) && !oldDirectories.has(path) && !oldFiles.has(path)) {
      fail(`copy.to '${path}' already exists; refusing to overwrite consumer output.`);
    }
    checked.add(path);
  }

  for (const path of new Set([...oldFiles, ...plan.files])) {
    await checkDirectory(posix.dirname(path));
    const info = await inspect(resolve(outDir, path));
    if (!info) continue;
    if (info.isDirectory() && oldFiles.has(path)) {
      fail(`Cannot safely replace '${path}': previous manifest lacks individual file ownership. Rebuild from clean consumer output.`);
    }
    if (!oldFiles.has(path) || !info.isFile()) {
      fail(`Output '${path}' is not a recorded template file; refusing to overwrite consumer output.`);
    }
  }

  for (const path of [...oldDirectories, ...plan.directories]) await checkDirectory(path);

  // Never recursively delete a directory in a shared build. A consumer can
  // add files anywhere between runs, including underneath an old copy root.
  for (const path of oldFiles) await rm(resolve(outDir, path), { force: true });
  for (const path of [...oldDirectories].sort().reverse()) {
    if (plan.directories.has(path)) continue;
    try {
      await rmdir(resolve(outDir, path));
    } catch (error) {
      if (!isNodeError(error) || !["ENOENT", "ENOTEMPTY", "EEXIST"].includes(error.code ?? "")) throw error;
    }
  }
}

function resolveManagedOutputPath(root: string, candidate: string, label: string) {
  if (typeof candidate !== "string" || !candidate.trim()) {
    fail(`${label} must be a non-empty relative path.`);
  }
  const portable = candidate.replaceAll("\\", "/");
  if (isAbsolute(candidate) || /^[A-Za-z]:\//.test(portable)) {
    fail(`${label} '${candidate}' must stay within the output directory.`);
  }
  if (portable.split("/").includes("..")) {
    fail(`${label} '${candidate}' must stay within the output directory.`);
  }

  const absolutePath = resolve(root, candidate);
  const relativePath = relative(root, absolutePath);
  if (
    !relativePath ||
    relativePath === ".." ||
    relativePath.startsWith(`..${sep}`) ||
    isAbsolute(relativePath)
  ) {
    fail(`${label} '${candidate}' must stay within the output directory.`);
  }

  return {
    absolutePath,
    relativePath: relativePath.split(sep).join("/"),
  };
}

function renderAgentManifest(config: any, mode: "augment" | "full") {
  const project = config.project;
  const routes = [
    {
      id: "overview",
      label: "Overview",
      href: project.basePath,
      kind: "page",
      mediaType: "text/html",
      description: "Human-readable project overview.",
    },
    {
      id: "stats",
      label: "Stats",
      href: `${project.basePath}stats/`,
      kind: "page",
      mediaType: "text/html",
      description: "Current measurements from configured evidence producers.",
    },
    {
      id: "evidence",
      label: "Evidence",
      href: `${project.basePath}evidence/`,
      kind: "page",
      mediaType: "text/html",
      description: "Evidence provenance, freshness, revisions, and diagnostics.",
    },
    {
      id: "preferences",
      label: "Preferences",
      href: `${project.basePath}preferences/`,
      kind: "page",
      mediaType: "text/html",
      description: "Pages presentation preferences.",
    },
    ...(config.agent?.routes ?? []).map((route: any) => ({
      id: route.id,
      label: route.label,
      href: route.href,
      kind: route.kind ?? "page",
      mediaType: route.mediaType ?? "text/html",
      ...(route.description ? { description: route.description } : {}),
    })),
  ];

  const resources = [
    {
      id: "project-pages",
      label: "Project Pages manifest",
      href: `${project.basePath}project-pages.json`,
      kind: "manifest",
      mediaType: "application/json",
    },
    ...(config.evidenceSources ?? []).map((source: any) => ({
      id: `evidence:${source.id}`,
      sourceId: source.id,
      label: source.label,
      href: source.url,
      kind: source.kind,
      mediaType: "application/json",
      ...(source.producer ? { producer: source.producer } : {}),
    })),
    ...(config.relatedRepositories ?? []).map((repository: string) => ({
      id: `repository:${repository}`,
      label: repository,
      href: `https://github.com/${repository}`,
      kind: "repository",
      mediaType: "text/html",
    })),
  ];

  return {
    schemaVersion: 1,
    kind: "github-pages-agent-discovery",
    generatedBy: managedBy,
    generatedFrom: project.repository,
    mode,
    project: {
      name: project.name,
      repository: project.repository,
      basePath: project.basePath,
      ...(project.description ? { description: project.description } : {}),
    },
    discovery: {
      self: `${project.basePath}agent.json`,
      projectPages: `${project.basePath}project-pages.json`,
      sourceRepository: `https://github.com/${project.repository}`,
      javascriptRequired: false,
    },
    routes,
    resources,
  };
}

function renderPage(config: any, page: string): string {
  const project = config.project;
  const defaults = preferenceDefaults(config);
  const locale = defaults[LOCALE_SETTING_ID];
  const pageLabel =
    page === "stats"
      ? translate(config, locale, "stats.title")
      : page === "evidence"
        ? translate(config, locale, "evidence.title")
        : page === "preferences"
          ? translate(config, locale, "preferences.summary")
          : null;
  const title = page === "overview" ? project.name : `${pageLabel} · ${project.name}`;
  const body =
    page === "overview"
      ? renderOverview(config, locale)
      : page === "preferences"
        ? renderPreferencesPage(config, locale)
        : renderEvidenceSurface(config, page, locale);
  const description =
    page === "overview"
      ? (project.description ?? `Stats and evidence for ${project.name}`)
      : translate(
          config,
          locale,
          page === "preferences" ? "preferences.pageDescription" : `${page}.description`,
          { project: project.name },
        );
  const image = project.image ?? `https://opengraph.githubassets.com/1/${project.repository}`;
  const configJson = JSON.stringify(config).replaceAll("<", "\\u003c");
  const t = (key: string) => escapeHtml(translate(config, locale, key));
  return `<!doctype html>
<html lang="${escapeHtml(locale)}" dir="${isRtlLocale(locale) ? "rtl" : "ltr"}">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <meta name="color-scheme" content="light dark" />
    <title>${escapeHtml(title)}</title>
    <meta name="description" content="${escapeHtml(description)}" />
    <meta property="og:type" content="website" />
    <meta property="og:site_name" content="${escapeHtml(project.name)}" />
    <meta property="og:title" content="${escapeHtml(title)}" />
    <meta property="og:description" content="${escapeHtml(description)}" />
    <meta property="og:image" content="${escapeHtml(image)}" />
    <meta name="twitter:card" content="summary_large_image" />
    <link rel="icon" href="${escapeHtml(project.icon ?? letterIcon(project.name))}" />
    <link rel="alternate" type="application/json" href="${project.basePath}agent.json" title="Agent discovery manifest" />
    <script>${renderPreferenceBootstrap(config)}</script>
    <link rel="stylesheet" href="${project.basePath}assets/site.css" />
  </head>
  <body data-page="${page}">
    <a class="skip-link" href="#main" data-i18n="skip.content">${t("skip.content")}</a>
    <header class="site-header">
      <div class="site-header__inner">
        <a class="site-brand" href="${project.basePath}">${escapeHtml(project.name)}</a>
        <div class="site-header__actions">
          <details class="site-navigation">
            <summary class="site-menu-toggle">
              ${icon("menu")}
              <span class="visually-hidden" data-i18n="nav.menu">${t("nav.menu")}</span>
            </summary>
            <nav class="site-nav" aria-label="${t("nav.project")}" data-i18n-aria-label="nav.project">
            ${navLink(translate(config, locale, "nav.overview"), project.basePath, page === "overview", "nav.overview")}
            ${navLink(translate(config, locale, "nav.stats"), `${project.basePath}stats/`, page === "stats", "nav.stats")}
            ${navLink(translate(config, locale, "nav.evidence"), `${project.basePath}evidence/`, page === "evidence", "nav.evidence")}
            ${(config.links ?? []).map((link: any) => navLink(link.label, link.href, false)).join("\n            ")}
            </nav>
          </details>
          ${renderHeaderPreferences(config, locale, page)}
        </div>
      </div>
    </header>
    <main id="main" class="site-main">
      ${body}
    </main>
    <script>window.__PROJECT_PAGES_CONFIG__ = ${configJson};</script>
    <script type="module" src="${project.basePath}assets/site-runtime.js"></script>
  </body>
</html>\n`;
}

/** Inline, so an augment build cannot collide with an icon file the consumer already has. */
function letterIcon(name: string): string {
  const letter = (/[\p{L}\p{N}]/u.exec(name)?.[0] ?? "•").toUpperCase();
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="7" fill="#37517a"/><text x="16" y="23" text-anchor="middle" font-family="sans-serif" font-size="20" font-weight="700" fill="#fff">${letter}</text></svg>`;
  return `data:image/svg+xml,${encodeURIComponent(svg)}`;
}

function renderPreferenceBootstrap(config: any): string {
  const defaults = preferenceDefaults(config);
  const locales = configuredLocales(config).map((locale) => locale.id);
  const payload = JSON.stringify({ key: PREFERENCE_STORAGE_KEY, defaults, locales }).replaceAll(
    "<",
    "\\u003c",
  );
  return `(function(settings){try{var stored=JSON.parse(localStorage.getItem(settings.key)||"{}");var values=Object.assign({},settings.defaults,stored);var scheme=values[${JSON.stringify(COLOR_SCHEME_SETTING_ID)}];if(scheme==="light"||scheme==="dark")document.documentElement.dataset.colorScheme=scheme;var contrast=values[${JSON.stringify(CONTRAST_SETTING_ID)}];if(contrast==="normal"||contrast==="high"||contrast==="low")document.documentElement.dataset.contrast=contrast;var locale=values[${JSON.stringify(LOCALE_SETTING_ID)}];if(settings.locales.includes(locale)){document.documentElement.lang=locale;document.documentElement.dir=/^(ar|fa|he|ur)(-|_|$)/i.test(locale)?"rtl":"ltr";}}catch(_error){}})(${payload});`;
}

function renderHeaderPreferences(config: any, locale: string, page: string): string {
  const defaults = preferenceDefaults(config);
  const initialTheme = defaults[COLOR_SCHEME_SETTING_ID] === "dark" ? "dark" : "light";
  const initialLocale = defaults[LOCALE_SETTING_ID];
  const t = (key: string) => escapeHtml(translate(config, locale, key));
  return `<div class="site-quick-preferences">
            <button class="quick-control quick-control--theme theme-toggle" type="button" data-preference-action="toggle-color-scheme" data-theme-state="${initialTheme}" aria-pressed="${initialTheme === "dark" ? "true" : "false"}">
              <span class="theme-toggle__track" aria-hidden="true"><span class="theme-toggle__thumb"></span></span>
              <span class="visually-hidden" data-i18n="preferences.theme">${t("preferences.theme")}</span>
            </button>
            <label class="quick-control quick-control--language">
              <span class="language-flag" data-language-flag aria-hidden="true">${localeFlag(initialLocale)}</span>
              <span class="visually-hidden" data-i18n="preferences.language">${t("preferences.language")}</span>
              <select data-preference-id="${LOCALE_SETTING_ID}" aria-label="${t("preferences.language")}" data-i18n-aria-label="preferences.language">
                ${configuredLocales(config)
                  .map((item) => preferenceOption(item.id, defaults[LOCALE_SETTING_ID], escapeHtml(item.label), null, localeFlag(item.id)))
                  .join("\n                ")}
              </select>
            </label>
            <a class="quick-control quick-control--link quick-control--icon" href="${config.project.basePath}preferences/"${page === "preferences" ? ' aria-current="page"' : ""}>
              ${icon("settings")}
              <span class="visually-hidden" data-i18n="preferences.summary">${t("preferences.summary")}</span>
            </a>
          </div>`;
}

function renderPreferenceMenu(config: any, locale: string): string {
  const defaults = preferenceDefaults(config);
  const t = (key: string) => escapeHtml(translate(config, locale, key));
  return `<details class="site-preferences">
            <summary data-i18n="preferences.summary">${t("preferences.summary")}</summary>
            <div class="site-preferences__panel">
              <form id="site-preferences-form" class="site-preferences__form">
                <label>
                  <span data-i18n="preferences.theme">${t("preferences.theme")}</span>
                  <select data-preference-id="${COLOR_SCHEME_SETTING_ID}">
                    ${preferenceOption("system", defaults[COLOR_SCHEME_SETTING_ID], t("preferences.theme.system"), "preferences.theme.system")}
                    ${preferenceOption("light", defaults[COLOR_SCHEME_SETTING_ID], t("preferences.theme.light"), "preferences.theme.light")}
                    ${preferenceOption("dark", defaults[COLOR_SCHEME_SETTING_ID], t("preferences.theme.dark"), "preferences.theme.dark")}
                  </select>
                </label>
                <label>
                  <span data-i18n="preferences.contrast">${t("preferences.contrast")}</span>
                  <select data-preference-id="${CONTRAST_SETTING_ID}">
                    ${preferenceOption("system", defaults[CONTRAST_SETTING_ID], t("preferences.contrast.system"), "preferences.contrast.system")}
                    ${preferenceOption("normal", defaults[CONTRAST_SETTING_ID], t("preferences.contrast.normal"), "preferences.contrast.normal")}
                    ${preferenceOption("high", defaults[CONTRAST_SETTING_ID], t("preferences.contrast.high"), "preferences.contrast.high")}
                    ${preferenceOption("low", defaults[CONTRAST_SETTING_ID], t("preferences.contrast.low"), "preferences.contrast.low")}
                  </select>
                </label>
                <label>
                  <span data-i18n="preferences.language">${t("preferences.language")}</span>
                  <select data-preference-id="${LOCALE_SETTING_ID}">
                    ${configuredLocales(config)
                      .map((item) => preferenceOption(item.id, defaults[LOCALE_SETTING_ID], escapeHtml(item.label)))
                      .join("\n                    ")}
                  </select>
                </label>
                <button type="button" id="site-preferences-reset" data-i18n="preferences.reset">${t("preferences.reset")}</button>
              </form>
            </div>
          </details>`;
}

function renderPreferencesPage(config: any, locale: string): string {
  const defaults = preferenceDefaults(config);
  const t = (key: string) => escapeHtml(translate(config, locale, key));
  return `<section class="content-section preferences-page" aria-labelledby="preferences-title">
        <h1 id="preferences-title" data-i18n="preferences.summary">${t("preferences.summary")}</h1>
        <form id="site-preferences-form" class="preferences-page__form">
          <label class="preferences-page__field">
            <span data-i18n="preferences.theme">${t("preferences.theme")}</span>
            <select data-preference-id="${COLOR_SCHEME_SETTING_ID}">
              ${preferenceOption("system", defaults[COLOR_SCHEME_SETTING_ID], t("preferences.theme.system"), "preferences.theme.system")}
              ${preferenceOption("light", defaults[COLOR_SCHEME_SETTING_ID], t("preferences.theme.light"), "preferences.theme.light")}
              ${preferenceOption("dark", defaults[COLOR_SCHEME_SETTING_ID], t("preferences.theme.dark"), "preferences.theme.dark")}
            </select>
          </label>
          <label class="preferences-page__field">
            <span data-i18n="preferences.contrast">${t("preferences.contrast")}</span>
            <select data-preference-id="${CONTRAST_SETTING_ID}">
              ${preferenceOption("system", defaults[CONTRAST_SETTING_ID], t("preferences.contrast.system"), "preferences.contrast.system")}
              ${preferenceOption("normal", defaults[CONTRAST_SETTING_ID], t("preferences.contrast.normal"), "preferences.contrast.normal")}
              ${preferenceOption("high", defaults[CONTRAST_SETTING_ID], t("preferences.contrast.high"), "preferences.contrast.high")}
              ${preferenceOption("low", defaults[CONTRAST_SETTING_ID], t("preferences.contrast.low"), "preferences.contrast.low")}
            </select>
          </label>
          <label class="preferences-page__field">
            <span data-i18n="preferences.language">${t("preferences.language")}</span>
            <select data-preference-id="${LOCALE_SETTING_ID}">
              ${configuredLocales(config)
                .map((item) => preferenceOption(item.id, defaults[LOCALE_SETTING_ID], escapeHtml(item.label)))
                .join("\n              ")}
            </select>
          </label>
          <button type="button" id="site-preferences-reset" data-i18n="preferences.reset">${t("preferences.reset")}</button>
        </form>
      </section>`;
}

function preferenceOption(
  value: string,
  selected: string,
  label: string,
  messageKey: string | null = null,
  dataFlag: string | null = null,
): string {
  return `<option value="${escapeHtml(value)}"${value === selected ? " selected" : ""}${messageKey ? ` data-i18n="${messageKey}"` : ""}${dataFlag ? ` data-flag="${escapeHtml(dataFlag)}"` : ""}>${label}</option>`;
}

function renderOverview(config: any, locale: string): string {
  const project = config.project;
  const t = (key: string) => escapeHtml(translate(config, locale, key));
  const repositories = config.relatedRepositories ?? [];
  return `<section class="overview-actions" aria-labelledby="overview-title">
        <h1 id="overview-title" class="visually-hidden">${escapeHtml(project.name)}</h1>
        ${project.description ? `<p class="overview-description">${escapeHtml(project.description)}</p>` : ""}
        <nav class="overview-links" aria-label="${t("nav.project")}" data-i18n-aria-label="nav.project">
          <a href="${project.basePath}stats/" data-i18n="nav.stats">${t("nav.stats")}</a>
          <a href="${project.basePath}evidence/" data-i18n="nav.evidence">${t("nav.evidence")}</a>
        </nav>
        ${repositories.length > 0 ? renderRelatedRepositories(repositories, t) : ""}
      </section>`;
}

function renderRelatedRepositories(repositories: string[], t: (key: string) => string): string {
  return `<section class="repository-index" aria-labelledby="repository-index-title">
          <h2 id="repository-index-title" data-i18n="overview.repositories">${t("overview.repositories")}</h2>
          <ul class="repository-list">
            ${repositories.map((repository) => {
              const name = repository.split("/").at(-1) ?? repository;
              return `<li><a class="repository-link" href="https://github.com/${escapeHtml(repository)}" aria-label="${escapeHtml(repository)}"><span>${escapeHtml(name)}</span><span class="repository-link__arrow" aria-hidden="true">↗</span></a></li>`;
            }).join("\n            ")}
          </ul>
        </section>`;
}

function renderEvidenceSurface(config: any, page: string, locale: string): string {
  const t = (key: string) => escapeHtml(translate(config, locale, key));
  const notice = `<div id="evidence-notice" class="evidence-notice" hidden><div role="status"><strong id="evidence-notice-title"></strong><p id="evidence-notice-detail"></p></div><div class="evidence-notice__actions"><button type="button" id="evidence-retry" data-i18n="notice.retry">${t("notice.retry")}</button><a href="https://github.com/${escapeHtml(config.project.repository)}" data-i18n="notice.repository">${t("notice.repository")}</a></div></div>`;
  if (page === "stats") {
    return `<section class="page-heading"><h1 data-i18n="stats.title">${t("stats.title")}</h1></section>
      <section class="content-section" aria-labelledby="stats-title"><h2 id="stats-title" data-i18n="stats.currentTitle">${t("stats.currentTitle")}</h2><div id="stats-status" class="status-line" aria-live="polite" data-i18n="stats.loading">${t("stats.loading")}</div>${notice}<div class="table-scroll"><table role="table"><thead role="rowgroup"><tr role="row"><th scope="col" role="columnheader" data-i18n="stats.table.metric">${t("stats.table.metric")}</th><th scope="col" role="columnheader" data-i18n="stats.table.value">${t("stats.table.value")}</th><th scope="col" role="columnheader" data-i18n="stats.table.state">${t("stats.table.state")}</th><th scope="col" role="columnheader" data-i18n="stats.table.source">${t("stats.table.source")}</th></tr></thead><tbody role="rowgroup" id="stats-table"></tbody></table></div></section>
      <section class="content-section" aria-labelledby="accomplishments-title"><h2 id="accomplishments-title" data-i18n="stats.accomplishmentsTitle">${t("stats.accomplishmentsTitle")}</h2><div id="accomplishments"></div></section>`;
  }
  return `<section class="page-heading"><h1 data-i18n="evidence.title">${t("evidence.title")}</h1></section>
      <section class="content-section"><div id="evidence-status" class="status-line" aria-live="polite" data-i18n="evidence.loading">${t("evidence.loading")}</div>${notice}<div class="table-scroll"><table role="table"><thead role="rowgroup"><tr role="row"><th scope="col" role="columnheader" data-i18n="evidence.table.source">${t("evidence.table.source")}</th><th scope="col" role="columnheader" data-i18n="evidence.table.repository">${t("evidence.table.repository")}</th><th scope="col" role="columnheader" data-i18n="evidence.table.producer">${t("evidence.table.producer")}</th><th scope="col" role="columnheader" data-i18n="evidence.table.state">${t("evidence.table.state")}</th><th scope="col" role="columnheader" data-i18n="evidence.table.generated">${t("evidence.table.generated")}</th><th scope="col" role="columnheader" data-i18n="evidence.table.evidenceRevision">${t("evidence.table.evidenceRevision")}</th><th scope="col" role="columnheader" data-i18n="evidence.table.currentRevision">${t("evidence.table.currentRevision")}</th><th scope="col" role="columnheader" data-i18n="evidence.table.diagnostic">${t("evidence.table.diagnostic")}</th></tr></thead><tbody role="rowgroup" id="evidence-table"></tbody></table></div></section>`;
}

function icon(name: string): string {
  const paths: Record<string, string> = {
    menu: '<path d="M4 7h16M4 12h16M4 17h16"></path>',
    sun: '<circle cx="12" cy="12" r="3.5"></circle><path d="M12 2v2M12 20v2M4.93 4.93l1.42 1.42M17.65 17.65l1.42 1.42M2 12h2M20 12h2M4.93 19.07l1.42-1.42M17.65 6.35l1.42-1.42"></path>',
    moon: '<path d="M20.5 14.1A8.5 8.5 0 0 1 9.9 3.5 8.5 8.5 0 1 0 20.5 14.1Z"></path>',
    globe: '<circle cx="12" cy="12" r="9"></circle><path d="M3 12h18M12 3a14.5 14.5 0 0 1 0 18M12 3a14.5 14.5 0 0 0 0 18"></path>',
    settings: '<circle cx="12" cy="12" r="3"></circle><path d="M19.4 15a1.7 1.7 0 0 0 .34 1.88l.06.06-2.83 2.83-.06-.06A1.7 1.7 0 0 0 15 19.4a1.7 1.7 0 0 0-1 .6 1.7 1.7 0 0 0-.4 1.1V21h-4v-.09A1.7 1.7 0 0 0 8.6 19.4a1.7 1.7 0 0 0-1.88.34l-.06.06-2.83-2.83.06-.06A1.7 1.7 0 0 0 4.6 15a1.7 1.7 0 0 0-.6-1 1.7 1.7 0 0 0-1.1-.4H3v-4h.09A1.7 1.7 0 0 0 4.6 8.6a1.7 1.7 0 0 0-.34-1.88l-.06-.06 2.83-2.83.06.06A1.7 1.7 0 0 0 9 4.6a1.7 1.7 0 0 0 1-.6 1.7 1.7 0 0 0 .4-1.1V3h4v.09A1.7 1.7 0 0 0 15.4 4.6a1.7 1.7 0 0 0 1.88-.34l.06-.06 2.83 2.83-.06.06A1.7 1.7 0 0 0 19.4 9c.11.36.32.7.6 1 .3.28.68.4 1.1.4h.09v4h-.09c-.42 0-.8.12-1.1.4-.28.3-.49.64-.6 1Z"></path>',
  };
  const path = paths[name];
  return `<svg class="quick-control__icon" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">${path ?? ""}</svg>`;
}

function localeFlag(locale: string): string {
  const parts = String(locale).replaceAll("_", "-").split("-");
  const language = (parts[0] ?? "").toLowerCase();
  const explicitRegion = parts.slice(1).find((part) => /^[A-Za-z]{2}$/.test(part));
  const defaultRegions: Record<string, string> = {
    ar: "SA",
    de: "DE",
    en: "GB",
    es: "ES",
    fr: "FR",
    he: "IL",
    it: "IT",
    ja: "JP",
    ko: "KR",
    nl: "NL",
    pl: "PL",
    pt: "PT",
    ru: "RU",
    sv: "SE",
    tr: "TR",
    uk: "UA",
    zh: "CN",
  };
  const region = (explicitRegion ?? defaultRegions[language])?.toUpperCase();
  if (!region) return "🌐";
  return String.fromCodePoint(...[...region].map((letter) => 0x1f1e6 + letter.charCodeAt(0) - 65));
}

function navLink(
  label: string,
  href: string,
  current: boolean,
  messageKey: string | null = null,
): string {
  return `<a href="${escapeHtml(href)}"${current ? ' aria-current="page"' : ""}${messageKey ? ` data-i18n="${messageKey}"` : ""}>${escapeHtml(label)}</a>`;
}

function escapeHtml(value: unknown): string {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}

function fail(message: string): never {
  console.error(message);
  process.exit(2);
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error;
}
