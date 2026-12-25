import { type KnownOptions, readOptions } from "./read-only-options";

/**
 * The project's own checks (tests, lint, type checks), which agent sessions at the Read-only level
 * may run (§11.2). A check runs the project's code, so it isn't harmless by itself; what this
 * keeps out is an option that changes the sources, writes a file it names, or loads or runs one it
 * names. Each tool may be given only the options listed here, and any other is refused.
 */

/** A tool that counts as a check. */
interface Check extends KnownOptions {
  /** Subcommands that check; the first word must be one of them. */
  commands?: readonly string[];
  /** First words that do something else (`vitest init`). */
  refused?: readonly string[];
  /** Options for the program the tool starts, after `--` (`cargo test -- --nocapture`). */
  after?: KnownOptions;
}

const PYTEST: Check = {
  flags: "qvxsl",
  valued: "kmn",
  attached: "r",
  long: `--quiet --verbose --exitfirst --lf --last-failed --ff --failed-first --nf --tb= --maxfail=
    --numprocesses= --no-header --no-summary --durations= --collect-only --co --showlocals
    --strict-markers --strict-config --color= --capture= --markers --fixtures --version --sw
    --stepwise --disable-warnings`,
};
const MYPY: Check = {
  flags: "vpm",
  long: `--strict --ignore-missing-imports --no-error-summary --show-error-codes
    --show-column-numbers --show-error-context --pretty --no-pretty --python-version= --platform=
    --no-incremental --explicit-package-bases --namespace-packages --check-untyped-defs
    --disallow-untyped-defs --warn-unused-ignores --warn-unreachable --no-color-output
    --follow-imports= --exclude= --version`,
};

const TOOLS: Record<string, Check> = {
  // Read by `tscDenial`: its options are written in any case, some with `true` or `false`.
  tsc: {},
  vitest: {
    refused: ["init", "watch", "dev", "bench"],
    valued: "t",
    long: `--run --testNamePattern= --project= --maxWorkers= --bail= --silent[=] --coverage
      --passWithNoTests --no-file-parallelism --changed[=] --shard= --testTimeout= --retry=
      --typecheck --no-color --version --hideSkippedTests --dir=`,
  },
  jest: {
    flags: "ib",
    valued: "t",
    long: `--testNamePattern= --testPathPattern= --testPathPatterns= --runInBand --silent --verbose
      --ci --coverage --maxWorkers= --passWithNoTests --bail[=] --findRelatedTests --listTests
      --no-cache --selectProjects= --onlyChanged --onlyFailures --shard= --testTimeout= --forceExit
      --detectOpenHandles --colors --version`,
  },
  // Not `--cache`, `--config`, `--plugin`, `--parser` or `--format`: they write or load a file.
  eslint: {
    long: `--ext= --max-warnings= --quiet --no-error-on-unmatched-pattern --ignore-pattern=
      --no-warn-ignored --color --no-color --report-unused-disable-directives --fix-dry-run
      --no-inline-config --stats --version`,
  },
  biome: {
    commands: ["check", "lint", "ci"],
    long: `--diagnostic-level= --max-diagnostics= --colors= --verbose --changed --staged --since=
      --no-errors-on-unmatched --files-ignore-unknown= --error-on-warnings --skip-parse-errors
      --only= --skip= --formatter-enabled= --linter-enabled= --assist-enabled=`,
  },
  pytest: PYTEST,
  mypy: MYPY,
  pyright: {
    valued: "p",
    long: "--project= --outputjson --stats --level= --pythonversion= --pythonplatform= --version",
  },
  ruff: {
    commands: ["check"],
    flags: "qvse",
    long: `--output-format= --select= --ignore= --extend-select= --extend-ignore= --diff
      --statistics --no-cache --quiet --verbose --silent --exit-zero --preview --no-preview
      --show-files --show-settings --line-length= --target-version= --exclude= --no-fix --color=`,
  },
  cargo: {
    commands: ["test", "check", "clippy"],
    flags: "qvr",
    valued: "pFj",
    long: `--package= --workspace --all --exclude= --all-targets --all-features --features=
      --no-default-features --release --lib --bin= --bins --test= --tests --example= --examples
      --bench= --benches --doc --no-run --no-fail-fast --locked --offline --frozen --quiet
      --verbose --jobs= --keep-going --message-format= --color= --target= --profile= --no-deps`,
    // The test program's options, and clippy's lint levels.
    after: {
      flags: "q",
      valued: "DWAF",
      long: `--nocapture --no-capture --show-output --test-threads= --ignored --include-ignored
        --exact --skip= --list --quiet --color=`,
    },
  },
  // `go` takes one dash or two, and each option whole: read by `goDenial`.
  go: { commands: ["test", "vet"] },
  dotnet: {
    commands: ["test"],
    valued: "cfv",
    long: `--no-build --no-restore --filter= --configuration= --framework= --verbosity= --nologo
      --blame --list-tests`,
  },
  // `-D` only for the name of a test (`mavenDenial`).
  mvn: {
    commands: ["test", "verify"],
    flags: "qoBeUN",
    valued: "TD",
    long: "--quiet --offline --batch-mode --errors --also-make --projects= --fail-at-end",
  },
  gradle: {
    commands: ["test", "check"],
    flags: "qiswd",
    long: `--offline --tests= --quiet --info --stacktrace --no-daemon --warn --continue --rerun-tasks
      --parallel --no-parallel --console= --no-build-cache`,
  },
};

/** Package managers whose `test`, `lint`, ... scripts count as checks. */
const PACKAGE_MANAGERS = new Set(["npm", "pnpm", "yarn", "bun"]);

/** Script names a package manager may run as a check (`pnpm test`, `npm run lint`). */
const CHECK_SCRIPTS = new Set([
  "test",
  "tests",
  "lint",
  "typecheck",
  "type-check",
  "check",
  "types",
  "vitest",
  "jest",
  "biome",
  "eslint",
  "tsc",
]);

/** A package manager's own options that neither load nor write, before or after the script. */
const MANAGER: KnownOptions = {
  flags: "rs",
  valued: "Ft",
  long: `--recursive --filter= --workspace= --workspaces --if-present --silent --stream --no-bail
    --include-workspace-root --run --testNamePattern= --bail --passWithNoTests`,
};

/** Runners that find a package's program by name, and download it when the project has none. */
const RUNNERS = new Set(["npx", "pnpx", "bunx"]);

/**
 * Words a check may be given: names, paths and test names. On Windows many tools are batch files,
 * whose words cmd reads again (`a&calc`), and `@file` names a file with more options.
 */
const PLAIN_ARGUMENT = /^(?!@)[\p{L}\p{N}\p{M}_@+=:,.~/\\*?[\]# -]*$/u;

/** `go test` options, without the profiles and `-o` (write a file), `-exec` and `-vettool` (run). */
const GO_FLAGS = new Set(
  "v,race,short,cover,failfast,json,a,n,x,benchmem,fullpath,linkshared,trimpath,help".split(","),
);
const GO_VALUED = new Set(
  "run,skip,count,timeout,tags,parallel,p,cpu,bench,benchtime,covermode,coverpkg,shuffle,list,vet".split(
    ",",
  ),
);

function goChecks(args: readonly string[]): boolean {
  for (let i = 1; i < args.length; i += 1) {
    const arg = args[i] as string;
    const option = /^--?([a-z]+)(=.*)?$/.exec(arg);
    if (!option) {
      if (arg.startsWith("-")) return false;
      continue;
    }
    const name = option[1] as string;
    if (GO_FLAGS.has(name)) continue;
    if (!GO_VALUED.has(name)) return false;
    if (option[2] === undefined) {
      i += 1;
      if (args[i] === undefined || args[i]?.startsWith("-")) return false;
    }
  }
  return true;
}

/** `tsc` options (lower-cased) that are on or off, with an optional `true` or `false` after them. */
const TSC_SWITCHES = new Set(
  `noemit pretty strict skiplibcheck listfiles listfilesonly explainfiles diagnostics
  extendeddiagnostics traceresolution showconfig allowjs checkjs esmoduleinterop noerrortruncation
  nounusedlocals nounusedparameters noimplicitany noimplicitreturns noimplicitoverride
  nouncheckedindexedaccess exactoptionalpropertytypes nofallthroughcasesinswitch strictnullchecks
  isolatedmodules resolvejsonmodule verbatimmodulesyntax preservesymlinks version all`
    .split(/\s+/)
    .filter(Boolean),
);
const TSC_VALUED = new Set(
  "p project target module moduleresolution jsx lib types customconditions".split(" "),
);

/** `tsc` counts as a check only with `--noEmit` on: it writes the compiled files otherwise. */
function tscChecks(args: readonly string[]): boolean {
  let checks = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = (args[i] as string).toLowerCase();
    if (!arg.startsWith("-")) continue;
    const name = arg.replace(/^--?/, "");
    if (TSC_SWITCHES.has(name)) {
      const value = args[i + 1]?.toLowerCase();
      const given = value === "true" || value === "false";
      if (name === "noemit") {
        if (value === "false") return false;
        checks = true;
      }
      if (given) i += 1;
    } else if (TSC_VALUED.has(name)) {
      i += 1;
      if (args[i] === undefined || args[i]?.startsWith("-")) return false;
    } else return false;
  }
  return checks;
}

/** `-Dtest=FooTest` picks tests; any other property may load or run something. */
const MAVEN_TEST = /^(test|it\.test)=[\w.#*,+-]+$/;

function toolChecks(name: string, args: readonly string[]): boolean {
  if (name === "tsc") return tscChecks(args);
  if (!Object.hasOwn(TOOLS, name)) return false;
  const tool = TOOLS[name] as Check;
  if (name === "go") return tool.commands?.includes(args[0] ?? "") === true && goChecks(args);
  const split = tool.after ? args.indexOf("--") : -1;
  const own = split < 0 ? args : args.slice(0, split);
  const read = readOptions(name, own, tool);
  if (read.refused !== undefined) return false;
  const first = read.operands[0];
  if (tool.commands && !(first !== undefined && tool.commands.includes(first))) return false;
  if (first !== undefined && tool.refused?.includes(first)) return false;
  // Every goal, project and task named must be a check too (`mvn test deploy`).
  if (
    (name === "mvn" || name === "gradle") &&
    !read.operands.every((o) => tool.commands?.includes(o))
  ) {
    return false;
  }
  if (read.options.some((o) => o.name === "-D" && !MAVEN_TEST.test(o.value ?? ""))) return false;
  // MSBuild takes `/p:X=1` too, and after `--` come settings that name files to load.
  if (name === "dotnet" && args.some((a) => a.startsWith("/") || a === "--")) return false;
  if (split < 0 || !tool.after) return true;
  return readOptions(name, args.slice(split + 1), tool.after).refused === undefined;
}

/**
 * `pnpm test`, `npm run lint`, and a tool by its own name (`pnpm tsc --noEmit`, `pnpm exec
 * eslint`), which gets that tool's options and no others.
 */
function managerChecks(name: string, args: readonly string[]): boolean {
  // The manager's own options come first; what they take as a value is no script.
  let at = 0;
  while (args[at]?.startsWith("-")) {
    const one = readOptions(name, args.slice(at, at + 1), MANAGER);
    const two = readOptions(name, args.slice(at, at + 2), MANAGER);
    if (one.refused === undefined) at += 1;
    else if (two.refused === undefined) at += 2;
    else return false;
  }
  const runs = args[at] === "run" || (args[at] === "exec" && name === "pnpm");
  const script = args[runs ? at + 1 : at] ?? "";
  const rest = args.slice(at + (runs ? 2 : 1));
  if (Object.hasOwn(TOOLS, script)) return toolChecks(script, rest);
  if (args[at] === "exec" || !CHECK_SCRIPTS.has(script)) return false;
  return readOptions(name, rest, MANAGER).refused === undefined;
}

/** True when program `name` run with `args` (with their case) is a check and changes no source. */
export function isCheck(name: string, args: readonly string[]): boolean {
  if (!args.every((arg) => PLAIN_ARGUMENT.test(arg))) return false;
  if (PACKAGE_MANAGERS.has(name)) {
    return managerChecks(
      name,
      args.filter((arg) => arg !== "--"),
    );
  }
  if (RUNNERS.has(name)) {
    // Only a check's own name: `@evil/eslint` and `owner/eslint` are other packages.
    const rest = args[0] === "--no-install" || args[0] === "--no" ? args.slice(1) : args;
    return toolChecks(rest[0] ?? "", rest.slice(1));
  }
  if (name === "python" || name === "python3" || name === "py") {
    if (args[0] !== "-m") return false;
    if (args[1] !== "pytest" && args[1] !== "mypy") return false;
    return toolChecks(args[1], args.slice(2));
  }
  return toolChecks(name, args);
}
