/**
 * Fail-soft packageSettings resolution shared by all pi-web-tools tools.
 *
 * Precedence: explicit call param > config `defaults` > built-in default.
 * Config values with the wrong type or out of bounds log a console.warn and
 * fall back to the built-in, matching getPluginConfig's fail-soft contract.
 * Unknown keys are ignored.
 */

/** The `packageSettings.tools.<qualified name>` object, loosely typed. */
export type LooseToolConfig = {
  defaults?: Record<string, unknown>;
  links?: unknown;
  [key: string]: unknown;
};

function invalid(key: string, value: unknown, fallback: string): void {
  console.warn(
    `pi-web-tools: ignoring invalid packageSettings value for ${key} (${String(value)}); using ${fallback}`,
  );
}

/** A numeric default from config, or the built-in when absent/invalid. */
export function configNumber(
  cfg: LooseToolConfig | null | undefined,
  key: string,
  def: number,
  bounds?: { min?: number; max?: number },
): number {
  const v = cfg?.defaults?.[key];
  if (v === undefined) return def;
  if (
    typeof v === "number" &&
    Number.isFinite(v) &&
    (bounds?.min === undefined || v >= bounds.min) &&
    (bounds?.max === undefined || v <= bounds.max)
  ) {
    return v;
  }
  invalid(`defaults.${key}`, v, String(def));
  return def;
}

/** A string default from config, or the built-in when absent/invalid. */
export function configString(
  cfg: LooseToolConfig | null | undefined,
  key: string,
  def: string,
): string {
  const v = cfg?.defaults?.[key];
  if (v === undefined) return def;
  if (typeof v === "string" && v.length > 0) return v;
  invalid(`defaults.${key}`, v, def);
  return def;
}

export const DEFAULT_LINK_MODE: "markdown" | "off" = "markdown";
export const DEFAULT_LINK_SCHEMES: readonly string[] = ["http", "https"];

/** Resolved link policy, ready to pass to extractHtml. */
export type ResolvedLinkPolicy = {
  mode: "markdown" | "off";
  schemes: string[];
};

/**
 * Resolve the `links` config section (web_fetch only). Invalid values fall
 * back to the built-ins with a warning; an empty schemes array is valid and
 * equivalent to mode "off".
 */
export function resolveLinkPolicy(
  cfg: LooseToolConfig | null | undefined,
): ResolvedLinkPolicy {
  let mode: "markdown" | "off" = DEFAULT_LINK_MODE;
  let schemes: string[] = [...DEFAULT_LINK_SCHEMES];
  const links = cfg?.links;
  if (links === undefined) return { mode, schemes };
  if (typeof links !== "object" || links === null) {
    invalid("links", links, "markdown links");
    return { mode, schemes };
  }
  const { mode: m, schemes: s } = links as { mode?: unknown; schemes?: unknown };
  if (m !== undefined) {
    if (m === "markdown" || m === "off") {
      mode = m;
    } else {
      invalid("links.mode", m, "markdown");
    }
  }
  if (s !== undefined) {
    if (Array.isArray(s) && s.every((x) => typeof x === "string" && x.length > 0)) {
      schemes = s.map((x) => (x as string).toLowerCase());
    } else {
      invalid("links.schemes", s, DEFAULT_LINK_SCHEMES.join(", "));
    }
  }
  return { mode, schemes };
}
