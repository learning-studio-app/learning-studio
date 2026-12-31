---
description: Resume your active Learning Studio lecture, ask a pinned question, or launch the interactive studio UI.
argument-hint: [lecture_id or question]
---

Follow the `learning-tutor` skill (`skills/learning-tutor/SKILL.md`) and use the
`learning-studio` MCP server tools:

1. Call `learning_studio_status` to inspect the active course series, current
   lecture/segment, open prerequisite gaps, and supplemental lessons.
2. If `$ARGUMENTS` is empty or names a lecture (for example `L01`), call
   `get_current_lecture` (passing `lecture_id` if specified) and summarize the
   current step, objectives, and any active bridges or pop questions—without
   revealing unattempted quiz answer keys. Offer to call `launch_studio_ui` if
   the learner wants the interactive browser UI.
3. If `$ARGUMENTS` is a question:
   - Call `record_question` with `question_text: "$ARGUMENTS"` pinned to the
     active lecture and segment so the deterministic contrast gap engine scores
     it and commits it to the learner's private Git repo.
   - Answer clearly in chat using the `learning-tutor` structure (direct answer,
     intuition, equation with shapes, short predicted example, reconnect prompt).
   - Call `submit_remediation_proposal` with one schema-valid proposal JSON
     (including `insert_lesson` only when a severe/repeated gap warrants a
     dedicated 15–30 min supplemental lesson).
   - Never edit learner state, overlays, or base course files directly; report
     what you proposed and what Learning Studio applied.
