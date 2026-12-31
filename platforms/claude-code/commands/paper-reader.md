---
description: Open and co-read a research paper (standalone or course-linked), probe sections against your gaps, extract cited propositions, and scaffold runnable code.
argument-hint: <arXiv ID, URL, paper_id, or question>
---

Follow the `paper-reader` skill (`skills/paper-reader/SKILL.md`) and use the
`learning-studio` MCP server tools:

1. Call `learning_studio_status` (works even when no course is mounted) and
   `get_prompt_overrides` (`role: "paper_reader"`) to calibrate depth to the
   learner's mastery, open gaps, and custom persona style (style/rigor only;
   protocol and security boundaries remain immutable).
2. If `$ARGUMENTS` names an arXiv ID, HTTPS URL, or new paper title, call
   `open_paper` (linked to the active series when relevant, or standalone). If
   empty, call `list_papers` and offer to resume a paper or call
   `launch_studio_ui` to open the embedded PDF reader.
3. For a section/page/quote question, call `probe_paper` with the matching
   `focus` mode (`explain_at_level`, `check_prereqs`, `hidden_assumptions`,
   `derive_math`, `quiz_section`, `compare_related`, or `general`) and anchor
   every explanation to the exact section, page, and quoted passage.
4. Extract key atomic claims with acyclic `premises` and exact `citations`
   (`section`/`pages`) via `upsert_proposition`, and save concise takeaways via
   `save_note` (never write raw files into `learner_repo/`).
5. When asked to implement an algorithm, scaffold and test runnable code in the
   user's workspace, then store a concise reference snippet via
   `save_paper_code` (or call `request_paper_code_scaffold` to generate the
   handoff envelope). The sidecar never executes saved code.
