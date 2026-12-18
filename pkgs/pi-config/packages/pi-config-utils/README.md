# pi-config-utils

Reads pi's `settings.json`, specifically the `packageSettings` convention,
without importing pi. Zero dependencies; mirrors pi's `getAgentDir()`
(`$PI_CODING_AGENT_DIR`, tilde-expanded, default `~/.pi/agent`).

`packageSettings` is a convention of this repo, not a pi-coding-agent
concept: pi passes unknown top-level settings keys through untouched.

## API

```ts
import { getPluginConfig, getAgentDir, getGlobalSettings } from "pi-config-utils";

// Fail-soft: undefined when the file/key is missing or malformed
const cfg = await getPluginConfig<{ baseUrl?: string }>(
  "tools",
  "local:pi-web-tools:searxng_search",
);

cfg?.baseUrl; // "https://srx.example.com/search"

getAgentDir();               // $PI_CODING_AGENT_DIR or ~/.pi/agent
await getGlobalSettings();   // raw settings.json; throws if missing/invalid
```

## Usage from a package

```json
{ "dependencies": { "pi-config-utils": "workspace:*" } }
```

```ts
import { getPluginConfig } from "pi-config-utils";

const cfg = await getPluginConfig("tools", "local:pi-web-tools:searxng_search");
if (cfg?.baseUrl) {
  // use cfg.baseUrl
} else {
  // unconfigured; report an error to the model
}
```

Qualified tool names follow `local:<package-name>:<tool-name>` (local
packages are not installed from a registry, hence the `local:` prefix).
