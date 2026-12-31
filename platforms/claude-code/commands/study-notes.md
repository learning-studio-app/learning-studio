---
description: List, write, refine, or expand anchored study notes (standalone or course-linked) and extract cited propositions.
argument-hint: [note text, search query, or scope]
---

Follow the `study-notes` skill (`skills/study-notes/SKILL.md`) and use the
`learning-studio` MCP server tools:

1. Call `learning_studio_status` and `get_prompt_overrides`
   (`role: "study_notes"`) so responses reflect the active context and custom
   persona style (style/rigor only; protocol and security boundaries remain
   immutable).
2. Call `list_notes` filtered by the relevant `scope`, `lecture_id`,
   `paper_id`, `concept_id`, `tag`, or `query` when inspecting or organizing
   existing notes.
3. When saving a new note or updating an existing one, call `save_note` (omit
   `note_id` to create; supply `note_id` to update) with `author` set
   accurately (`"human"`, `"llm_assisted"`, or `"llm"`), clean anchors, tags,
   and `linked_proposition_ids` / `linked_gap_ids`. Use `delete_note` to remove
   a note. Never write raw files into `learner_repo/notes/` or
   `learner_repo/state/`.
4. When checking reasoning or expanding a learner's note, preserve the learner's
   voice, highlight subtle misconceptions calmly, and record any verified atomic
   claims with exact section citations via `upsert_proposition`.
