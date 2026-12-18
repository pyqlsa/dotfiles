import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  getAgentDir,
  getGlobalSettings,
  getPluginConfig,
  getSettingsPath,
} from "../index.ts";

let agentDir: string;
const prevEnv = process.env.PI_CODING_AGENT_DIR;

beforeEach(async () => {
  agentDir = await mkdtemp(join(tmpdir(), "pi-config-utils-test-"));
  process.env.PI_CODING_AGENT_DIR = agentDir;
});

afterEach(async () => {
  if (prevEnv === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = prevEnv;
  await rm(agentDir, { recursive: true, force: true });
});

describe("getAgentDir", () => {
  test("honors PI_CODING_AGENT_DIR", () => {
    expect(getAgentDir()).toBe(agentDir);
  });

  test("tilde-expands PI_CODING_AGENT_DIR", async () => {
    process.env.PI_CODING_AGENT_DIR = "~/some/agent";
    expect(getAgentDir()).toBe(join((await import("node:os")).homedir(), "some", "agent"));
  });
});

describe("getSettingsPath", () => {
  test("joins agent dir and settings.json", () => {
    expect(getSettingsPath()).toBe(join(agentDir, "settings.json"));
  });
});

describe("getPluginConfig", () => {
  test("returns the tool config for a qualified name", async () => {
    await writeFile(
      join(agentDir, "settings.json"),
      JSON.stringify({
        packageSettings: {
          tools: {
            "local:pi-web-tools:searxng_search": { baseUrl: "https://srx.example.com/search" },
          },
        },
      }),
    );
    const cfg = await getPluginConfig<{ baseUrl?: string }>(
      "tools",
      "local:pi-web-tools:searxng_search",
    );
    expect(cfg).toEqual({ baseUrl: "https://srx.example.com/search" });
  });

  test("returns undefined for an unknown qualified name", async () => {
    await writeFile(join(agentDir, "settings.json"), JSON.stringify({ packageSettings: {} }));
    expect(await getPluginConfig("tools", "local:pi-web-tools:nope")).toBeUndefined();
  });

  test("returns undefined when the extensions section is absent", async () => {
    await writeFile(
      join(agentDir, "settings.json"),
      JSON.stringify({ packageSettings: { tools: {} } }),
    );
    expect(await getPluginConfig("extensions", "local:x:y")).toBeUndefined();
  });

  test("fails soft when settings.json is missing", async () => {
    expect(await getPluginConfig("tools", "local:pi-web-tools:searxng_search")).toBeUndefined();
  });

  test("fails soft on malformed JSON", async () => {
    await writeFile(join(agentDir, "settings.json"), "{ not json");
    expect(await getPluginConfig("tools", "local:pi-web-tools:searxng_search")).toBeUndefined();
  });

  test("fails soft when packageSettings is not an object", async () => {
    await writeFile(
      join(agentDir, "settings.json"),
      JSON.stringify({ packageSettings: "oops" }),
    );
    expect(await getPluginConfig("tools", "local:pi-web-tools:searxng_search")).toBeUndefined();
  });
});

describe("getGlobalSettings", () => {
  test("parses arbitrary top-level keys (parity with pi's raw JSON read)", async () => {
    await mkdir(join(agentDir, "sub")); // ensure nested dirs are fine
    await writeFile(
      join(agentDir, "settings.json"),
      JSON.stringify({ defaultProvider: "local", someCustomKey: 42 }),
    );
    expect(await getGlobalSettings()).toEqual({ defaultProvider: "local", someCustomKey: 42 });
  });

  test("throws when the file is missing", async () => {
    await expect(getGlobalSettings()).rejects.toThrow();
  });
});
