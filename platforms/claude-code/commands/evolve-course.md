---
description: Evolve an existing course on a local Git contribution branch and prepare a fork/upstream PR.
argument-hint: <requested update, new topic, or target lecture IDs>
---

Follow the `course-evolve` skill (`skills/course-evolve/SKILL.md`) and use the
`learning-studio` MCP server tools (also load `skills/book-to-course/SKILL.md`
when merging a book):

1. Call `learning_studio_status` to identify the active `series_id` (or confirm
   which installed course to evolve).
2. Call `evolve_course` with `series_id`, `request: "$ARGUMENTS"`, and any
   specified `topics`, `books`, `target_lectures`, or `fork_url`. This creates
   a clean local contribution branch (`course-edit/<slug>-...`) with `upstream`
   preserved and optional `origin` set to the user's fork.
3. Apply the requested edits inside the course repository's checkout
   (`concept_graph.json` — preserving DAG acyclicity and existing concept IDs
   so learner mastery history remains intact — `course.json`,
   `source_catalog.json`, `COPYRIGHT.md`, and targeted `lectures/LXX.json`
   files).
4. Validate against the course repository's `schemas/` directory (for example,
   `schemas/` inside the authored course repo or
   `courses/llm-research-engineer-2027/schemas/`) and commit atomically on the
   contribution branch.
5. When the user is ready to publish, configure remotes via
   `configure_course_remotes` (if needed), push with `push_course_branch`, and
   share the returned PR/compare link with a concise PR description.
