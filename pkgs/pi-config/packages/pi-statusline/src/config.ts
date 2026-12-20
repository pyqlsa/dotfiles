/**
 * Configuration for pi-statusline (plan §0 D6 / Q15).
 *
 * Options live in settings.json under packageSettings.extensions
 * ("local:pi-statusline") and are read through pi-config-utils — the repo
 * convention shared with pi-web-tools. Fail-soft: a missing file, invalid
 * JSON, or absent/partial block yields the defaults. The extension never
 * writes settings (the jail's settings.json is a read-only store symlink).
 */

import { getPluginConfig } from "pi-config-utils";

/** Qualified name under packageSettings.extensions (repo `local:` convention). */
export const CONFIG_QUALIFIED_NAME = "local:pi-statusline";

export interface StatuslineOptions {
  /** Declarative master switch (Q15): false → the footer never mounts. */
  enabled: boolean;
  showTokenTotals: boolean;
  /** Cache stats section: reads (R), writes (W), and hit rate (CH%). Key
   *  name kept from the CH-only v1; it gates the whole cache section. */
  showCacheHit: boolean;
  showSessionName: boolean;
  showContextBar: boolean;
  showCompactionReserves: boolean;
  showTps: boolean;
}

export const DEFAULT_OPTIONS: StatuslineOptions = {
  enabled: true,
  showTokenTotals: true,
  showCacheHit: true,
  showSessionName: true,
  showContextBar: true,
  showCompactionReserves: true,
  showTps: true,
};

const OPTION_KEYS = Object.keys(DEFAULT_OPTIONS) as Array<keyof StatuslineOptions>;

/** Pure merge over defaults: unknown keys ignored, non-booleans rejected. */
export function mergeOptions(partial: unknown): StatuslineOptions {
  const options: StatuslineOptions = { ...DEFAULT_OPTIONS };
  if (partial !== null && typeof partial === "object") {
    for (const key of OPTION_KEYS) {
      const value = (partial as Record<string, unknown>)[key];
      if (typeof value === "boolean") options[key] = value;
    }
  }
  return options;
}

/** Load options from settings.json packageSettings (fail-soft to defaults). */
export async function loadOptions(): Promise<StatuslineOptions> {
  const config = await getPluginConfig("extensions", CONFIG_QUALIFIED_NAME);
  return mergeOptions(config);
}
