---
description: Create a new Git-native course from a learning objective, topics, seed links, and optional books with human-in-the-loop concept-graph review.
argument-hint: <topic or learning objective>
---

Follow the `course-author` skill (`skills/course-author/SKILL.md`) and use the
`learning-studio` MCP server tools (also load `skills/book-to-course/SKILL.md`
if the user supplies books):

1. Call `get_settings` to read `authoring.parallel_workers` (default `3`).
2. Confirm or gather from `$ARGUMENTS` (and ask concisely for anything missing):
   - Course title and URL-safe slug (`[a-z0-9-]`)
   - Learning objective (what the learner should be able to build or master)
   - Topics / scope
   - Optional seed URLs, existing courses, books, and target Git remote URL
3. Call `create_course_draft` to initialize the independent local Git course
   repo under `authored_courses/<slug>/`.
4. **Stage 1 (Explore & verify sources):** Research authoritative primary
   sources; verify every external URL (never fabricate URLs or bypass bot
   gates) and populate `source_catalog.json`.
5. **Stage 2 (Concept graph & syllabus):** Author `concept_graph.json` (acyclic
   tiered DAG) and `course.json` in the draft repo, commit locally, and invite
   the user to review it in Learning Studio's Concept Map (call
   `launch_studio_ui` if helpful).
6. **Stage 3 (Human-in-the-loop review):** For each round of feedback, call
   `add_graph_comment`, update `concept_graph.json` and `course.json`, and
   commit locally until the user approves.
7. **Stage 4 (Parallel swarm build):** Once approved, call
   `approve_concept_graph` and follow the returned build plan to author
   `parallel_workers` lectures concurrently (using subagents where available,
   or sequential batches otherwise), validating schemas and committing each
   lecture locally. If the user provides a remote URL, use
   `configure_course_remotes` and `push_course_branch` when asked.
