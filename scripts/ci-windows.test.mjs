import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const CI_PATH = fileURLToPath(new URL("../.github/workflows/ci.yml", import.meta.url));

/** Find a bash binary that can execute workflow scripts on Windows, macOS, and Linux. */
function findBash() {
  if (process.platform !== "win32") return "bash";
  const git = spawnSync("where.exe", ["git"], { encoding: "utf8" });
  if (git.status === 0) {
    const gitExe = git.stdout.split(/\r?\n/)[0]?.trim();
    if (gitExe) {
      // e.g. C:\Program Files\Git\cmd\git.exe -> C:\Program Files\Git\bin\bash.exe
      const candidate = join(dirname(dirname(gitExe)), "bin", "bash.exe");
      if (existsSync(candidate)) return candidate;
    }
  }
  const fallback = "C:\\Program Files\\Git\\bin\\bash.exe";
  if (existsSync(fallback)) return fallback;
  throw new Error("Could not find Git Bash to run the CI result script");
}

/** Return top-level job id -> raw YAML lines (indented under `jobs:`). */
function parseJobs(yaml) {
  const lines = yaml.split(/\r?\n/);
  const jobsStart = lines.findIndex((line) => /^jobs:\s*$/.test(line));
  if (jobsStart === -1) throw new Error("ci.yml has no jobs: section");
  const jobs = new Map();
  let currentId = null;
  for (let i = jobsStart + 1; i < lines.length; i++) {
    const line = lines[i];
    if (/^\S/.test(line)) break;
    const header = /^ {2}([A-Za-z0-9_-]+):\s*$/.exec(line);
    if (header) {
      currentId = header[1];
      jobs.set(currentId, []);
    } else if (currentId !== null) {
      jobs.get(currentId).push(line);
    }
  }
  return jobs;
}

function getScalar(jobLines, key) {
  const re = new RegExp(`^    ${key}:\\s*(.+?)\\s*$`);
  const line = jobLines.find((l) => re.test(l));
  return line ? re.exec(line)[1] : undefined;
}

function getNeeds(jobLines) {
  const inline = getScalar(jobLines, "needs");
  if (inline === undefined) return [];
  if (inline.startsWith("[") && inline.endsWith("]")) {
    return inline
      .slice(1, -1)
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
  }
  return [inline];
}

/** Extract `env:` mappings and `run: |` script from the first step of the `result` job. */
function parseResultStep(jobLines) {
  const env = {};
  const envIdx = jobLines.findIndex((l) => /^ {8}env:\s*$/.test(l));
  if (envIdx === -1) throw new Error("result job has no env: block");
  for (let i = envIdx + 1; i < jobLines.length; i++) {
    const m = /^ {10}([A-Z0-9_]+):\s*(.+?)\s*$/.exec(jobLines[i]);
    if (!m) break;
    env[m[1]] = m[2];
  }
  const runIdx = jobLines.findIndex((l) => /^ {8}run:\s*\|\s*$/.test(l));
  if (runIdx === -1) throw new Error("result job has no run: | block");
  const scriptLines = [];
  for (let i = runIdx + 1; i < jobLines.length; i++) {
    const line = jobLines[i];
    if (line === "") {
      scriptLines.push("");
    } else if (line.startsWith("          ")) {
      scriptLines.push(line.slice(10));
    } else {
      break;
    }
  }
  return { env, script: scriptLines.join("\n") };
}

/** Evaluate the `result` job's GitHub expression env values for a scenario. */
function runResultScript(resultLines, winJobId, scenario) {
  const { env: rawEnv, script } = parseResultStep(resultLines);
  const values = {
    "needs.changes.result": scenario.changes ?? "success",
    "needs.changes.outputs.code": String(scenario.code ?? "true"),
    "needs.check.result": scenario.check ?? "success",
    "needs.tests.result": scenario.tests ?? scenario.check ?? "success",
    [`needs.${winJobId}.result`]: scenario.windows ?? "success",
    "needs.windows-tests.result": scenario.windowsTests ?? scenario.windows ?? "success",
    "github.event.repository.private": String(scenario.private ?? false),
  };
  const stepEnv = { ...process.env };
  for (const [key, raw] of Object.entries(rawEnv)) {
    const m = /^\$\{\{\s*([^}]+?)\s*\}\}$/.exec(raw);
    if (!m) {
      stepEnv[key] = raw;
      continue;
    }
    const expr = m[1];
    if (!(expr in values)) {
      throw new Error(`Unexpected expression in result job env ${key}: ${raw}`);
    }
    stepEnv[key] = values[expr];
  }
  return spawnSync(findBash(), ["-euo", "pipefail", "-c", script], {
    env: stepEnv,
    encoding: "utf8",
  });
}

function findWindowsJob(jobs) {
  for (const [id, lines] of jobs) {
    if (getScalar(lines, "runs-on") === "windows-latest") {
      return { id, lines };
    }
  }
  return undefined;
}

describe("CI workflow Windows checks", () => {
  const yaml = readFileSync(CI_PATH, "utf8");
  const jobs = parseJobs(yaml);

  it("runs a parallel Windows check job on public repositories for code changes", () => {
    const win = findWindowsJob(jobs);
    expect(win, "ci.yml must define a windows-latest job").toBeDefined();
    expect(getScalar(win.lines, "name")).toBe("Build and install on Windows");
    expect(getScalar(win.lines, "timeout-minutes")).toBe("30");
    // Beside `check`, not after it.
    expect(getNeeds(win.lines)).toEqual(["changes"]);

    const condition = getScalar(win.lines, "if") ?? "";
    expect(condition).not.toMatch(/^!/);
    expect(condition).toContain("!github.event.repository.private");
    expect(condition).toContain("needs.changes.outputs.code == 'true'");

    const body = win.lines.join("\n");
    expect(body).toContain("git config --global core.longpaths true");
    expect(body).toContain("node scripts/verify.mjs --keep-going --skip test");

    // Uses the exact same pinned actions as `check`.
    const checkBody = jobs.get("check").join("\n");
    const usesOf = (text) => [...text.matchAll(/uses:\s*(\S+)/g)].map((m) => m[1]);
    expect(usesOf(body)).toEqual(usesOf(checkBody));
    expect(yaml).not.toMatch(/\bsecrets\./);
    expect(yaml).not.toMatch(/\bgithub\.repository\b/);
    expect(yaml).toMatch(/^permissions:\r?\n {2}contents: read\s*$/m);
  });

  it.each([
    ["tests", "ubuntu-latest"],
    ["windows-tests", "windows-latest"],
  ])("runs every part of the tests in %s, whatever another part does", (id, machine) => {
    const lines = jobs.get(id);
    const body = lines.join("\n");
    expect(getScalar(lines, "runs-on")).toBe(machine);
    expect(getNeeds(lines)).toEqual(["changes"]);
    const parts = JSON.parse(/^ {8}part: (\[.*\])$/m.exec(body)[1]);
    const count = Number(/pnpm test --shard=\$\{\{ matrix\.part \}\}\/(\d+)$/m.exec(body)[1]);
    // A part missing from the list would leave its test files out without anyone noticing.
    expect(parts).toEqual(Array.from({ length: count }, (_, i) => i + 1));
    expect(getScalar(lines, "name")).toContain(`/${count})`);
    expect(body).toContain("fail-fast: false");
    // The same condition as the other job of that system.
    const other = jobs.get(id === "tests" ? "check" : "windows");
    expect(getScalar(lines, "if")).toBe(getScalar(other, "if"));
  });

  it("requires every job in the CI result job", () => {
    const win = findWindowsJob(jobs);
    expect(win, "ci.yml must define a windows-latest job").toBeDefined();
    const resultLines = jobs.get("result");
    expect(getScalar(resultLines, "name")).toBe("CI result");
    expect(getNeeds(resultLines)).toEqual(["changes", "check", "tests", win.id, "windows-tests"]);
  });

  it.each([
    {
      label: "both passed",
      scenario: {
        changes: "success",
        code: "true",
        check: "success",
        windows: "success",
        private: false,
      },
      pass: true,
    },
    {
      label: "Windows failed",
      scenario: {
        changes: "success",
        code: "true",
        check: "success",
        windows: "failure",
        private: false,
      },
      pass: false,
    },
    {
      label: "Windows cancelled",
      scenario: {
        changes: "success",
        code: "true",
        check: "success",
        windows: "cancelled",
        private: false,
      },
      pass: false,
    },
    {
      label: "Windows skipped unexpectedly in a public repository",
      scenario: {
        changes: "success",
        code: "true",
        check: "success",
        windows: "skipped",
        private: false,
      },
      pass: false,
    },
    {
      label: "Windows skipped in a private repository",
      scenario: {
        changes: "success",
        code: "true",
        check: "success",
        windows: "skipped",
        private: true,
      },
      pass: true,
    },
    {
      label: "documentation-only change",
      scenario: {
        changes: "success",
        code: "false",
        check: "skipped",
        windows: "skipped",
        private: false,
      },
      pass: true,
    },
    {
      label: "Linux failed while Windows passed",
      scenario: {
        changes: "success",
        code: "true",
        check: "failure",
        windows: "success",
        private: false,
      },
      pass: false,
    },
    {
      label: "a part of the Linux tests failed",
      scenario: { code: "true", tests: "failure", private: false },
      pass: false,
    },
    {
      label: "a part of the Windows tests failed",
      scenario: { code: "true", windowsTests: "failure", private: false },
      pass: false,
    },
    {
      label: "the Windows tests were skipped in a public repository",
      scenario: { code: "true", windowsTests: "skipped", private: false },
      pass: false,
    },
    {
      label: "change detection failed",
      scenario: {
        changes: "failure",
        code: "true",
        check: "skipped",
        windows: "skipped",
        private: false,
      },
      pass: false,
    },
  ])("CI result rule: $label", ({ scenario, pass }) => {
    const win = findWindowsJob(jobs);
    expect(win, "ci.yml must define a windows-latest job").toBeDefined();
    const res = runResultScript(jobs.get("result"), win.id, scenario);
    if (pass) {
      expect(res.status, res.stdout + res.stderr).toBe(0);
    } else {
      expect(res.status, res.stdout + res.stderr).not.toBe(0);
    }
  });
});
