# Paseo

Companion plugin and shortcuts CLI for [Paseo](https://paseo.sh).

| Path | Runs in | What it does |
|---|---|---|
| [`plugins/estive/`](./plugins/estive/OVERVIEW.md) | Paseo app and daemon | Unified companion plugin with per-host live toggles under Settings → Estive for everyday chat, workstation, and VPS workflows. |
| [`shortcuts/`](./shortcuts/) | CLI | Diff, dump, and apply Paseo desktop keyboard shortcut overrides (`--file <path>`) against Paseo's Local Storage. |

## Install the plugin

```bash
paseo plugin add git:fcatuhe/estive:paseo/plugins/estive
```

## Develop the plugin

Each plugin is its own npm project, as `paseo plugin init` makes it. Its `devDependencies` are only for type checking, since Paseo supplies the runtime modules. `OVERVIEW.md` describes the plugin to the people who would install it.

```
plugins/estive/
  paseo-plugin.json     id and supported Paseo versions
  index.client.tsx      client entry point + Settings → Estive toggles
  index.server.ts       single daemon entry point for all server-backed features
  client/               client modules per feature + Settings → Estive screen
  server/               daemon modules per feature
  shared/               shared contracts, feature flags, and schemas
  test/                 self-checks, run by the root npm test
  OVERVIEW.md           what the plugin does, for the plugin page
```

Install it from the working copy while you change it, then reload after each edit:

```bash
cd paseo/plugins/estive && npm install && npm run typecheck
paseo plugin install "$PWD"
paseo plugin reload estive
```
