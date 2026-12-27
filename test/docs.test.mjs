// The documents say what the code does: every setting the code reads is explained, every
// command is listed, every link leads somewhere and every file they name exists.
// No network and no chain: this only reads the repository's own files.
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const read = (path) => readFileSync(join(root, path), "utf8");
const DOCUMENTS = ["README.md", "CONTRIBUTING.md", "SECURITY.md", ...readdirSync(join(root, "docs")).map((name) => "docs/" + name)];
const CODE = [...readdirSync(join(root, "arb")).map((name) => "arb/" + name), ...readdirSync(join(root, "scripts")).map((name) => "scripts/" + name), "bot.js"].filter((path) => /\.m?js$/.test(path));

/** The anchor GitHub gives a heading. */
const anchor = (heading) =>
  heading
    .toLowerCase()
    .replace(/[`*]/g, "")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/[^\w\- ]/g, "")
    .trim()
    .replace(/ /g, "-");
const anchorsOf = (path) => new Set([...read(path).matchAll(/^#{1,6} (.+)$/gm)].map((match) => anchor(match[1])));

test("every setting the code reads is explained in the README and in .env.example", () => {
  const settings = new Set();
  for (const path of CODE) {
    const source = read(path);
    for (const match of source.matchAll(/\benv\.([A-Z][A-Z0-9_]+)\b/g)) settings.add(match[1]);
    for (const match of source.matchAll(/\{([A-Z0-9_,\s]+)\}\s*=\s*process\.env\b/g)) for (const name of match[1].split(",")) settings.add(name.trim());
  }
  assert.ok(settings.size > 20, "the settings were found in the code");
  const [readme, example] = [read("README.md"), read(".env.example")];
  const named = (text, name) => new RegExp("\\b" + name + "\\b").test(text);
  assert.deepEqual([...settings].filter((name) => !named(readme, name)).sort(), [], "settings the README does not name");
  assert.deepEqual([...settings].filter((name) => !named(example, name)).sort(), [], "settings .env.example does not name");
});

test("every command of package.json is in the README", () => {
  const readme = read("README.md");
  const missing = Object.keys(JSON.parse(read("package.json")).scripts).filter((name) => {
    const typed = name === "start" || name === "test" ? `npm ${name}` : `npm run ${name}`;
    return !new RegExp(typed.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "(?![\\w:-])").test(readme);
  });
  assert.deepEqual(missing, []);
});

test("every link between the documents leads to a file, and to a heading of it", () => {
  const broken = [];
  for (const path of DOCUMENTS) {
    for (const [, target] of read(path).matchAll(/\]\(([^)\s]+)\)/g)) {
      if (/^(https?:|mailto:)/.test(target)) continue;
      const [file, heading] = target.split("#");
      const to = file ? join(dirname(path), file) : path;
      if (!existsSync(join(root, to))) broken.push(`${path}: ${target} (no such file)`);
      else if (heading && !anchorsOf(to).has(heading)) broken.push(`${path}: ${target} (no such heading)`);
    }
  }
  assert.deepEqual(broken, []);
});

test("every file the documents name exists", () => {
  const missing = [];
  for (const path of DOCUMENTS) {
    for (const [, named] of read(path).matchAll(/`((?:arb|scripts|test|contracts|docs)\/[\w./-]*)`/g)) {
      if (!existsSync(join(root, named))) missing.push(`${path}: ${named}`);
    }
  }
  assert.deepEqual(missing, []);
  for (const file of ["LICENSE", "CONTRIBUTING.md", "SECURITY.md", ".env.example"]) assert.ok(existsSync(join(root, file)), file);
});

test("every file of the bot says what it is for in its first lines", () => {
  const silent = [...CODE, "detector.js", "test/helpers/chain.mjs", "test/helpers/mevshare.mjs"].filter((path) => !/^(\/\/|\/\*|#!)/.test(read(path)));
  assert.deepEqual(silent, []);
});
