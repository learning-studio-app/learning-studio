---
description: Turn one or more books into a new course or merge book chapters into an existing course.
argument-hint: <book title, author, URL, or chapter notes>
---

Follow the `book-to-course` skill (`skills/book-to-course/SKILL.md`) together
with `course-author` (new course) or `course-evolve` (merging into an existing
course), using the `learning-studio` MCP server tools:

1. Ask whether to create a **new course** or **merge into an existing course**,
   and confirm the book metadata (`title`, `authors`, `source`, `chapters`) from
   `$ARGUMENTS`.
2. Call `create_course_draft` (new) or `evolve_course` (existing) passing the
   structured `books` list.
3. **Copyright & source hygiene:** Never reproduce verbatim copyrighted book
   text. Write original explanations, worked examples, hands-on exercises, and
   balanced quizzes in the course's own voice, citing exact book title and
   chapter/section references in `resources[]` and reading segments.
4. Map chapters to tiered concept-graph nodes, commit the draft graph, pause
   for user review (`add_graph_comment`), and after approval
   (`approve_concept_graph`) build lectures `parallel_workers` at a time.
