/**
 * Read pi's settings.json without importing pi.
 *
 * Zero pi imports: mirrors pi's getAgentDir() ($PI_CODING_AGENT_DIR,
 * tilde-expanded, default ~/.pi/agent) and reads the file directly. Usable
 * from any local package via workspace:* and testable with `bun test`
 * without pi installed.
 *
 * `packageSettings` is a convention of this repo (see settings.json), not a
 * pi-coding-agent concept: pi passes unknown top-level keys through.
 */

import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

export type PluginConfigType = "extensions" | "tools";

/** Shape of `packageSettings`: section -> qualified name -> per-tool config. */
export type PackageSettings = {
  tools?: Record<string, Record<string, unknown>>;
  extensions?: Record<string, Record<string, unknown>>;
  [section: string]: Record<string, Record<string, unknown>> | undefined;
};

function expandTilde(p: string): string {
  if (p === "~") return homedir();
  if (p.startsWith("~/")) return join(homedir(), p.slice(2));
  return p;
}

/** The pi agent dir: $PI_CODING_AGENT_DIR (tilde-expanded) or ~/.pi/agent. */
export function getAgentDir(): string {
  const envDir = process.env.PI_CODING_AGENT_DIR;
  if (envDir) {
    return expandTilde(envDir);
  }
  return join(homedir(), ".pi", "agent");
}

/** Path to the global settings.json in the agent dir. */
export function getSettingsPath(): string {
  return join(getAgentDir(), "settings.json");
}

/** Read settings.json; throws if missing or invalid JSON. `getPluginConfig()` is the fail-soft variant. */
export async function getGlobalSettings(): Promise<Record<string, unknown>> {
  const raw = await readFile(getSettingsPath(), "utf8");
  return JSON.parse(raw) as Record<string, unknown>;
}

/**
 * Read packageSettings[type][qualifiedName] from settings.json.
 *
 * Fail-soft: missing file, invalid JSON, or absent key yield undefined.
 *
 * Never write to stdout from here: callers run inside pi's process, whose
 * TUI shares the same fd.
 *
 * @param type packageSettings section ('extensions' or 'tools').
 * @param qualifiedName URN-style name, e.g. 'local:pi-web-tools:searxng_search'.
 * @returns The per-tool config object, or undefined.
 */
export async function getPluginConfig<T extends Record<string, unknown> = Record<string, unknown>>(
  type: PluginConfigType,
  qualifiedName: string,
): Promise<T | undefined> {
  try {
    const settings = await getGlobalSettings();
    const packageSettings = settings.packageSettings as PackageSettings | undefined;
    return packageSettings?.[type]?.[qualifiedName] as T | undefined;
  } catch {
    return undefined;
  }
}
