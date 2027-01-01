# Learning Studio for ChatGPT & OpenAI Codex

Portable, **course-free** bundle supporting both **OpenAI Codex (CLI /
Desktop)** via MCP + `AGENTS.md` + Agent Skills, and **ChatGPT Apps / Custom
Actions / Connectors** via the OpenAPI 3.1 spec.

## Bundle contents

- `.codex-plugin/plugin.json` — Codex plugin manifest referencing `./skills`
  and `./.mcp.json`.
- `.mcp.json` — stdio MCP 2024-11-05 server configuration
  (`node ./mcp/server.mjs` — **47 tools**, **9 resources**, plus 2 resource
  templates).
- `AGENTS.md` — portable agent instructions and safety guardrails.
- `openapi.yaml` — OpenAPI 3.1.0 specification covering Learning Studio's core
  HTTP endpoints (28 paths; authenticated with `X-Sidecar-Token`; the full
  engine exposes 60 authenticated `POST` routes).
- `skills/` — all **8 portable Agent Skills** (`learning-companion`,
  `learning-tutor`,
  `course-author`, `course-evolve`, `book-to-course`, `paper-reader`,
  `study-notes`, `nudge`).
- `mcp/server.mjs` and `engine/` — populated when built with
  `scripts/build_platforms.sh` (course-free by default: runtime, web UI, and
  offline parent catalog snapshot; zero bundled courses, media, or labs).

## Build the self-contained bundle

```shell
bash scripts/build_platforms.sh --target chatgpt-codex --out /tmp/ls-dist
```

Pass `--include-course` only when you explicitly want an offline demo bundle
embedding the flagship course, media, and labs. On an empty workspace
(`no_course_mounted: true`), **Papers** and **Notes** work standalone
immediately and the UI opens on **Explore** to mount or create a course.

## Use with OpenAI Codex (CLI / Desktop)

1. Ensure Node.js 22.21+ (and optionally `git`) are on `PATH`.
2. Open `/tmp/ls-dist/chatgpt-codex` as a plugin or register its MCP server in
   `~/.codex/config.toml`:

   ```toml
   [mcp_servers.learning-studio]
   command = "node"
   args = ["/tmp/ls-dist/chatgpt-codex/mcp/server.mjs"]
   ```

   Optionally pass `"--data-dir=/abs/path"` or set `LEARNING_STUDIO_DATA_DIR`.
3. Codex automatically picks up `AGENTS.md` and `skills/*/SKILL.md` inside the
   bundle directory. Call `launch_studio_ui` whenever you want to open the
   interactive web UI in your browser.

## Use with ChatGPT Apps / Custom Actions / Connectors

1. Start the standalone local server:

   ```shell
   node /tmp/ls-dist/chatgpt-codex/engine/main.mjs --standalone --port=4173 \
     --data-dir="$HOME/.learning-studio"
   ```

   Note the `token` printed at startup. (Expose the loopback port over an
   authenticated HTTPS tunnel only when connecting a remote ChatGPT Action, and
   never share the token publicly.)
2. Import [`openapi.yaml`](./openapi.yaml) into your Custom GPT Action or
   ChatGPT Connector.
3. Configure API Key authentication with custom header `X-Sidecar-Token` set to
   the startup token.
