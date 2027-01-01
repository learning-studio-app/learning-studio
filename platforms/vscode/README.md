# Learning Studio for VS Code

Zero-dependency, **course-free** VS Code extension integrating:

- **Activity Bar container (`Learning Studio`)** with **Studio** (4
  destinations: `Lecture`, `Gaps & Roadmap`, `Papers`, `Explore`, plus `Notes`
  drawer and 4-tab `Settings` drawer) and **Companion** webview views.
- **Editor panel commands**:
  - `Learning Studio: Open Studio`
  - `Learning Studio: Open Companion`
  - `Learning Studio: Create Course`
  - `Learning Studio: Open Settings`
- **MCP server definition provider** (`learningStudio.mcp`) exposing the
  bundled zero-dependency stdio MCP 2024-11-05 server (`mcp/server.mjs` —
  **47 tools**, **9 resources**, plus 2 resource templates).
- **8 portable Agent Skills** (`skills/`): `learning-companion`,
  `learning-tutor`, `course-author`,
  `course-evolve`, `book-to-course`, `paper-reader`, `study-notes`, and `nudge`.
- **`@learning-studio` chat participant** with `/status`, `/ask`, `/create`,
  `/evolve`, and `/open`.
- **Settings**:
  - `learningStudio.parallelWorkers` (`1`–`8`, default `3`)
  - `learningStudio.dataDir` (default `~/.learning-studio`)
  - `learningStudio.nodePath` (default `node`)

## Studying in chat

Say "let's study", "continue" or "teach me L03" (or `/learn`): the agent follows
`skills/learning-companion/SKILL.md` and runs the lesson in chat, one step at a
time. `/learn <question>` records and answers the question, then offers to carry
on. The browser UI is only needed for local video and lab files, or when you
ask for it.

## Requirements

- VS Code 1.96 or newer
- Node.js 22.21 or newer
- `git` (optional; enables the private Git learner repo and authored course
  repositories)

## Build a self-contained extension folder

From the repository root:

```shell
bash scripts/build_platforms.sh --target vscode --out /tmp/ls-dist
```

This creates a course-free bundle at `/tmp/ls-dist/vscode` containing
`package.json`, `src/extension.js`, `assets/logo.svg`, `mcp/server.mjs`,
`engine/` (shared runtime, UI, and offline parent catalog snapshot — no bundled
course, media, or labs), and `skills/`. Pass `--include-course` only if you
explicitly want an offline demo bundle with the flagship course embedded. On an
empty workspace (`no_course_mounted: true`), Studio opens on **Explore** to
mount or create a course, and **Papers** works standalone immediately.

## Package as `.vsix` and install

```shell
cd /tmp/ls-dist/vscode
npx @vscode/vsce package
code --install-extension learning-studio-1.0.0.vsix
```

Or launch directly in an Extension Development Host:

```shell
code --extensionDevelopmentPath=/tmp/ls-dist/vscode
```

## Security & single-writer note

The extension binds the bundled HTTP server strictly to `127.0.0.1` on an
ephemeral port with a fresh random UI token per launch. The token is never
written to the Output channel. Because VS Code spawns the standalone webview
engine alongside the `learningStudio.mcp` stdio server, whichever process holds
`local/.writer.lock` publishes `local/.writer.endpoint` (`0600`,
`127.0.0.1`, verified with `timingSafeEqual`) and the other proxies requests to
it regardless of boot order.
