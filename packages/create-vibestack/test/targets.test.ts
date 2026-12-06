import { execFile, execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, test } from "vitest";

const cliPath = path.resolve(import.meta.dirname, "..", "dist", "cli.js");
const repoRoot = path.resolve(import.meta.dirname, "..", "..", "..");

const gitIdentity = {
  GIT_CONFIG_GLOBAL: os.devNull,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "Tester",
  GIT_AUTHOR_EMAIL: "tester@example.com",
  GIT_COMMITTER_NAME: "Tester",
  GIT_COMMITTER_EMAIL: "tester@example.com",
};

async function withTempDir<T>(run: (dir: string) => Promise<T>): Promise<T> {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "create-vibestack-targets-")));
  try {
    return await run(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function runNode(args: string[], cwd: string): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      process.execPath,
      args,
      { cwd, encoding: "utf8", env: { ...process.env, ...gitIdentity } },
      (err, stdout) => (err ? reject(err) : resolve(stdout)),
    );
  });
}

function runCli(args: string[], cwd: string): Promise<string> {
  return runNode([cliPath, ...args], cwd);
}

function readJson(filePath: string): Record<string, unknown> {
  return JSON.parse(fs.readFileSync(filePath, "utf8")) as Record<string, unknown>;
}

function assertValidCachedWorkflow(targetDir: string, options: { readonly node: boolean }): string {
  const workflowPath = path.join(targetDir, ".github/workflows/check.yml");
  expect(fs.existsSync(workflowPath), `missing .github/workflows/check.yml in ${targetDir}`).toBe(true);
  const yaml = fs.readFileSync(workflowPath, "utf8");

  // Basic YAML hygiene: no tabs, balanced GitHub Actions expressions, required top-level keys.
  expect(yaml).not.toContain("\t");
  const openExpr = (yaml.match(/\$\{\{/g) ?? []).length;
  const closeExpr = (yaml.match(/\}\}/g) ?? []).length;
  expect(openExpr).toBe(closeExpr);
  expect(openExpr).toBeGreaterThan(0);

  for (const key of ["name: check", "on:", "concurrency:", "permissions:", "jobs:", "  check:", "    steps:"]) {
    expect(yaml).toContain(key);
  }
  expect(yaml).toContain("cancel-in-progress: ${{ github.event_name == 'pull_request' }}");
  expect(yaml).toContain("actions/checkout@v7");
  expect(yaml).toContain("actions/setup-node@v7");
  expect(yaml).toContain("actions/cache@v6");
  expect(yaml).toContain("actions/cache/restore@v6");
  expect(yaml).toContain("actions/cache/save@v6");
  expect(yaml).not.toMatch(/actions\/(?:checkout|setup-node|cache)@v[1-4]\b/);

  // Formal tools + spec/QA caches present on every target.
  expect(yaml).toContain("~/.cache/vibestack");
  expect(yaml).toContain("~/.quint");
  expect(yaml).toContain(".spec-cache");
  expect(yaml).toContain(".cache/qa");

  if (options.node) {
    expect(yaml).toContain("pnpm/action-setup@v6");
    expect(yaml).toContain("node-version-file: .nvmrc");
    expect(yaml).toContain("cache: pnpm");
    expect(yaml).toContain("pnpm install --frozen-lockfile --ignore-scripts");
    expect(yaml).toContain("pnpm exec vibestack doctor --install");
    expect(yaml).toContain("pnpm check --frozen");
  } else {
    expect(yaml).toContain('node-version: "26"');
    expect(yaml).toContain("~/.local/vibestack-cli");
    expect(yaml).toContain("vibestack doctor --install");
    expect(yaml).toContain("vibestack check --frozen");
    expect(yaml).not.toContain("pnpm/action-setup");
    expect(yaml).not.toContain("file:");
  }

  return yaml;
}

describe.concurrent("create-vibestack multi-target skeletons and overlays", () => {
  test("--lang ts --runtime plain emits gen/counter.store.ts with zero effect, zero .vibe files, eslint.config.js, vibestack/testing/vitest, and JSONL v2 driver", () => withTempDir(async (cwd) => {
    await runCli(["plain-store", "--lang", "ts", "--runtime", "plain", "--no-install"], cwd);
    const target = path.join(cwd, "plain-store");
    expect(fs.globSync("**/*.vibe*", { cwd: target })).toEqual([]);
    expect(readJson(path.join(target, "vibestack.json"))).toMatchObject({
      defaults: { lang: "ts", runtime: "plain" },
      spec: { owners: { counter: { dir: "apps/app", lang: "ts", runtime: "plain", faces: { effect: false, store: true, react: true } } } },
    });
    const rootPkg = fs.readFileSync(path.join(target, "package.json"), "utf8");
    const appPkg = fs.readFileSync(path.join(target, "apps/app/package.json"), "utf8");
    expect(rootPkg).not.toContain('"effect"');
    expect(appPkg).not.toContain('"effect"');
    expect(rootPkg).toContain('"eslint"');
    expect(fs.existsSync(path.join(target, "eslint.config.js"))).toBe(true);
    expect(fs.readFileSync(path.join(target, "eslint.config.js"), "utf8")).toContain("vibestackConfig");
    expect(fs.readFileSync(path.join(target, "apps/app/vitest.config.ts"), "utf8")).toContain("vibestack/testing/vitest");
    expect(fs.readFileSync(path.join(target, "apps/app/src/counter.ts"), "utf8")).toContain("../gen/counter.store.ts");
    expect(fs.readFileSync(path.join(target, "apps/app/src/App.tsx"), "utf8")).toContain("../gen/counter.react.ts");
    const driverSrc = fs.readFileSync(path.join(target, "apps/app/test/drivers/counter.ts"), "utf8");
    expect(driverSrc).toContain("import type { Driver } from \"../../gen/counter.conformance.ts\"");
    expect(driverSrc).toContain("dispatch(key, event)");
    expect(driverSrc).toContain("entities.clear()");
    expect(driverSrc).not.toContain("ok: true");
  }));

  test("--target everything-dev emits canonical Effect + Standard Schema v1, zero Zod, Better Auth Sender, hard NotAState, React UI, eslint.config.js, and rewrites plugins/* pins", () => withTempDir(async (cwd) => {
    await runCli(["my-plugin", "--target", "everything-dev", "--no-install", "--vibestack-version", "./local-vs.tgz"], cwd);
    const target = path.join(cwd, "my-plugin");
    const pluginPkgPath = path.join(target, "plugins/my-plugin/package.json");
    const pluginPkg = readJson(pluginPkgPath);
    const pluginPkgRaw = fs.readFileSync(pluginPkgPath, "utf8");

    expect(pluginPkgRaw).not.toContain("zod");
    expect(pluginPkg).toMatchObject({
      dependencies: { react: expect.any(String), effect: expect.any(String), "better-auth": expect.any(String) },
      devDependencies: { vibestack: `file:${path.join(cwd, "local-vs.tgz")}` },
    });
    expect(readJson(path.join(target, "vibestack.json"))).toMatchObject({
      spec: { owners: { myPlugin: { dir: "plugins/my-plugin", lang: "ts", runtime: "effect", faces: { effect: true, react: true } } } },
      studio: { dev: "pnpm dev:bos" },
    });
    expect(fs.existsSync(path.join(target, "eslint.config.js"))).toBe(true);
    expect(fs.readFileSync(path.join(target, "plugins/my-plugin/vitest.config.ts"), "utf8")).toContain("vibestack/testing/vitest");
    const authSrc = fs.readFileSync(path.join(target, "plugins/my-plugin/src/auth.ts"), "utf8");
    expect(authSrc).toContain("authenticated(");
    expect(authSrc).toContain("context.session");
    const pluginSrc = fs.readFileSync(path.join(target, "plugins/my-plugin/src/plugin.ts"), "utf8");
    expect(pluginSrc).toContain("StandardSchemas");
    expect(pluginSrc).toContain("StandardJsonSchemas");
    expect(pluginSrc).toContain("StorageCorruptionError");
    expect(pluginSrc).toContain("NotAState");
    expect(fs.existsSync(path.join(target, "plugins/my-plugin/ui/App.tsx"))).toBe(true);
    const driverSrc = fs.readFileSync(path.join(target, "plugins/my-plugin/test/drivers/myPlugin.ts"), "utf8");
    expect(driverSrc).toContain("KeyValueStore.layerMemory");
    expect(driverSrc).not.toContain("const memoryStore = new Map");
    expect(fs.readFileSync(path.join(target, "spec/myPlugin/index.md"), "utf8")).toContain("../everything/plugin");
  }));

  test("--target rust scaffolds pure Cargo workspace with gen/ member, forbid(unsafe_code), strict workspace lints, zero duplicated state, and JSONL v2 driver", () => withTempDir(async (cwd) => {
    execFileSync("git", ["init", "--quiet"], { cwd });
    const out = await runCli(["rust-core", "--target", "rust", "--no-install"], cwd);
    expect(out).toContain("have that repository's CI run vibestack doctor --install and vibestack check --frozen in rust-core.");
    const target = path.join(cwd, "rust-core");
    expect(fs.existsSync(path.join(target, "package.json"))).toBe(false);
    expect(fs.globSync("**/package.json", { cwd: target })).toEqual([]);
    const cargoToml = fs.readFileSync(path.join(target, "Cargo.toml"), "utf8");
    expect(cargoToml).toContain('members = ["gen"]');
    expect(cargoToml).toContain("[workspace.lints.rust]");
    expect(cargoToml).toContain('unsafe_code = "forbid"');
    expect(cargoToml).toContain("[workspace.lints.clippy]");
    expect(cargoToml).toContain('vs_spec_gen = { path = "gen" }');
    const libRs = fs.readFileSync(path.join(target, "src/lib.rs"), "utf8");
    const mainRs = fs.readFileSync(path.join(target, "src/main.rs"), "utf8");
    const driverRs = fs.readFileSync(path.join(target, "src/bin/driver.rs"), "utf8");
    const testRs = fs.readFileSync(path.join(target, "tests/counter.rs"), "utf8");
    for (const src of [libRs, mainRs, driverRs]) {
      expect(src).toContain("#![forbid(unsafe_code)]");
      expect(src).not.toContain(".expect(");
      expect(src).not.toContain(".unwrap()");
    }
    expect(libRs).toContain("vs_spec_gen::counter_machine");
    expect(libRs).not.toMatch(/pub struct Counter\s*\{/);
    expect(driverRs).toContain("vs_spec_gen::_conformance");
    expect(driverRs).toContain("run_jsonl_v2");
    expect(driverRs).not.toContain('"ok"');
    expect(testRs).toContain('spec/counter/index.md, "Story: Count up"');
    expect(testRs).toContain("use rust_core::CounterService");
    expect(readJson(path.join(target, "vibestack.json"))).toMatchObject({
      defaults: { lang: "rust" },
      spec: {
        owners: {
          counter: {
            dir: ".",
            lang: "rust",
            drivers: { counter: "cargo run --quiet --bin driver" },
          },
        },
      },
    });
    expect(out).toContain("vibestack check");
  }));

  test("--target python scaffolds canonical Python omakase pyproject, gen/ machine imports, zero duplicated state, and JSONL v2 run_driver", () => withTempDir(async (cwd) => {
    await runCli(["py-service", "--target", "python", "--no-install"], cwd);
    const target = path.join(cwd, "py-service");
    expect(fs.globSync("**/package.json", { cwd: target })).toEqual([]);
    const pyproject = fs.readFileSync(path.join(target, "pyproject.toml"), "utf8");
    for (const dep of ["pydantic>=2.10", "fastapi", "uvicorn", "httpx", "textual", "pytest", "hypothesis", "pyright", "ruff"]) {
      expect(pyproject).toContain(dep);
    }
    expect(pyproject).toContain('select = ["E", "F", "B", "S", "UP", "SIM", "T20", "BLE", "ARG", "RUF"]');
    expect(pyproject).toContain("[tool.pyright]");
    expect(pyproject).toContain('include = ["src", "tests", "gen"]');
    const servicePy = fs.readFileSync(path.join(target, "src/py_service/service.py"), "utf8");
    expect(servicePy).toContain("from gen.counter_machine import");
    expect(servicePy).not.toContain("class Counter:");
    const driverPy = fs.readFileSync(path.join(target, "tests/drivers/counter.py"), "utf8");
    expect(driverPy).toContain("from gen._conformance import Outcome, run_driver");
    expect(driverPy).toContain("run_driver(CounterDriver())");
    expect(driverPy).not.toContain('"ok"');
    const testPy = fs.readFileSync(path.join(target, "tests/test_counter.py"), "utf8");
    expect(testPy).toContain('spec/counter/index.md, "Story: Count up"');
    expect(testPy).toContain("from py_service import CounterService");
    expect(readJson(path.join(target, "vibestack.json"))).toMatchObject({
      defaults: { lang: "python" },
      spec: {
        owners: {
          counter: {
            dir: ".",
            lang: "python",
            faces: { hypothesis: true },
            drivers: { counter: "uv run python tests/drivers/counter.py" },
          },
        },
      },
    });
  }));

  test("--target hybrid-rust-ts and --target hybrid-python-ts share spec/ with gen/ imports, owner-relative drivers, and JSONL v2", () => withTempDir(async (cwd) => {
    await runCli(["rust-web", "--target", "hybrid-rust-ts", "--no-install"], cwd);
    const rustHybrid = path.join(cwd, "rust-web");
    const rustCargo = fs.readFileSync(path.join(rustHybrid, "apps/api/Cargo.toml"), "utf8");
    expect(rustCargo).toContain('members = ["gen"]');
    expect(rustCargo).toContain('apps_api_gen = { path = "gen" }');
    expect(fs.readFileSync(path.join(rustHybrid, "apps/api/src/lib.rs"), "utf8")).toContain("#![forbid(unsafe_code)]");
    expect(fs.readFileSync(path.join(rustHybrid, "apps/api/src/lib.rs"), "utf8")).toContain("apps_api_gen::counter_machine");
    const rustDriver = fs.readFileSync(path.join(rustHybrid, "apps/api/src/bin/driver.rs"), "utf8");
    expect(rustDriver).toContain("#![forbid(unsafe_code)]");
    expect(rustDriver).toContain("apps_api_gen::_conformance");
    expect(rustDriver).toContain("run_jsonl_v2");
    expect(rustDriver).not.toContain('"ok"');
    expect(fs.existsSync(path.join(rustHybrid, "apps/web/package.json"))).toBe(true);
    expect(readJson(path.join(rustHybrid, "vibestack.json"))).toMatchObject({
      spec: {
        owners: {
          counter: {
            dir: "apps/api",
            lang: "rust",
            targets: ["rust", "ts"],
            drivers: { counter: "cargo run --quiet --bin driver" },
          },
          web: { dir: "apps/web", lang: "ts" },
        },
      },
    });

    await runCli(["py-web", "--target", "hybrid-python-ts", "--runtime", "plain", "--no-install"], cwd);
    const pyHybrid = path.join(cwd, "py-web");
    expect(fs.readFileSync(path.join(pyHybrid, "apps/api/pyproject.toml"), "utf8")).toContain('include = ["src", "tests", "gen"]');
    expect(fs.readFileSync(path.join(pyHybrid, "apps/api/src/py_web_api/service.py"), "utf8")).toContain("from gen.counter_machine import");
    const pyDriver = fs.readFileSync(path.join(pyHybrid, "apps/api/tests/drivers/counter.py"), "utf8");
    expect(pyDriver).toContain("run_driver(CounterDriver())");
    expect(pyDriver).not.toContain('"ok"');
    expect(readJson(path.join(pyHybrid, "vibestack.json"))).toMatchObject({
      spec: {
        owners: {
          counter: {
            dir: "apps/api",
            lang: "python",
            targets: ["python", "ts"],
            drivers: { counter: "uv run python tests/drivers/counter.py" },
          },
        },
      },
    });
    expect(fs.existsSync(path.join(pyHybrid, "apps/web/package.json"))).toBe(true);
    expect(fs.readFileSync(path.join(pyHybrid, "apps/web/package.json"), "utf8")).not.toContain('"effect"');
  }));

  test("--target evm with halmos and revm modules scaffolds Foundry, src/gen/IVault.sol, JSONL v2 drivers, wagmi, Halmos, and revm crate", () => withTempDir(async (cwd) => {
    await runCli(["vault-evm", "--target", "evm", "--with", "halmos,revm", "--no-install"], cwd);
    const target = path.join(cwd, "vault-evm");
    expect(fs.existsSync(path.join(target, "contracts/foundry.toml"))).toBe(true);
    expect(fs.existsSync(path.join(target, "contracts/src/gen/IVault.sol"))).toBe(true);
    expect(fs.readFileSync(path.join(target, "contracts/src/VaultEvm.sol"), "utf8")).toContain('import {IVault} from "./gen/IVault.sol";');
    const evmDriver = fs.readFileSync(path.join(target, "contracts/test/drivers/vault.driver.ts"), "utf8");
    expect(evmDriver).not.toContain("ok: true");
    expect(evmDriver).toContain('outcome: "accepted"');
    expect(fs.existsSync(path.join(target, "contracts/test/VaultEvm.halmos.t.sol"))).toBe(true);
    expect(fs.existsSync(path.join(target, "crates/driver-revm/Cargo.toml"))).toBe(true);
    const revmDriver = fs.readFileSync(path.join(target, "crates/driver-revm/src/main.rs"), "utf8");
    expect(revmDriver).toContain("#![forbid(unsafe_code)]");
    expect(revmDriver).not.toContain('"ok"');
    expect(fs.existsSync(path.join(target, "apps/web/wagmi.config.ts"))).toBe(true);
    expect(readJson(path.join(target, "vibestack.json"))).toMatchObject({
      spec: {
        owners: {
          vault: {
            dir: "contracts",
            lang: "solidity",
            verify: "halmos",
            drivers: { vault: "node test/drivers/vault.driver.ts" },
          },
        },
      },
    });
  }));

  test("--target solana with trident scaffolds Pinocchio/Codama/LiteSVM/Mollusk/Trident with forbid(unsafe_code) and JSONL v2 driver", () => withTempDir(async (cwd) => {
    await runCli(["vault-sol", "--target", "solana", "--with", "trident", "--no-install"], cwd);
    const target = path.join(cwd, "vault-sol");
    expect(fs.existsSync(path.join(target, "Anchor.toml"))).toBe(true);
    expect(fs.existsSync(path.join(target, "programs/vault_sol/codama.json"))).toBe(true);
    const idl = fs.readFileSync(path.join(target, "programs/vault_sol/idl.json"), "utf8");
    expect(idl).toContain("DepositRefused");
    expect(idl).toContain("WithdrawRefused");
    expect(fs.readFileSync(path.join(target, "programs/vault_sol/src/lib.rs"), "utf8")).toContain("#![forbid(unsafe_code)]");
    expect(fs.existsSync(path.join(target, "programs/vault_sol/tests/mollusk.rs"))).toBe(true);
    const solDriver = fs.readFileSync(path.join(target, "programs/vault_sol/test/drivers/vault.driver.ts"), "utf8");
    expect(solDriver).not.toContain("ok: true");
    expect(solDriver).toContain('outcome: "accepted"');
    expect(fs.existsSync(path.join(target, "trident-tests/Cargo.toml"))).toBe(true);
    expect(fs.readFileSync(path.join(target, "apps/web/package.json"), "utf8")).toContain("@solana/kit");
    expect(readJson(path.join(target, "vibestack.json"))).toMatchObject({
      spec: {
        owners: {
          vault: {
            dir: "programs/vault_sol",
            lang: "solana",
            drivers: { vault: "node test/drivers/vault.driver.ts" },
          },
        },
      },
    });
  }));

  test("--with capacitor and --without alchemy,design-system compose cleanly on default omakase", () => withTempDir(async (cwd) => {
    await runCli(["cap-app", "--with", "capacitor", "--without", "alchemy,design-system", "--no-install"], cwd);
    const target = path.join(cwd, "cap-app");
    const capConfig = fs.readFileSync(path.join(target, "apps/app/capacitor.config.ts"), "utf8");
    expect(capConfig).toContain("VIBESTACK_CAP_DEV_URL");
    expect(capConfig).toContain('process.env.NODE_ENV === "production"');
    expect(fs.readFileSync(path.join(target, "apps/app/package.json"), "utf8")).toContain("@capacitor/core");
    expect(fs.readFileSync(path.join(target, ".gitignore"), "utf8")).toContain(".vibestack-cap-dev.json");
    expect(fs.readFileSync(path.join(target, "spec/nativeBridge.md"), "utf8")).toContain("./kinds/nativeBridge");
    expect(fs.existsSync(path.join(target, "alchemy.run.ts"))).toBe(false);
    expect(fs.existsSync(path.join(target, "packages/design-system"))).toBe(false);
    expect(fs.existsSync(path.join(target, "packages/ui"))).toBe(false);
  }));

  test("--target tauri and --target native-uniffi scaffold desktop and mobile native workspaces", () => withTempDir(async (cwd) => {
    await runCli(["desk-app", "--target", "tauri", "--no-install"], cwd);
    const tauri = path.join(cwd, "desk-app");
    expect(fs.existsSync(path.join(tauri, "crates/core/Cargo.toml"))).toBe(true);
    expect(fs.existsSync(path.join(tauri, "src-tauri/tauri.conf.json"))).toBe(true);
    expect(fs.existsSync(path.join(tauri, "src-tauri/capabilities/default.json"))).toBe(true);
    expect(fs.existsSync(path.join(tauri, "apps/web/package.json"))).toBe(true);

    await runCli(["mobile-core", "--target", "native-uniffi", "--no-install"], cwd);
    const native = path.join(cwd, "mobile-core");
    expect(fs.globSync("**/package.json", { cwd: native })).toEqual([]);
    expect(fs.existsSync(path.join(native, "uniffi.toml"))).toBe(true);
    expect(fs.existsSync(path.join(native, "crates/core/src/bin/uniffi-bindgen.rs"))).toBe(true);
    expect(fs.existsSync(path.join(native, "ios/Package.swift"))).toBe(true);
    expect(fs.existsSync(path.join(native, "android/settings.gradle.kts"))).toBe(true);
  }));

  test("every polyglot target emits a valid, cached .github/workflows/check.yml with concurrency and toolchain caches", () => withTempDir(async (cwd) => {
    const cases: readonly {
      readonly dir: string;
      readonly args: readonly string[];
      readonly node: boolean;
      readonly expectContains: readonly string[];
      readonly expectNotContains?: readonly string[];
    }[] = [
      {
        dir: "ci-ts-web",
        args: ["ci-ts-web", "--target", "ts-web", "--no-install"],
        node: true,
        expectContains: ["apps/*/.spec-cache"],
      },
      {
        dir: "ci-ts-api",
        args: ["ci-ts-api", "--target", "ts-api", "--no-install"],
        node: true,
        expectContains: ["apps/*/.spec-cache"],
      },
      {
        dir: "ci-specs-only",
        args: ["ci-specs-only", "--target", "specs-only", "--no-install"],
        node: true,
        expectContains: ["pnpm check --frozen"],
      },
      {
        dir: "ci-everything-dev",
        args: ["ci-everything-dev", "--target", "everything-dev", "--no-install"],
        node: true,
        expectContains: ["plugins/*/.spec-cache"],
      },
      {
        dir: "ci-rust",
        args: ["ci-rust", "--target", "rust", "--no-install", "--vibestack-version", "./local.tgz"],
        node: false,
        expectContains: [
          "dtolnay/rust-toolchain@stable",
          "components: clippy, rustfmt",
          'CARGO_INCREMENTAL: "0"',
          "~/.cargo/registry/index",
          "~/.cargo/registry/cache",
          "~/.cargo/git/db",
          "hashFiles('**/Cargo.lock', '**/Cargo.toml')",
          "https://github.com/lalalune/vibestack/releases/latest/download/vibestack.tgz",
        ],
      },
      {
        dir: "ci-python",
        args: ["ci-python", "--target", "python", "--no-install"],
        node: false,
        expectContains: [
          "astral-sh/setup-uv@v6",
          "enable-cache: true",
          "PYTHONPYCACHEPREFIX: .spec-cache/pycache",
          "uv sync --frozen",
        ],
        expectNotContains: ["vibestack-cli-${{ runner.os }}-${{ runner.arch }}-vibestack"],
      },
      {
        dir: "ci-native-uniffi",
        args: ["ci-native-uniffi", "--target", "native-uniffi", "--no-install"],
        node: false,
        expectContains: [
          "dtolnay/rust-toolchain@stable",
          "~/.cargo/registry/index",
          "crates/*/.spec-cache",
        ],
      },
      {
        dir: "ci-hybrid-rust",
        args: ["ci-hybrid-rust", "--target", "hybrid-rust-ts", "--no-install"],
        node: true,
        expectContains: [
          "dtolnay/rust-toolchain@stable",
          "apps/api/target",
          "apps/*/.spec-cache",
        ],
      },
      {
        dir: "ci-hybrid-python",
        args: ["ci-hybrid-python", "--target", "hybrid-python-ts", "--no-install"],
        node: true,
        expectContains: [
          "astral-sh/setup-uv@v6",
          "enable-cache: true",
          "PYTHONPYCACHEPREFIX: ${{ github.workspace }}/.spec-cache/pycache",
          "uv sync --directory apps/api --frozen",
          "apps/*/.spec-cache",
        ],
      },
      {
        dir: "ci-tauri",
        args: ["ci-tauri", "--target", "tauri", "--no-install"],
        node: true,
        expectContains: [
          "dtolnay/rust-toolchain@stable",
          "src-tauri/target",
          "crates/*/.spec-cache",
        ],
      },
      {
        dir: "ci-evm",
        args: ["ci-evm", "--target", "evm", "--no-install"],
        node: true,
        expectContains: [
          "~/.foundry",
          "~/.local/share/svm",
          "foundry-rs/foundry-toolchain@v1",
          "cache: false",
          "steps.foundry-cache.outputs.cache-hit != 'true'",
          "contracts/cache",
        ],
        expectNotContains: ["dtolnay/rust-toolchain", "astral-sh/setup-uv"],
      },
      {
        dir: "ci-evm-addons",
        args: ["ci-evm-addons", "--target", "evm", "--with", "halmos,revm", "--no-install"],
        node: true,
        expectContains: [
          "~/.foundry",
          "~/.local/share/svm",
          "cache: false",
          "astral-sh/setup-uv@v6",
          "uv tool install halmos",
          "dtolnay/rust-toolchain@stable",
          "crates/driver-revm/target",
        ],
      },
      {
        dir: "ci-solana",
        args: ["ci-solana", "--target", "solana", "--no-install"],
        node: true,
        expectContains: [
          "dtolnay/rust-toolchain@stable",
          "~/.cargo/registry/index",
          "~/.local/share/solana",
          "~/.avm",
          'if [ -d "$dir" ]; then',
        ],
        expectNotContains: ["trident-tests/target"],
      },
      {
        dir: "ci-solana-trident",
        args: ["ci-solana-trident", "--target", "solana", "--with", "trident", "--no-install"],
        node: true,
        expectContains: [
          "dtolnay/rust-toolchain@stable",
          "~/.local/share/solana",
          "~/.avm",
          "trident-tests/target",
        ],
      },
    ];

    await Promise.all(cases.map((entry) => runCli([...entry.args], cwd)));

    for (const entry of cases) {
      const targetDir = path.join(cwd, entry.dir);
      const yaml = assertValidCachedWorkflow(targetDir, { node: entry.node });
      for (const snippet of entry.expectContains) {
        expect(yaml, `${entry.dir} missing "${snippet}"`).toContain(snippet);
      }
      for (const forbidden of entry.expectNotContains ?? []) {
        expect(yaml, `${entry.dir} should not contain "${forbidden}"`).not.toContain(forbidden);
      }
      // Never emit a pinned older rust-toolchain.toml that forces extra toolchain downloads.
      expect(fs.existsSync(path.join(targetDir, "rust-toolchain.toml"))).toBe(false);
    }
    expect(fs.readFileSync(path.join(cwd, "ci-python/.github/workflows/check.yml"), "utf8")).toMatch(
      /key: vibestack-cli-\$\{\{ runner\.os \}\}-\$\{\{ runner\.arch \}\}-v\d+\.\d+/,
    );
  }));

  test("scaffolds audited, spec-synced unbrowse-core-style CI QA across standard, example, and polyglot projects", () => withTempDir(async (cwd) => {
    await Promise.all([
      runCli(["ciqa-standard", "--no-install"], cwd),
      runCli(["ciqa-rust", "--target", "rust", "--no-install"], cwd),
      runCli(["ciqa-ts", "--target", "ts-web", "--no-install"], cwd),
    ]);
    const specBin = path.join(repoRoot, "packages/vibestack/dist/spec.js");
    for (const name of ["ciqa-standard", "ciqa-rust", "ciqa-ts"]) {
      const dir = path.join(cwd, name);
      for (const rel of [
        ".github/workflows/pr-check.yml",
        ".github/workflows/pr-agent-checks.yml",
        ".github/workflows/qa.yml",
        ".github/workflows/staging-autofix.yml",
        ".github/qa/journeys.json",
        ".github/qa/checklist.md",
        ".github/qa/app-journey.json",
        ".github/qa/skill-evals.json",
        ".github/qa/agentic-scenarios.json",
      ]) {
        expect(fs.existsSync(path.join(dir, rel)), `${name} missing ${rel}`).toBe(true);
      }
      const auditOut = await runNode([specBin, "ci", "qa", "audit-workflows", "--json", dir], repoRoot);
      expect(JSON.parse(auditOut).ok, `${name} workflow audit`).toBe(true);
      const covOut = await runNode([specBin, "ci", "qa", "coverage", "--json", dir], repoRoot);
      expect(JSON.parse(covOut).ok, `${name} journey coverage`).toBe(true);
      const syncOut = await runNode([specBin, "ci", "qa", "sync", "--check", "--json", dir], repoRoot);
      expect(JSON.parse(syncOut).ok, `${name} sync --check`).toBe(true);
      const planOut = await runNode([
        specBin, "ci", "qa", "merge-shards",
        "--checklist", path.join(dir, ".github/qa/checklist.md"),
        "--plan", path.join(dir, ".github/workflows/qa.yml"),
        "--plan", path.join(dir, ".github/workflows/pr-agent-checks.yml"),
        "--json",
      ], repoRoot);
      expect(JSON.parse(planOut).ok, `${name} shard plan`).toBe(true);
    }
  }));

  test("std/everything/plugin.md parses, typechecks in Quint, and validates all four kind rules", async () => {
    const script = `
      import fs from "node:fs";
      import os from "node:os";
      import path from "node:path";
      import * as quintCli from "@informalsystems/quint/dist/src/cliCommands.js";
      import * as quintReporting from "@informalsystems/quint/dist/src/cliReporting.js";
      import { parseSpec } from "./packages/vibestack/src/parse.ts";
      import { kindOf } from "./packages/vibestack/src/gen/kinds.ts";
      import { parseIrJson } from "./packages/vibestack/src/gen/types.ts";

      const stdDir = path.resolve("packages/vibestack/src/std");
      const machineSpec = parseSpec(stdDir, "machine.md");
      const pluginSpec = parseSpec(stdDir, "everything/plugin.md");
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vs-every-kind-"));
      try {
        fs.mkdirSync(path.join(tmp, "everything"), { recursive: true });
        fs.writeFileSync(path.join(tmp, "machine.qnt"), machineSpec.qnt, "utf8");
        fs.writeFileSync(path.join(tmp, "everything/plugin.qnt"), pluginSpec.qnt, "utf8");
        const input = path.join(tmp, "everything/plugin.qnt");
        const out = path.join(tmp, "plugin.ir.json");
        const loaded = await quintCli.load({ input, out });
        const parsed = await loaded.asyncChain(quintCli.parse);
        const typed = await parsed.asyncChain(quintCli.typecheck);
        quintReporting.writeOutputToJson(out, typed.isRight() ? typed.value : typed.value.stage);
        if (!typed.isRight()) {
          throw new Error("Quint typecheck failed");
        }
        const ir = parseIrJson(fs.readFileSync(out, "utf8"));
        const kind = kindOf(pluginSpec, ir);
        process.stdout.write(JSON.stringify({
          types: kind.types.toSorted(),
          rules: kind.rules.map((r) => ({ name: r.name, of: r.of, all: r.all })).toSorted((a, b) => a.name.localeCompare(b.name)),
        }));
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    `;
    const stdout = await runNode(["--input-type=module", "-e", script], repoRoot);
    expect(JSON.parse(stdout)).toEqual({
      types: ["EveryEndpoint", "EveryMount"],
      rules: [
        { name: "wfAllProceduresDistinct", of: "EveryEndpoint", all: true },
        { name: "wfAllRoutesDistinct", of: "EveryMount", all: true },
        { name: "wfEndpointAuthAdmitted", of: "EveryEndpoint", all: false },
        { name: "wfEndpointDrives", of: "EveryEndpoint", all: false },
      ],
    });
  });
});
