import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import test from "node:test";

const execFileAsync = promisify(execFile);
const cli = resolve("build/bin/github-pages-template.js");

function config() {
  return {
    schemaVersion: 1,
    project: {
      name: "Fixture",
      repository: "example/fixture",
      basePath: "/fixture/",
      description: "Fixture project",
    },
    agent: {
      routes: [
        {
          id: "demo",
          label: "Interactive demo",
          href: "/fixture/demo/",
          description: "Project-owned interactive demonstration.",
        },
      ],
    },
    relatedRepositories: ["example/alpha", "example/beta"],
    evidenceSources: [
      {
        id: "verification",
        label: "Verification",
        kind: "project-evidence-v1",
        url: "/fixture/evidence/project.json",
      },
    ],
  };
}

test("build creates human pages plus project and agent discovery manifests", async () => {
  const root = await mkdtemp(join(tmpdir(), "pages-template-"));
  const configPath = join(root, "pages.config.json");
  const out = join(root, "dist");
  await writeFile(configPath, `${JSON.stringify(config(), null, 2)}\n`);

  await execFileAsync(process.execPath, [cli, "build", "--config", configPath, "--out", out]);

  const overview = await readFile(join(out, "index.html"), "utf8");
  const stats = await readFile(join(out, "stats/index.html"), "utf8");
  const evidence = await readFile(join(out, "evidence/index.html"), "utf8");
  const manifest = JSON.parse(await readFile(join(out, "project-pages.json"), "utf8"));
  const agent = JSON.parse(await readFile(join(out, "agent.json"), "utf8"));

  assert.doesNotMatch(overview, /Measured project evidence/);
  assert.match(overview, /class="overview-links"/);
  assert.match(overview, />Stats<\/a>/);
  assert.match(overview, />Evidence<\/a>/);
  assert.match(overview, /data-i18n="overview\.repositories">Used by<\/h2>/);
  assert.match(overview, /href="https:\/\/github\.com\/example\/alpha"/);
  assert.match(overview, />alpha<\/span>/);
  assert.match(overview, /href="https:\/\/github\.com\/example\/beta"/);
  assert.match(overview, /rel="alternate" type="application\/json" href="\/fixture\/agent\.json"/);
  assert.match(stats, /Current measurements/);
  assert.match(evidence, /Evidence revision/);
  assert.doesNotMatch(evidence, /Each source retains its producer/);
  assert.equal(manifest.schemaVersion, 1);
  assert.equal(manifest.managedBy, "@moritzbrantner/github-pages-template");
  assert.equal(manifest.mode, "full");
  assert.equal(manifest.generatedFrom, "example/fixture");
  assert.ok(manifest.managedPaths.includes("index.html"));
  assert.ok(manifest.managedPaths.includes("stats/index.html"));
  assert.ok(manifest.managedPaths.includes("agent.json"));
  assert.equal(agent.schemaVersion, 1);
  assert.equal(agent.kind, "github-pages-agent-discovery");
  assert.equal(agent.generatedFrom, "example/fixture");
  assert.equal(agent.discovery.self, "/fixture/agent.json");
  assert.equal(agent.discovery.javascriptRequired, false);
  assert.ok(agent.routes.some((route) => route.id === "overview" && route.href === "/fixture/"));
  assert.ok(agent.routes.some((route) => route.id === "demo" && route.href === "/fixture/demo/"));
  assert.ok(
    agent.resources.some(
      (resource) =>
        resource.id === "evidence:verification" &&
        resource.sourceId === "verification" &&
        resource.href === "/fixture/evidence/project.json" &&
        resource.kind === "project-evidence-v1",
    ),
  );
  assert.ok(
    agent.resources.some(
      (resource) =>
        resource.id === "repository:example/alpha" &&
        resource.href === "https://github.com/example/alpha" &&
        resource.kind === "repository",
    ),
  );
});

test("pages carry an icon and link preview tags, with project overrides", async () => {
  const root = await mkdtemp(join(tmpdir(), "pages-template-head-"));
  const configPath = join(root, "pages.config.json");
  const out = join(root, "dist");
  const build = async (project = {}) => {
    const value = config();
    Object.assign(value.project, project);
    await writeFile(configPath, JSON.stringify(value));
    await execFileAsync(process.execPath, [cli, "build", "--config", configPath, "--out", out]);
    return readFile(join(out, "stats/index.html"), "utf8");
  };

  const standard = await build();
  assert.match(standard, /<link rel="icon" href="data:image\/svg\+xml,/);
  assert.match(standard, /property="og:title" content="Stats · Fixture"/);
  assert.match(standard, /property="og:description" content="Current measurements for Fixture,/);
  assert.match(
    standard,
    /property="og:image" content="https:\/\/opengraph\.githubassets\.com\/1\/example\/fixture"/,
  );

  const custom = await build({ icon: "/fixture/icon.svg", image: "https://example.com/card.png" });
  assert.match(custom, /<link rel="icon" href="\/fixture\/icon\.svg"/);
  assert.match(custom, /property="og:image" content="https:\/\/example\.com\/card\.png"/);

  await assert.rejects(build({ image: "/card.png" }), /project\.image must be an absolute https URL/);
});

test("augment mode preserves an existing project index", async () => {
  const root = await mkdtemp(join(tmpdir(), "pages-template-augment-"));
  const configPath = join(root, "pages.config.json");
  const out = join(root, "dist");
  await mkdir(out, { recursive: true });
  await writeFile(configPath, `${JSON.stringify(config(), null, 2)}\n`);
  await writeFile(join(out, "index.html"), "<main>project demo</main>\n");

  await execFileAsync(process.execPath, [
    cli,
    "build",
    "--config",
    configPath,
    "--out",
    out,
    "--augment",
  ]);

  assert.equal(await readFile(join(out, "index.html"), "utf8"), "<main>project demo</main>\n");
  assert.match(await readFile(join(out, "stats/index.html"), "utf8"), /Stats/);
});

test("augment mode removes stale template-owned copies without touching consumer output", async () => {
  const root = await mkdtemp(join(tmpdir(), "pages-template-owned-output-"));
  const configPath = join(root, "pages.config.json");
  const copiedSource = join(root, "runtime.json");
  const out = join(root, "dist");
  const firstConfig = config();
  firstConfig.copy = [{ from: "runtime.json", to: "evidence/runtime.json" }];

  await mkdir(join(out, "assets"), { recursive: true });
  await writeFile(configPath, `${JSON.stringify(firstConfig, null, 2)}\n`);
  await writeFile(copiedSource, '{"revision":"first"}\n');
  await writeFile(join(out, "index.html"), "<main>project demo</main>\n");
  await writeFile(join(out, "assets/consumer.js"), "consumer();\n");

  await execFileAsync(process.execPath, [
    cli,
    "build",
    "--config",
    configPath,
    "--out",
    out,
    "--augment",
  ]);
  assert.equal(await readFile(join(out, "evidence/runtime.json"), "utf8"), '{"revision":"first"}\n');

  await writeFile(configPath, `${JSON.stringify(config(), null, 2)}\n`);
  await execFileAsync(process.execPath, [
    cli,
    "build",
    "--config",
    configPath,
    "--out",
    out,
    "--augment",
  ]);

  await assert.rejects(readFile(join(out, "evidence/runtime.json"), "utf8"), { code: "ENOENT" });
  assert.equal(await readFile(join(out, "index.html"), "utf8"), "<main>project demo</main>\n");
  assert.equal(await readFile(join(out, "assets/consumer.js"), "utf8"), "consumer();\n");
  const manifest = JSON.parse(await readFile(join(out, "project-pages.json"), "utf8"));
  assert.equal(manifest.mode, "augment");
  assert.ok(!manifest.managedPaths.includes("index.html"));
  assert.ok(!manifest.managedPaths.includes("evidence/runtime.json"));
});

test("related repositories require unique owner/repository identifiers", async () => {
  const root = await mkdtemp(join(tmpdir(), "pages-template-related-repositories-"));
  const configPath = join(root, "pages.config.json");
  const out = join(root, "dist");
  const invalidConfig = config();
  invalidConfig.relatedRepositories = ["example/alpha", "not-a-repository"];

  await writeFile(configPath, `${JSON.stringify(invalidConfig, null, 2)}\n`);

  await assert.rejects(
    execFileAsync(process.execPath, [cli, "build", "--config", configPath, "--out", out]),
    (error) => {
      assert.match(error.stderr, /relatedRepositories entry must be an owner\/repository string/);
      return true;
    },
  );
});

test("agent routes require unique stable identifiers", async () => {
  const root = await mkdtemp(join(tmpdir(), "pages-template-agent-route-"));
  const configPath = join(root, "pages.config.json");
  const out = join(root, "dist");
  const invalidConfig = config();
  invalidConfig.agent.routes.push({
    id: "demo",
    label: "Duplicate demo",
    href: "/fixture/other-demo/",
  });
  await writeFile(configPath, `${JSON.stringify(invalidConfig, null, 2)}\n`);

  await assert.rejects(
    execFileAsync(process.execPath, [cli, "build", "--config", configPath, "--out", out]),
    (error) => {
      assert.match(error.stderr, /agent route 'demo' is duplicated/);
      return true;
    },
  );
});

test("copy destinations cannot escape the output directory", async () => {
  const root = await mkdtemp(join(tmpdir(), "pages-template-copy-boundary-"));
  const configPath = join(root, "pages.config.json");
  const out = join(root, "dist");
  const invalidConfig = config();
  invalidConfig.copy = [{ from: "runtime.json", to: "../runtime.json" }];
  await writeFile(configPath, `${JSON.stringify(invalidConfig, null, 2)}\n`);
  await writeFile(join(root, "runtime.json"), "{}\n");

  await assert.rejects(
    execFileAsync(process.execPath, [cli, "build", "--config", configPath, "--out", out]),
    (error) => {
      assert.match(error.stderr, /must stay within the output directory/);
      return true;
    },
  );
});

test("augment mode refuses to overwrite consumer-owned copy destinations", async () => {
  const root = await mkdtemp(join(tmpdir(), "pages-template-copy-owner-"));
  const configPath = join(root, "pages.config.json");
  const out = join(root, "dist");
  const collisionConfig = config();
  collisionConfig.copy = [{ from: "runtime.json", to: "evidence/runtime.json" }];

  await mkdir(join(out, "evidence"), { recursive: true });
  await writeFile(configPath, `${JSON.stringify(collisionConfig, null, 2)}\n`);
  await writeFile(join(root, "runtime.json"), "generated\n");
  await writeFile(join(out, "evidence/runtime.json"), "consumer\n");

  await assert.rejects(
    execFileAsync(process.execPath, [
      cli,
      "build",
      "--config",
      configPath,
      "--out",
      out,
      "--augment",
    ]),
    (error) => {
      assert.match(error.stderr, /refusing to overwrite consumer output/);
      return true;
    },
  );
  assert.equal(await readFile(join(out, "evidence/runtime.json"), "utf8"), "consumer\n");
});

async function augmentFixture() {
  const root = await mkdtemp(join(tmpdir(), "pages-template-preserve-"));
  const out = join(root, "dist");
  const configPath = join(root, "pages.config.json");
  await mkdir(out);
  const build = async (copy: { from: string; to: string }[] = []) => {
    await writeFile(configPath, JSON.stringify({ ...config(), copy }));
    return execFileAsync(process.execPath, [cli, "build", "--config", configPath, "--out", out, "--augment"]);
  };
  return { root, out, build };
}

test("augment checks shared routes and assets before writing any output", async () => {
  for (const path of ["stats/index.html", "assets/site.css", "agent.json"]) {
    const { out, build } = await augmentFixture();
    await mkdir(resolve(out, path, ".."), { recursive: true });
    await writeFile(join(out, path), "application");
    await assert.rejects(build(), /refusing to overwrite consumer output/);
    assert.equal(await readFile(join(out, path), "utf8"), "application");
    await assert.rejects(readFile(join(out, "project-pages.json")), { code: "ENOENT" });
  }
});

test("rebuilding and removing a directory copy preserves consumer additions", async () => {
  const { root, out, build } = await augmentFixture();
  const copy = [{ from: "reports", to: "data" }];
  await mkdir(join(root, "reports/nested"), { recursive: true });
  await writeFile(join(root, "reports/nested/old.json"), "old");
  await build(copy);
  await writeFile(join(out, "data/nested/application.json"), "application");
  await writeFile(join(root, "reports/nested/new.json"), "new");
  await build(copy);
  assert.equal(await readFile(join(out, "data/nested/application.json"), "utf8"), "application");
  assert.equal(await readFile(join(out, "data/nested/new.json"), "utf8"), "new");
  await build();
  assert.equal(await readFile(join(out, "data/nested/application.json"), "utf8"), "application");
  for (const file of ["old.json", "new.json"]) {
    await assert.rejects(readFile(join(out, "data/nested", file)), { code: "ENOENT" });
  }
});

test("a new copy collision inside a previously copied tree leaves the old site intact", async () => {
  const { root, out, build } = await augmentFixture();
  const copy = [{ from: "reports", to: "data" }];
  await mkdir(join(root, "reports"));
  await writeFile(join(root, "reports/first.txt"), "old");
  await build(copy);
  const manifest = await readFile(join(out, "project-pages.json"), "utf8");
  await writeFile(join(out, "data/app.txt"), "consumer");
  await writeFile(join(root, "reports/app.txt"), "incoming");
  await writeFile(join(root, "reports/first.txt"), "new");
  await assert.rejects(build(copy), /refusing to overwrite consumer output/);
  assert.equal(await readFile(join(out, "data/app.txt"), "utf8"), "consumer");
  assert.equal(await readFile(join(out, "data/first.txt"), "utf8"), "old");
  assert.equal(await readFile(join(out, "project-pages.json"), "utf8"), manifest);
});

test("augment rejects conflicting planned paths before removing previous output", async () => {
  const { root, out, build } = await augmentFixture();
  await writeFile(join(root, "data.txt"), "retained");
  await build([{ from: "data.txt", to: "previous.txt" }]);
  for (const destinations of [["stats"], ["stats/index.html/sub"], ["data", "./data"], ["data/x", "data"]]) {
    const copy = destinations.map((to) => ({ from: "data.txt", to }));
    await assert.rejects(build(copy), /conflicts with/);
    assert.equal(await readFile(join(out, "previous.txt"), "utf8"), "retained");
  }
});

test("augment refuses an old directory-only record without deleting its contents", async () => {
  const { out, build } = await augmentFixture();
  await build();
  const path = join(out, "project-pages.json");
  const manifest = JSON.parse(await readFile(path, "utf8"));
  delete manifest.managedDirectories;
  manifest.managedPaths.push("reports");
  await writeFile(path, JSON.stringify(manifest));
  await mkdir(join(out, "reports"));
  await writeFile(join(out, "reports/app.txt"), "consumer");
  await assert.rejects(build(), /lacks individual file ownership/);
  assert.equal(await readFile(join(out, "reports/app.txt"), "utf8"), "consumer");
  assert.deepEqual(JSON.parse(await readFile(path, "utf8")), manifest);
});

test("a legacy manifest never claims routes added in later versions", async () => {
  const { out, build } = await augmentFixture();
  const legacy = { schemaVersion: 1, generatedFrom: "example/fixture", config: config() };
  await writeFile(join(out, "project-pages.json"), JSON.stringify(legacy));
  await writeFile(join(out, "agent.json"), "consumer");
  await assert.rejects(build(), /refusing to overwrite consumer output/);
  assert.equal(await readFile(join(out, "agent.json"), "utf8"), "consumer");
});

test("a different project cannot reuse an existing ownership manifest", async () => {
  const { out, build } = await augmentFixture();
  await build();
  const path = join(out, "project-pages.json");
  const manifest = JSON.parse(await readFile(path, "utf8"));
  manifest.generatedFrom = manifest.config.project.repository = "other/project";
  await writeFile(path, JSON.stringify(manifest));
  await assert.rejects(build(), /not template output for this repository/);
  assert.deepEqual(JSON.parse(await readFile(path, "utf8")), manifest);
});

test("augment never follows a linked destination directory", async () => {
  const { root, out, build } = await augmentFixture();
  await mkdir(join(root, "application"));
  await symlink(join(root, "application"), join(out, "stats"), "junction");
  await assert.rejects(build(), /refusing to overwrite consumer output/);
  await assert.rejects(readFile(join(root, "application/index.html")), { code: "ENOENT" });
});

test("build refuses to delete its own copy input before reading it", async () => {
  const { root, out, build } = await augmentFixture();
  await writeFile(join(root, "first.txt"), "keep");
  await build([{ from: "first.txt", to: "first.txt" }]);
  const manifest = await readFile(join(out, "project-pages.json"), "utf8");
  const copy = [{ from: "dist/first.txt", to: "second.txt" }];
  await assert.rejects(build(copy), /cleanup would remove/);
  const configPath = join(root, "pages.config.json");
  await assert.rejects(
    execFileAsync(process.execPath, [cli, "build", "--config", configPath, "--out", out]),
    /cleanup would remove/,
  );
  assert.equal(await readFile(join(out, "project-pages.json"), "utf8"), manifest);
  assert.equal(await readFile(join(out, "first.txt"), "utf8"), "keep");
});
