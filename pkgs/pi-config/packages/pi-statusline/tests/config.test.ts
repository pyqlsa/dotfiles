import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  CONFIG_QUALIFIED_NAME,
  DEFAULT_OPTIONS,
  loadOptions,
  mergeOptions,
} from "../src/config.ts";

let agentDir: string;
const prevEnv = process.env.PI_CODING_AGENT_DIR;

beforeEach(async () => {
  agentDir = await mkdtemp(join(tmpdir(), "pi-statusline-config-test-"));
  process.env.PI_CODING_AGENT_DIR = agentDir;
});

afterEach(async () => {
  if (prevEnv === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = prevEnv;
  await rm(agentDir, { recursive: true, force: true });
});

async function writeSettings(packageSettings: unknown): Promise<void> {
  await writeFile(join(agentDir, "settings.json"), JSON.stringify({ packageSettings }));
}

describe("mergeOptions", () => {
  test("non-object yields defaults", () => {
    expect(mergeOptions(undefined)).toEqual(DEFAULT_OPTIONS);
    expect(mergeOptions(null)).toEqual(DEFAULT_OPTIONS);
    expect(mergeOptions("nope")).toEqual(DEFAULT_OPTIONS);
  });

  test("boolean keys override defaults", () => {
    const merged = mergeOptions({ enabled: false, showTps: false, showContextBar: true });
    expect(merged.enabled).toBe(false);
    expect(merged.showTps).toBe(false);
    expect(merged.showContextBar).toBe(true);
    expect(merged.showTokenTotals).toBe(true); // default retained
  });

  test("unknown keys are ignored", () => {
    const merged = mergeOptions({ enabled: false, bogusKey: 42, nested: {} });
    expect(merged.enabled).toBe(false);
    expect("bogusKey" in merged).toBe(false);
    expect("nested" in merged).toBe(false);
  });

  test("non-boolean values fall back to defaults", () => {
    const merged = mergeOptions({ enabled: "yes", showTps: 1, showCacheHit: null });
    expect(merged.enabled).toBe(true);
    expect(merged.showTps).toBe(true);
    expect(merged.showCacheHit).toBe(true);
  });
});

describe("loadOptions", () => {
  test("qualified name is local:pi-statusline", () => {
    expect(CONFIG_QUALIFIED_NAME).toBe("local:pi-statusline");
  });

  test("missing settings file fails soft to defaults", async () => {
    expect(await loadOptions()).toEqual(DEFAULT_OPTIONS);
  });

  test("absent packageSettings fails soft to defaults", async () => {
    await writeFile(join(agentDir, "settings.json"), JSON.stringify({ theme: "dark" }));
    expect(await loadOptions()).toEqual(DEFAULT_OPTIONS);
  });

  test("reads the extensions section block", async () => {
    await writeSettings({
      extensions: {
        [CONFIG_QUALIFIED_NAME]: { enabled: false, showContextBar: false },
      },
    });
    const options = await loadOptions();
    expect(options.enabled).toBe(false);
    expect(options.showContextBar).toBe(false);
    expect(options.showTps).toBe(true);
  });

  test("invalid JSON fails soft to defaults", async () => {
    await writeFile(join(agentDir, "settings.json"), "{ not json");
    expect(await loadOptions()).toEqual(DEFAULT_OPTIONS);
  });

  test("other extensions' blocks do not interfere", async () => {
    await writeSettings({
      extensions: {
        "local:other-ext": { enabled: false },
      },
    });
    expect(await loadOptions()).toEqual(DEFAULT_OPTIONS);
  });
});
