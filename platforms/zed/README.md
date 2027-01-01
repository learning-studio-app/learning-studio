# Learning Studio for Zed

Zed extension implementing `zed_extension_api::Extension::context_server_command`
to expose the zero-dependency, **course-free** Learning Studio MCP 2024-11-05
server (`mcp/server.mjs` — **47 tools**, **9 resources**, plus 2 resource
templates) to Zed's Agent Panel, alongside all **8 portable Agent Skills**
under `skills/` (`learning-companion`, `learning-tutor`, `course-author`, `course-evolve`,
`book-to-course`, `paper-reader`, `study-notes`, `nudge`).

## Studying in chat

Say "let's study", "continue" or "teach me L03" (or `/learn`): the agent follows
`skills/learning-companion/SKILL.md` and runs the lesson in chat, one step at a
time. `/learn <question>` records and answers the question, then offers to carry
on. The browser UI is only needed for local video and lab files, or when you
ask for it.

## Requirements

- Zed with Agent Panel / Context Servers enabled
- Node.js 22.21 or newer on `PATH` (or Zed's managed Node runtime)
- Rust toolchain with the `wasm32-wasip1` target (when building the dev
  extension locally): `rustup target add wasm32-wasip1`
- `git` (optional; enables the private Git learner repo and authored course
  repositories)

## Build the self-contained extension bundle

From the repository root:

```shell
bash scripts/build_platforms.sh --target zed --out /tmp/ls-dist
```

This outputs a course-free bundle at `/tmp/ls-dist/zed` containing
`extension.toml`, `Cargo.toml`, `src/lib.rs`, `mcp/server.mjs`, `engine/`
(shared runtime, UI, and offline parent catalog snapshot — no bundled course,
media, or labs), and `skills/`. Pass `--include-course` only for an optional
offline demo bundle with the flagship course embedded. On an empty workspace
(`no_course_mounted: true`), paper reading and notes work immediately, and the
web UI opens on **Explore** to mount or create a course.

## Install as a Zed dev extension

1. Open Zed and run **zed: install dev extension** from the Command Palette.
2. Select `/tmp/ls-dist/zed`.
3. Configure **`server_path` (required)** and optionally `node_path`,
   `data_dir`, or `engine_dir` in Zed's `settings.json`:

   ```json
   {
     "context_servers": {
       "learning-studio": {
         "settings": {
           "server_path": "/tmp/ls-dist/zed/mcp/server.mjs",
           "data_dir": "/Users/you/.learning-studio"
         }
       }
     }
   }
   ```

   `server_path` is **required** (Zed's extension runtime does not execute from
   the built bundle directory; if `server_path` is omitted and `mcp/server.mjs`
   is missing from `current_dir()`, the extension returns an error asking you
   to configure `server_path`).

## Alternative: configure without compiling Rust

Zed also supports registering the MCP server directly in `settings.json`:

```json
{
  "context_servers": {
    "learning-studio": {
      "command": "node",
      "args": ["/tmp/ls-dist/zed/mcp/server.mjs"],
      "env": {
        "LEARNING_STUDIO_DATA_DIR": "/Users/you/.learning-studio"
      }
    }
  }
}
```

## Publishing to the Zed Extensions repository

1. Push the built `platforms/zed` directory (with `mcp/server.mjs`, `engine/`,
   and `skills/`) to a public Git repository and update `repository` in
   `extension.toml`.
2. Verify `cargo build --release --target wasm32-wasip1` succeeds cleanly.
3. Open a pull request against `zed-industries/extensions` adding the
   submodule entry under `extensions/learning-studio` and `extensions.toml`.

## Launching the interactive web UI

In Zed's Agent Panel, ask the agent to call `launch_studio_ui`. It starts a
loopback-only, token-protected HTTP server and returns the Studio and Companion
URLs to open in your browser.
