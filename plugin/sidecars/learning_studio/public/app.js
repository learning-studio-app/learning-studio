/**
 * @fileoverview Learning Studio pane: Lecture, Gaps & Roadmap and Explore
 * (Course Catalog / Concept Map), plus the Study Companion variant.
 *
 * Plain browser JavaScript: no framework, no build step, no remote scripts.
 * The lecture is driven by one step cursor: the stage, the outline, the
 * Prev / Ask about this / Next row, the details below and the question pin
 * all read the same step. Conversation belongs to the host; the Studio only
 * owns the one-shot pinned question. Course and tutor text is always rendered
 * through `textContent` or explicit elements, never as HTML.
 */
(() => {
  'use strict';

  // ---------------------------------------------------------------------
  // DOM helpers
  // ---------------------------------------------------------------------
  const $ = (id) => document.getElementById(id);
  const SVG_NS = 'http://www.w3.org/2000/svg';

  function h(tag, props, ...children) {
    const el = document.createElement(tag);
    if (props) {
      for (const [k, v] of Object.entries(props)) {
        if (v === null || v === undefined || v === false) continue;
        if (k === 'class') el.className = v;
        else if (k === 'text') el.textContent = v;
        else if (k === 'dataset') Object.assign(el.dataset, v);
        else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
        else if (v === true) el.setAttribute(k, '');
        else el.setAttribute(k, String(v));
      }
    }
    return add(el, children);
  }
  /**
   * Null-safe append. `add(Element, null)` writes the text "null", so every
   * insertion goes through here: null, undefined and false are skipped and
   * nested arrays are flattened.
   */
  function add(el, ...children) {
    for (const c of children.flat(Infinity)) {
      if (c === null || c === undefined || c === false) continue;
      el.appendChild(c instanceof Node ? c : document.createTextNode(String(c)));
    }
    return el;
  }
  const clear = (el) => { while (el.firstChild) el.removeChild(el.firstChild); return el; };

  const ICONS = {
    video: 'M3 3.5h10v9H3zM6.5 6v4l3.5-2z',
    youtube: 'M3 3.5h10v9H3zM6.5 6v4l3.5-2z',
    manim: 'M2.5 12.5c2-7 4-7 5.5-3s3.5 2 5.5-6M2.5 13.5h11',
    diagram: 'M2.5 3h4v3.5h-4zM9.5 3h4v3.5h-4zM6 9.5h4V13H6zM4.5 6.5V8H8v1.5M11.5 6.5V8H8',
    reading: 'M3 3h10M3 6.3h10M3 9.6h10M3 13h6',
    paper: 'M4 2h6l2.5 2.5V14H4zM10 2v3h2.5M6 8h4.5M6 10.5h4.5',
    exercise: 'M5.5 4.5 2.5 8l3 3.5M10.5 4.5l3 3.5-3 3.5M9 3 7 13',
    quiz: 'M8 14A6 6 0 1 0 8 2a6 6 0 0 0 0 12zM6.3 6.3a1.8 1.8 0 1 1 2.6 1.6c-.600.3-.900.7-.900 1.3M8 11.3v.200',
    break: 'M3.5 6h7v3a3 3 0 0 1-3 3h-1a3 3 0 0 1-3-3zM10.5 7h1a1.5 1.5 0 0 1 0 3h-1M5.5 2.5v1.5M8 2.5v1.5',
    recap: 'M3 8a5 5 0 1 1 1.5 3.5M3 12V8.5h3.5',
    bridge: 'M1.5 11.5h13M3 11.5V6M13 11.5V6M3 6c2.5 3 7.5 3 10 0M6 11.5V8.2M10 11.5V8.2',
    copy: 'M5.5 5.5h7v8h-7zM3.5 10.5v-8h7',
    ext: 'M9 3h4v4M13 3 7.5 8.5M11 9.5V13H3V5h3.5',
    close: 'M4 4l8 8M12 4l-8 8',
    split: 'M2.5 3h11v10h-11zM9 3v10M11 6.5l1.5 1.5-1.5 1.5',
  };
  function icon(name, cls = 'kind') {
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('viewBox', '0 0 16 16');
    svg.setAttribute('class', cls);
    svg.setAttribute('aria-hidden', 'true');
    const p = document.createElementNS(SVG_NS, 'path');
    p.setAttribute('d', ICONS[name] || ICONS.reading);
    p.setAttribute('fill', 'none');
    p.setAttribute('stroke', 'currentColor');
    p.setAttribute('stroke-width', '1.3');
    p.setAttribute('stroke-linecap', 'round');
    p.setAttribute('stroke-linejoin', 'round');
    add(svg, p);
    return svg;
  }

  // ---------------------------------------------------------------------
  // Markdown-lite → DOM (bold, italic, code, links, lists, headings, fences)
  // ---------------------------------------------------------------------
  function safeHttps(url) {
    try {
      const u = new URL(String(url));
      return u.protocol === 'https:' && !u.username && !u.password ? u.href : null;
    } catch { return null; }
  }
  function extLink(url, label, cls) {
    const href = safeHttps(url);
    if (!href) return h('span', { class: cls }, label);
    return h('a', {
      href, target: '_blank', rel: 'noopener noreferrer', referrerpolicy: 'strict-origin-when-cross-origin', class: cls,
      onclick: (e) => {
        const open = window.sidecar && window.sidecar.ui && window.sidecar.ui.openExternal;
        if (open && window.parent !== window) { e.preventDefault(); open(href); }
      },
    }, label);
  }
  function inline(text, into) {
    const re = /(`[^`\n]+`)|(\*\*[^*\n][^\n]*?\*\*)|(\*[^*\s][^*\n]*?\*)|(\[[^\]\n]+\]\(https:\/\/[^\s)]+\))/g;
    let last = 0;
    for (let m = re.exec(text); m !== null; m = re.exec(text)) {
      if (m.index > last) add(into, text.slice(last, m.index));
      const tok = m[0];
      if (m[1]) add(into, h('code', null, tok.slice(1, -1)));
      else if (m[2]) { const b = h('strong'); inline(tok.slice(2, -2), b); add(into, b); }
      else if (m[3]) { const i = h('em'); inline(tok.slice(1, -1), i); add(into, i); }
      else {
        const split = tok.indexOf('](');
        add(into, extLink(tok.slice(split + 2, -1), tok.slice(1, split)));
      }
      last = m.index + tok.length;
    }
    if (last < text.length) add(into, text.slice(last));
    return into;
  }
  /* pure:table */
  const isTableRow = (line) => /^\|.*\|$/.test(String(line || '').trim());
  // A bar inside a code span (`max(|z|)`) is part of the cell, like an escaped one.
  const tableCells = (line) => line.trim().slice(1, -1).replace(/`[^`]*`/g, (code) => code.replace(/\\?\|/g, '\\|'))
    .split(/(?<!\\)\|/).map((c) => c.trim().replace(/\\\|/g, '|'));
  /** A pipe table starting at `lines[i]` (header, separator, rows), or null when it is ordinary text. */
  function parseTable(lines, i) {
    if (!isTableRow(lines[i]) || !isTableRow(lines[i + 1])) return null;
    const head = tableCells(lines[i]);
    const marks = tableCells(lines[i + 1]);
    if (marks.length !== head.length || !marks.every((c) => /^:?-+:?$/.test(c))) return null;
    const align = marks.map((c) => (c.endsWith(':') ? (c.startsWith(':') ? 'center' : 'right') : c.startsWith(':') ? 'left' : null));
    const rows = [];
    let end = i + 2;
    for (; isTableRow(lines[end]); end += 1) {
      const cells = tableCells(lines[end]);
      rows.push(head.map((_, k) => cells[k] || ''));
    }
    return { head, align, rows, end };
  }
  /* pure:end */
  function tableNode(t) {
    const row = (cells, tag) => h('tr', null, cells.map((c, k) => inline(c, h(tag, t.align[k] ? { style: `text-align:${t.align[k]}` } : null))));
    return h('div', { class: 'md-table', tabindex: '0' }, h('table', { style: `min-width:${t.head.length * 11}em` }, h('thead', null, row(t.head, 'th')), h('tbody', null, t.rows.map((r) => row(r, 'td')))));
  }
  function md(text, cls = 'prose') {
    const root = h('div', { class: cls });
    const lines = String(text || '').replace(/\r\n?/g, '\n').split('\n');
    let para = [];
    let list = null;
    const flushPara = () => { if (para.length) { add(root, inline(para.join(' '), h('p'))); para = []; } };
    const flushList = () => { list = null; };
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (/^```/.test(line.trim())) {
        flushPara(); flushList();
        const buf = [];
        for (i += 1; i < lines.length && !/^```/.test(lines[i].trim()); i++) buf.push(lines[i]);
        add(root, h('pre', { tabindex: '0' }, h('code', null, buf.join('\n'))));
        continue;
      }
      const table = parseTable(lines, i);
      if (table) {
        flushPara();
        // An indented table belongs to the list item above it.
        if (list && /^\s{2,}/.test(line) && list.lastChild) add(list.lastChild, tableNode(table));
        else { flushList(); add(root, tableNode(table)); }
        i = table.end - 1;
        continue;
      }
      const heading = line.match(/^(#{1,4})\s+(.*)$/);
      const bullet = line.match(/^\s*[-*]\s+(.*)$/);
      const ordered = line.match(/^\s*\d+[.)]\s+(.*)$/);
      if (!line.trim()) { flushPara(); flushList(); continue; }
      if (heading) { flushPara(); flushList(); add(root, inline(heading[2], h(heading[1].length <= 2 ? 'h3' : 'h4'))); continue; }
      if (bullet || ordered) {
        flushPara();
        const tag = bullet ? 'ul' : 'ol';
        if (!list || list.tagName.toLowerCase() !== tag) { list = h(tag); add(root, list); }
        add(list, inline((bullet || ordered)[1], h('li')));
        continue;
      }
      if (list && /^\s{2,}\S/.test(line) && list.lastChild) { inline(` ${line.trim()}`, list.lastChild); continue; }
      flushList();
      para.push(line.trim());
    }
    flushPara();
    return root;
  }

  // ---------------------------------------------------------------------
  // Small utilities
  // ---------------------------------------------------------------------
  function uuid() {
    if (window.crypto && typeof window.crypto.randomUUID === 'function') return window.crypto.randomUUID();
    const b = new Uint8Array(16);
    window.crypto.getRandomValues(b);
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    const x = [...b].map((v) => v.toString(16).padStart(2, '0')).join('');
    return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20)}`;
  }
  function clock(seconds) {
    if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds < 0) return null;
    const s = Math.floor(seconds);
    const hh = Math.floor(s / 3600);
    const mm = Math.floor((s % 3600) / 60);
    const ss = String(s % 60).padStart(2, '0');
    return hh ? `${hh}:${String(mm).padStart(2, '0')}:${ss}` : `${mm}:${ss}`;
  }
  function parseClock(text) {
    const m = String(text).trim().match(/^(?:(\d{1,2}):)?(\d{1,3}):([0-5]?\d)$/);
    if (!m) return null;
    return (Number(m[1] || 0) * 3600) + (Number(m[2]) * 60) + Number(m[3]);
  }
  const minuteLabel = (min) => `${Math.floor(min / 60)}:${String(min % 60).padStart(2, '0')}`;
  const shortId = (id) => (typeof id === 'string' && id.includes('.') ? id.slice(id.indexOf('.') + 1) : id || '');
  const signed = (n) => (n > 0 ? `+${n}` : n === 0 ? '0' : `−${Math.abs(n)}`);
  const plural = (n, one, many) => `${n} ${n === 1 ? one : many || `${one}s`}`;
  /** Lecture titles may carry Markdown code ticks; plain labels drop them. */
  const plain = (t) => String(t || '').replace(/`/g, '');
  const lectureName = (l) => plain(l.short_title || l.title);
  const SEVERITY_LABEL = { tangent: 'Tangent', stretch: 'Stretch', on_level: 'On level', minor: 'Minor gap', moderate: 'Moderate gap', severe: 'Severe gap' };
  const STATUS_LABEL = { unknown: 'No evidence yet', gap_open: 'Gap open', remediating: 'Remediating', developing: 'Developing', proficient: 'Proficient', mastered: 'Mastered' };
  const OP_LABEL = {
    insert_bridge_card: 'Remedial bridge', insert_pop_question: 'Bridge check', insert_resource: 'Resource',
    add_warmup_review: 'Warm-up review', add_prereq_gate: 'Prerequisite check', annotate_segment: 'Tutor note',
    insert_stretch_card: 'Stretch card', suggest_skip: 'Skip suggestion', insert_lesson: 'Supplemental lesson',
  };
  const STAGE_LABEL = { local: 'Added by local analysis', tutor: 'Tailored by the tutor', import: 'Imported tutor proposal' };
  const ERROR_TEXT = {
    storage_unavailable: 'Private learner storage is unavailable. Nothing was saved.',
    curriculum_unavailable: 'The course files could not be loaded.',
    stale_version: 'Something changed in the meantime. The view was refreshed; please try again.',
    series_changed: 'The active course series changed. The view was refreshed.',
    overlay_cap_reached: 'This lecture is at its +30 minute cap. Dismiss something first.',
    supplemental_cap_reached: 'You already have 12 active supplemental lessons. Dismiss or complete one first.',
    answer_required: 'Answer the question to complete it.',
    invalid_proposal: 'That proposal did not pass validation.',
    unknown_question: 'That proposal refers to a question this Studio did not ask.',
    sandbox_network_blocked: 'The host sandbox blocked this network operation.',
    network_unavailable: 'The remote could not be reached (offline, DNS/TLS error, or blocked by the host sandbox).',
    auth_required: 'The remote asked for credentials.',
    diverged: 'Local and remote histories have diverged. Nothing was merged.',
    dirty_worktree: 'The repository has uncommitted changes.',
    no_remote: 'No private origin is configured yet.',
    remote_exists: 'An origin is already configured. Confirm to replace it.',
    invalid_git_url: 'Use a plain https:// repository URL without credentials.',
    invalid_series_id: 'Use a short lowercase slug (letters, digits, - or _).',
    invalid_course: 'That repository is not a valid course series.',
    unexpected_remote_content: 'The remote contains files that do not belong in a learner repository. Nothing was pulled.',
    git_unavailable: 'Git is not installed, so the learner repository is unavailable.',
    repo_unavailable: 'The learner repository is unavailable.',
    repo_busy: 'Another repository operation is still running.',
    invalid_catalog_url: 'Use a plain https:// address that ends in .json, without credentials, a query or a port.',
    catalog_unavailable: 'The course catalog is unavailable.',
    unknown_series: 'That course is not installed and is not in the current catalog.',
    series_exists: 'That course is already mounted in your learner repository.',
    series_path_occupied: 'A different course already uses that folder name in your learner repository.',
    remote_not_found: 'The course repository was not found at that address.',
    unknown_lecture: 'That lecture or lesson is no longer available.',
    unknown_item: 'The item this question was pinned to is no longer there. Choose Repin and try again.',
    lesson_dismissed: 'This supplemental lesson is dismissed. Restore it to keep working in it.',
    lesson_unavailable: 'That supplemental lesson’s file cannot be read. You can dismiss it from Gaps & Roadmap.',
    lesson_not_active: 'That supplemental lesson is not active any more.',
    lesson_not_dismissed: 'That supplemental lesson is already in your plan.',
    anchor_missing: 'The lecture this supplemental lesson was anchored to is no longer in the course, so it cannot be restored.',
    stale_question: 'This question was updated by the tutor. The new version is shown; please answer it again.',
    request_expired: 'That question is too old to send again. Ask it again from the step you are on.',
    question_expired: 'That question expired before a proposal arrived, so the proposal was not applied.',
    course_checkout_missing: 'The files of that course are missing from your learner repository. Nothing was changed.',
    course_pin_unavailable: 'The backup refers to course versions or sources that are not on this machine. Nothing was pulled.',
    invalid_settings: 'Some settings values are not valid. Check parallel agents (1–8) and agent labels.',
    invalid_parallel_workers: 'Parallel authoring agents must be a whole number from 1 to 8.',
    invalid_agents: 'Check the agent/model list (up to 12 valid entries with label and ID).',
    invalid_agent_label: 'Each agent label must be 1–80 visible characters.',
    invalid_auto_commit: 'Auto-commit setting must be true or false.',
    invalid_remote_name: 'Remote name must be a short alphanumeric Git remote name.',
    unknown_field: 'One or more fields were not recognized.',
    invalid_slug: 'Use a lowercase slug of 2–49 letters, digits, or hyphens.',
    invalid_agent: 'Use only letters, digits, and . _ : @ / - in an agent or model ID (up to 64 characters).',
    invalid_request: 'Please check the required fields and try again.',
    draft_exists: 'A course draft with that slug already exists.',
    course_exists: 'A course or draft with that slug already exists.',
    draft_not_found: 'That course draft could not be found.',
    unknown_draft: 'That course draft could not be found.',
    invalid_title: 'Enter a valid title.',
    invalid_learning_objective: 'Check the learning objective length (up to 4,000 characters).',
    invalid_topics: 'Check the topics list (up to 60 items, 120 characters each).',
    invalid_seed_urls: 'Seed links must be plain https:// URLs without credentials.',
    invalid_books: 'Each book needs a title and valid optional author, source, and chapters.',
    invalid_comment: 'Enter a feedback comment (1–4,000 characters).',
    invalid_concept_id: 'The selected concept ID is not valid.',
    invalid_target_lectures: 'Use lecture IDs like L05, L12 separated by commas.',
    too_many_comments: 'This draft has reached the maximum number of graph review comments.',
    author_busy: 'Another authoring operation is already running for this course.',
    remote_push_url_mismatch: 'The Git remote fetch and push URLs do not match.',
    unknown_branch: 'That Git branch was not found in the local course repository.',
    git_failed: 'The Git operation did not succeed. Check the repository state and try again.',
    settings_unavailable: 'Settings storage is not configured in this host.',
    author_unavailable: 'Course authoring is not configured in this host.',
    invalid_url: 'Use a plain https:// URL without credentials.',
    no_origin: 'No fork or origin remote is configured for this course yet.',
    push_failed: 'Could not push the branch to the remote. Check the URL and your Git credentials.',
    unknown_role: 'That prompt role is not recognized.',
    invalid_override_text: 'Enter valid prompt persona text (1–4,000 characters, no control characters).',
    override_too_long: 'Prompt persona text can be up to 4,000 characters.',
    protocol_header_not_allowed: 'Protocol headers and CONTEXT_JSON delimiters cannot be placed inside a persona override.',
    unknown_revision: 'That prompt revision could not be found.',
    empty_note: 'Enter a title, body, or agent instruction before saving the note.',
    note_not_found: 'That study note could not be found.',
    notes_unavailable: 'Study notes storage is not configured in this host.',
    notes_limit_reached: 'This scope has reached the maximum number of study notes.',
    note_too_large: 'This study note exceeds the maximum allowed storage size.',
    invalid_note_id: 'That note ID is not valid.',
    invalid_scope: 'That note scope is not valid.',
    invalid_author: 'That note author value is not valid.',
    invalid_body_md: 'Check the note body (too long or contains unsupported characters).',
    invalid_tag: 'Tags must be short, valid labels without control characters.',
    invalid_tags: 'Check the tags list (up to 16 valid tags).',
    invalid_anchor_kind: 'That note anchor type is not recognized.',
    invalid_anchor_page: 'The note anchor page must be a positive whole number.',
    invalid_anchor_section: 'The note anchor section must be a single line (up to 200 characters).',
    invalid_anchor_quote: 'The pinned quote is too long or contains unsupported characters.',
    invalid_directed_instruction: 'Agent instruction must be up to 1,000 characters with no control characters.',
    invalid_query: 'Check the search query text (no control characters).',
    papers_unavailable: 'Paper reader storage is not configured in this host.',
    paper_too_large: 'This paper record exceeds the maximum allowed storage size.',
    payload_too_large: 'The request payload is too large to save.',
    prompts_unavailable: 'Prompt overrides are not configured in this host.',
    invalid_arxiv_id_or_url: 'Enter a valid arXiv ID (e.g. 1706.03762), arXiv URL, or plain https:// URL.',
    paper_identifier_required: 'Enter an arXiv ID, HTTPS URL, or paper title.',
    paper_not_found: 'That paper could not be found.',
    invalid_paper_id: 'That paper ID is not valid.',
    invalid_authors: 'Check the authors list (valid names, no control characters).',
    invalid_year: 'Enter a valid publication year.',
    invalid_venue: 'Venue must be a single line (up to 200 characters).',
    invalid_abstract_md: 'Check the abstract text (up to 16,000 characters, no control characters).',
    invalid_pdf_magic: 'That file does not appear to be a valid PDF (%PDF- header missing).',
    invalid_pdf_base64: 'The uploaded PDF data could not be decoded.',
    pdf_too_large: 'PDF files can be up to 50 MiB.',
    pdf_not_found: 'No cached PDF was found for this paper yet.',
    invalid_filename: 'Use a simple filename like attention.py (.py, .md, .txt, .json, .jax, .ts, .js).',
    invalid_content: 'Code snippet content must be valid text without null bytes.',
    invalid_language: 'Use a short language identifier (e.g. python, jax, typescript).',
    invalid_section: 'Section label must be a single line (up to 200 characters).',
    invalid_sections: 'Check the paper sections list (IDs, titles, pages, summaries, and equations).',
    invalid_recommended_section: 'Recommended section must be a single line (up to 200 characters).',
    invalid_note: 'Check the note text (up to 1,000 characters, no control characters).',
    invalid_algorithm_name: 'Enter a valid algorithm name (up to 200 characters).',
    invalid_framework: 'Check the target framework name (up to 60 characters).',
    invalid_target_notes: 'Target notes must be up to 2,000 characters with no control characters.',
    invalid_focus: 'That quick-probe focus option is not recognized.',
    invalid_question_text: 'Enter a valid question (up to 4,000 characters, no control characters).',
    invalid_page: 'Page number must be a whole number from 1 to 100,000.',
    invalid_quote: 'Pinned quote must be up to 1,200 characters with no control characters.',
    invalid_status: 'That reading status is not recognized.',
    invalid_reading_progress: 'Check the reading progress fields (status, page, total pages, or completed sections).',
    invalid_related_papers: 'Check the related papers entries (title, relation, and optional arXiv ID or HTTPS URL).',
    invalid_used_in: 'Check the used-in location text for the COPYRIGHT.md row.',
    invalid_start_new_chat: 'Start-new-chat option must be true or false.',
    invalid_concept_ids: 'One or more concept IDs are not valid.',
    invalid_proposition_ids: 'One or more proposition IDs are not valid.',
    code_files_limit_reached: 'This paper has reached the maximum number of saved code snippets (64).',
    code_too_large: 'Code snippets can be up to 256 KiB.',
    code_not_found: 'That code file could not be found.',
    propositions_unavailable: 'Propositions storage is not configured in this host.',
    unknown_concept: 'That concept could not be found in the active course.',
    unknown_proposition: 'That proposition could not be found.',
    invalid_proposition: 'Check the proposition fields (ID, concept ID, claim, and kind).',
    proposition_cycle: 'A proposition cannot depend on itself through its premises.',
    no_active_probe: 'There is no active diagnostic probe session.',
    probe_already_completed: 'That diagnostic probe session has already been completed.',
    probe_session_mismatch: 'That answer belongs to a different diagnostic probe session.',
    no_course_mounted: 'Mount a course first to use this feature.',
    ui_only_operation: 'This operation can only be performed from the Learning Studio UI.',
    invalid_time: 'The supplied timestamp is out of the supported range.',
    unknown_phase: 'That course phase could not be found.',
  };
  const errorText = (e) => ERROR_TEXT[e && e.code] || 'That did not work. Please try again.';

  async function copyText(text) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      const ta = h('textarea', { 'aria-hidden': 'true', style: 'position:fixed;left:-999px;top:0' });
      ta.value = text;
      document.body.append(ta);
      ta.select();
      let ok = false;
      try { ok = document.execCommand('copy'); } catch { ok = false; }
      ta.remove();
      return ok;
    }
  }

  // ---------------------------------------------------------------------
  // Host bridge and API
  // ---------------------------------------------------------------------
  const sc = window.sidecar || null;
  const VIEW = document.documentElement.dataset.view === 'companion' ? 'companion' : 'studio';
  const PREVIEW = document.documentElement.dataset.previewHost === 'true';

  class ApiFailure extends Error {
    constructor(status, code, body) { super(code); this.status = status; this.code = code; this.body = body || {}; }
  }
  async function rawPost(path, body) {
    const init = { method: 'POST', body: JSON.stringify(body || {}) };
    const bridge = window.sidecar || sc;
    if (bridge && bridge.fetch) return bridge.fetch(path, init);
    return fetch(path, { ...init, headers: { 'Content-Type': 'application/json' } });
  }
  function omitEmpty(obj) {
    const out = {};
    for (const [k, v] of Object.entries(obj || {})) {
      if (v === undefined || v === null || v === '') continue;
      out[k] = v;
    }
    return out;
  }
  function bytesToBase64(bytes) {
    const chunk = 0x8000;
    let bin = '';
    for (let i = 0; i < bytes.length; i += chunk) {
      bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
    }
    return btoa(bin);
  }
  async function fileToBase64(file) {
    if (!file) throw new Error('no_file');
    if (typeof file.arrayBuffer === 'function') {
      const buf = await file.arrayBuffer();
      return bytesToBase64(new Uint8Array(buf));
    }
    if (typeof file === 'string') return btoa(file);
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || '').replace(/^data:[^,]*;base64,/, ''));
      reader.onerror = () => reject(new Error('read_failed'));
      reader.readAsDataURL(file);
    });
  }
  function confidencePills({ value, onChange, fkPrefix, ariaLabel = 'Confidence (optional)' }) {
    const opts = [['low', 'Low'], ['medium', 'Medium'], ['high', 'High']];
    return h('div', { class: 'seg-control conf-pills', role: 'group', 'aria-label': ariaLabel },
      opts.map(([v, label]) => {
        const on = value === v;
        return h('button', {
          type: 'button', 'aria-pressed': String(on),
          dataset: fkPrefix ? { fk: `${fkPrefix}-${v}`, conf: v } : { conf: v },
          onclick: () => onChange(on ? null : v),
        }, label);
      }));
  }
  async function api(path, body) {
    let payload = body;
    if (path === '/api/ask' && typeof S !== 'undefined' && S.pendingAskOptions) {
      payload = { ...(body || {}), ...S.pendingAskOptions };
      S.pendingAskOptions = null;
    }
    let res;
    try { res = await rawPost(path, payload); } catch { throw new ApiFailure(0, 'unreachable'); }
    let json = null;
    try { json = await res.json(); } catch { json = null; }
    if (!res.ok || (json && json.error)) throw new ApiFailure(res.status, (json && json.error) || `http_${res.status}`, json);
    return json;
  }

  // ---------------------------------------------------------------------
  // State
  // ---------------------------------------------------------------------
  Object.assign(ICONS, {
    outline: 'M2.5 4h1.5M6.5 4h7M2.5 8h1.5M6.5 8h7M2.5 12h1.5M6.5 12h7',
    check: 'M3 8.5l3.2 3.2L13 4.8',
    chat: 'M2.5 3.5h11v7h-6l-3 2.5v-2.5h-2z',
    mic: 'M8 10a2 2 0 0 0 2-2V4.5a2 2 0 0 0-4 0V8a2 2 0 0 0 2 2zM4 7.5a4 4 0 0 0 8 0M8 11.5V14',
    speaker: 'M2.5 6h2.5L8.5 3v10L5 10H2.5zM10.500 5.500a3.500 3.500 0 0 1 0 5M12 3.800a5.800 5.800 0 0 1 0 8.400',
    pin: 'M8 14s4.5-4.2 4.5-7.5a4.5 4.5 0 0 0-9 0C3.500 9.800 8 14 8 14zM8 8.200a1.700 1.700 0 1 0 0-3.400 1.700 1.700 0 0 0 0 3.400z',
  });
  // Set by the standalone preview host only when it was started with --simulate-tutor.
  const SIMULATED = document.documentElement.dataset.simulateTutor === 'true';
  // Host-neutral on purpose: the same bundle runs in more than one agent host.
  const HOST_NAME = 'your tutor chat';
  const KIND_LABEL = { video: 'Video', manim: 'Animation', diagram: 'Diagram', reading: 'Reading', paper: 'Paper', exercise: 'Exercise', quiz: 'Check', break: 'Break', recap: 'Recap' };
  const PIN_TAB = { video: 'player', manim: 'player', diagram: 'player', reading: 'reading', break: 'reading', recap: 'reading', paper: 'papers', exercise: 'lab', quiz: 'quiz' };
  const QUICK_QUESTION = 'What is the key idea of this step, and what should I check before moving on?';
  const NARROW = window.matchMedia('(max-width: 999px)');
  const SINGLE = window.matchMedia('(max-width: 760px)');
  const REDUCED_MOTION = typeof window.matchMedia === 'function' ? window.matchMedia('(prefers-reduced-motion: reduce)') : { matches: false };
  const formatSectionLabel = (sec) => {
    const s = String(sec || '').trim();
    if (!s) return '';
    return /^§/.test(s) ? s : `§ ${s}`;
  };

  const DEFAULT_SETTINGS = {
    authoring: { parallel_workers: 3, default_agent: '', auto_commit: true },
    ask: {
      default_agent: '',
      agents: [
        { id: '', label: 'Host default' },
        { id: 'flash', label: 'Fast (Flash)' },
        { id: 'pro', label: 'Deep reasoning (Pro)' },
        { id: 'opus', label: 'Opus' },
      ],
    },
    git: { default_fork_remote: 'fork' },
  };
  function normalizeSettings(raw) {
    const src = raw && typeof raw === 'object' ? raw : {};
    const auth = src.authoring && typeof src.authoring === 'object' ? src.authoring : {};
    const ask = src.ask && typeof src.ask === 'object' ? src.ask : {};
    const git = src.git && typeof src.git === 'object' ? src.git : {};
    const pw = Number.isInteger(auth.parallel_workers) ? Math.max(1, Math.min(8, auth.parallel_workers)) : DEFAULT_SETTINGS.authoring.parallel_workers;
    const rawAgents = Array.isArray(ask.agents) && ask.agents.length ? ask.agents : DEFAULT_SETTINGS.ask.agents;
    const agents = rawAgents.slice(0, 12).map((a) => ({
      id: typeof (a && a.id) === 'string' ? a.id.trim() : '',
      label: typeof (a && a.label) === 'string' && a.label.trim() ? a.label.trim() : (typeof (a && a.id) === 'string' && a.id.trim() ? a.id.trim() : 'Host default'),
    }));
    const defaultAgent = typeof ask.default_agent === 'string' ? ask.default_agent.trim() : '';
    return {
      authoring: {
        parallel_workers: pw,
        default_agent: typeof auth.default_agent === 'string' ? auth.default_agent.trim() : '',
        auto_commit: auth.auto_commit !== false,
      },
      ask: { default_agent: defaultAgent, agents },
      git: { default_fork_remote: typeof git.default_fork_remote === 'string' && git.default_fork_remote.trim() ? git.default_fork_remote.trim() : 'fork' },
    };
  }
  const cloneSettings = (s) => normalizeSettings(JSON.parse(JSON.stringify(s || DEFAULT_SETTINGS)));

  const S = {
    // `version` is the last server version that was read in full AND rendered. It is
    // never advanced by a write acknowledgment: a write may carry changes this pane has not seen.
    layout: 'lecture', seriesId: null, version: -1, papersRev: 0, notesRev: 0,
    // seriesGen changes on every course switch and navGen whenever another lecture is opened;
    // work that was started before either moved is discarded instead of being applied late.
    seriesGen: 0, navGen: 0, stale: false, again: false, syncLoop: null, switching: null, repaintOwed: false,
    course: null, lectureId: null, lecture: null, gaps: null, repo: null,
    settings: cloneSettings(DEFAULT_SETTINGS), settingsDraft: null, settingsTab: 'repos', settingsDirty: false, settingsLoaded: false, settingsNotice: null,
    drafts: [], draftsLoaded: false, pushResults: new Map(), remoteDrafts: new Map(), authorBusy: new Set(),
    pendingAskOptions: null, lastAskAgent: new Map(),
    commentDraft: { seriesId: null, scope: 'graph', text: '', urls: '', books: '', agent: '', open: false, openTouched: false, busy: false, error: null },
    detailLecture: null, detailView: 'evolved', coSeen: null,
    // One cursor. `detour` is an optional review opened from a step; it never moves the cursor.
    segmentId: null, detour: null, resume: null,
    player: { segId: null, mediaId: null, kind: null, loaded: false, video: null, frame: null, ytTime: null, startS: 0, token: 0 },
    blobs: new Map(),
    quizPick: new Map(), quizLast: new Map(), quizBusy: new Set(),
    quizConf: new Map(), quizReason: new Map(),
    predictions: new Map(), predDraft: new Map(), predConf: new Map(),
    fsrs: { items: [], total_due: 0, loading: false, loadedSeries: null, index: 0, lastAnswered: null, error: null },
    probe: { phaseId: '', sessionId: null, activePhaseId: '', pausedSessionId: null, pausedPhaseId: '', status: 'idle', question: null, maxQuestions: 8, totalCandidates: 0, lastResult: null, summary: null, pick: null, confidence: null, reasoning: '', busy: false, error: null },
    props: { items: [], summary: null, loading: false, loadedSeries: null, query: '', status: '', error: null },
    prompts: { roles: [], loaded: false, loading: false, selected: 'tutor', detail: null, draftText: '', draftNote: '', dirty: false, busy: false, notice: null },
    ask: null, asked: [], draft: '', later: new Set(), tutors: new Map(),
    today: false, scroll: new Map(), timerEnd: 0, timerSeg: null, disc: new Map(),
    roadmapMode: 'evolved', flash: new Set(), focus: 'off',
    pollFailures: 0, pollTimer: null,
    activity: { stats: null, seriesStats: null, recentActions: [], filter: 'all', lastTickMs: Date.now(), pendingS: 0, timer: null, loading: false },
  };

  const base = () => (S.lecture ? S.lecture.base : null);
  const overlayOps = () => (S.lecture ? S.lecture.overlay.ops : []);
  const opById = (id) => overlayOps().find((o) => o.op_id === id) || null;
  const segmentById = (id) => (base() ? base().segments.find((s) => s.segment_id === id) || null : null);
  const currentSegment = () => segmentById(S.segmentId);
  const mediaById = (id) => (base() ? base().media.find((m) => m.media_id === id) || null : null);
  const conceptById = (id) => (S.course && S.course.concept_graph && Array.isArray(S.course.concept_graph.concepts)
    ? S.course.concept_graph.concepts.find((c) => c.concept_id === id) || null
    : null);
  const conceptTitle = (id) => { const c = conceptById(id); return c ? c.title : id; };
  const noCourseMounted = () => Boolean(S.course && S.course.no_course_mounted);
  const openGaps = () => (S.course && S.course.learner_state && Array.isArray(S.course.learner_state.gaps)
    ? S.course.learner_state.gaps.filter((g) => g.status === 'open' || g.status === 'remediating') : []);
  const lectureMeta = (id) => (S.course && Array.isArray(S.course.roadmap)
    ? S.course.roadmap.find((l) => l.lecture_id === id) || null : null);
  const isSupplemental = () => Boolean(S.lecture && S.lecture.is_supplemental);
  const supplementalLessons = () => (S.course && Array.isArray(S.course.supplemental_lessons) ? S.course.supplemental_lessons : []);
  const supplementalMeta = (id) => supplementalLessons().find((l) => l.lesson_id === id) || null;
  const supplementalFor = (anchorId, position, statuses = ['active']) =>
    supplementalLessons().filter((l) => l.anchor_lecture_id === anchorId && l.position === position && !l.orphaned && statuses.includes(l.status));
  /** Human-readable label for a lecture or supplemental lesson ID (never raw SUP-…). */
  function lectureDisplay(id) {
    if (!id) return '';
    if (String(id).startsWith('SUP-')) {
      const m = supplementalMeta(id);
      if (m && m.title && m.title !== 'Supplemental lesson') return `Supplemental · ${plain(m.title)}`;
      if (S.lectureId === id && base() && base().title) return `Supplemental · ${plain(base().title)}`;
      return 'Supplemental lesson';
    }
    return id;
  }
  const steps = () => (base() ? base().segments : []);
  const stepIndex = (id = S.segmentId) => steps().findIndex((s) => s.segment_id === id);
  const neighbor = (d) => steps()[stepIndex() + d] || null;
  const isDone = (id) => Boolean(S.lecture) && (S.lecture.segments_done || []).includes(id);
  const isVisited = (id) => Boolean(S.lecture) && ((S.lecture.segments_visited || []).includes(id) || isDone(id) || id === S.segmentId);
  const segmentStatus = (id) => (isDone(id) ? 'done' : isVisited(id) ? 'visited' : 'unvisited');
  function formatDuration(sec) {
    const s = Math.max(0, Math.round(Number(sec) || 0));
    if (s <= 0) return '0m';
    if (s < 60) return `${s}s`;
    const m = Math.floor(s / 60);
    if (m < 60) return `${m}m`;
    const h = Math.floor(m / 60);
    const rem = m % 60;
    return rem ? `${h}h ${rem}m` : `${h}h`;
  }
  function markSegmentVisitedLocal(lectureId, segmentId) {
    if (!lectureId || !segmentId) return;
    if (S.lecture && S.lectureId === lectureId) {
      if (!Array.isArray(S.lecture.segments_visited)) S.lecture.segments_visited = [];
      if (!S.lecture.segments_visited.includes(segmentId)) S.lecture.segments_visited.push(segmentId);
    }
    const lpMap = S.course && S.course.learner_state && S.course.learner_state.lecture_progress;
    if (lpMap && typeof lpMap === 'object') {
      const lp = lpMap[lectureId] || (lpMap[lectureId] = { status: 'in_progress', segments_done: [], segments_visited: [], exercises: {}, quizzes: {}, overlay_added_min: 0 });
      if (lp.status === 'not_started') lp.status = 'in_progress';
      if (!Array.isArray(lp.segments_visited)) lp.segments_visited = [];
      if (!lp.segments_visited.includes(segmentId)) lp.segments_visited.push(segmentId);
    }
  }
  function lectureProgressInfo(lectureId) {
    const meta = lectureMeta(lectureId);
    const rp = (meta && meta.progress) || null;
    const lp = S.course && S.course.learner_state && S.course.learner_state.lecture_progress ? S.course.learner_state.lecture_progress[lectureId] : null;
    const actLec = S.activity && S.activity.seriesStats && S.activity.seriesStats.lectures ? S.activity.seriesStats.lectures[lectureId] : null;
    const doneSet = new Set(Array.isArray(lp && lp.segments_done) ? lp.segments_done : []);
    const visitedSet = new Set([
      ...(Array.isArray(lp && lp.segments_visited) ? lp.segments_visited : []),
      ...(Array.isArray(actLec && actLec.visits) ? actLec.visits : []),
      ...doneSet,
    ]);
    const isOpen = S.lecture && S.lectureId === lectureId;
    if (isOpen) {
      for (const sid of (S.lecture.segments_done || [])) doneSet.add(sid);
      for (const sid of (S.lecture.segments_visited || [])) visitedSet.add(sid);
      if (S.segmentId) visitedSet.add(S.segmentId);
    }
    const segTotal = (rp && rp.segments_total) || (isOpen ? steps().length : 0);
    const doneCount = Math.max(doneSet.size, (rp && rp.segments_done) || 0);
    const visitedCount = Math.max(visitedSet.size, (rp && rp.segments_visited) || 0, doneCount);
    const timeS = Math.max(
      (rp && rp.time_spent_s) || 0,
      (actLec && actLec.time_s) || 0,
      isOpen ? (S.lecture.time_spent_s || 0) : 0,
    );
    const rawStatus = (lp && lp.status) || (rp && rp.status) || 'not_started';
    const state = rawStatus === 'completed' || (segTotal > 0 && doneCount >= segTotal)
      ? 'completed'
      : (rawStatus === 'in_progress' || visitedCount > 0 || doneCount > 0 || timeS > 0 ? 'visited' : 'not_started');
    return { state, done: doneCount, visited: visitedCount, total: segTotal, time_spent_s: timeS };
  }
  function updateStatsBadge() {
    const label = $('stats-btn-label');
    if (!label) return;
    const stats = S.activity && S.activity.stats;
    const total = stats ? (stats.today_time_s || stats.total_time_s || 0) : 0;
    label.textContent = total >= 60 ? `Stats · ${formatDuration(total)}` : 'Stats';
  }
  function logClientAction(type, fields = {}) {
    if (VIEW === 'companion') return;
    api('/api/activity/log', omitEmpty({
      type,
      series_id: fields.series_id !== undefined ? fields.series_id : (S.seriesId || undefined),
      lecture_id: fields.lecture_id,
      segment_id: fields.segment_id,
      paper_id: fields.paper_id,
      label: fields.label,
      meta: fields.meta,
    })).catch(() => {});
  }
  async function flushStudyTime({ force = false } = {}) {
    if (VIEW === 'companion') return;
    const now = Date.now();
    const rawElapsed = Math.floor((now - (S.activity.lastTickMs || now)) / 1000);
    S.activity.lastTickMs = now;
    if (document.visibilityState === 'hidden' && !force) return;
    const elapsed = Math.min(60, Math.max(0, rawElapsed + S.activity.pendingS));
    if (elapsed < (force ? 2 : 10)) {
      S.activity.pendingS = elapsed;
      return;
    }
    S.activity.pendingS = 0;
    const payload = omitEmpty({
      elapsed_s: elapsed,
      layout: S.layout,
      series_id: S.seriesId || undefined,
      lecture_id: S.layout === 'lecture' ? (S.lectureId || undefined) : undefined,
      segment_id: S.layout === 'lecture' ? (S.segmentId || undefined) : undefined,
      paper_id: S.layout === 'papers' ? (P.activeId || undefined) : undefined,
    });
    if (S.activity.stats) {
      S.activity.stats.total_time_s = (S.activity.stats.total_time_s || 0) + elapsed;
      S.activity.stats.today_time_s = (S.activity.stats.today_time_s || 0) + elapsed;
      updateStatsBadge();
    }
    if (S.layout === 'lecture' && S.lecture && S.lectureId) {
      S.lecture.time_spent_s = (S.lecture.time_spent_s || 0) + elapsed;
      if (S.segmentId) {
        if (!S.lecture.segment_time_s || typeof S.lecture.segment_time_s !== 'object') S.lecture.segment_time_s = {};
        S.lecture.segment_time_s[S.segmentId] = (S.lecture.segment_time_s[S.segmentId] || 0) + elapsed;
      }
      const olTime = $('ol-time-spent');
      if (olTime) olTime.textContent = ` · ${formatDuration(S.lecture.time_spent_s)} spent`;
    }
    try {
      const res = await api('/api/activity/ping', payload);
      if (res && res.ok) {
        if (!S.activity.stats) S.activity.stats = {};
        S.activity.stats.total_time_s = res.total_time_s;
        S.activity.stats.today_time_s = res.today_time_s;
        updateStatsBadge();
      }
    } catch { /* non-fatal */ }
  }
  async function loadActivityStats({ limit = 100 } = {}) {
    S.activity.loading = true;
    try {
      const res = await api('/api/activity/stats', omitEmpty({
        series_id: S.seriesId || undefined,
        limit,
      }));
      if (res && res.ok) {
        S.activity.stats = res.stats || null;
        S.activity.seriesStats = res.series_stats || null;
        S.activity.recentActions = Array.isArray(res.recent_actions) ? res.recent_actions : [];
        updateStatsBadge();
      }
    } catch { /* ignore */ } finally {
      S.activity.loading = false;
    }
  }
  function startActivityTimer() {
    if (VIEW === 'companion' || S.activity.timer) return;
    S.activity.lastTickMs = Date.now();
    S.activity.timer = window.setInterval(() => { flushStudyTime(); }, 15000);
    if (typeof document.addEventListener === 'function') {
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'hidden') flushStudyTime({ force: true });
        else S.activity.lastTickMs = Date.now();
      });
    }
  }
  const sumMin = (ops) => ops.reduce((n, o) => n + (o.est_min || 0), 0);
  const clipText = (t, n) => { const s = String(t || ''); return s.length > n ? `${s.slice(0, n - 1)}…` : s; };
  const objectiveOf = (seg) => (seg && base() && seg.objective_ids && seg.objective_ids.length
    ? base().objectives.find((o) => o.objective_id === seg.objective_ids[0]) || null : null);
  /** "Predict JAX's execution model: pure functions…" → "Predict JAX's execution model". */
  const goalLabel = (obj) => clipText(plain(obj.text).split(/[:;,(]| — /)[0].trim(), 54);

  const courseVersion = () => (S.course && S.course.course && S.course.course.version) || '';
  /**
   * Revision of the open lecture's content. Supplemental lessons carry an integer
   * `content_rev` that the backend bumps on an in-place update; authored lectures
   * fall back to their own version string.
   */
  const lessonRev = (l = S.lecture) => {
    if (!l) return null;
    const r = Number.isInteger(l.content_rev) ? l.content_rev : (l.base && Number.isInteger(l.base.content_rev) ? l.base.content_rev : null);
    return r;
  };
  const contentRev = (l = S.lecture) => {
    const r = lessonRev(l);
    return r !== null ? r : ((l && l.base && l.base.version) || 0);
  };
  /**
   * Key of one answerable question in the pick / verdict caches: course, lecture,
   * content revision and question, plus the recurrence generation of an overlay
   * check, so neither an updated lesson nor a reopened gap ever shows an old answer.
   */
  const quizKey = (lectureId, id, op) =>
    `${S.seriesId}:${lectureId}:${lectureId === S.lectureId ? contentRev() : 0}:${id}${op ? `:g${op.generation || 0}` : ''}`;
  /** Drops cached picks and verdicts of the open lecture that belong to another content revision. */
  function pruneQuizCache() {
    if (!S.lectureId) return;
    const scope = `${S.seriesId}:${S.lectureId}:`;
    const keep = `${scope}${contentRev()}:`;
    for (const map of [S.quizPick, S.quizLast, S.quizConf, S.quizReason]) {
      for (const k of [...map.keys()]) if (k.startsWith(scope) && !k.startsWith(keep)) map.delete(k);
    }
  }

  // The tutor conversation is scoped to the course series. An ask captures its
  // key when it is pinned, so a late hand-off can never land in another course's session.
  const tutorKey = (seriesId = S.seriesId) => `ls.tutorId.${seriesId || 'course'}`;
  function tutorId(key = tutorKey()) {
    if (S.tutors.has(key)) return S.tutors.get(key);
    try { return window.sessionStorage.getItem(key) || null; } catch { return null; }
  }
  function rememberTutor(id, key = tutorKey()) {
    S.tutors.set(key, id);
    try { if (id) window.sessionStorage.setItem(key, id); else window.sessionStorage.removeItem(key); } catch { /* storage may be unavailable */ }
  }

  // ---------------------------------------------------------------------
  // Toasts and banner
  // ---------------------------------------------------------------------
  function toast(text, action) {
    const node = h('div', { class: 'toast', dataset: action ? { persistent: 'true' } : null },
      h('span', { class: 'glyph', 'aria-hidden': 'true' }), h('span', null, text));
    if (action) {
      add(node, h('span', { class: 'toast-actions' },
        h('button', { type: 'button', dataset: { fk: 'toast-action' }, onclick: () => { node.remove(); action.run(); } }, action.label),
        h('button', { type: 'button', 'aria-label': 'Dismiss notification', dataset: { fk: 'toast-dismiss' }, onclick: () => node.remove() }, 'Dismiss')));
    }
    const tray = $('toasts');
    add(tray, node);
    while (tray.children.length > 3) {
      const transient = [...tray.children].find((c) => c !== node && (!c.dataset || c.dataset.persistent !== 'true'));
      if (transient) transient.remove();
      else tray.firstChild.remove();
    }
    // Keep action toasts visible until the learner triggers the action or dismisses them.
    if (!action) window.setTimeout(() => node.remove(), 7000);
  }

  function banner(text, action = null) {
    const b = $('banner');
    if (!b) return;
    b.hidden = !text;
    clear(b);
    if (!text) return;
    add(b, h('span', null, text),
      action ? h('button', { type: 'button', class: 'btn btn-small', id: action.id || undefined, onclick: action.run }, action.label) : null);
  }

  // ---------------------------------------------------------------------
  // Loading and live refresh
  // ---------------------------------------------------------------------
  function describeFailure(e) {
    if (e.code === 'storage_unavailable') {
      const d = e.body && e.body.detail;
      return `Private learner storage is unavailable (${d || 'unknown'}). The Studio will not write anywhere else. ` +
        (d === 'locked_by_other_writer' ? 'Another Learning Studio process is using this data directory.' : 'Check that the host provides a plugin data directory, then restart the sidecar.');
    }
    if (e.code === 'curriculum_unavailable') return `The course could not be loaded (${(e.body && e.body.detail) || 'unknown'}). Reinstall the plugin or switch course in Settings.`;
    if (e.code === 'unreachable' || e.status === 401) return 'The Studio backend is not reachable from this pane. Restart the sidecar from the host and reopen the view.';
    return 'The Studio could not load. Restart the sidecar from the host and reopen the view.';
  }

  /** Codes that mean "this one lecture or lesson cannot be opened", not "the Studio is down". */
  const LECTURE_GONE = new Set(['unknown_lecture', 'lesson_unavailable', 'lesson_dismissed', 'lesson_corrupt', 'invalid_lesson_id']);
  /** The oldest version among the reads of one snapshot: everything up to it is on screen. */
  const snapshotVersion = (c, l) => Math.min(c.version, l && typeof l.version === 'number' ? l.version : c.version);

  /** Makes a fetched lecture the one on screen and keeps the step cursor valid. */
  function setLecture(id, l) {
    S.lecture = l;
    S.lectureId = id;
    if (!segmentById(S.segmentId)) {
      const cur = S.course.learner_state.current;
      S.segmentId = cur && cur.lecture_id === id && segmentById(cur.segment_id) ? cur.segment_id
        : (l.base.segments[0] ? l.base.segments[0].segment_id : null);
    }
    if (S.segmentId) markSegmentVisitedLocal(id, S.segmentId);
    pruneQuizCache();
  }
  // The three loaders never touch S.version: only a complete, rendered snapshot does.
  async function loadCourse() {
    const c = await api('/api/course', {});
    S.course = c;
    S.seriesId = c.series_id;
    return c;
  }
  async function loadLecture(id) {
    const gen = S.seriesGen;
    const l = await api('/api/lecture', { lecture_id: id });
    if (gen !== S.seriesGen) throw new ApiFailure(409, 'series_changed');
    setLecture(id, l);
    S.navGen += 1;
    return l;
  }

  async function loadGaps() {
    const gen = S.seriesGen;
    const g = await api('/api/gaps', {});
    if (gen === S.seriesGen) S.gaps = g;
    return S.gaps;
  }

  /** Where to go when a lecture or supplemental lesson can no longer be opened. */
  function fallbackLectureId(course, goneId) {
    const road = course.roadmap || [];
    const sup = (course.supplemental_lessons || []).find((s) => s.lesson_id === goneId);
    if (sup && road.some((l) => l.lecture_id === sup.anchor_lecture_id)) return sup.anchor_lecture_id;
    const first = road.find((l) => l.status === 'full' && l.lecture_id !== goneId) || road.find((l) => l.lecture_id !== goneId);
    return first ? first.lecture_id : null;
  }

  /**
   * One coherent read of everything the pane renders. Nothing in S changes
   * until all of it has arrived, so a failed read can never leave half a refresh behind.
   */
  async function fetchSnapshot(pick) {
    const course = await api('/api/course', {});
    const lectureId = pick(course);
    let lecture = null;
    let gone = null;
    if (lectureId) {
      try { lecture = await api('/api/lecture', { lecture_id: lectureId }); } catch (e) {
        if (!LECTURE_GONE.has(e.code)) throw e;
        gone = e;
      }
    }
    const gaps = await api('/api/gaps', {});
    return { course, lectureId, lecture, gone, gaps };
  }

  /** What the stage is showing. When this changes under a refresh, the player is rebuilt. */
  function stageIdentity() {
    const b = base();
    const seg = currentSegment();
    const m = seg && seg.content && seg.content.media_id ? mediaById(seg.content.media_id) : null;
    const avail = m && S.lecture.media_available ? Boolean(S.lecture.media_available[m.media_id]) : false;
    return [S.seriesId, courseVersion(), S.lectureId, b ? b.version || '' : '', contentRev(), seg ? seg.segment_id : '', seg ? seg.kind : '',
      m ? [m.media_id, m.kind, m.file || m.youtube_id || '', avail].join('|') : ''].join('\u001f');
  }

  // --- Study Companion follow mode ---------------------------------------
  const cursorKey = (cur) => (cur && cur.lecture_id ? `${cur.lecture_id}|${cur.segment_id || ''}` : '');
  /**
   * The lecture a refresh should show. The Studio owns its own position; the
   * Companion follows the Studio's saved cursor whenever that cursor moves,
   * unless a question is being written (its pin must not shift under the learner).
   */
  function pickLecture(course) {
    if (VIEW !== 'companion' || S.ask) return S.lectureId;
    const cur = course.learner_state.current;
    if (!cur || !cur.lecture_id || cursorKey(cur) === S.coSeen) return S.lectureId;
    const known = (course.roadmap || []).some((l) => l.lecture_id === cur.lecture_id)
      || (course.supplemental_lessons || []).some((s) => s.lesson_id === cur.lecture_id && s.status !== 'dismissed' && s.status !== 'unavailable' && !s.unavailable);
    return known ? cur.lecture_id : S.lectureId;
  }
  function followStudioCursor() {
    if (VIEW !== 'companion' || S.ask || !S.course) return;
    const cur = S.course.learner_state.current;
    const key = cursorKey(cur);
    if (!key || key === S.coSeen || cur.lecture_id !== S.lectureId) return;
    S.coSeen = key;
    if (segmentById(cur.segment_id)) S.segmentId = cur.segment_id;
  }

  function applySnapshot(snap, polled) {
    S.course = snap.course;
    S.seriesId = snap.course.series_id;
    S.gaps = snap.gaps;
    if (snap.lecture) {
      // Step ids of supplemental lessons are local to the lesson: never carry a cursor across lectures.
      if (snap.lectureId !== S.lectureId) { S.segmentId = null; S.detour = null; S.resume = null; }
      setLecture(snap.lectureId, snap.lecture);
    }
    followStudioCursor();
    // Never ahead of the version this pass was asked about, so its change notices are not skipped.
    S.version = Math.min(snapshotVersion(snap.course, snap.lecture), polled);
    S.stale = false;
  }

  /** Flags freshly arrived overlay items so they can be highlighted once. */
  function noteNewOps(before) {
    for (const op of overlayOps()) if (!before.has(op.op_id) && (op.status === 'active')) S.flash.add(op.op_id);
  }
  async function refreshFromRevisions({ papersChanged, notesChanged }) {
    const tasks = [];
    if (papersChanged && (S.layout === 'papers' || P.loaded)) {
      tasks.push(loadPapers().then(() => (P.activeId ? refreshActivePaper() : null)));
    }
    if (notesChanged) {
      const dlg = $('notes-dialog');
      if (dlg && dlg.open) tasks.push(loadDrawerNotes());
      if (S.layout === 'lecture' && S.seriesId && S.lectureId && S.segmentId) tasks.push(loadStepNotes(true));
      if (S.layout === 'papers' && P.activeId) tasks.push(loadPaperNotes(P.activeId));
    }
    if (tasks.length) await Promise.allSettled(tasks);
  }
  /** One refresh pass: ask for the version, and if anything is owed read a full snapshot, then render it. */
  async function syncOnce(force) {
    // A course switch started elsewhere (Courses & data, Explore) owns the next load.
    if (S.switching) { await S.switching; return; }
    const gen = S.seriesGen;
    const v = await api('/api/state/version', { since: Math.max(0, S.version) });
    if (gen !== S.seriesGen) return; // the course was switched while this was in flight
    // A load failed earlier (first boot or a course switch): boot again instead of painting half a Studio.
    const state = $('app').dataset.state;
    if (state === 'error') { if (!(await start())) throw new Error('boot'); return; }
    if (state !== 'ready') return; // the first load is still running
    if ((v.series_id || null) !== (S.seriesId || null)) { await switchSeriesView(); return; }
    const pRev = typeof v.papers_rev === 'number' ? v.papers_rev : null;
    const nRev = typeof v.notes_rev === 'number' ? v.notes_rev : null;
    const papersChanged = pRev !== null && pRev !== S.papersRev;
    const notesChanged = nRev !== null && nRev !== S.notesRev;
    if (papersChanged) S.papersRev = pRev;
    if (notesChanged) S.notesRev = nRev;
    const revTask = (papersChanged || notesChanged) ? refreshFromRevisions({ papersChanged, notesChanged }) : null;
    // Up to date and nothing owed. A lower server version means the state was replaced (a pull), so it is read again too.
    if (!force && !S.stale && v.version === S.version) { if (revTask) await revTask; banner(''); return; }
    if (v.no_course_mounted) { S.version = v.version; S.stale = false; if (revTask) await revTask; banner(''); return; }
    const nav = S.navGen;
    const before = new Set(overlayOps().map((o) => o.op_id));
    const shown = stageIdentity();
    const snap = await fetchSnapshot(pickLecture);
    if (gen !== S.seriesGen) return;
    if ((snap.course.series_id || null) !== (S.seriesId || null)) { await switchSeriesView(); return; }
    // The learner opened another lecture while this was loading: keep theirs and read again.
    if (nav !== S.navGen) { S.again = true; return; }
    if (snap.gone) {
      // The open lecture or lesson can no longer be read (removed by a course update, dismissed elsewhere, unreadable file).
      const alt = fallbackLectureId(snap.course, snap.lectureId);
      S.course = snap.course; S.gaps = snap.gaps; S.stale = true;
      if (!alt || !(await studyLecture(alt))) throw snap.gone;
      toast(`${snap.lectureId.startsWith('SUP-') ? 'That supplemental lesson' : snap.lectureId} can no longer be opened. Showing ${alt} instead.`);
      return;
    }
    applySnapshot(snap, v.version);
    noteNewOps(before);
    // Learner-state polls repaint text only. The player is rebuilt when the content under it changed.
    if (stageIdentity() !== shown) { dropBlobs((key) => key.startsWith(blobPrefix())); renderAll(); }
    else if (force || !selectingInLesson()) renderData();
    else S.repaintOwed = true; // do not wipe a text selection; the 1 s tick repaints once it is released
    for (const c of v.changes || []) {
      if (!c.notify) continue;
      const jump = VIEW !== 'companion' && (c.kind === 'gap' || c.kind === 'proposal' || c.kind === 'adjustment')
        ? { label: 'Show', run: () => setLayout('gaps') } : null;
      toast(c.summary, jump);
    }
    if (revTask) await revTask;
    banner('');
  }
  /**
   * Pulls whatever changed since the rendered version and repaints data panels.
   * One loop runs at a time. A forced refresh that arrives while it is running
   * is queued and the caller awaits the same loop, so `await sync({ force: true })`
   * always resolves after a read that started later than the call, however the
   * pass in flight ends (early exit, failure or course switch).
   */
  function sync({ force = false } = {}) {
    if (S.syncLoop) {
      if (!force) return Promise.resolve();
      S.again = true;
      return S.syncLoop;
    }
    S.syncLoop = (async () => {
      let forced = force;
      try {
        do {
          S.again = false;
          try {
            await syncOnce(forced);
            S.pollFailures = 0; // only a pass that ran to its end counts as healthy
          } catch (e) {
            S.pollFailures += 1;
            S.stale = true; // what was being read is still owed, even if the version does not move
            if (e && (e.code === 'storage_unavailable' || e.code === 'curriculum_unavailable')) banner(describeFailure(e));
            else if (S.pollFailures === 4 && !(e && e.message === 'boot')) banner('Live updates paused: the Studio backend is not answering. Retrying…');
          }
          forced = true;
        } while (S.again);
      } finally {
        S.syncLoop = null;
      }
    })();
    return S.syncLoop;
  }
  /** True while the learner has text selected inside the lesson; a background repaint would discard it. */
  function selectingInLesson() {
    const sel = window.getSelection ? window.getSelection() : null;
    if (!sel || sel.isCollapsed || !sel.rangeCount) return false;
    const ws = $('workspace');
    return Boolean(ws && sel.anchorNode && ws.contains(sel.anchorNode));
  }
  function schedulePoll() {
    window.clearTimeout(S.pollTimer);
    if (document.hidden) return;
    // 1 s while healthy; back off on failures.
    const delay = Math.min(15000, 1000 * (2 ** Math.min(S.pollFailures, 4)));
    S.pollTimer = window.setTimeout(async () => { await sync(); schedulePoll(); }, delay);
  }
  document.addEventListener('visibilitychange', () => { if (!document.hidden) { sync(); schedulePoll(); } });
  window.addEventListener('pagehide', () => {
    window.clearTimeout(S.pollTimer);
    dropBlobs();
    revokePaperBlob();
  });

  /** Leaves the current course view and boots the newly active one. Concurrent callers share one switch. */
  function switchSeriesView() {
    if (!S.switching) S.switching = (async () => { try { await switchSeriesNow(); } finally { S.switching = null; } })();
    return S.switching;
  }
  async function switchSeriesNow() {
    // Everything frozen in the previous course is invalidated at once: asks and
    // hand-offs in flight, media being fetched, cached answers, open sheets.
    S.seriesGen += 1; S.navGen += 1;
    S.lecture = null; S.lectureId = null; S.gaps = null; S.segmentId = null; S.detour = null; S.resume = null;
    S.version = -1; S.stale = false; S.coSeen = null; S.detailLecture = null; S.repaintOwed = false;
    S.ask = null; S.asked = []; S.draft = ''; S.quizPick.clear(); S.quizLast.clear(); S.quizBusy.clear();
    S.quizConf.clear(); S.quizReason.clear(); S.predDraft.clear(); S.predConf.clear();
    S.fsrs = { items: [], total_due: 0, loading: false, loadedSeries: null, index: 0, lastAnswered: null, error: null };
    S.probe = { phaseId: '', sessionId: null, activePhaseId: '', pausedSessionId: null, pausedPhaseId: '', status: 'idle', question: null, maxQuestions: 8, totalCandidates: 0, lastResult: null, summary: null, pick: null, confidence: null, reasoning: '', busy: false, error: null };
    S.props = { items: [], summary: null, loading: false, loadedSeries: null, query: '', status: '', error: null };
    N.stepKey = null; N.stepNotes = []; N.filters.scope = '';
    P.props = [];
    S.scroll.clear(); S.later.clear(); S.flash.clear();
    if ($('reply-text')) $('reply-text').value = '';
    if (voice) voice.end();
    Y = emptyTopics();
    if ($('topics-dialog').open) $('topics-dialog').close();
    stopPlayer();
    dropBlobs();
    for (const d of [$('detail-dialog'), $('lecture-dialog'), $('materials-dialog')]) if (d.open) d.close();
    if (await start()) toast('Switched course. Drafts were not carried over.');
  }

  /** Runs a write, then refreshes; turns expected failures into quiet notices. */
  async function write(path, body, { onStale } = {}) {
    try {
      const res = await api(path, { ...body, series_id: S.seriesId });
      await sync({ force: true });
      return res;
    } catch (e) {
      if (e.code === 'stale_version' || e.code === 'series_changed') {
        await sync({ force: true });
        if (onStale) return onStale();
      }
      toast(errorText(e));
      return null;
    }
  }

  // ---------------------------------------------------------------------
  // Your topics: what the teacher knows (spec 05 §7). The words are the app's.
  // ---------------------------------------------------------------------
  const TOPIC_LEVELS = { unsaid: 'Not said', new: 'New to me', some: 'I\u2019ve met it', working: 'I use it', fluent: 'I could teach it' };
  const TOPIC_SHOWN = { new: 'getting started', some: 'knows the basics', working: 'uses it well', fluent: 'deep' };
  const TOPICS_EMPTY = 'I don\u2019t know anything about you yet. After a few checks this will say what I\u2019ve seen, and you can tell me where you\u2019re starting from.';
  const TOPICS_PAUSED = 'Paused. I\u2019m teaching every lesson the same way for everyone and not adding here. Your progress and reviews continue.';
  const ABOUT_ME = 'about-me';
  const ABOUT_PROMPT = 'Tell me anything that would help me teach you: what you do, what you already know, how much time you have.';
  const MIX_UP = 'has caught you more than once';
  const emptyTopics = () => ({ data: null, groups: null, suggestions: true, failed: false, view: 'list', id: null, page: null, edit: null, run: null, why: false, open: new Set(), removing: new Set(), notStarted: false, doneOpen: false, token: 0 });
  let Y = emptyTopics();

  function topicsApi(path, body = {}) {
    return api(`/api/knowledge/${path}`, {
      ...body,
      ...(S.seriesId ? { series_id: S.seriesId } : {}),
      utc_offset_minutes: -new Date().getTimezoneOffset(),
      time_zone: Intl.DateTimeFormat().resolvedOptions().timeZone || '',
    });
  }
  /** A write whose failure is said once, in the app's words. Null when it did not happen. */
  async function topicsWrite(path, body, failed = 'That could not be saved.') {
    const held = Y;
    try {
      const res = await topicsApi(path, body);
      return held === Y ? res : null;
    } catch (e) {
      if (e.code === 'series_changed' || e.code === 'stale_version') await sync({ force: true });
      toast(e.body && e.body.detail ? `${failed} ${e.body.detail}` : failed);
      return null;
    }
  }
  const dayText = (iso) => {
    const d = new Date(iso);
    return Number.isNaN(d.getTime()) ? '' : `${d.getDate()} ${d.toLocaleString('en-GB', { month: 'short' })} ${d.getFullYear()}`;
  };
  const dots = (list) => list.filter(Boolean).join(' · ');
  const tButton = (label, fk, onclick, cls = '', extra = {}) =>
    h('button', { type: 'button', class: `btn${cls ? ` ${cls}` : ''}`, dataset: { fk }, onclick, ...extra }, label);

  /** Reads the list again, and the open page unless it is being written. */
  async function openTopics() {
    const held = Y;
    const token = (held.token += 1);
    try {
      const [data, groups] = await Promise.all([topicsApi('overview'), topicsApi('refreshers')]);
      if (held !== Y || token !== Y.token) return;
      Y.data = data; Y.groups = groups; Y.failed = false;
    } catch {
      if (held !== Y || token !== Y.token) return;
      Y.failed = true;
    }
    if (Y.view === 'topic' && !Y.edit) await loadTopic();
    else renderTopics();
  }
  async function loadTopic() {
    const held = Y;
    const id = Y.id;
    let page = null;
    try { page = await topicsApi('topic', { topic_id: id }); } catch (e) {
      if (held !== Y || id !== Y.id) return;
      if (e.code === 'unknown_topic') { Y.view = 'list'; Y.id = null; } else toast('This page could not be loaded.');
    }
    if (held !== Y || id !== Y.id) return;
    Y.page = page;
    renderTopics();
  }
  function discardEdit() {
    if (Y.edit && Y.edit.text !== Y.edit.base && !window.confirm('Discard what you wrote?')) return false;
    Y.edit = null;
    return true;
  }
  async function showTopic(id) {
    if (Y.view === 'topic' && Y.id === id) return;
    if (!discardEdit()) return;
    Y.view = 'topic'; Y.id = id; Y.page = null; Y.why = false; Y.open.clear(); Y.run = null;
    renderTopics();
    await loadTopic();
    const title = $('topic-title');
    if (title) title.focus();
  }
  function showTopicsList(view = 'list') {
    if (!discardEdit()) return;
    const from = Y.id;
    Y.view = view; Y.id = null; Y.page = null; Y.run = null;
    renderTopics();
    const back = $('topics').querySelector(view === 'backlog' ? '#backlog-title' : `[data-fk="topic-${from}"]`);
    if (back) back.focus();
  }

  function renderTopics() {
    const panel = $('topics');
    const active = document.activeElement;
    const fk = active && panel.contains(active) && active.dataset ? active.dataset.fk : null;
    const scroll = panel.querySelector('.topics-list');
    const top = scroll ? scroll.scrollTop : 0;
    clear(panel);
    const data = Y.data;
    const beside = Y.view === 'list' ? h('p', { class: 'topics-hint muted' }, 'Choose a topic to read what I\u2019ve seen.')
      : Y.view === 'backlog' ? backlogNode() : Y.view === 'run' ? runNode() : topicNode();
    add(panel, h('div', { class: 'topics-inner', dataset: { view: Y.view } },
      h('div', { class: 'topics-list' },
        h('div', { class: 'topics-head' },
          h('h1', null, 'Your topics'),
          data ? toggle('Pause', 'topics-pause', data.paused, setTopicsPaused) : null),
        !data ? h('p', { class: 'muted' }, Y.failed ? 'This could not be loaded.' : 'Loading\u2026') : topicList(data),
        Y.failed ? tButton('Try again', 'topics-retry', () => openTopics(), 'btn-small') : null),
      h('div', { class: 'topics-page' }, beside)));
    panel.querySelector('.topics-list').scrollTop = top;
    if (fk) {
      const again = [...panel.querySelectorAll('[data-fk]')].find((el) => el.dataset.fk === fk);
      if (again) again.focus({ preventScroll: true });
    }
  }
  function toggle(label, fk, on, change) {
    return h('label', { class: 'topics-switch' },
      h('input', { type: 'checkbox', role: 'switch', dataset: { fk }, checked: on, onchange: (e) => change(e.target.checked) }),
      h('span', null, label));
  }
  async function setTopicsPaused(paused) {
    await topicsWrite('settings', { paused });
    await openTopics();
  }
  function topicRow(fk, selected, onclick, ...lines) {
    return h('li', null, h('button', { type: 'button', class: 'topic-row', dataset: { fk }, 'aria-current': selected ? 'true' : null, onclick },
      h('span', { class: 'topic-lines' }, lines), h('span', { class: 'topic-go', 'aria-hidden': 'true' }, '\u203a')));
  }
  function topicList(data) {
    const empty = !data.subjects.length && !data.about_me;
    const about = () => showTopic(ABOUT_ME);
    return [
      data.paused ? h('p', { class: 'topics-note', role: 'status' }, TOPICS_PAUSED) : null,
      empty ? [h('p', null, TOPICS_EMPTY), tButton('Tell me what you already know', 'topics-tell', about, 'btn-primary')] : null,
      h('ul', { class: 'topic-rows' },
        topicRow(`topic-${ABOUT_ME}`, Y.id === ABOUT_ME, about, h('strong', null, 'About you'),
          data.about_me ? h('span', { class: 'muted' }, `"${data.about_me}"`) : null),
        data.refreshers.waiting ? topicRow('topics-refreshers', Y.view === 'backlog', () => showTopicsList('backlog'),
          h('strong', null, `Refreshers · ${data.refreshers.waiting}`),
          data.refreshers.next ? h('span', { class: 'muted' }, `next: ${data.refreshers.next}`) : null) : null),
      data.subjects.map(subjectNode),
      data.not_started.length ? h('details', {
        class: 'topics-more', open: Y.notStarted, ontoggle: (e) => { Y.notStarted = e.target.open; },
      }, h('summary', { dataset: { fk: 'topics-notstarted' } }, `Not started · ${data.not_started.length}`),
        h('ul', { class: 'topic-rows' }, data.not_started.map((t) =>
          topicRow(`topic-${t.topic_id}`, Y.id === t.topic_id, () => showTopic(t.topic_id), h('span', null, t.name))))) : null,
      h('div', { class: 'topics-foot' },
        toggle('Suggestions', 'topics-suggestions', data.suggestions, async (on) => { await topicsWrite('settings', { suggestions: on }); await openTopics(); }),
        h('p', { class: 'muted' }, 'A nudge now and then, with its reason. At most one per lesson.'),
        empty ? null : tButton('Erase everything my teacher knows\u2026', 'topics-erase-all', eraseEverything, 'btn-small btn-danger')),
    ];
  }
  function subjectNode(s) {
    const shown = TOPIC_SHOWN[s.shown] ? `Shown so far: ${TOPIC_SHOWN[s.shown]}` : 'Not enough answers yet';
    const select = h('select', {
      dataset: { fk: `declare-${s.area_id}` }, 'aria-label': `What you know about ${s.title}`,
      onchange: async (e) => {
        const res = await topicsWrite('declare', { area_id: s.area_id, level: e.target.value }, 'Your answer could not be saved.');
        if (res && res.line) toast(res.line.text);
        await openTopics();
      },
    }, Object.entries(TOPIC_LEVELS).map(([value, words]) =>
      h('option', { value, selected: value === s.declared }, value === 'unsaid' || value !== s.declared ? words : `You said: ${words}`)));
    return h('section', { class: 'topics-subject' },
      h('h2', null, s.title),
      h('div', { class: 'topics-fluency' }, select,
        s.shown_reason ? h('details', null, h('summary', { title: 'What this rests on' }, shown), h('p', { class: 'muted' }, s.shown_reason))
          : h('span', { class: 'muted' }, shown)),
      s.pace_text ? h('p', { class: 'muted' }, s.pace_text) : null,
      h('ul', { class: 'topic-rows' }, s.topics.map((t) => {
        const when = dots([t.last_used && `last used ${t.last_used}`, t.expected_text]);
        return topicRow(`topic-${t.topic_id}`, Y.id === t.topic_id, () => showTopic(t.topic_id),
          h('span', { class: 'topic-name' }, t.name),
          h('span', { class: t.weak ? 'topic-state is-weak' : 'topic-state' }, dots([t.state_words, t.mix_up && MIX_UP, t.corrected_today && 'Corrected today'])),
          when ? h('span', { class: 'muted' }, when) : null,
          t.courses.length > 1 ? h('span', { class: 'muted' }, t.courses.join(' · ')) : null);
      })));
  }
  const paneHead = (title, id, ...actions) => h('div', { class: 'topics-pane-head' },
    tButton('Back', 'topics-back', () => showTopicsList(), 'btn-small btn-ghost topics-back'),
    h('h2', { id, tabindex: '-1' }, title), actions);

  function evidenceNode(e) {
    return h('li', { class: 'evidence' },
      h('span', null, e.text),
      h('span', { class: 'muted' }, dots([dayText(e.at), e.lecture_id,
        typeof e.correct === 'boolean' && (e.correct ? 'right' : 'wrong'), e.confidence && `marked ${e.confidence} confidence`])),
      e.reasoning ? h('span', { class: 'muted' }, `You said: ${e.reasoning}`) : null);
  }
  function footnoteText(evidence) {
    const uniq = (list) => [...new Set(list.filter(Boolean))];
    return dots([uniq(evidence.map((e) => dayText(e.at))).join(' and '), uniq(evidence.map((e) => e.lecture_id)).join(', '),
      `${evidence.length} answer${evidence.length === 1 ? '' : 's'}`]);
  }
  const sentenceKey = (id, s) => `${id}\n${s.section}\n${s.text}`;

  function topicNode() {
    const p = Y.page;
    if (!p) return h('p', { class: 'muted' }, 'Loading\u2026');
    const about = p.topic_id === ABOUT_ME;
    const title = about ? 'About you' : p.title;
    if (Y.edit) return editorNode(title, about);
    const header = dots([p.area_title.toLowerCase(), p.courses.join(', ')]);
    const next = p.expected_text && p.expected_text.startsWith('refresher') ? `expected to need a ${p.expected_text}` : p.expected_text;
    const state = dots([p.state_words, p.mix_up && MIX_UP, p.last_used && `last used ${p.last_used}`, next]);
    const blank = about && p.blocks.every((b) => b.kind !== 'teacher' && !(b.markdown || '').trim());
    const notes = p.blocks.filter((b) => b.kind === 'teacher' && b.sentence.evidence.length && !Y.removing.has(sentenceKey(p.topic_id, b.sentence)));
    return h('article', { class: 'topic-view' },
      paneHead(title, 'topic-title',
        tButton('Edit', 'topic-edit', startEdit, 'btn-small', { 'aria-label': 'Edit the page' })),
      header ? h('p', { class: 'muted' }, header) : null,
      state ? h('p', { class: 'topic-standing' }, state) : null,
      about ? null : h('div', { class: 'topics-actions' },
        p.refresher ? tButton(`Refresh · ${p.refresher.minutes} min`, 'topic-refresh', () => startRefresher(p.refresher), 'btn-primary') : null,
        tButton('That\u2019s not right', 'topic-notright', notRight)),
      p.why.length ? h('details', { class: 'topics-more', open: Y.why, ontoggle: (e) => { Y.why = e.target.open; } },
        h('summary', { dataset: { fk: 'topic-why' } }, 'Why I think so'),
        p.why.map((r) => h('div', { class: 'topic-reason' }, h('p', null, r.text), h('ul', { class: 'evidence-list' }, r.evidence.map(evidenceNode))))) : null,
      blank ? [h('p', null, ABOUT_PROMPT), tButton('Write', 'topic-write', startEdit, 'btn-primary')] : null,
      p.blocks.map((b) => blockNode(p, b, about)),
      notes.length ? h('ul', { class: 'footnotes' }, notes.map((b) => h('li', null, h('button', {
        type: 'button', dataset: { fk: `note-${b.sentence.number}` }, 'aria-expanded': String(Y.open.has(b.sentence.number)),
        onclick: () => toggleEvidence(b.sentence.number),
      }, `${superscript(b.sentence.number)} ${footnoteText(b.sentence.evidence)}`)))) : null,
      h('div', { class: 'topics-actions topics-danger' },
        p.exists ? tButton('Delete this page', 'topic-delete', deletePage, 'btn-small') : null,
        about ? null : tButton('Erase this topic\u2026', 'topic-erase', eraseTopic, 'btn-small btn-danger'),
        tButton('Copy as Markdown', 'topic-copy', async () => {
          try { await navigator.clipboard.writeText(p.text); toast('Copied.'); } catch { toast('The page could not be copied.'); }
        }, 'btn-small btn-ghost')));
  }
  const superscript = (n) => String(n).replace(/\d/g, (d) => '⁰¹²³⁴⁵⁶⁷⁸⁹'[d]);
  function toggleEvidence(number) {
    if (!Y.open.delete(number)) Y.open.add(number);
    renderTopics();
  }
  function blockNode(p, b, about) {
    if (b.kind === 'markdown') return md(b.markdown, 'prose');
    if (b.kind === 'both_kept') return h('p', { class: 'muted' }, 'Both kept. Delete the one you don\u2019t want.');
    const s = b.sentence;
    if (Y.removing.has(sentenceKey(p.topic_id, s))) return null;
    const open = Y.open.has(s.number);
    return h('div', { class: 'teacher-sentence' },
      h('button', {
        type: 'button', class: 'sentence-words', dataset: { fk: `sentence-${s.number}` }, 'aria-expanded': String(open),
        'aria-label': `Teacher\u2019s note, ${s.text}, evidence: ${s.evidence.length} answer${s.evidence.length === 1 ? '' : 's'}`,
        onclick: () => toggleEvidence(s.number),
      }, inline(s.text, h('span')), h('sup', null, superscript(s.number))),
      open ? h('ul', { class: 'evidence-list' }, s.evidence.map(evidenceNode)) : null,
      h('div', { class: 'topics-actions' },
        tButton('Remove', `remove-${s.number}`, () => removeSentence(p.topic_id, s), 'btn-small btn-ghost'),
        about ? null : tButton('That\u2019s not right', `notright-${s.number}`, notRight, 'btn-small btn-ghost')));
  }

  /** Gone from the screen at once; removed once the five seconds of Undo are over. */
  function removeSentence(topicId, s) {
    const held = Y;
    const key = sentenceKey(topicId, s);
    held.removing.add(key);
    renderTopics();
    const undo = () => { held.removing.delete(key); if (held === Y) renderTopics(); };
    const timer = window.setTimeout(async () => {
      note.remove();
      if (held !== Y) return;
      const page = await topicsWrite('topic/remove_sentence', { topic_id: topicId, section: s.section, text: s.text }, 'The sentence could not be removed.');
      held.removing.delete(key);
      if (held !== Y) return;
      if (page && Y.id === topicId && !Y.edit) Y.page = page;
      renderTopics();
    }, 5000);
    const note = h('div', { class: 'toast' }, h('span', { class: 'glyph', 'aria-hidden': 'true' }), h('span', null, 'Removed.'),
      h('span', { class: 'toast-actions' }, h('button', {
        type: 'button', dataset: { fk: 'topics-undo' }, onclick: () => { window.clearTimeout(timer); note.remove(); undo(); },
      }, 'Undo')));
    add($('toasts'), note);
  }

  function startEdit() {
    Y.edit = { base: Y.page.text, text: Y.page.text, preview: false, saving: false };
    renderTopics();
    const field = $('topic-source');
    if (field) field.focus();
  }
  const pageBody = (source) => source.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, '').replace(/<!--[\s\S]*?-->/g, '')
    // The sources under a teacher sentence are for the file, not the preview.
    .replace(/^\[\^[^\]]+\]:.*$/gm, '').replace(/\[\^[^\]]+\]/g, '');
  function editorNode(title, about) {
    const e = Y.edit;
    const preview = h('div', { class: 'topic-preview', role: 'region', 'aria-label': 'Preview' }, md(pageBody(e.text), 'prose'));
    const field = h('textarea', {
      id: 'topic-source', dataset: { fk: 'topic-source' }, 'aria-label': `${title} as Markdown`, spellcheck: 'true',
      placeholder: about ? ABOUT_PROMPT : null,
      oninput: (event) => { e.text = event.target.value; clear(preview); add(preview, md(pageBody(e.text), 'prose')); },
    });
    field.value = e.text;
    return h('article', { class: 'topic-view', dataset: { preview: String(e.preview) } },
      paneHead(title, 'topic-title'),
      h('div', { class: 'topics-actions' },
        tButton('Done', 'edit-done', saveEdit, 'btn-primary', { disabled: e.saving }),
        tButton('Cancel', 'edit-cancel', () => { if (discardEdit()) renderTopics(); }),
        tButton(e.preview ? 'Keep writing' : 'Preview', 'edit-preview', () => { e.preview = !e.preview; renderTopics(); }, 'topics-preview-toggle')),
      h('p', { class: 'muted' }, 'Write anything. If you change one of my sentences it becomes yours, and I\u2019ll stop updating it.'),
      h('div', { class: 'topic-editor' }, field, preview));
  }
  async function saveEdit() {
    const e = Y.edit;
    const id = Y.id;
    if (e.saving) return;
    if (e.text === e.base) { Y.edit = null; renderTopics(); return; }
    e.saving = true;
    const page = await topicsWrite('topic/save', { topic_id: id, base: e.base, text: e.text }, 'The page could not be saved.');
    e.saving = false;
    if (!page || Y.edit !== e) { renderTopics(); return; }
    Y.edit = null; Y.page = page;
    await openTopics();
  }

  /** A question with its choices, in the sheet other details use. */
  function topicsSheet(title, body, actions) {
    const dialog = $('topics-dialog');
    const close = () => dialog.close();
    add(clear(dialog), h('div', { class: 'dlg' },
      h('div', { class: 'dlg-head' }, h('h2', { id: 'topics-dialog-title' }, title)),
      h('div', { class: 'dlg-body' }, body),
      h('div', { class: 'dlg-foot' }, actions(close), tButton('Cancel', 'sheet-cancel', close))));
    dialog.showModal();
    return dialog;
  }
  function notRight() {
    const id = Y.id;
    const refresher = Y.page.refresher;
    const choice = (title, words, run) => h('button', { type: 'button', class: 'topic-choice', onclick: () => { $('topics-dialog').close(); run(); } },
      h('strong', null, title), h('span', { class: 'muted' }, words));
    topicsSheet('That\u2019s not right', [
      refresher ? choice('Check me now', 'Two or three questions; whatever happens is what I\u2019ll go by', () => startRefresher(refresher, true)) : null,
      choice('Start fresh on this', 'I\u2019ll go only by what you do from now on. Your course review dates don\u2019t change.', async () => {
        const page = await topicsWrite('topic/correct', { topic_id: id });
        if (page && Y.id === id) Y.page = page;
        await openTopics();
      }),
    ], () => null);
  }
  async function deletePage() {
    const id = Y.id;
    const title = id === ABOUT_ME ? 'you' : Y.page.title;
    if (!window.confirm(`Delete the page about ${title}? This removes the text you see. Your answers on it stay, and so does the record of what I wrote here before, so I may write on it again. To remove those too, use Erase this topic.`)) return;
    if (await topicsWrite('topic/delete_page', { topic_id: id }, 'The page could not be deleted.')) {
      toast(`Deleted the page about ${title}.`);
      await openTopics();
    }
  }
  const notesKept = (n) => (!n ? '' : n === 1 ? ' One note stays, no longer under a topic.' : ` ${n} notes stay, no longer under a topic.`);
  function erased(words, res) {
    toast(`${words}${notesKept(res.notes_left)} ${res.history_note}`);
    Y.view = 'list'; Y.id = null; Y.page = null; Y.edit = null; Y.run = null;
    return openTopics();
  }
  async function eraseTopic() {
    const id = Y.id;
    const title = Y.page.title;
    if (!window.confirm(`Erase ${title}? Your answers on it, what I worked out and its page all go, and so do my lines about it in our past conversations. Your notes and highlights stay. Your place in the course doesn\u2019t change. If you keep your learning in Git, older versions there still hold it.`)) return;
    const res = await topicsWrite('erase', { topic_id: id }, 'The topic could not be erased.');
    if (res) await erased(`Erased ${title}.`, res);
  }
  function eraseEverything() {
    const button = tButton('Erase everything', 'erase-all', async () => {
      $('topics-dialog').close();
      const res = await topicsWrite('erase', { everything: true }, 'Nothing could be erased.');
      if (res) await erased('Erased everything I knew about you.', res);
    }, 'btn-danger', { disabled: true });
    topicsSheet('Erase everything my teacher knows', [
      h('div', null, h('h3', null, 'What goes'), h('p', null, 'Every record of what you answered, asked and told me, all topic pages, and what I said about you in our past conversations. Your own messages and the lesson talk stay.')),
      h('div', null, h('h3', null, 'What stays'), h('p', null, 'Your place in each course and your review dates. Your notes, highlights and handwriting. Use Reset progress or delete notes separately.')),
      h('p', null, 'If you keep your learning in Git, older versions there still hold what is erased.'),
      h('div', { class: 'field' }, h('input', {
        type: 'text', 'aria-label': 'Type ERASE', placeholder: 'Type ERASE', autocomplete: 'off',
        oninput: (e) => { button.disabled = e.target.value.trim() !== 'ERASE'; },
      })),
    ], () => button);
  }

  // -- refreshers -------------------------------------------------------------

  function backlogNode() {
    const g = Y.groups;
    if (!g) return h('p', { class: 'muted' }, 'Loading\u2026');
    const waiting = g.before_next.length + g.worth_another_look.length + g.rest.length;
    let first = true;
    const row = (c, isWaiting) => {
      const lead = isWaiting && first;
      if (lead) first = false;
      const respond = async (action) => { await topicsWrite('refresher', { refresher_id: c.refresher_id, action }); await openTopics(); };
      return h('li', { class: 'backlog-row' },
        h('span', { class: 'topic-lines' }, h('span', { class: 'topic-name' }, `${c.title} · ${c.minutes} min`),
          c.note ? h('span', { class: 'muted' }, c.note) : null,
          c.done_at ? h('span', { class: 'muted' }, `Done ${c.done_at.split('T')[0]}`) : null),
        isWaiting ? h('span', { class: 'topics-actions' },
          tButton('Start', `start-${c.refresher_id}`, () => startRefresher(c), `btn-small${lead ? ' btn-primary' : ''}`, { 'aria-label': `Start ${c.title}` }),
          tButton('Later', `later-${c.refresher_id}`, () => respond('later'), 'btn-small btn-ghost'),
          tButton('Don\u2019t suggest this', `dismiss-${c.refresher_id}`, () => respond('dismiss'), 'btn-small btn-ghost'),
          tButton('Open topic', `open-${c.refresher_id}`, () => showTopic(c.topic_id), 'btn-small btn-ghost')) : null);
    };
    const group = (title, cards) => (cards.length ? [h('h3', null, title), h('ul', { class: 'backlog' }, cards.map((c) => row(c, true)))] : null);
    return h('div', { class: 'topic-view' },
      paneHead(waiting ? `Refreshers · ${waiting}` : 'Refreshers', 'backlog-title'),
      waiting ? null : h('p', null, 'Nothing to refresh. I\u2019ll put things here when a lesson needs something you haven\u2019t used for a while.'),
      group(S.lectureId && !String(S.lectureId).startsWith('SUP-') ? `Before ${S.lectureId}` : 'Before the next lesson', g.before_next),
      group('Worth another look', g.worth_another_look),
      group('Not used for a while', g.rest),
      g.done_lately.length ? h('details', { class: 'topics-more', open: Y.doneOpen, ontoggle: (e) => { Y.doneOpen = e.target.open; } },
        h('summary', { dataset: { fk: 'backlog-done' } }, `Done lately · ${g.done_lately.length}`),
        h('ul', { class: 'backlog' }, g.done_lately.map((c) => row(c, false)))) : null);
  }
  /** The short version, then its checks. `checkOnly` is "Check me now": the refresher stays. */
  async function startRefresher(card, checkOnly = false) {
    const res = await topicsWrite('lines', { moment: 'refresher', refresher_id: card.refresher_id }, 'This refresher could not be opened. Your progress is not affected.');
    if (!res || res.paused || !res.checks) return;
    Y.view = 'run';
    Y.run = { card, checkOnly, bridge: res.bridge_md, checks: res.checks, index: 0, pick: null, confidence: null, result: null, busy: false };
    renderTopics();
    const title = $('run-title');
    if (title) title.focus();
  }
  function runNode() {
    const r = Y.run;
    const check = r.checks[r.index];
    const last = r.index + 1 >= r.checks.length;
    const finish = async () => {
      if (!r.checkOnly) {
        const res = await topicsWrite('refresher', { refresher_id: r.card.refresher_id, action: 'done' }, 'The refresher could not be closed.');
        if (!res) return;
        for (const line of res.lines) toast(line.text);
      }
      showTopicsList('backlog');
      await openTopics();
    };
    const submit = async () => {
      if (r.pick === null || r.busy) return;
      r.busy = true;
      const res = await topicsWrite('check', {
        topic_id: check.topic_id, quiz_id: check.quiz_id, answer_index: r.pick, ...(r.confidence ? { confidence: r.confidence } : {}),
      }, 'Your answer could not be saved.');
      r.busy = false;
      if (res) r.result = res;
      renderTopics();
    };
    const res = r.result;
    return h('div', { class: 'topic-view' },
      paneHead(r.checkOnly ? `Check me now · ${r.card.title}` : `Refresher · ${r.card.title} · ${r.card.minutes} min`, 'run-title'),
      r.bridge ? [h('h3', null, 'The short version'), md(r.bridge, 'prose')] : null,
      check ? h('fieldset', { class: 'run-check' },
        h('legend', null, `Check ${r.index + 1} of ${r.checks.length}`),
        md(check.prompt, 'prose'),
        check.choices.map((choice, i) => h('label', { class: 'run-choice' },
          h('input', { type: 'radio', name: 'run-pick', dataset: { fk: `pick-${i}` }, checked: r.pick === i, disabled: Boolean(res), onchange: () => { r.pick = i; renderTopics(); } }),
          inline(choice, h('span')),
          res && res.correct_index === i ? h('span', { class: 'chip chip-accent' }, 'Correct answer') : null)),
        res ? null : [confidencePills({ value: r.confidence, onChange: (v) => { r.confidence = v; renderTopics(); }, fkPrefix: 'run' }),
          tButton('Check', 'run-check', submit, 'btn-primary', { disabled: r.pick === null })]) : null,
      res ? h('div', { role: 'status' },
        h('p', null, h('strong', null, res.correct ? 'Correct.' : 'Not quite.')),
        res.explanation ? md(res.explanation, 'prose') : null,
        (res.lines || []).map((line) => h('p', { class: 'topics-note' }, line.text))) : null,
      h('div', { class: 'topics-actions' },
        res && !last ? tButton('Next check', 'run-next', () => { r.index += 1; r.pick = null; r.confidence = null; r.result = null; renderTopics(); }, 'btn-primary') : null,
        (res && last) || !check ? tButton(r.checkOnly ? 'Done' : 'Finish', 'run-finish', finish, 'btn-primary') : null));
  }
  $('topics').addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || Y.view === 'list') return;
    e.preventDefault();
    if (Y.edit) { if (discardEdit()) renderTopics(); } else showTopicsList();
  });

  // ---------------------------------------------------------------------
  // Destinations: Lecture | Gaps & Roadmap | Papers | Explore
  // ---------------------------------------------------------------------
  const LAYOUTS = ['lecture', 'gaps', 'papers', 'explore', 'topics'];
  function updateSkipLink() {
    const link = $('skip-link');
    if (!link) return;
    if (VIEW === 'companion') {
      link.setAttribute('href', '#companion');
      link.textContent = 'Skip to study companion';
      return;
    }
    const targets = {
      lecture: ['#workspace', 'Skip to the lesson'],
      gaps: ['#gaps', 'Skip to gaps and roadmap'],
      papers: ['#papers', 'Skip to paper reader'],
      explore: ['#explore', 'Skip to explore'],
      topics: ['#topics', 'Skip to your topics'],
    };
    const [href, label] = targets[S.layout] || targets.lecture;
    link.setAttribute('href', href);
    link.textContent = label;
  }
  function setLayout(layout) {
    if (!LAYOUTS.includes(layout) || VIEW === 'companion') return;
    if (S.layout === 'lecture' && layout !== 'lecture') { saveScroll(); pauseMedia(); }
    if (layout !== 'lecture') {
      const lesson = $('lesson');
      if (lesson && lesson.dataset.drawer === 'open') lesson.dataset.drawer = 'closed';
      setDrawerInert(false);
      syncOutlineToggle();
    }
    const was = S.layout;
    if (voice && layout !== 'lecture') voice.end();
    if (was !== layout) flushStudyTime({ force: true });
    if (was === 'papers' && layout !== 'papers' && typeof pausePdfCanvas === 'function') pausePdfCanvas();
    S.layout = layout;
    $('app').dataset.layout = layout;
    updateSkipLink();
    for (const b of $('layout-tabs').querySelectorAll('button')) {
      const on = b.dataset.layout === layout;
      b.setAttribute('aria-selected', String(on));
      b.tabIndex = on ? 0 : -1;
    }
    const panels = { lecture: 'lesson', gaps: 'gaps', papers: 'papers', explore: 'explore', topics: 'topics' };
    for (const [key, panelId] of Object.entries(panels)) {
      const panel = $(panelId);
      if (panel) panel.hidden = key !== layout;
    }
    if (layout === 'gaps') {
      renderGaps();
      loadGaps().then(renderGaps).catch(() => toast('Could not load your reviews.'));
      if (!noCourseMounted()) {
        loadFsrsDue().then(() => { if (S.layout === 'gaps') renderGaps(); });
        loadPropositions().then(() => { if (S.layout === 'gaps') renderGaps(); });
      }
    }
    if (layout === 'papers') openPapers();
    if (layout === 'explore') openExplore();
    if (layout === 'topics') { renderTopics(); openTopics(); }
    if (layout === 'lecture' && was !== 'lecture' && S.segmentId) setScroll(S.scroll.get(S.segmentId) || 0);
    try { window.sessionStorage.setItem('ls.layout', layout); } catch { /* storage may be unavailable in a sandboxed frame */ }
  }
  $('layout-tabs').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-layout]');
    if (b) setLayout(b.dataset.layout);
  });
  $('layout-tabs').addEventListener('keydown', (e) => {
    const i = LAYOUTS.indexOf(S.layout);
    let next = null;
    if (e.key === 'ArrowRight') next = LAYOUTS[(i + 1) % LAYOUTS.length];
    else if (e.key === 'ArrowLeft') next = LAYOUTS[(i + LAYOUTS.length - 1) % LAYOUTS.length];
    else if (e.key === 'Home') next = LAYOUTS[0];
    else if (e.key === 'End') next = LAYOUTS[LAYOUTS.length - 1];
    if (!next) return;
    e.preventDefault();
    setLayout(next);
    $('layout-tabs').querySelector(`button[data-layout="${next}"]`).focus();
  });

  /** Runs a re-render and puts keyboard focus (and the caret) back where it was. */
  function keepFocus(fn) {
    const a = document.activeElement;
    const fk = a && a.dataset ? a.dataset.fk : null;
    const caret = fk && typeof a.selectionStart === 'number' ? [a.selectionStart, a.selectionEnd] : null;
    fn();
    if (!fk) return;
    const again = document.querySelector(`[data-fk="${CSS.escape(fk)}"]`);
    if (!again || again === document.activeElement || again.disabled) return;
    again.focus({ preventScroll: true });
    if (caret && typeof again.setSelectionRange === 'function') { try { again.setSelectionRange(caret[0], caret[1]); } catch { /* not a text field */ } }
  }
  /** A <details> whose open state survives re-renders. */
  function disclosure(key, open, cls, summary, ...content) {
    const el = h('details', { class: cls, open: S.disc.has(key) ? S.disc.get(key) : open }, h('summary', null, summary), content);
    el.addEventListener('toggle', () => S.disc.set(key, el.open));
    return el;
  }

  // At 760px and below the page is one scroll column; above it the lesson scrolls on its own.
  const scroller = () => (SINGLE.matches ? document.scrollingElement : $('workspace'));
  const setScroll = (top) => { const el = scroller(); if (el) el.scrollTop = top; };
  function saveScroll() {
    const el = scroller();
    if (el && S.segmentId && !S.detour) S.scroll.set(S.segmentId, el.scrollTop);
  }

  // ---------------------------------------------------------------------
  // Stage media: YouTube (click to load), local MP4 via Blob URL, diagram
  // ---------------------------------------------------------------------
  const YT_ORIGIN = 'https://www.youtube-nocookie.com';
  const YT_ID = /^[A-Za-z0-9_-]{11}$/;

  // Blob URLs are cached per course series AND course version: two courses may
  // use the same relative file name, and a course update may replace a file.
  const BLOB_CACHE_MAX = 6;
  const blobPrefix = () => `${S.seriesId || ''}|${courseVersion()}|`;
  /** Revokes cached media URLs; with `keep`, only those it rejects. */
  function dropBlobs(keep) {
    for (const [key, url] of [...S.blobs]) {
      if (keep && keep(key)) continue;
      URL.revokeObjectURL(url);
      S.blobs.delete(key);
    }
  }
  /** True only when the active course is the read-only copy that ships inside the plugin. */
  function bundledActive() {
    const host = (S.course && S.course.host) || {};
    return host.course_source === 'bundled_read_only' && (!host.bundled_series_id || host.bundled_series_id === S.seriesId);
  }
  async function mediaUrl(file) {
    const gen = S.seriesGen;
    const key = `${blobPrefix()}${file}`;
    if (S.blobs.has(key)) {
      // A hit moves the entry to the newest end, so eviction is least-recently-used.
      const hit = S.blobs.get(key);
      S.blobs.delete(key);
      S.blobs.set(key, hit);
      return hit;
    }
    // Authenticated POST → Blob URL: seekable without Range support, and it
    // works for privately mounted course series too.
    let res;
    try { res = await rawPost('/api/media', { file, series_id: S.seriesId }); } catch { res = null; }
    if ((!res || !res.ok) && bundledActive()) {
      // The public GET route serves the plugin's own bundled media and nothing
      // else, so it is a fallback only while that bundled course is the active one.
      res = await fetch(`/api/media?file=${encodeURIComponent(file)}`);
    }
    if (!res || !res.ok) throw new Error('media');
    const blob = await res.blob();
    // The course (or its version) changed while this was loading: the bytes belong to the old one.
    if (gen !== S.seriesGen || key !== `${blobPrefix()}${file}`) throw new Error('stale_media');
    if (S.blobs.has(key)) return S.blobs.get(key);
    const url = URL.createObjectURL(blob);
    S.blobs.set(key, url);
    while (S.blobs.size > BLOB_CACHE_MAX) {
      const [oldKey, oldUrl] = S.blobs.entries().next().value;
      URL.revokeObjectURL(oldUrl);
      S.blobs.delete(oldKey);
    }
    return url;
  }

  function ytRelayOrigin() {
    if (window.location.protocol === 'https:') return null;
    const hostPort = S.course && S.course.host && Number.isInteger(S.course.host.local_http_port) && S.course.host.local_http_port > 0
      ? S.course.host.local_http_port
      : (window.location.hostname === '127.0.0.1' && Number(window.location.port) > 0 ? Number(window.location.port) : null);
    if (!hostPort) return null;
    // Use the local HTTP relay on non-HTTP origins (e.g. desktop `plugin://`
    // where origin is opaque `'null'` and YouTube rejects missing Referer with
    // Error 153) or raw 127.0.0.1 loopback.
    if (!/^https?:/.test(window.location.origin) || window.location.hostname === '127.0.0.1') {
      return `http://localhost:${hostPort}`;
    }
    return null;
  }

  function ytCommand(func, args) {
    const f = S.player.frame;
    if (!f || !f.contentWindow) return;
    if (S.player.relayOrigin) {
      f.contentWindow.postMessage({ type: 'ls-yt-cmd', func, args: args || [] }, S.player.relayOrigin);
      return;
    }
    f.contentWindow.postMessage(JSON.stringify({ event: 'command', func, args: args || [] }), YT_ORIGIN);
  }
  window.addEventListener('message', (e) => {
    // Playhead time and end of clip, only if the embedded player volunteers them.
    if (!S.player.frame || e.source !== S.player.frame.contentWindow) return;
    if (S.player.relayOrigin && e.origin === S.player.relayOrigin) {
      const d = e.data;
      if (!d || d.type !== 'ls-yt-event' || !d.info) return;
      if (typeof d.info.currentTime === 'number') { S.player.ytTime = d.info.currentTime; updateMediaTime(); }
      if (typeof d.info.playerState === 'number') S.player.ytState = d.info.playerState;
      if (d.info.playerState === 0) offerNext();
      return;
    }
    if (e.origin !== YT_ORIGIN) return;
    let data = e.data;
    if (typeof data === 'string') { try { data = JSON.parse(data); } catch { return; } }
    if (!data || data.event !== 'infoDelivery' || !data.info) return;
    if (typeof data.info.currentTime === 'number') { S.player.ytTime = data.info.currentTime; updateMediaTime(); }
    if (typeof data.info.playerState === 'number') S.player.ytState = data.info.playerState;
    if (data.info.playerState === 0) offerNext();
  });

  function pauseMedia() {
    const p = S.player;
    if (p.video) { try { p.video.pause(); } catch { /* detached */ } }
    if (p.loaded && p.frame) ytCommand('pauseVideo');
  }
  /** Stops sound at once and forgets the player; called on every step change. */
  function stopPlayer() {
    const p = S.player;
    pauseMedia();
    if (p.frame) { try { p.frame.src = 'about:blank'; } catch { /* detached */ } }
    p.video = null; p.frame = null; p.relayOrigin = null; p.ytTime = null; p.ytState = null; p.loaded = false; p.mediaId = null; p.kind = null; p.segId = null; p.token += 1;
  }

  /** Actual player position of the current step's media, never the planned lecture minutes. */
  function playerTime() {
    const p = S.player;
    if (!p.segId || p.segId !== S.segmentId || S.detour) return null;
    if (p.kind === 'manim' && p.video && Number.isFinite(p.video.currentTime)) {
      return { t: p.video.currentTime, kind: 'playhead', total: Number.isFinite(p.video.duration) ? p.video.duration : null };
    }
    if (p.kind === 'youtube') {
      return p.loaded && p.ytTime !== null ? { t: p.ytTime, kind: 'playhead', total: null } : { t: p.startS || 0, kind: 'chapter', total: null };
    }
    return null;
  }
  function updateMediaTime() {
    const el = $('media-time');
    const m = mediaById(S.player.mediaId);
    const t = playerTime();
    if (!el || !m || !t) return;
    const total = t.total || m.duration_s || null;
    if (t.kind !== 'playhead') {
      el.textContent = S.player.kind === 'youtube' && S.player.loaded
        ? `Chapter start ${clock(t.t)} (time unavailable)`
        : `Player time ${clock(t.t)} (not started)`;
    } else el.textContent = `Player time ${clock(t.t)}${total ? ` / ${clock(total)}` : ''}`;
  }
  /** At the end of a clip: offer the next step, never load or advance on our own. */
  function offerNext() {
    const el = $('media-end');
    if (!el) return;
    const nx = neighbor(1);
    add(clear(el), h('span', null, 'Finished.'),
      nx ? h('button', { type: 'button', class: 'btn btn-primary btn-small', onclick: () => goStep(nx.segment_id) }, `Next: ${stepDisplayTitle(nx)} →`) : null,
      S.player.video ? h('button', { type: 'button', class: 'btn btn-small', onclick: () => { el.hidden = true; const v = S.player.video; if (v) { v.currentTime = 0; v.play().catch(() => {}); } } }, 'Replay') : null);
    el.hidden = false;
  }

  function renderMedia(seg, m) {
    const root = $('stage-media');
    const p = S.player;
    const resume = S.resume && S.resume.segId === seg.segment_id ? S.resume.t : null;
    S.resume = null;
    p.segId = seg.segment_id; p.mediaId = m.media_id; p.kind = m.kind;
    p.startS = resume !== null ? resume : (typeof seg.content.start_s === 'number' ? seg.content.start_s : (m.start_s || 0));
    const token = p.token;
    const frame = h('div', { class: 'stage-frame' });
    const foot = h('div', { class: 'stage-foot' });
    add(root, h('div', { class: 'stage', dataset: { kind: m.kind } }, frame), foot,
      h('div', { class: 'media-end', id: 'media-end', role: 'status', hidden: true }));
    const facade = (text) => add(clear(frame), h('div', { class: 'facade' }, h('h3', null, m.title), h('p', null, text)));
    const timeEl = h('span', { class: 'media-time', id: 'media-time' });

    if (m.kind === 'youtube') {
      const id = YT_ID.test(m.youtube_id || '') ? m.youtube_id : null;
      const endS = typeof seg.content.end_s === 'number' ? seg.content.end_s : (m.end_s || null);
      const watch = id ? `https://www.youtube.com/watch?v=${id}${p.startS ? `&t=${Math.floor(p.startS)}s` : ''}` : null;
      const windowText = endS ? `Suggested window ${clock(p.startS)}–${clock(endS)}` : (p.startS ? `Suggested start ${clock(p.startS)}` : 'Watch from the start');
      const load = () => {
        if (!id || token !== p.token) return;
        clear(frame);
        const relay = ytRelayOrigin();
        const startSec = Math.floor(p.startS || 0);
        let iframeSrc;
        if (relay) {
          const qp = new URLSearchParams({ v: id, start: String(startSec) });
          if (endS) qp.set('end', String(Math.floor(endS)));
          iframeSrc = `${relay}/yt-embed?${qp.toString()}`;
        } else {
          const params = new URLSearchParams({ rel: '0', playsinline: '1', enablejsapi: '1', autoplay: '1', start: String(startSec) });
          if (endS) params.set('end', String(Math.floor(endS)));
          if (/^https?:/.test(window.location.origin)) params.set('origin', window.location.origin);
          iframeSrc = `${YT_ORIGIN}/embed/${id}?${params.toString()}`;
        }
        const iframe = h('iframe', {
          referrerpolicy: 'strict-origin-when-cross-origin',
          title: m.title, loading: 'lazy',
          allow: 'accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share',
          allowfullscreen: true,
          src: iframeSrc,
        });
        if (!relay) {
          iframe.addEventListener('load', () => {
            // Ask the embed to report its playhead; harmless if it never answers.
            try { iframe.contentWindow.postMessage(JSON.stringify({ event: 'listening', id: 1, channel: 'widget' }), YT_ORIGIN); } catch { /* cross-origin frame not ready */ }
          });
        }
        p.frame = iframe;
        p.relayOrigin = relay;
        p.loaded = true;
        add(frame, iframe);
        if (voice) voice.check();
        updateMediaTime();
      };
      // Nothing is requested from the video host until the learner asks.
      add(frame, h('div', { class: 'facade' },
        h('span', { class: 'play-glyph', 'aria-hidden': 'true' }),
        h('h3', null, m.title),
        h('p', null, [m.speaker || m.credit, windowText].filter(Boolean).join(' · ')),
        id ? h('button', { type: 'button', class: 'btn', onclick: load }, 'Load video player') : h('p', null, 'This source has no embeddable video id.'),
        id ? h('p', { class: 'facade-note' }, 'Loading the player contacts YouTube.') : null,
        watch ? extLink(watch, 'Open on YouTube ↗') : null));
      add(foot, timeEl, h('span', null, m.window_verified === false ? `${windowText} · a suggestion, not a verified timestamp` : windowText),
        h('span', { class: 'spacer' }), watch ? extLink(watch, 'Open on YouTube ↗') : null);
    } else if (m.kind === 'manim') {
      if (!S.lecture.media_available[m.media_id]) {
        facade('This animation is not bundled with the installed course. Its narration is in the transcript below.');
      } else {
        const video = h('video', { controls: true, playsinline: true, preload: 'metadata', 'aria-label': m.title });
        video.addEventListener('timeupdate', updateMediaTime);
        video.addEventListener('loadedmetadata', updateMediaTime);
        video.addEventListener('ended', offerNext);
        video.addEventListener('play', () => { const end = $('media-end'); if (end) end.hidden = true; if (voice) voice.check(); });
        add(frame, video);
        p.video = video;
        mediaUrl(m.file).then((url) => {
          if (token !== p.token) return;
          video.src = url;
          if (p.startS) video.addEventListener('loadedmetadata', () => { video.currentTime = p.startS; }, { once: true });
        }).catch(() => {
          if (token !== p.token) return;
          p.video = null;
          facade('The animation could not be loaded. Its narration is in the transcript below.');
        });
      }
      add(foot, timeEl, (m.chapters || []).length ? h('div', { class: 'chapters', role: 'group', 'aria-label': 'Chapters' }, m.chapters.map((c) => h('button', {
        type: 'button', class: 'chapter',
        onclick: () => { if (p.video && token === p.token) { p.video.currentTime = c.t_s; p.video.play().catch(() => {}); } },
      }, `${clock(c.t_s)} ${c.title}`))) : null);
    } else {
      const img = h('img', { alt: m.alt || m.title, tabindex: '0', role: 'button', 'aria-label': `${m.title}. Enlarge.` });
      const openBox = () => openLightbox(m, img.src);
      img.addEventListener('click', openBox);
      img.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openBox(); } });
      add(frame, img);
      if (S.lecture.media_available[m.media_id]) {
        mediaUrl(m.file).then((url) => { if (token === p.token) img.src = url; }).catch(() => {
          if (token === p.token) facade(m.alt || 'The diagram could not be loaded.');
        });
      } else facade(m.alt || 'This diagram is not bundled with the installed course.');
      add(foot, h('span', null, m.title), h('span', { class: 'spacer' }),
        h('button', { type: 'button', class: 'chapter', onclick: openBox }, 'Enlarge'));
    }
    updateMediaTime();
  }

  function openLightbox(m, src) {
    const dlg = $('lightbox');
    add(clear(dlg), h('figure', { style: 'margin:0' },
      h('div', { class: 'dlg-head' }, h('h2', null, m.title),
        h('button', { type: 'button', class: 'btn btn-small', onclick: () => dlg.close() }, 'Close')),
      src ? h('img', { src, alt: m.alt || m.title }) : null,
      h('figcaption', null, m.alt || '')));
    dlg.showModal();
  }

  // ---------------------------------------------------------------------
  // The step cursor: outline, Prev / Next, optional reviews
  // ---------------------------------------------------------------------
  /** Optional reviews anchored at a step. They are never numbered with the authored steps. */
  function reviewsFor(i) {
    const tl = S.lecture.timeline;
    const slot = tl.segments[i] || { before: [], after: [] };
    const last = i === Math.max(0, steps().length - 1);
    const ids = [...(i === 0 ? tl.start : []), ...slot.before, ...slot.after, ...(last ? tl.end : [])];
    return ids.map(opById).filter((o) => o && (o.status === 'active' || o.status === 'completed'));
  }
  function anchorIndex(opId) {
    const tl = S.lecture.timeline;
    if (tl.start.includes(opId)) return 0;
    const i = tl.segments.findIndex((s) => s && (s.before.includes(opId) || s.after.includes(opId)));
    return i >= 0 ? i : Math.max(0, steps().length - 1);
  }

  function goStep(id, { checkpoint = true, focus = true } = {}) {
    const seg = segmentById(id);
    if (!seg) return;
    if (NARROW.matches) toggleOutline(false, { restoreFocus: false });
    if (id === S.segmentId && !S.detour) return;
    endToday();
    saveScroll();
    flushStudyTime({ force: true });
    S.segmentId = id;
    markSegmentVisitedLocal(S.lectureId, id);
    S.detour = null; S.resume = null; S.timerEnd = 0; S.timerSeg = null;
    renderStep();
    setScroll(S.scroll.get(id) || 0);
    if (focus && $('step-title')) $('step-title').focus({ preventScroll: true });
    // A position checkpoint, not completion; failures here are not worth interrupting for.
    if (checkpoint) checkpointPosition(S.lectureId, id);
  }
  /**
   * Saves where the learner is. Only the Studio does this; the Companion never
   * moves the shared cursor. The reply is not used to advance S.version: the
   * same server version may carry changes this pane has not read yet.
   */
  function checkpointPosition(lectureId, segmentId) {
    if (VIEW === 'companion' || !lectureId || !segmentId) return;
    api('/api/progress/update', { lecture_id: lectureId, segment_id: segmentId, series_id: S.seriesId }).catch(() => {});
  }

  function openReview(ids, { start = false, returnId = null } = {}) {
    if (!ids.length || !S.lecture) return;
    const t = playerTime();
    saveScroll();
    S.resume = t && t.kind === 'playhead' && (!returnId || returnId === S.segmentId) ? { segId: S.segmentId, t: t.t } : null;
    S.detour = { ids, started: start, returnId: returnId || S.segmentId };
    renderStep();
    setScroll(0);
    $('step-title').focus({ preventScroll: true });
  }
  function closeReview() {
    if (!S.detour) return;
    const back = S.detour.returnId;
    S.detour = null;
    if (back && back !== S.segmentId && segmentById(back)) { goStep(back); return; }
    renderStep();
    setScroll(S.scroll.get(S.segmentId) || 0);
    $('step-title').focus({ preventScroll: true });
  }
  /** Opens the review that holds one overlay item, at the step it is anchored to. */
  function showOp(opId) {
    for (const d of [$('detail-dialog'), $('lecture-dialog')]) if (d.open) d.close();
    if (!opById(opId)) return;
    const prevSeg = VIEW !== 'companion' && S.layout === 'lecture' ? S.segmentId : null;
    if (VIEW !== 'companion') setLayout('lecture');
    if (!steps().length) { renderStep(); return; }
    const i = anchorIndex(opId);
    if (steps()[i].segment_id !== S.segmentId) goStep(steps()[i].segment_id, { checkpoint: false, focus: false });
    const ids = reviewsFor(i).filter((o) => o.status === 'active').map((o) => o.op_id);
    openReview(ids.includes(opId) ? ids : [opId], { start: true, returnId: prevSeg || steps()[i].segment_id });
  }

  const drawerInertTargets = () => [document.querySelector('.topbar'), $('banner'), $('workspace'), $('outline-resizer')].filter(Boolean);
  const isDrawerOpen = () => Boolean($('lesson') && NARROW.matches && $('lesson').dataset.drawer === 'open' && !document.querySelector('dialog[open]'));
  function setDrawerInert(on) {
    const outline = $('outline');
    if (outline) {
      if (on) { outline.setAttribute('role', 'dialog'); outline.setAttribute('aria-modal', 'true'); }
      else { outline.removeAttribute('role'); outline.removeAttribute('aria-modal'); }
    }
    for (const node of drawerInertTargets()) {
      node.inert = on;
      if (on) node.setAttribute('inert', '');
      else node.removeAttribute('inert');
    }
  }
  function focusableIn(root) {
    return [...root.querySelectorAll('button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])')]
      .filter((el) => !el.hidden && !el.closest('[hidden]'));
  }
  function toggleOutline(force, { restoreFocus = true } = {}) {
    const el = $('lesson');
    if (!el) return;
    if (!NARROW.matches && S.focus !== 'off' && force !== false) {
      el.dataset.outline = 'open';
      try { window.sessionStorage.setItem('ls.outline', 'open'); } catch { /* optional */ }
      setFocus('off');
      return;
    }
    const attr = NARROW.matches ? 'drawer' : 'outline';
    const wasOpen = el.dataset[attr] === 'open';
    const open = typeof force === 'boolean' ? force : !wasOpen;
    if (NARROW.matches && open && !wasOpen) S.drawerOpener = document.activeElement;
    el.dataset[attr] = open ? 'open' : 'closed';
    if (NARROW.matches) setDrawerInert(open);
    else setDrawerInert(false);
    syncOutlineToggle();
    if (!NARROW.matches) { try { window.sessionStorage.setItem('ls.outline', open ? 'open' : 'closed'); } catch { /* optional */ } }
    if (open && NARROW.matches) {
      const cur = $('outline').querySelector('[aria-current="step"]') || focusableIn($('outline'))[0];
      if (cur) cur.focus();
    } else if (!open && wasOpen && NARROW.matches && restoreFocus) {
      const back = $('outline-toggle') || (S.drawerOpener && S.drawerOpener.isConnected ? S.drawerOpener : null);
      S.drawerOpener = null;
      if (back && !back.disabled) back.focus();
    }
  }
  function syncOutlineToggle() {
    const el = $('lesson');
    const btn = $('outline-toggle');
    if (!el || !btn) return;
    const open = NARROW.matches ? el.dataset.drawer === 'open' : S.focus === 'off' && el.dataset.outline === 'open';
    btn.setAttribute('aria-expanded', String(open));
  }
  NARROW.addEventListener('change', () => {
    if (!$('lesson')) return;
    const wasOpen = $('lesson').dataset.drawer === 'open';
    $('lesson').dataset.drawer = 'closed';
    setDrawerInert(false);
    syncOutlineToggle();
    if (wasOpen) { const b = $('outline-toggle'); if (b) b.focus(); }
  });
  $('outline-scrim').addEventListener('click', () => toggleOutline(false));
  document.addEventListener('keydown', (e) => {
    if (!isDrawerOpen()) return;
    if (e.key === 'Escape') { e.preventDefault(); toggleOutline(false); return; }
    if (e.key === 'Tab') {
      const list = focusableIn($('outline'));
      if (!list.length) { e.preventDefault(); return; }
      const first = list[0];
      const last = list[list.length - 1];
      const active = document.activeElement;
      if (e.shiftKey) {
        if (active === first || !$('outline').contains(active)) { e.preventDefault(); last.focus(); }
      } else if (active === last || !$('outline').contains(active)) {
        e.preventDefault(); first.focus();
      }
    }
  });

  function setFocus(v) {
    S.focus = v;
    $('lesson').dataset.focus = v;
    for (const b of document.querySelectorAll('#focus-control button')) b.setAttribute('aria-pressed', String(b.dataset.focus === v));
    if (v === 'notes') pauseMedia();
    syncOutlineToggle();
  }

  /** Pointer and keyboard resizing of a boundary. Sizes are CSS variables, so content is never re-rendered. */
  function dragResize(handle, apply) {
    handle.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      handle.setPointerCapture(e.pointerId);
      const move = (ev) => apply({ x: ev.clientX, y: ev.clientY });
      const up = () => { handle.removeEventListener('pointermove', move); handle.removeEventListener('pointerup', up); handle.removeEventListener('pointercancel', up); };
      handle.addEventListener('pointermove', move);
      handle.addEventListener('pointerup', up);
      handle.addEventListener('pointercancel', up);
    });
    handle.addEventListener('keydown', (e) => {
      const d = { ArrowLeft: -16, ArrowUp: -24, ArrowRight: 16, ArrowDown: 24 }[e.key];
      if (!d) return;
      e.preventDefault();
      apply({ delta: d });
    });
  }
  dragResize($('outline-resizer'), ({ x, delta }) => {
    const el = $('lesson');
    const cur = $('outline').getBoundingClientRect().width;
    const w = delta ? cur + delta : x - el.getBoundingClientRect().left;
    const clamped = Math.round(Math.max(220, Math.min(460, w)));
    el.style.setProperty('--outline-w', `${clamped}px`);
    $('outline-resizer').setAttribute('aria-valuenow', String(clamped));
  });

  function buildLessonShell() {
    if ($('step-title')) return;
    const focusBtn = (v, label) => h('button', {
      type: 'button', 'aria-pressed': 'false', dataset: { focus: v }, title: `Show only the ${label.toLowerCase()}. Press again to bring everything back.`,
      onclick: () => setFocus(S.focus === v ? 'off' : v),
    }, label);
    add($('workspace'), h('div', { class: 'lesson-col' },
      h('div', { class: 'step-bar' },
        h('button', { type: 'button', class: 'btn btn-small', id: 'outline-toggle', 'aria-expanded': 'false', 'aria-controls': 'outline', onclick: toggleOutline }, icon('outline', ''), h('span', null, 'Outline')),
        h('span', { class: 'step-pos', id: 'step-pos' }),
        h('span', { class: 'spacer' }),
        h('div', { class: 'seg-control focus-control', role: 'group', 'aria-label': 'Focus', id: 'focus-control' },
          h('span', { class: 'focus-label', 'aria-hidden': 'true' }, 'Focus'), focusBtn('stage', 'Stage'), focusBtn('notes', 'Notes'))),
      h('div', { class: 'today measure', id: 'today-slot', role: 'region', 'aria-label': 'Today', hidden: true }),
      h('div', { class: 'sup-banner measure', id: 'sup-banner', hidden: true }),
      h('header', { class: 'step-head measure' },
        h('h1', { class: 'step-title', id: 'step-title', tabindex: '-1' }),
        h('div', { class: 'step-meta', id: 'step-meta' })),
      h('div', { class: 'teacher measure', id: 'teacher-line', hidden: true }),
      h('section', { class: 'stage-area', id: 'stage-area', 'aria-label': 'Current activity', onpointerdown: () => { if (S.today) markTodaySeen(); } },
        h('div', { id: 'stage-media' }),
        h('div', { class: 'stage-resizer', id: 'stage-resizer', role: 'separator', 'aria-orientation': 'horizontal', 'aria-label': 'Resize the stage', 'aria-valuemin': '160', 'aria-valuemax': '900', 'aria-valuenow': '400', tabindex: '0', hidden: true }),
        h('div', { class: 'stage-body measure', id: 'stage-body' })),
      h('div', { class: 'teacher measure', id: 'teacher-after', hidden: true }),
      voice ? h('div', { class: 'voice-strip measure', id: 'voice-strip', hidden: true, onclick: () => voice.interrupt() },
        h('strong', { id: 'voice-state', role: 'status' }), h('span', { id: 'voice-text' }), h('span', { id: 'voice-actions' })) : null,
      h('form', { class: 'reply measure', id: 'reply-slot', onsubmit: sendReply },
        h('input', { type: 'text', id: 'reply-text', maxlength: '4000', autocomplete: 'off', enterkeyhint: 'send', placeholder: 'Reply or ask…', 'aria-label': 'Reply or ask', title: 'Saved to your study plan, pinned to this step.', dataset: { fk: 'reply-text' } }),
        h('button', { type: 'submit', class: 'btn', dataset: { fk: 'reply-send' } }, 'Send'),
        talkButton('talk-reply')),
      h('nav', { class: 'step-nav measure', id: 'step-nav', 'aria-label': 'Step navigation' }),
      h('div', { class: 'measure', id: 'ask-slot' }),
      h('div', { class: 'measure', id: 'ask-status' }),
      h('section', { class: 'details measure', id: 'details', 'aria-labelledby': 'details-title' })));
    dragResize($('stage-resizer'), ({ y, delta }) => {
      const stage = document.querySelector('#stage-media .stage');
      if (!stage) return;
      const r = stage.getBoundingClientRect();
      const hgt = delta ? r.height + delta : y - r.top;
      const maxH = Math.max(240, window.innerHeight - 120);
      const clamped = Math.round(Math.max(160, Math.min(maxH, hgt)));
      $('stage-area').style.setProperty('--stage-h', `${clamped}px`);
      $('stage-resizer').setAttribute('aria-valuemax', String(Math.round(maxH)));
      $('stage-resizer').setAttribute('aria-valuenow', String(clamped));
    });
    let saved = null;
    try { saved = window.sessionStorage.getItem('ls.outline'); } catch { saved = null; }
    $('lesson').dataset.outline = saved === 'closed' ? 'closed' : 'open';
    syncOutlineToggle();
  }

  /** Consecutive steps that serve the same learning objective. */
  function outlineGroups() {
    const groups = [];
    let key = null;
    steps().forEach((seg, i) => {
      let k = seg.kind === 'recap' ? 'wrap' : seg.kind === 'break' ? key : (seg.objective_ids && seg.objective_ids[0]) || key;
      if (!k) k = 'intro';
      if (!groups.length || k !== key) { groups.push({ key: k, items: [] }); key = k; }
      groups[groups.length - 1].items.push({ seg, i });
    });
    return groups;
  }

  function renderOutline() {
    const root = $('outline');
    const b = base();
    if (!root || !b) return;
    const old = root.querySelector('.ol-scroll');
    const top = old ? old.scrollTop : 0;
    const all = steps();
    const done = all.filter((s) => isDone(s.segment_id)).length;
    const visitedOnly = all.filter((s) => !isDone(s.segment_id) && isVisited(s.segment_id)).length;
    const mins = all.reduce((n, s) => n + (s.duration_min || 0), 0);
    const lecTimeS = S.lecture.time_spent_s || 0;
    const scroll = h('div', { class: 'ol-scroll' });
    for (const g of outlineGroups()) {
      const obj = b.objectives.find((o) => o.objective_id === g.key) || null;
      const title = obj ? goalLabel(obj) : g.key === 'wrap' ? 'Wrap up' : 'Start here';
      const gDone = g.items.filter(({ seg }) => isDone(seg.segment_id)).length;
      const gVisited = g.items.filter(({ seg }) => isVisited(seg.segment_id)).length;
      const gAllDone = g.items.length > 0 && gDone === g.items.length;
      const gMin = g.items.reduce((n, { seg }) => n + (seg.duration_min || 0), 0);
      add(scroll, h('div', { class: 'ol-group', dataset: { status: gAllDone ? 'done' : gVisited > 0 ? 'visited' : 'unvisited' } },
        h('div', { class: 'ol-goal', title: obj ? plain(obj.text) : null },
          h('span', null, title),
          h('span', { class: 'ol-goal-status' },
            gAllDone ? icon('check', 'ol-check') : (gVisited > 0 ? h('span', { class: 'ol-visited', title: 'Section visited', 'aria-hidden': 'true' }) : null),
            h('span', { class: 'ol-goal-meta' }, `${gDone}/${g.items.length} · ${gMin} min`))),
        h('ol', { class: 'ol-list' }, g.items.map(({ seg, i }) => {
          const cur = seg.segment_id === S.segmentId;
          const isDoneNow = isDone(seg.segment_id);
          const isVisitedNow = isVisited(seg.segment_id);
          const st = isDoneNow ? 'done' : isVisitedNow ? 'visited' : 'unvisited';
          const locked = isPredictionGated(seg);
          const label = stepDisplayTitle(seg);
          const li = h('li', null, h('button', {
            type: 'button', class: 'ol-step', 'aria-current': cur ? 'step' : null,
            dataset: { seg: seg.segment_id, done: String(isDoneNow), visited: String(isVisitedNow), status: st, locked: String(locked) },
            'aria-label': `Step ${i + 1}, ${KIND_LABEL[seg.kind] || seg.kind}: ${label}. ${seg.duration_min} minutes${isDoneNow ? ', done' : isVisitedNow ? ', visited' : ''}.`,
            onclick: () => goStep(seg.segment_id),
          },
          h('span', { class: 'ol-num' }, String(i + 1)), icon(seg.kind),
          h('span', { class: 'ol-title' }, label),
          h('span', { class: 'ol-dur' },
            isDoneNow ? icon('check', 'ol-check') : (isVisitedNow ? h('span', { class: 'ol-visited', title: 'Visited', 'aria-hidden': 'true' }) : null),
            `${seg.duration_min} min`)));
          const ops = reviewsFor(i);
          const active = ops.filter((o) => o.status === 'active');
          if (active.length) {
            add(li, h('button', {
              type: 'button', class: 'ol-review', 'aria-current': cur && S.detour ? 'true' : null,
              title: 'Optional review. It is not one of the authored steps.',
              onclick: () => { if (!cur) goStep(seg.segment_id, { focus: false }); openReview(active.map((o) => o.op_id)); },
            }, `+${sumMin(active)} min review`));
          } else if (ops.length) add(li, h('span', { class: 'ol-review-done' }, 'Review done'));
          return li;
        }))));
    }
    if (!all.length) add(scroll, h('p', { class: 'empty' }, 'This lecture is planned. Its steps appear here once it is available.'));
    add(clear(root),
      h('div', { class: 'ol-head' }, h('h2', null, 'Outline'), h('span', { class: 'spacer' }),
        h('button', { type: 'button', class: 'btn btn-small btn-ghost', 'aria-label': 'Close outline', onclick: () => toggleOutline(false) }, icon('close', ''))),
      h('p', { class: 'ol-sum' }, all.length ? `${done}/${all.length} done${visitedOnly ? ` · ${visitedOnly} visited` : ''} · ${mins} min` : 'Planned lecture',
        lecTimeS >= 1 ? h('span', { id: 'ol-time-spent' }, ` · ${formatDuration(lecTimeS)} spent`) : h('span', { id: 'ol-time-spent' }),
        S.lecture.added_min ? h('span', { class: 'ol-extra' }, ` · +${S.lecture.added_min} min optional review`) : null),
      scroll,
      h('div', { class: 'ol-foot' },
        h('button', { type: 'button', class: 'btn btn-small', onclick: openMaterials }, 'All lecture materials'),
        S.seriesId ? h('button', { type: 'button', class: 'btn btn-small btn-ghost', id: 'outline-evolve-btn', dataset: { fk: 'outline-evolve' }, onclick: () => openEvolveCourseModal(S.seriesId) }, 'Update / Evolve course') : null));
    scroll.scrollTop = top;
  }

  // ---------------------------------------------------------------------
  // Overlay items (reviews, checks, notes…) and quizzes
  // ---------------------------------------------------------------------
  function opTitle(op) {
    const p = op.payload || {};
    return p.title || p.prompt || p.note_md || p.reason_md || OP_LABEL[op.type] || op.type;
  }

  const PAPER_HOSTS = new Set([
    'openreview.net',
    'aclanthology.org',
    'proceedings.mlr.press',
    'proceedings.neurips.cc',
    'papers.nips.cc',
    'doi.org',
  ]);
  const MAX_PDF_BYTES = 50 * 1024 * 1024;
  function isArxivRef(val) {
    const s = String(val || '').trim();
    if (!s) return false;
    if (/^(?:arxiv:)?(?:\d{4}\.\d{4,5}(?:v\d+)?|[a-z-]+(?:\.[a-z]{2})?\/\d{7}(?:v\d+)?)$/i.test(s)) return true;
    try {
      const u = new URL(s);
      const host = u.hostname.toLowerCase();
      return (u.protocol === 'https:' || u.protocol === 'http:') && (host === 'arxiv.org' || host.endsWith('.arxiv.org'));
    } catch { return false; }
  }
  function isExplicitPdfUrl(val) {
    const s = String(val || '').trim();
    if (!s) return false;
    try {
      const u = new URL(s);
      if (u.protocol !== 'https:' && u.protocol !== 'http:') return false;
      const path = u.pathname.toLowerCase();
      return path.endsWith('.pdf') || (u.hostname.toLowerCase() === 'openreview.net' && path === '/pdf');
    } catch { return false; }
  }
  function derivePdfUrl(val) {
    const s = String(val || '').trim();
    if (!s) return null;
    try {
      const u = new URL(s);
      if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
      const host = u.hostname.toLowerCase();
      const path = u.pathname;
      if (host === 'openreview.net') {
        const id = u.searchParams.get('id');
        if (id && (path === '/forum' || path === '/pdf')) {
          return `https://openreview.net/pdf?id=${encodeURIComponent(id)}`;
        }
      }
      if (host === 'aclanthology.org' && /^\/[A-Za-z0-9._-]+\/?$/.test(path)) {
        const slug = path.replace(/^\/+|\/+$/g, '');
        if (slug && !slug.toLowerCase().endsWith('.pdf')) {
          return `https://aclanthology.org/${slug}.pdf`;
        }
      }
      return null;
    } catch { return null; }
  }
  function isPaperUrl(val) {
    const s = String(val || '').trim();
    if (!s) return false;
    if (isArxivRef(s) || isExplicitPdfUrl(s)) return true;
    try {
      const u = new URL(s);
      if (u.protocol !== 'https:' && u.protocol !== 'http:') return false;
      const host = u.hostname.toLowerCase();
      for (const ph of PAPER_HOSTS) {
        if (host === ph || host.endsWith(`.${ph}`)) return true;
      }
      return false;
    } catch { return false; }
  }
  function recommendedSectionForSegment(seg, resource = null) {
    if (!seg || typeof seg !== 'object') return null;
    const explicit = seg.content && typeof seg.content.section === 'string' ? seg.content.section.trim() : '';
    if (explicit) return explicit;
    const propIds = Array.isArray(seg.proposition_ids) ? seg.proposition_ids
      : (seg.content && Array.isArray(seg.content.proposition_ids) ? seg.content.proposition_ids : []);
    if (!propIds.length) return null;
    const want = new Set(propIds);
    const pool = [
      ...(Array.isArray(S.props && S.props.items) ? S.props.items : []),
      ...(S.course && S.course.concept_graph && Array.isArray(S.course.concept_graph.propositions) ? S.course.concept_graph.propositions : []),
    ];
    const normArxiv = (v) => String(v || '').trim().replace(/^arxiv:/i, '').replace(/v\d+$/i, '').toLowerCase();
    const resArxiv = resource && resource.arxiv_id ? normArxiv(resource.arxiv_id) : '';
    const resUrl = resource && resource.url ? String(resource.url).trim() : '';
    let fallbackSec = null;
    for (const p of pool) {
      if (!p || !want.has(p.proposition_id) || !Array.isArray(p.citations)) continue;
      for (const c of p.citations) {
        const sec = c && typeof c.section === 'string' ? c.section.trim() : '';
        if (!sec) continue;
        if ((resArxiv && c.arxiv_id && normArxiv(c.arxiv_id) === resArxiv) || (resUrl && c.url && String(c.url).trim() === resUrl)) {
          return sec;
        }
        if (!fallbackSec) fallbackSec = sec;
      }
    }
    return fallbackSec;
  }

  function isPaperResource(r) {
    if (!r || typeof r !== 'object') return false;
    if (r.kind === 'paper' || (typeof r.arxiv_id === 'string' && r.arxiv_id.trim())) return true;
    return isPaperUrl(r.pdf_url) || isPaperUrl(r.url);
  }
  function resourceList(resources, ctx = null) {
    if (!resources || !resources.length) return null;
    return h('ul', { class: 'res-list' }, resources.map((r) => h('li', null,
      h('span', { class: 'badge', dataset: { sev: 'quiet' } }, r.kind || 'link'),
      r.url ? extLink(r.url, r.title || r.url) : h('span', null, r.title || r.resource_id || ''),
      isPaperResource(r) ? h('button', {
        type: 'button', class: 'btn btn-small btn-ghost',
        dataset: { act: 'read-paper', resource: r.resource_id || '' },
        onclick: () => openPaperFromRef({
          arxiv_id_or_url: r.arxiv_id || undefined,
          pdf_url: r.pdf_url || undefined,
          url: r.url || undefined,
          title: r.title || undefined,
          series_id: S.seriesId || undefined,
          lecture_id: (ctx && ctx.lectureId) || S.lectureId || undefined,
          segment_id: (ctx && ctx.segmentId) || S.segmentId || undefined,
          resource_id: r.resource_id || undefined,
          recommended_section: (ctx && ctx.recommendedSection) || undefined,
          concept_ids: (ctx && ctx.conceptIds) || undefined,
        }),
      }, 'Read in Paper Reader') : null,
      r.verified === false ? h('span', { class: 'muted small' }, '(suggested by the tutor, not from the reviewed course list)') : null)));
  }
  /** Repaints the lecture detail sheet, if one is open, in the view it was opened in. */
  function reopenDetail() { if (S.detailLecture) openLectureDetail(S.detailLecture, S.detailView); }
  /**
   * Runs a version-checked change. `expected_version` is the version on screen;
   * the reply never moves it. On a stale version the newer state is read in
   * full and the change is retried once against what is then on screen.
   */
  async function versionedMutate(body) {
    const run = () => api('/api/overlay/mutate', { ...body, expected_version: S.version, series_id: S.seriesId });
    try {
      await run();
      return true;
    } catch (e) {
      if (e.code !== 'stale_version') { toast(errorText(e)); return false; }
      await sync({ force: true });
      try { await run(); return true; } catch (e2) { toast(errorText(e2)); return false; }
    }
  }
  async function mutateOp(lectureId, opId, action) {
    const ok = await versionedMutate({ action, lecture_id: lectureId, op_id: opId });
    await sync({ force: true });
    reopenDetail();
    return ok;
  }
  /** Dismiss, restore (also reopens a completed lesson) or complete a supplemental lesson. */
  async function mutateSupplemental(lessonId, action) {
    const here = isSupplemental() && lessonId === S.lectureId;
    const anchor = here ? S.lecture.anchor_lecture_id : null;
    const ok = await versionedMutate({ action, lesson_id: lessonId });
    // Dismissing the lesson that is open returns the learner to the lecture it was anchored to.
    if (ok && action === 'dismiss' && here && S.lectureId === lessonId) {
      const keepLayout = S.layout !== 'lecture';
      const back = anchor && lectureMeta(anchor) ? anchor : fallbackLectureId(S.course, lessonId);
      if (back && await studyLecture(back, { keepLayout })) {
        toast(keepLayout
          ? 'Lesson dismissed. It can be restored from the audit log below.'
          : `Lesson dismissed. You are back in ${back}. It can be restored from Gaps & Roadmap.`);
      }
    }
    await sync({ force: true });
    reopenDetail();
    return ok;
  }
  /**
   * One answerable question. `key` identifies it across re-renders so a
   * selected choice and the latest verdict survive live refreshes.
   */
  function quizCard({ key, lectureId, quizId, opId, rev, propositionId, conceptId, type, prompt, choices, result, badges, footer, unCued, conceptTitleOnReveal, onSubmitted }) {
    const last = S.quizLast.get(key) || null;
    const res = last || result || null;
    const solved = Boolean(res && res.correct);
    const busy = S.quizBusy.has(key);
    const pick = S.quizPick.has(key) ? S.quizPick.get(key) : (res && !solved && res.last_answer !== undefined ? null : null);
    const conf = S.quizConf.get(key) || null;
    const reasoning = S.quizReason.get(key) || '';
    const card = h('article', { class: 'card quiz', dataset: { quiz: key } });
    add(card, h('div', { class: 'row', style: 'margin-bottom:8px' }, badges || null));
    const fs = h('fieldset', { disabled: solved || busy });
    add(fs, h('legend', { class: 'prompt' }, inline(prompt, h('span'))));
    let submit;
    const submitNow = async () => {
      const value = S.quizPick.get(key);
      if (value === undefined || value === null || value === '' || S.quizBusy.has(key)) return;
      const body = { attempt_id: uuid(), lecture_id: lectureId, quiz_id: quizId, series_id: S.seriesId };
      if (opId) body.op_id = opId;
      // A supplemental lesson can be updated in place; the revision lets the backend refuse an answer to the old question.
      if (Number.isInteger(rev)) body.content_rev = rev;
      if (propositionId) body.proposition_id = propositionId;
      const chosenConf = S.quizConf.get(key) || null;
      const chosenReason = (S.quizReason.get(key) || '').trim();
      if (chosenConf) body.confidence = chosenConf;
      if (chosenReason) body.reasoning_md = chosenReason;
      if (type === 'numeric') {
        const n = Number(String(value).replace(/,/g, ''));
        if (!Number.isFinite(n)) { toast('Enter a number.'); return; }
        body.answer = n;
      } else body.answer_index = value;
      S.quizBusy.add(key);
      submit.disabled = true;
      let out = null;
      try {
        out = await api('/api/quiz/submit', body);
        S.quizLast.set(key, { ...out, last_answer: type === 'numeric' ? body.answer : body.answer_index, submitted_confidence: chosenConf, submitted_reasoning: chosenReason });
        if (out.correct) {
          S.quizPick.delete(key);
          S.quizConf.delete(key);
          S.quizReason.delete(key);
        }
      } catch (e) {
        // The question changed underneath this card: forget the pick and the verdict that belonged to the old one.
        if (e.code === 'stale_question') { S.quizPick.delete(key); S.quizLast.delete(key); S.quizConf.delete(key); S.quizReason.delete(key); }
        toast(errorText(e));
      } finally {
        S.quizBusy.delete(key);
      }
      await sync({ force: true });
      if (out && !opId && lectureId === S.lectureId) voiceGraded(quizId, out);
      if (onSubmitted && out) await onSubmitted(out);
      reopenDetail();
    };
    if (type === 'numeric') {
      const input = h('input', {
        class: 'num-input', type: 'text', inputmode: 'decimal', 'aria-label': 'Your answer', dataset: { fk: `${key}:num` },
        value: pick !== null && pick !== undefined ? String(pick) : (solved && res.correct_answer !== undefined ? String(res.correct_answer) : ''),
        oninput: (e) => { S.quizPick.set(key, e.target.value); submit.disabled = !e.target.value.trim(); },
        onkeydown: (e) => { if (e.key === 'Enter') { e.preventDefault(); submitNow(); } },
      });
      add(fs, input);
    } else {
      const group = h('div', { class: 'choices' });
      (choices || []).forEach((text, i) => {
        let state = null;
        if (res && res.correct_index === i && (solved || res.correct === false)) state = solved ? 'correct' : null;
        if (res && res.correct === false && res.last_answer === i) state = 'wrong';
        if (solved && res.correct_index === i) state = 'correct';
        const radio = h('input', {
          type: 'radio', name: `q-${key}`, value: String(i), checked: pick === i || (solved && res.correct_index === i),
          dataset: { fk: `${key}:${i}` },
          onchange: () => { S.quizPick.set(key, i); submit.disabled = false; },
        });
        add(group, h('label', { class: 'choice', dataset: state ? { state } : {} }, radio, inline(text, h('span'))));
      });
      add(fs, group);
    }
    if (!solved && !busy) {
      const pillsWrap = h('span');
      const renderPills = () => add(clear(pillsWrap), confidencePills({
        value: S.quizConf.get(key) || null,
        fkPrefix: `${key}:conf`,
        onChange: (next) => {
          if (next) S.quizConf.set(key, next); else S.quizConf.delete(key);
          renderPills();
        },
      }));
      renderPills();
      const reasonTa = h('textarea', {
        class: 'quiz-reasoning', maxlength: '600', rows: '2',
        'aria-label': 'Think out loud (optional)',
        placeholder: 'Think out loud (optional) — briefly explain your reasoning…',
        dataset: { fk: `${key}:reason` },
        oninput: (e) => { S.quizReason.set(key, e.target.value); },
      });
      reasonTa.value = reasoning;
      add(fs, h('div', { class: 'quiz-meta-inputs' },
        h('div', { class: 'conf-row' }, h('span', null, 'Confidence (optional):'), pillsWrap),
        reasonTa));
    }
    add(card, fs);
    if (res) {
      add(card, h('div', { class: 'verdict', dataset: { ok: String(Boolean(res.correct)) }, role: 'status' },
        h('strong', null, res.correct ? 'Correct.' : 'Not quite.'),
        inline(res.explanation || '', h('span')),
        !res.correct && type === 'numeric' && res.correct_answer !== undefined ? h('span', null, ` Expected ${res.correct_answer}.`) : null,
        unCued && conceptTitleOnReveal ? h('div', { class: 'fsrs-reveal' }, h('span', { class: 'chip chip-accent' }, `Concept: ${conceptTitleOnReveal}`)) : null));
      const isHighConfMiss = Boolean(res.high_confidence_misconception || (res.correct === false && (res.confidence === 'high' || res.submitted_confidence === 'high') && res.misconception !== false && res.misconception));
      if (isHighConfMiss) {
        const reasonNote = res.submitted_reasoning || (S.quizReason.get(key) || '').trim();
        const askPrefix = `I answered “${clipText(prompt, 120)}” with high confidence and got it wrong.${reasonNote ? ` My reasoning was: “${reasonNote}”.` : ''} Where did my assumption break down?`;
        add(card, h('div', { class: 'misconception-callout', role: 'alert' },
          h('strong', null, 'High-confidence mismatch'),
          h('span', null, 'Feeling sure about a different answer is the best signal that a hidden assumption is worth unpacking now.'),
          h('div', { class: 'row' },
            h('button', {
              type: 'button', class: 'btn btn-small',
              dataset: { fk: `${key}:ask-reasoning`, act: 'ask-reasoning' },
              onclick: () => {
                const sameLecture = Boolean(lectureId && S.lectureId && lectureId === S.lectureId);
                const openBase = base();
                const isConceptRq = typeof quizId === 'string' && /\.RQ\d+$/i.test(quizId);
                const validOp = Boolean(opId && sameLecture && !isSupplemental() && opById(opId));
                const validQuiz = Boolean(!opId && quizId && sameLecture && !isConceptRq
                  && openBase && Array.isArray(openBase.quizzes) && openBase.quizzes.some((q) => q.quiz_id === quizId));
                const pinId = (validOp ? opId : null)
                  || (validQuiz ? quizId : null)
                  || (conceptId && conceptById(conceptId) ? conceptId : null);
                askFromCard(pinId ? { item_id: pinId } : null, askPrefix);
              },
            }, 'Ask tutor about my reasoning'))));
      }
    }
    submit = h('button', {
      type: 'button', class: 'btn btn-primary btn-small', disabled: solved || busy || pick === null || pick === undefined || pick === '',
      onclick: submitNow,
    }, solved ? 'Answered' : res ? 'Try again' : 'Check answer');
    card.submitNow = submitNow;
    add(card, h('div', { class: 'card-foot' }, submit,
      res && res.attempts ? h('span', { class: 'muted small' }, plural(res.attempts, 'attempt')) : null,
      h('span', { class: 'spacer' }), footer || null));
    return card;
  }

  function opActions(op, lectureId) {
    const out = [];
    const live = op.status === 'active';
    if (live && op.type !== 'insert_pop_question' && op.type !== 'add_prereq_gate') {
      out.push(h('button', { type: 'button', class: 'btn btn-small', onclick: () => mutateOp(lectureId, op.op_id, 'complete') },
        op.type === 'insert_bridge_card' || op.type === 'insert_stretch_card' ? 'Mark as read' : 'Done'));
    }
    if (live || op.status === 'overflow' || op.status === 'orphaned') {
      out.push(h('button', { type: 'button', class: 'btn btn-small btn-ghost', onclick: () => mutateOp(lectureId, op.op_id, 'dismiss') }, 'Dismiss'));
    }
    if (op.status === 'dismissed' || op.status === 'overflow') {
      out.push(h('button', { type: 'button', class: 'btn btn-small', onclick: () => mutateOp(lectureId, op.op_id, 'restore') },
        op.status === 'overflow' ? 'Add to lecture' : 'Restore'));
    }
    return out;
  }

  function originLine(op) {
    const bits = [STAGE_LABEL[op.origin.stage] || 'Added by Learning Studio'];
    if (op.origin.stage === 'local') {
      const q = S.gaps && S.gaps.audit.find((r) => r.question_id === op.origin.question_id);
      if (!q || q.provisional) bits.push('tutor review pending');
    }
    if (op.origin.source_lecture_id && op.origin.source_lecture_id !== (S.detailLecture || S.lectureId)) bits.push(`from a question in ${lectureDisplay(op.origin.source_lecture_id)}`);
    if (op.est_min) bits.push(`${op.est_min} min`);
    return h('span', { class: 'origin' }, bits.join(' · '));
  }
  function opCard(op, lectureId) {
    const p = op.payload || {};
    const statusBadge = op.status === 'active' ? null
      : h('span', { class: 'badge', dataset: { sev: op.status === 'completed' ? 'ok' : 'quiet' } },
        { completed: 'Completed', dismissed: 'Dismissed', orphaned: 'Anchor removed', overflow: 'Held for a bridge session' }[op.status] || op.status);
    const concept = p.concept_id ? h('span', { class: 'chip chip-quiet' }, conceptTitle(p.concept_id)) : null;
    const remedial = ['insert_bridge_card', 'insert_pop_question', 'add_warmup_review', 'add_prereq_gate'].includes(op.type);
    const typeBadge = h('span', { class: 'badge', dataset: { sev: op.type === 'insert_stretch_card' ? 'stretch' : remedial && ['minor', 'moderate', 'severe'].includes(op.origin.severity) ? op.origin.severity : 'primary' } },
      p.diagnostic ? 'Diagnostic check' : OP_LABEL[op.type] || op.type);
    const flash = S.flash.has(op.op_id);
    let card;
    if (op.type === 'insert_pop_question') {
      card = quizCard({
        key: quizKey(lectureId, op.op_id, op), lectureId, quizId: op.op_id, opId: op.op_id, conceptId: p.concept_id || null, type: p.type || 'mcq',
        prompt: p.prompt, choices: p.choices, result: op.result,
        badges: [typeBadge, concept, statusBadge, originLine(op)],
        footer: opActions(op, lectureId),
      });
      card.classList.add('bridge');
    } else {
      const cls = op.type === 'annotate_segment' || op.type === 'suggest_skip' ? 'card note' : op.type === 'insert_stretch_card' ? 'card stretch' : 'card bridge';
      card = h('article', { class: cls });
      add(card, h('div', { class: 'row', style: 'margin-bottom:6px' }, typeBadge, concept, statusBadge, originLine(op)));
      if (p.title) add(card, h('h3', { style: 'font-size:15px;margin-bottom:6px' }, p.title));
      const body = p.body_md || p.note_md || p.reason_md;
      if (body) add(card, md(body, 'prose compact'));
      if (op.type === 'insert_resource' && p.url) add(card, resourceList([{ title: p.title, url: p.url, kind: p.kind, verified: p.verified }]));
      if (p.resources) add(card, resourceList(p.resources));
      for (const q of op.questions || []) {
        add(card, quizCard({
          key: quizKey(lectureId, `${op.op_id}:${q.quiz_id}`, op), lectureId, quizId: q.quiz_id, opId: op.op_id, conceptId: q.concept_id || p.concept_id || null, type: q.type || 'mcq',
          prompt: q.prompt, choices: q.choices, result: q.result,
          badges: [h('span', { class: 'badge', dataset: { sev: 'quiet' } }, op.type === 'add_prereq_gate' ? 'Gate check' : 'Warm-up check')],
        }));
      }
      if (op.type === 'add_prereq_gate' && p.pass_rule) {
        add(card, h('p', { class: 'muted small' }, `Passes with ${p.pass_rule.min_correct} of ${p.pass_rule.of} correct; a miss opens the bridge here.`));
      }
      add(card, h('div', { class: 'card-foot' }, opActions(op, lectureId), h('span', { class: 'spacer' }),
        h('button', { type: 'button', class: 'btn btn-small btn-ghost', onclick: () => askAboutOp(lectureId, op) }, 'Ask about this')));
    }
    card.dataset.status = op.status;
    card.dataset.op = op.op_id;
    if (flash) card.classList.add('flash');
    return card;
  }

  function reviewOps(d) { return d.ids.map(opById).filter(Boolean); }
  function reviewTitle(d) {
    const ops = reviewOps(d);
    const c = ops.map((o) => o.payload && o.payload.concept_id).find(Boolean);
    return c ? `Review: ${conceptTitle(c)}` : (ops[0] ? clipText(opTitle(ops[0]), 80) : 'Optional review');
  }
  function reviewWhy(ops) {
    const qid = ops.map((o) => o.origin && o.origin.question_id).find(Boolean);
    const row = qid && S.gaps ? S.gaps.audit.find((r) => r.question_id === qid) : null;
    if (row && row.kind === 'question') return `Suggested because you asked “${clipText(row.question_text, 90)}”${row.provisional ? '. This is the local check; the tutor has not reviewed it yet.' : '.'}`;
    if (row) return 'Suggested after a missed check question.';
    return 'Suggested by Learning Studio from your recent questions and answers.';
  }

  // ---------------------------------------------------------------------
  // The current step: stage, navigation and details
  // ---------------------------------------------------------------------
  function splitLead(text) {
    const whole = String(text || '').replace(/\r\n?/g, '\n').trim();
    const blocks = whole.split(/\n{2,}/);
    if (!blocks[0]) return { lead: '', rest: '' };
    let n = 1;
    if (blocks.length > 1 && (/^#{1,4}\s/.test(blocks[0]) || blocks[0].length < 60) && !/^```/.test(blocks[1])) n = 2;
    const lead = blocks.slice(0, n).join('\n\n');
    // Never cut through a code fence.
    if ((lead.match(/```/g) || []).length % 2) return { lead: whole, rest: '' };
    return { lead, rest: blocks.slice(n).join('\n\n') };
  }
  const firstSentence = (text) => { const m = /^[\s\S]*?[.!?](?=\s|$)/.exec(String(text || '').trim()); return m ? m[0] : String(text || '').trim(); };
  const EX_STATES = [['not_started', 'Not started'], ['in_progress', 'In progress'], ['self_reported_done', 'Mark done']];
  const GUIDED_LABEL = 'Guided implementation spec · self-assessed';
  const TUTOR_COMMAND_LABEL = 'Suggested by the tutor — review before running in your terminal';
  /** `lecture_NN` for an authored lecture id, or null: supplemental lessons have no lab folder. */
  const labFolderOf = (lectureId) => { const m = /^L(\d{2})$/.exec(String(lectureId || '')); return m ? `lecture_${m[1]}` : null; };
  const shellQuote = (p) => (/^[\w@%+=:,./-]+$/.test(p) ? p : `'${String(p).replace(/'/g, "'\\''")}'`);
  /**
   * How an exercise can be worked on. A lab folder is offered only when it is
   * the folder of THIS lecture and it is really there; nothing falls back to
   * another lecture's lab.
   *   lab      a runnable lab folder for this lecture exists on this machine
   *   missing  the course ships a runnable lab for it, but the folder was not found here
   *   guided   an implementation spec with no starter or test files, self-assessed
   *   tutor    an exercise of a supplemental lesson, written by the tutor
   */
  function exerciseMode(ex) {
    if (isSupplemental()) return { kind: 'tutor' };
    const folder = labFolderOf(S.lectureId);
    if (ex.starter_status === 'guided_spec' || !ex.starter_file || !folder) return { kind: 'guided' };
    const lab = (S.course && S.course.host && S.course.host.lab) || {};
    // The learner's own editable copy when the installer made one, else the copy inside the mounted course.
    let root = typeof lab.lab_root === 'string' && lab.lab_root ? lab.lab_root : null;
    let own = Boolean(root);
    let legacy = false;
    if (!root && typeof lab.lab_dir === 'string') {
      // An install note written before lab_root existed names one lab folder directly.
      const m = /^(.*)[\\/](lecture_\d{2})[\\/]?$/.exec(lab.lab_dir);
      if (m && m[2] === folder) { root = m[1]; own = true; legacy = true; }
    }
    if (!root && typeof lab.course_labs_dir === 'string' && lab.course_labs_dir) root = lab.course_labs_dir;
    const listed = Array.isArray(lab.available_labs) ? lab.available_labs.includes(folder) : legacy;
    if (!root || !listed) return ex.starter_status === 'bundled_runnable' ? { kind: 'missing', folder } : { kind: 'guided' };
    return { kind: 'lab', folder, dir: `${root.replace(/[\\/]+$/, '')}/${folder}`, own };
  }
  /** "nanolm/model.py" → "nanolm": the learner's own project that a guided spec builds on. */
  const workspaceOf = (ex) => { const m = /^([A-Za-z0-9_.-]+)[\\/]/.exec(String(ex.target_module || '')); return m ? m[1] : 'project'; };

  function timerControl(seg) {
    if (S.timerSeg === seg.segment_id && S.timerEnd) {
      return [h('span', { class: 'break-timer', id: 'break-timer', role: 'timer' }, timerText()),
        h('button', { type: 'button', class: 'btn btn-small', dataset: { fk: 'timer' }, onclick: () => { S.timerEnd = 0; S.timerSeg = null; refreshStep(); } }, 'Stop timer')];
    }
    return h('button', { type: 'button', class: 'btn', dataset: { fk: 'timer' }, onclick: () => { S.timerEnd = Date.now() + seg.duration_min * 60000; S.timerSeg = seg.segment_id; refreshStep(); } }, `Start ${seg.duration_min}-min timer`);
  }
  function timerText() {
    const left = Math.max(0, Math.round((S.timerEnd - Date.now()) / 1000));
    return left ? clock(left) : 'Break over';
  }

  const PRED_KINDS = new Set(['reading', 'manim', 'diagram', 'paper']);
  const predKey = (seg) => `${S.seriesId || 'course'}:${S.lectureId || ''}:${seg ? seg.segment_id : ''}`;
  const hasPrediction = (seg) => Boolean(seg && PRED_KINDS.has(seg.kind) && seg.prediction && seg.prediction.prompt_md);
  function getPredictionRecord(seg) {
    if (!seg) return null;
    const k = predKey(seg);
    if (S.predictions.has(k)) return S.predictions.get(k);
    try {
      const raw = window.sessionStorage.getItem(`ls.pred.${k}`);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object') { S.predictions.set(k, parsed); return parsed; }
      }
    } catch { /* storage unavailable */ }
    return null;
  }
  function savePredictionRecord(seg, rec) {
    if (!seg) return;
    const k = predKey(seg);
    S.predictions.set(k, rec);
    try { window.sessionStorage.setItem(`ls.pred.${k}`, JSON.stringify(rec)); } catch { /* storage unavailable */ }
  }
  function isPredictionGated(seg) {
    if (!hasPrediction(seg)) return false;
    const rec = getPredictionRecord(seg);
    return !(rec && (rec.committed || rec.skipped));
  }
  const stepDisplayTitle = (seg) => (seg ? (isPredictionGated(seg) ? 'Prediction check' : seg.title) : '');
  function renderPredictionGate(root, seg) {
    const pred = seg.prediction;
    const k = predKey(seg);
    const rec = getPredictionRecord(seg);
    const revealed = Boolean(rec && (rec.committed || rec.skipped));
    const verb = seg.kind === 'manim' || seg.kind === 'diagram' ? 'Predict before viewing' : 'Predict before reading';
    if (!revealed) {
      const draft = S.predDraft.get(k) || '';
      const commitBtn = h('button', {
        type: 'button', class: 'btn btn-primary btn-small', id: 'pred-commit', dataset: { fk: 'pred-commit' },
        disabled: !draft.trim(),
        onclick: () => {
          const text = (S.predDraft.get(k) || '').trim();
          if (!text) return;
          savePredictionRecord(seg, { text, confidence: S.predConf.get(k) || null, committed: true, skipped: false, at: new Date().toISOString() });
          logClientAction('prediction_submit', { lecture_id: S.lectureId, segment_id: seg.segment_id, label: `Predicted on ${seg.segment_id}` });
          refreshStep();
          renderOutline();
          voiceRevealed(seg);
        },
      }, 'Commit prediction & reveal');
      const ta = h('textarea', {
        id: 'pred-input', maxlength: '2000', rows: '3', dataset: { fk: 'pred-input' },
        'aria-label': 'Your prediction',
        placeholder: 'Write your prediction first — even a rough guess helps lock in what comes next.',
        oninput: (e) => { S.predDraft.set(k, e.target.value); commitBtn.disabled = !e.target.value.trim(); },
      });
      ta.value = draft;
      const pillsWrap = h('span');
      const paintPills = () => add(clear(pillsWrap), confidencePills({
        value: S.predConf.get(k) || null,
        fkPrefix: 'pred-conf',
        onChange: (next) => { if (next) S.predConf.set(k, next); else S.predConf.delete(k); paintPills(); },
      }));
      paintPills();
      add(root,
        h('article', { class: 'prediction-card', id: 'prediction-gate', dataset: { seg: seg.segment_id, state: 'locked' } },
          h('div', { class: 'eyebrow' }, verb),
          md(pred.prompt_md, 'prose compact'),
          pred.hint_md ? disclosure(`pred-hint:${k}`, false, 'more', 'Hint', md(pred.hint_md, 'prose compact')) : null,
          ta,
          h('div', { class: 'conf-row' }, h('span', null, 'Confidence:'), pillsWrap),
          h('div', { class: 'row' },
            commitBtn,
            h('button', {
              type: 'button', class: 'linkish small', id: 'pred-skip', dataset: { fk: 'pred-skip' },
              onclick: () => {
                savePredictionRecord(seg, { text: '', confidence: null, committed: false, skipped: true, at: new Date().toISOString() });
                refreshStep();
                renderOutline();
                voiceRevealed(seg);
              },
            }, 'Skip & show'))),
        h('div', { class: 'gate-locked', id: 'prediction-locked-notice' }, 'Explanation hidden until you commit a prediction or choose Skip & show.'));
      return;
    }
    const askText = rec.text
      ? `Before reading, the prompt asked: “${clipText(pred.prompt_md, 140)}”. My prediction was: “${rec.text}”.${rec.confidence ? ` (Confidence: ${rec.confidence}.)` : ''} How does my prediction compare to the key idea?`
      : `I skipped the prediction prompt: “${clipText(pred.prompt_md, 160)}”. Can you walk me through the intuition?`;
    add(root, h('article', { class: 'prediction-card', id: 'prediction-gate', dataset: { seg: seg.segment_id, state: 'revealed' } },
      h('div', { class: 'row' },
        h('span', { class: 'eyebrow' }, rec.skipped ? 'Prediction skipped' : 'Your prediction vs. key idea'),
        rec.confidence ? h('span', { class: 'badge', dataset: { sev: 'quiet' } }, `Confidence: ${rec.confidence}`) : null),
      h('div', { class: 'pred-compare' },
        h('div', { class: 'pred-col' },
          h('div', { class: 'eyebrow' }, 'Your prediction'),
          rec.text ? md(rec.text, 'prose compact') : h('p', { class: 'muted small' }, 'Skipped.')),
        pred.expected_key_idea_md ? h('div', { class: 'pred-col' },
          h('div', { class: 'eyebrow' }, 'Expected key idea'),
          md(pred.expected_key_idea_md, 'prose compact')) : null),
      h('div', { class: 'row' },
        h('button', {
          type: 'button', class: 'btn btn-small', id: 'pred-ask', dataset: { fk: 'pred-ask' },
          onclick: () => openAsk(null, askText),
        }, 'Ask tutor about my prediction'))));
  }

  // ---------------------------------------------------------------------
  // The teacher's line, the Today card and the reply field
  // ---------------------------------------------------------------------
  /* pure:teacher */
  const conceptNames = (course, ids) => {
    const all = (course && course.concept_graph && course.concept_graph.concepts) || [];
    const names = ids.map((id) => `**${(all.find((c) => c.concept_id === id) || { title: id }).title}**`);
    const shown = names.slice(0, 3);
    if (names.length > 3) return `${shown.join(', ')} and ${names.length - 3} more`;
    return shown.length > 1 ? `${shown.slice(0, -1).join(', ')} and ${shown[shown.length - 1]}` : shown[0];
  };
  /** Check ids of a quiz step that the learner is shown. */
  const checksOf = (seg, lecture) => (seg.kind === 'quiz' ? (seg.content.quiz_ids || []).filter((id) => lecture.quiz_visibility[id]) : []);
  /**
   * One line in the teacher's voice for a step, from authored fields and learner
   * state only, or null when there is nothing true and useful to say. `after`
   * marks a line that belongs below the step (it talks about what is above it).
   */
  function teacherLine(seg, lecture, course) {
    if (!seg || !lecture) return null;
    const b = lecture.base;
    const segs = b.segments;
    const i = segs.findIndex((s) => s.segment_id === seg.segment_id);
    if (i === 0 && !lecture.is_supplemental) {
      const parts = new Set(segs.map((s) => (s.objective_ids || [])[0]).filter(Boolean)).size;
      const pause = segs.some((s) => s.kind === 'break') ? ', with a break in the middle' : '';
      return { text: `Lesson ${b.number}: ${plain(b.short_title || b.title)}. About ${b.duration_min} minutes${parts > 1 ? ` in ${parts} parts` : ''}${pause}. Stop whenever you like; I'll keep your place.` };
    }
    if (seg.kind === 'quiz') {
      const ids = checksOf(seg, lecture);
      if (!ids.length) return null;
      const results = ids.map((id) => lecture.quiz_results[id]);
      if (results.every(Boolean)) {
        const right = results.filter((r) => r.correct).length;
        return { after: true, text: `${right} of ${ids.length}. ${right === ids.length ? 'On we go.' : 'The explanations above are worth a second read.'}` };
      }
      return { text: `Let's see what stuck: ${ids.length === 1 ? 'one quick check' : `${ids.length} quick checks`}.` };
    }
    if (seg.kind === 'exercise') {
      const labs = segs.filter((s) => s.kind === 'exercise');
      const ex = b.exercises.find((e) => e.exercise_id === seg.content.exercise_id);
      if (!ex) return null;
      return { text: `Lab ${labs.findIndex((s) => s.segment_id === seg.segment_id) + 1} of ${labs.length}: ${plain(ex.title)}${ex.est_min ? `, about ${ex.est_min} minutes in class` : ''}.` };
    }
    if (seg.kind === 'reading') {
      const met = new Set(segs.slice(0, i).flatMap((s) => s.concept_ids || []));
      const fresh = (seg.concept_ids || []).filter((id) => !met.has(id));
      if (!fresh.length) return null;
      const covers = (s) => checksOf(s, lecture).flatMap((id) => {
        const q = b.quizzes.find((x) => x.quiz_id === id);
        return q ? q.concept_ids || [q.concept_id] : [];
      });
      const k = segs.findIndex((s, n) => n > i && covers(s).some((id) => fresh.includes(id)));
      const checked = k < 0 ? '' : k === i + 1 && fresh.every((id) => covers(segs[k]).includes(id))
        ? ' The check right after this covers what is new here.' : ` I'll check you on it at step ${k + 1}.`;
      return { text: `This is where you meet ${conceptNames(course, fresh)}.${checked}` };
    }
    return null;
  }

  const REVIEW_TYPES = new Set(['insert_bridge_card', 'insert_pop_question', 'add_warmup_review', 'add_prereq_gate']);
  /**
   * What the Today card says and offers, from /api/course and /api/lecture:
   * `{ text, primary, quiet }`, each button `{ label, go, id }`.
   */
  function todayPlan(course, lecture, lectureId, segmentId, stepTitle) {
    const b = lecture.base;
    const segs = b.segments;
    const i = Math.max(0, segs.findIndex((s) => s.segment_id === segmentId));
    const done = new Set(lecture.segments_done || []);
    const road = course.roadmap || [];
    const name = lecture.is_supplemental ? 'this added lesson' : lectureId;
    const titleOf = (l) => plain(l.short_title || l.title);
    const due = course.fsrs_due_count || 0;
    const progress = Object.values((course.learner_state && course.learner_state.lecture_progress) || {});
    const started = Boolean(course.learner_state.current && course.learner_state.current.lecture_id) || progress.some((p) => (p.segments_done || []).length);
    const finished = segs.length > 0 && segs.every((s) => done.has(s.segment_id));
    const atEnd = finished || (i > 0 && i === segs.length - 1);
    const next = atEnd && !lecture.is_supplemental ? road[road.findIndex((l) => l.lecture_id === lectureId) + 1] : null;
    const ahead = next && next.status === 'full' ? next : null;

    const text = [];
    let primary = { label: lecture.is_supplemental ? 'Continue' : `Continue ${lectureId}`, go: 'step', id: segs[i].segment_id };
    if (!started) {
      text.push(`This course is ${plural(road.length, 'lesson')}. We start with ${name}: ${titleOf(b)}, about ${b.duration_min} minutes.`);
      primary.label = `Start ${lectureId}`;
    } else if (atEnd) {
      text.push(`You ${finished ? 'finished' : 'reached the end of'} ${name}.`);
      if (ahead) {
        text.push(`Next is ${ahead.lecture_id}: ${titleOf(ahead)}.`);
        primary = { label: `Start ${ahead.lecture_id}`, go: 'lecture', id: ahead.lecture_id };
      } else if (next) text.push(`${next.lecture_id} is planned but not available yet.`);
      else if (finished && !lecture.is_supplemental) text.push('That is the last lesson of the course.');
    } else {
      const left = segs.slice(i).filter((s) => !done.has(s.segment_id)).reduce((n, s) => n + s.duration_min, 0);
      text.push(`Welcome back. You stopped at step ${i + 1} of ${segs.length} in ${name}, on "${plain(stepTitle(segs[i]))}".`);
      if (left) text.push(`${plural(left, 'minute')} of this lesson remain${left === 1 ? 's' : ''}.`);
    }

    const quiet = [];
    const open = (lecture.overlay.ops || []).filter((o) => o.status === 'active' && REVIEW_TYPES.has(o.type) && o.est_min > 0);
    if (due) {
      text.push(`${plural(due, 'question')} ${due === 1 ? 'is' : 'are'} due for review.`);
      quiet.push({ label: `Review first · ${plural(due, 'question')}`, go: 'due' });
    } else if (open.length) {
      const concept = open[0].payload && open[0].payload.concept_id;
      const mine = concept ? open.filter((o) => o.payload && o.payload.concept_id === concept) : [open[0]];
      const min = mine.reduce((n, o) => n + o.est_min, 0);
      text.push(`Your review${concept ? ` of ${conceptNames(course, [concept])}` : ''} is still open (${min} min).`);
      quiet.push({ label: `Review first · ${min} min`, go: 'review', id: open[0].op_id });
    }
    // Checks already passed over; at the end of a lesson that is all of them.
    const skipped = (started ? segs.slice(0, atEnd ? segs.length : i) : [])
      .map((s) => ({ s, n: checksOf(s, lecture).filter((id) => !lecture.quiz_results[id]).length }))
      .filter((x) => x.n);
    const checks = skipped.reduce((n, x) => n + x.n, 0);
    if (checks) quiet.push({ label: checks === 1 ? 'Do the skipped check' : `Do the ${checks} checks`, go: 'step', id: skipped[0].s.segment_id });
    return { text: text.join(' '), primary, quiet };
  }
  /* pure:end */

  const todayKey = () => `ls.today.${S.seriesId || 'course'}`;
  function todaySeen() {
    try { return window.sessionStorage.getItem(todayKey()) === '1'; } catch { return false; }
  }
  function markTodaySeen() {
    try { window.sessionStorage.setItem(todayKey(), '1'); } catch { /* storage unavailable */ }
  }
  /** The card is for opening a session: once the learner moves or answers, it does not come back. */
  function endToday() {
    if (!S.today) return;
    S.today = false;
    markTodaySeen();
    const slot = $('today-slot');
    if (slot) { clear(slot); slot.hidden = true; }
    renderTeacherLine();
  }
  async function takeToday({ go, id }) {
    endToday();
    if (go === 'due') {
      setLayout('gaps');
      await loadFsrsDue();
      renderGaps();
      const section = $('fsrs-section');
      if (section) section.scrollIntoView();
      return;
    }
    if (go === 'review') { showOp(id); return; }
    if (go === 'lecture') await studyLecture(id);
    else goStep(id);
    const title = $('step-title');
    if (title) title.focus({ preventScroll: true });
  }
  function renderToday() {
    const slot = $('today-slot');
    if (!slot) return;
    clear(slot);
    slot.hidden = !S.today || !currentSegment() || Boolean(S.detour);
    if (slot.hidden) return;
    const plan = todayPlan(S.course, S.lecture, S.lectureId, S.segmentId, stepDisplayTitle);
    const button = (a, cls, fk) => h('button', { type: 'button', class: cls, dataset: { fk }, onclick: () => takeToday(a) }, a.label);
    add(slot, h('div', { class: 'teacher' }, inline(plan.text, h('p')), h('span', { class: 'teacher-tag' }, 'from the course')),
      h('div', { class: 'today-actions' }, button(plan.primary, 'btn btn-primary btn-large', 'today-go'),
        plan.quiet.map((a, k) => button(a, 'btn btn-ghost btn-large', `today-quiet-${k}`))));
  }
  function renderTeacherLine() {
    const before = $('teacher-line');
    const after = $('teacher-after');
    if (!before || !after) return;
    const seg = currentSegment();
    // One voice at a time: not under the Today card, on an optional review, or where a prediction is still hidden.
    const line = S.today || S.detour || (seg && isPredictionGated(seg)) ? null : teacherLine(seg, S.lecture, S.course);
    for (const [el, on] of [[before, line && !line.after], [after, line && line.after]]) {
      clear(el);
      el.hidden = !on;
      if (on) add(el, inline(line.text, h('p')), h('span', { class: 'teacher-tag' }, speakerButton(line.text, `speak-${el.id}`), 'from the course'));
    }
    voicePage();
  }
  /** The field under the step: the same pinned ask as "Ask about this", sent at once. */
  function sendReply(e) {
    e.preventDefault();
    const input = $('reply-text');
    const text = input.value.trim();
    if (!text || S.ask || !base()) return;
    endToday();
    pauseMedia();
    S.ask = newAsk(null, text);
    input.value = '';
    renderAsk();
    submitAsk();
  }

  /* pure:voice */
  const SUPERS = { '⁰': '0', '¹': '1', '²': '2', '³': '3', '⁴': '4', '⁵': '5', '⁶': '6', '⁷': '7', '⁸': '8', '⁹': '9', '⁻': '-', 'ⁿ': 'n', 'ᵀ': 'T', 'ᵈ': 'd', 'ᵏ': 'k', 'ᵐ': 'm' };
  const SUBS = { '₀': '0', '₁': '1', '₂': '2', '₃': '3', '₄': '4', '₅': '5', '₆': '6', '₇': '7', '₈': '8', '₉': '9', 'ᵢ': 'i', 'ⱼ': 'j', 'ₖ': 'k', 'ₗ': 'l', 'ₘ': 'm', 'ₙ': 'n', 'ₜ': 't' };
  const NUMBER_WORDS = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve'];
  const numberWord = (n) => NUMBER_WORDS[n] || n;
  const power = (p) => (p === '2' ? 'squared' : p === '3' ? 'cubed' : p === 'T' ? 'transpose' : p === '-1' ? 'inverse' : `to the ${p.startsWith('-') ? `minus ${numberWord(p.slice(1))}` : numberWord(p)}`);
  const SYMBOL_WORDS = { '·': 'times', '×': 'by', '≈': 'is about', '≤': 'at most', '≥': 'at least', '≠': 'is not', '→': 'to', '=': 'equals', '−': 'minus', '∇': 'gradient of', '∈': 'in', '√': 'square root of', 'Σ': 'sum of', '∑': 'sum of', '∂': 'd', 'ℝ': 'R', '‖': '', '&': 'and' };
  const UNIT_WORDS = { KB: 'kilobytes', MB: 'megabytes', GB: 'gigabytes', TB: 'terabytes', PB: 'petabytes' };
  const SCALE_WORDS = { M: 'mega', G: 'giga', T: 'tera', P: 'peta', E: 'exa' };

  /** Unicode maths and course shorthand in running text. */
  function spokenSymbols(text) {
    return text
      .replace(/\bL0?(\d+)\.S0?(\d+)\b/g, 'step $2')
      .replace(/\bL0?(\d{1,2})\b(?!\.)/g, (m, n) => (/^L\d\d$/.test(m) ? `lesson ${n}` : m))
      .replace(/\b([MGTPE])FLOPs?\/s\b/g, (_, s) => `${SCALE_WORDS[s]}flops per second`)
      .replace(/\b([MGTPE])FLOPs?\b/g, (_, s) => `${SCALE_WORDS[s]}flops`)
      .replace(/\b([KMGTP]B)\/s\b/g, (_, u) => `${UNIT_WORDS[u]} per second`)
      .replace(/\b([KMGTP]B)\b/g, (_, u) => UNIT_WORDS[u])
      .replace(/(\d)B\b/g, '$1 billion')
      .replace(/(\d)M\b/g, '$1 million')
      .replace(/\bO\(([^()]*)\)/g, 'order $1')
      .replace(/∂\s*([A-Za-zℝ][₀-₉ᵢⱼₖₗₘₙₜ]*)\s*\/\s*∂\s*/g, 'd $1 by d ')
      .replace(/ℝ([⁰-⁹ⁿᵐᵈᵏ]+)/g, (_, p) => `R ${[...p].map((c) => SUPERS[c]).join('')}`)
      .replace(/(\b10)?([⁻⁰¹²³⁴⁵⁶⁷⁸⁹ⁿᵀᵈᵏᵐ]+)/g, (_, ten, p) => `${ten ? 'ten' : ''} ${power([...p].map((c) => SUPERS[c]).join(''))} `)
      .replace(/[₀-₉ᵢⱼₖₗₘₙₜ]/g, (c) => ` ${SUBS[c]}`)
      .replace(/[·×≈≤≥≠→=−∇∈√Σ∑∂ℝ‖&]/g, (c) => ` ${SYMBOL_WORDS[c]} `);
  }
  /** `$…$` TeX in words, or "the formula on screen" when it is not one of the simple shapes. */
  function spokenTex(tex) {
    const giveUp = 'the formula on screen';
    const count = (tex.replace(/[{}_^\s]/g, ' ').match(/\\[A-Za-z]+|[A-Za-z]|\d+|[^\s\\]/g) || []).length;
    if (count > 12) return giveUp;
    const s = tex
      .replace(/\\frac\{([^{}]*)\}\{([^{}]*)\}/g, ' $1 over $2 ')
      .replace(/\\sum_\{?(\w)\}?/g, ' the sum over $1 of ')
      .replace(/\\cdot/g, ' times ').replace(/\\times/g, ' by ').replace(/\\approx/g, ' is about ')
      .replace(/\\leq?(?![a-z])/g, ' at most ').replace(/\\geq?(?![a-z])/g, ' at least ').replace(/\\neq/g, ' is not ')
      .replace(/\^\{?(-?\w+)\}?/g, (_, p) => ` ${power(p)} `)
      .replace(/_\{?(\w+)\}?/g, (_, p) => ` ${p.split('').join(' ')} `)
      .replace(/=/g, ' equals ').replace(/\+/g, ' plus ').replace(/-/g, ' minus ').replace(/[{}]/g, ' ');
    return /^[A-Za-z0-9\s.,()]*$/.test(s) ? s.replace(/\s+/g, ' ').trim() : giveUp;
  }
  /** Inline code in words. */
  function spokenCode(code) {
    if (code.length > 24) return 'the code on screen';
    return code
      .replace(/([A-Za-z_][\w.]*)\(([^()]*)\)/g, (_, f, args) => (args.trim() ? `${f} of ${args}` : f))
      .replace(/\.(?=[A-Za-z_])/g, ' dot ')
      .replace(/_/g, ' ')
      .replace(/[^\p{L}\p{N}\s.]/gu, ' ')
      .replace(/\s+/g, ' ').trim();
  }
  /** One paragraph, heading or list item as speakable text. `ids` are concept ids, which are never read. */
  function spokenInline(text, ids) {
    const kept = [];
    const keep = (said) => `\u0001${kept.push(said) - 1}\u0001`;
    const isId = (t) => Boolean(ids && ids.has(t)) || /^(L\d\d\.(R?Q|EX|O)\d+|Q-[\w-]+|G-[\w-]+|P-[\w-]+)$/.test(t);
    let s = String(text)
      .replace(/`([^`]*)`/g, (_, c) => (isId(c) ? '' : /^L\d\d(\.S\d+)?$/.test(c) ? c : keep(spokenCode(c))))
      .replace(/\$\$?([^$]+)\$\$?/g, (_, t) => keep(spokenTex(t)))
      .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
      .replace(/\bhttps?:\/\/[^\s)]*[^\s).,;:!?]/g, 'a link on screen')
      .replace(/\*\*([^*]+)\*\*/g, '$1')
      .replace(/(^|[^\w*])\*([^*\s][^*]*?)\*(?![\w*])/g, '$1$2')
      .replace(/\bfrom the course\b/gi, '')
      .replace(/(^|·)\s*[\d,.]+k? tokens( (in|out))?\s*(?=$|·)/g, '')
      .replace(/\b(L\d\d\.(R?Q|EX|O)\d+|[QGP]-[a-z0-9]+(-[a-z0-9]+)+)\b/g, '')
      .replace(/\b[a-z]+\.[a-z][a-z0-9_]*\b/g, (m) => (ids && ids.has(m) ? '' : m));
    s = spokenSymbols(s.replace(/\b([A-Za-z]+)_(?=[A-Za-z])/g, '$1 '));
    return s.replace(/\u0001(\d+)\u0001/g, (_, i) => kept[Number(i)])
      .replace(/\(\s*\)/g, '').replace(/\s+/g, ' ').replace(/ ([.,;:?!])/g, '$1').trim();
  }
  /** Teacher text (Markdown) as the sentences to speak. The screen text is unchanged. */
  function spokenForm(text, ids) {
    const lines = String(text || '').replace(/\r\n?/g, '\n').split('\n');
    const out = [];
    let para = [];
    let afterCode = false;
    const push = (block) => {
      for (const s of block.split(/(?<=[.?!:])\s+/)) if (/[\p{L}\p{N}]/u.test(s)) out.push(s);
    };
    const flush = () => { if (para.length) { push(spokenInline(para.join(' '), ids)); para = []; afterCode = false; } };
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].trim();
      if (line.startsWith('```')) {
        flush();
        for (i += 1; i < lines.length && !lines[i].trim().startsWith('```'); i++);
        if (!afterCode) out.push('See the code on screen.');
        afterCode = true;
        continue;
      }
      if (!line) { flush(); continue; }
      const table = parseTable(lines, i);
      if (table) {
        flush();
        out.push(`There is a table on screen: ${table.head.map((c) => spokenInline(c, ids)).join(', ')}, ${table.rows.length} ${table.rows.length === 1 ? 'row' : 'rows'}.`);
        afterCode = false;
        i = table.end - 1;
        continue;
      }
      const own = line.match(/^(?:#{1,6}|[-*]|\d+[.)])\s+(.*)$/);
      if (own) { flush(); para = [own[1]]; flush(); } else para.push(line);
    }
    flush();
    return out;
  }

  const COMMANDS = {
    next: 'next', continue: 'next', back: 'back', repeat: 'repeat', 'read the page': 'read', stop: 'stop', pause: 'pause',
    'that lost me': 'lost', check: 'check', commit: 'commit', 'just show me': 'show', 'say it again': 'again',
    low: 'confidence', medium: 'confidence', high: 'confidence',
  };
  const ORDINALS = ['first', 'second', 'third', 'fourth'];
  /** What recognisers write for a spoken letter. Only trusted while a question is waiting. */
  const LOOSE_LETTERS = { ay: 'a', eh: 'a', be: 'b', bee: 'b', see: 'c', sea: 'c', dee: 'd' };
  /** The command an utterance is, as a whole, or null when it is a message. */
  function matchCommand(utterance, { question = false } = {}) {
    let said = String(utterance || '').toLowerCase().replace(/[.,!?;:"]/g, ' ').replace(/\s+/g, ' ').trim();
    const filler = /^(please|okay|the) | (please|okay|the)$/;
    while (filler.test(said)) said = said.replace(filler, '');
    if (Object.hasOwn(COMMANDS, said)) return { name: COMMANDS[said], said };
    const choice = said.match(/^(?:(?:option|answer) )?([a-z]+)$/);
    if (!choice) return null;
    const word = question && Object.hasOwn(LOOSE_LETTERS, choice[1]) ? LOOSE_LETTERS[choice[1]] : choice[1];
    const index = /^[a-d]$/.test(word) ? 'abcd'.indexOf(word) : ORDINALS.indexOf(word);
    return index < 0 ? null : { name: 'choice', said, index };
  }

  const VOICE_ERRORS = {
    'not-allowed': 'Microphone access is off for this page. You can still type.',
    'service-not-allowed': 'Microphone access is off for this page. You can still type.',
    network: 'Speech recognition needs a connection in this browser. You can still type.',
    'audio-capture': 'Voice ended: no microphone is available.',
  };
  /**
   * The turn-based voice session: listen, act, speak, listen again. The
   * recogniser is never running while anything is spoken. `host` does the
   * work on the page: context(), run(cmd), draft(text) → send(), dictate(text),
   * blocked() → 'hidden' | 'media' | null, style(utterance), changed().
   */
  function createVoice({ Recognition, synth, Utterance, timers, host }) {
    const v = { session: false, state: 'off', caption: '', heard: '', note: '', local: false };
    let rec = null;
    let listening = 0;
    let speaking = 0;
    let silent = 0;
    let pending = null;
    let timer = null;
    let last = [];
    let current = null; // some engines drop the end event of an utterance nothing refers to
    const set = (state, patch) => { Object.assign(v, { state }, patch); host.changed(); };
    const mute = () => {
      listening += 1;
      const r = rec;
      rec = null;
      if (r) { try { r.abort(); } catch { /* already stopped */ } }
    };
    const hush = () => { speaking += 1; current = null; if (synth) synth.cancel(); };
    const drop = () => { if (pending) { timers.clearTimeout(timer); pending = null; } };
    const end = (note = '') => {
      drop(); mute(); hush();
      v.session = false; silent = 0;
      set('off', { caption: '', heard: '', note });
    };
    const pause = (why) => {
      drop(); mute(); hush();
      v.media = why === 'media';
      set('paused', { caption: v.media ? 'Paused while the clip plays.' : '' });
    };
    function listen() {
      mute();
      if (!v.session) { set('off', { caption: '' }); return; }
      const why = host.blocked();
      if (why === 'hidden') { end('Voice ended when you left the tab.'); return; }
      if (why) { pause(why); return; }
      const mine = listening;
      let final = '';
      const r = new Recognition();
      r.lang = 'en-US';
      r.interimResults = true;
      r.continuous = false;
      if (v.local) r.processLocally = true;
      r.onresult = (e) => {
        if (mine !== listening) return;
        let interim = '';
        final = '';
        for (const result of Array.from(e.results)) {
          if (result.isFinal) final += result[0].transcript; else interim += result[0].transcript;
        }
        set('listening', { heard: (final + interim).trim() });
      };
      r.onerror = (e) => {
        if (mine !== listening || e.error === 'no-speech' || e.error === 'aborted') return;
        end(VOICE_ERRORS[e.error] || 'Voice ended: speech recognition failed. You can still type.');
      };
      r.onend = () => {
        if (mine !== listening) return;
        rec = null;
        const text = final.trim();
        if (text) { silent = 0; heard(text); return; }
        silent += 1;
        if (silent >= 2) end('Voice ended: nobody spoke.');
        else say(["I didn't hear anything."], { remember: false });
      };
      rec = r;
      set('listening', { caption: '' });
      try { r.start(); } catch { end('Voice could not start the microphone. You can still type.'); }
    }
    function say(sentences, { remember = true } = {}) {
      if (v.state === 'paused' || v.state === 'sending') return;
      const why = host.blocked();
      if (why) { if (v.session) { if (why === 'media') pause(why); else end('Voice ended when you left the tab.'); } return; }
      mute(); hush();
      const mine = speaking;
      const list = sentences.filter(Boolean);
      if (remember && list.length) last = list;
      let i = 0;
      const done = () => { if (v.session) listen(); else set('off', { caption: '' }); };
      const next = () => {
        if (mine !== speaking) return;
        if (i >= list.length || !synth || !Utterance) { done(); return; }
        const u = new Utterance(list[i]);
        i += 1;
        host.style(u);
        u.onend = next;
        u.onerror = () => { if (mine === speaking) done(); };
        current = u;
        set('speaking', { caption: u.text });
        synth.speak(current);
      };
      next();
    }
    async function after(work) {
      set('thinking', { caption: '' });
      const reply = await work();
      // Something else may have spoken, paused or ended while this was working.
      if (v.session && v.state === 'thinking') { if (reply) say(reply); else listen(); }
    }
    function heard(text) {
      v.note = '';
      const context = host.context();
      const cmd = matchCommand(text, context);
      if (cmd) {
        v.heard = `Heard: ${cmd.said}`;
        if (cmd.name === 'pause') pause('asked');
        else if (cmd.name === 'stop') { hush(); listen(); } else if (cmd.name === 'repeat') say(last.length ? last : ['There is nothing to repeat yet.']);
        else after(() => host.run(cmd));
        return;
      }
      if (context.gate) {
        host.dictate(text);
        say([`I have: "${text}".`, 'Say commit, or say it again.']);
        return;
      }
      pending = host.draft(text);
      set('sending', { heard: text, caption: '' });
      timer = timers.setTimeout(() => {
        const send = pending;
        pending = null;
        if (send) after(send);
      }, 1000);
    }
    return Object.assign(v, {
      say,
      listen,
      end,
      start() { v.session = true; silent = 0; v.note = ''; v.heard = ''; set('thinking', { caption: '' }); },
      cancel() { drop(); listen(); },
      resume() { if (v.state === 'paused') { v.state = 'thinking'; listen(); } },
      interrupt() { if (v.state === 'speaking') { hush(); if (v.session) listen(); else set('off', { caption: '' }); } },
      /** Called on a short timer and on visibility and player events. */
      check() {
        const why = host.blocked();
        if (why === 'hidden') { if (v.session) end('Voice ended when you left the tab.'); else v.interrupt(); return; }
        if (why === 'media') {
          if (!v.session) v.interrupt();
          else if (v.state !== 'paused') pause(why);
          return;
        }
        if (v.state === 'paused' && v.media) v.resume();
      },
    });
  }
  /* pure:end */

  // ---------------------------------------------------------------------
  // Voice: read aloud and Talk, with the browser's own speech services
  // ---------------------------------------------------------------------
  const Recognition = window.SpeechRecognition || window.webkitSpeechRecognition || null;
  const SYNTH = window.speechSynthesis && window.SpeechSynthesisUtterance ? window.speechSynthesis : null;
  const CAN_TALK = VIEW === 'studio' && Boolean(Recognition);
  const CAN_READ = VIEW === 'studio' && Boolean(SYNTH);
  const PRIVACY_REMOTE = 'Your browser turns your voice into text. Some browsers send the audio to their maker to do this (Chrome sends it to Google). Learning Studio keeps no recording.';
  const PRIVACY_LOCAL = 'Your voice is turned into text on this device. No recording is kept.';
  const VOICE_STATE = { listening: 'Listening', sending: 'Sending', thinking: 'Thinking', speaking: 'Speaking', paused: 'Paused' };
  const voicePrefs = (() => {
    const prefs = { readAloud: false, voice: '', rate: 1 };
    try { Object.assign(prefs, JSON.parse(window.sessionStorage.getItem('ls.voice') || '{}')); } catch { /* storage unavailable */ }
    return prefs;
  })();
  function saveVoicePrefs() {
    try { window.sessionStorage.setItem('ls.voice', JSON.stringify(voicePrefs)); } catch { /* storage unavailable */ }
  }
  /** English voices; the ones that work without a connection first. */
  const englishVoices = () => (SYNTH && SYNTH.getVoices ? SYNTH.getVoices().filter((x) => /^en([-_]|$)/i.test(x.lang)) : [])
    .sort((a, b) => Number(b.localService) - Number(a.localService));
  const spoken = (text) => spokenForm(text, new Set(((S.course && S.course.concept_graph && S.course.concept_graph.concepts) || []).map((c) => c.concept_id)));

  /** The first check on this step that has not been tried. */
  function currentQuestion() {
    const seg = currentSegment();
    if (!seg || S.detour || seg.kind !== 'quiz') return null;
    const ids = checksOf(seg, S.lecture);
    const i = ids.findIndex((id) => !S.lecture.quiz_results[id] && !S.quizLast.has(quizKey(S.lectureId, id)));
    const q = i < 0 ? null : base().quizzes.find((x) => x.quiz_id === ids[i]);
    return q ? { q, n: i + 1, of: ids.length, key: quizKey(S.lectureId, q.quiz_id) } : null;
  }
  const gatedStep = () => { const seg = currentSegment(); return seg && !S.detour && isPredictionGated(seg) ? seg : null; };
  const letter = (i) => 'ABCDEFGH'[i];
  function choiceSpeech(text, i) {
    const said = spoken(text).join(' ');
    return !said || /^the (code|formula) on screen\.?$/.test(said) ? `${letter(i)} is on screen.` : `${letter(i)}: ${said.replace(/[.]$/, '')}.`;
  }
  const questionSpeech = (c) => (c ? [`Check ${c.n} of ${c.of}.`, ...spoken(c.q.prompt), ...(c.q.choices || []).map(choiceSpeech)] : []);
  /** What is said when a step opens. Nothing here is hidden on screen. */
  function pageSpeech(session) {
    const seg = currentSegment();
    if (!seg || S.detour) return [];
    if (gatedStep()) return [...spoken(seg.prediction.prompt_md), "What's your guess?"];
    const line = teacherLine(seg, S.lecture, S.course);
    const out = line ? spoken(line.text) : session ? spoken(stepDisplayTitle(seg)) : [];
    out.push(...questionSpeech(currentQuestion()));
    if (session && (seg.kind === 'video' || seg.kind === 'manim')) out.push(...spoken(seg.content.notes_md), "I'll wait while it plays.");
    else if (session && (seg.kind === 'reading' || seg.kind === 'paper') && S.talkPages < 2) {
      S.talkPages += 1;
      out.push("It's on screen.", "Say 'read the page' to hear it, or 'next' when you're ready.");
    }
    return out;
  }
  /** Runs when the teacher's line is painted: speaks a newly opened step once. */
  function voicePage() {
    if (!voice || S.today) return;
    const key = `${S.seriesId}|${S.lectureId}|${S.segmentId}|${Boolean(S.detour)}`;
    if (key === S.spokenPage) return;
    S.spokenPage = key;
    if (voice.session || voicePrefs.readAloud) voice.say(pageSpeech(voice.session));
    else voice.interrupt();
  }
  function voiceGraded(quizId, out) {
    const seg = currentSegment();
    if (!voice || !(voice.session || voicePrefs.readAloud) || !seg || S.detour || !(seg.content.quiz_ids || []).includes(quizId)) return;
    const next = currentQuestion();
    const line = next ? null : teacherLine(seg, S.lecture, S.course);
    voice.say([out.correct ? 'Correct.' : 'Not quite.', ...spoken(out.explanation), ...(next ? questionSpeech(next) : line ? spoken(line.text) : [])]);
  }
  function voiceRevealed(seg) {
    if (!voice || !(voice.session || voicePrefs.readAloud) || !seg.prediction.expected_key_idea_md) return;
    voice.say(['Here is the key idea.', ...spoken(seg.prediction.expected_key_idea_md)]);
  }

  /** Puts a spoken question in the ask box and returns the send, pinned to where it was said. */
  function voiceDraft(text) {
    const ask = newAsk(null, text);
    const input = $('reply-text');
    if (S.ask && !S.ask.question_id && !S.ask.busy) { S.ask.text = text; renderAsk(); } else if (input) input.value = text;
    return async () => {
      if (S.ask && (S.ask.busy || S.ask.question_id)) return ['I am still on your last question.', 'This one is still in the box.'];
      endToday();
      pauseMedia();
      S.ask = ask;
      if (input) input.value = '';
      renderAsk();
      await submitAsk();
      const item = S.asked.find((x) => x.request_id === ask.request_id);
      if (!item) return ["That didn't save.", 'Your words are still in the box.'];
      const record = item.local && item.local.record;
      const concept = record && record.concept_id ? conceptById(record.concept_id) : null;
      if (!concept) return ['I looked for course concepts in that and found none.'];
      // An explanation could answer a check, or a prediction, that is still waiting.
      return [`I matched that to ${concept.title}.`, ...(currentQuestion() || gatedStep() ? [] : spoken(concept.remedial_bridge_summary).slice(0, 2))];
    };
  }
  /** A spoken command, done the way the matching button does it. Returns what to say, if anything. */
  async function voiceRun(cmd) {
    const seg = currentSegment();
    const gate = gatedStep();
    const c = currentQuestion();
    if (!seg) return ['There is nothing to do on this page.'];
    if (cmd.name === 'next' || cmd.name === 'back') {
      const to = neighbor(cmd.name === 'next' ? 1 : -1);
      if (!to) return [cmd.name === 'next' ? 'That was the last step.' : 'This is the first step.'];
      goStep(to.segment_id, { focus: false });
    } else if (cmd.name === 'read') {
      if (gate) return ['Commit a guess first, or say just show me.'];
      if (c) return questionSpeech(c);
      const ex = seg.kind === 'exercise' ? base().exercises.find((e) => e.exercise_id === seg.content.exercise_id) : null;
      const said = spoken(ex ? `${ex.brief_md || ''}\n\n${ex.done_when_md || ''}` : seg.content.body_md || seg.content.excerpt_md || seg.content.notes_md);
      return said.length ? said : ['There is nothing more to read here.'];
    } else if (cmd.name === 'lost') {
      return voiceDraft('That lost me.')();
    } else if (cmd.name === 'choice') {
      if (!c || !(c.q.choices || [])[cmd.index]) return [c ? 'There is no such choice here.' : 'There is no check to answer here.'];
      S.quizPick.set(c.key, cmd.index);
      refreshStep();
      const short = spoken(c.q.choices[cmd.index]).join(' ').split(' ').slice(0, 8).join(' ').replace(/[.,:;]$/, '');
      const hint = S.sureHint === S.lectureId ? [] : ['You can also say how sure you are: low, medium or high.'];
      S.sureHint = S.lectureId;
      return [`${letter(cmd.index)}: ${short}.`, 'Say check, or pick another.', ...hint];
    } else if (cmd.name === 'confidence') {
      if (c) S.quizConf.set(c.key, cmd.said);
      else if (gate) S.predConf.set(predKey(gate), cmd.said);
      else return ['There is nothing to rate right now.'];
      refreshStep();
      return [`${cmd.said}.`];
    } else if (cmd.name === 'check') {
      if (!c) return ['There is no check to grade here.'];
      if (!S.quizPick.has(c.key)) return ["There's no check selected yet.", 'Say A, B, C or D.'];
      const card = [...document.querySelectorAll('.quiz')].find((el) => el.dataset.quiz === c.key);
      if (card) await card.submitNow();
    } else if (!gate) {
      return ['There is no guess waiting here.'];
    } else if (cmd.name === 'commit') {
      if (!(S.predDraft.get(predKey(gate)) || '').trim()) return ['Say your guess first.'];
      $('pred-commit').click();
    } else if (cmd.name === 'show') {
      $('pred-skip').click();
    } else {
      S.predDraft.delete(predKey(gate));
      refreshStep();
      return ['Go ahead.'];
    }
    return null;
  }
  function mediaPlaying() {
    const p = S.player;
    if (p.video) return !p.video.paused && !p.video.ended;
    // A loaded embed counts as playing until it says it is paused or finished.
    return Boolean(p.frame && p.loaded && ![-1, 0, 2, 5].includes(p.ytState));
  }

  const voice = CAN_TALK || CAN_READ ? createVoice({
    Recognition, synth: SYNTH, Utterance: window.SpeechSynthesisUtterance,
    timers: { setTimeout: (f, ms) => window.setTimeout(f, ms), clearTimeout: (t) => window.clearTimeout(t) },
    host: {
      context: () => { const c = currentQuestion(); return { question: Boolean(c && (c.q.choices || []).length), gate: Boolean(gatedStep()) }; },
      run: voiceRun,
      draft: voiceDraft,
      dictate: (text) => { S.predDraft.set(predKey(gatedStep()), text); refreshStep(); },
      blocked: () => (document.hidden ? 'hidden' : mediaPlaying() ? 'media' : null),
      style: (u) => {
        const voices = englishVoices();
        const chosen = voices.find((x) => x.name === voicePrefs.voice) || voices[0];
        if (chosen) u.voice = chosen;
        u.lang = chosen ? chosen.lang : 'en-US';
        u.rate = voicePrefs.rate;
      },
      changed: () => renderVoice(),
    },
  }) : null;

  function talkButton(fk) {
    if (!CAN_TALK) return null;
    const on = Boolean(voice.session);
    return h('button', { type: 'button', class: 'btn talk-btn', 'aria-pressed': String(on), 'aria-label': 'Talk with the teacher', title: 'Talk with the teacher', dataset: { fk }, onclick: toggleTalk },
      icon('mic', ''), h('span', null, 'Talk'));
  }
  function speakerButton(text, fk) {
    if (!CAN_READ) return null;
    return h('button', { type: 'button', class: 'btn btn-ghost btn-small speak-btn', 'aria-label': 'Read this line aloud', title: 'Read aloud', dataset: { fk }, onclick: () => voice.say(spoken(text)) }, icon('speaker', ''));
  }
  function startTalk() {
    pauseMedia();
    S.talkPages = 0;
    S.spokenPage = null;
    voice.start();
    endToday();
    renderTeacherLine();
    if (voice.state === 'thinking') voice.listen();
  }
  function toggleTalk() {
    if (voice.session) { if (voice.state === 'speaking') voice.interrupt(); else voice.end(); return; }
    let agreed = false;
    try { agreed = window.sessionStorage.getItem('ls.voiceOk') === '1'; } catch { /* storage unavailable */ }
    if (agreed) { startTalk(); return; }
    const dlg = $('voice-dialog');
    add(clear(dlg), h('div', { class: 'dlg' },
      h('div', { class: 'dlg-head' }, h('h2', { id: 'voice-dialog-title' }, 'Talk with the teacher')),
      h('div', { class: 'dlg-body' },
        h('p', { id: 'voice-privacy' }, voice.local ? PRIVACY_LOCAL : PRIVACY_REMOTE),
        h('p', { class: 'muted small' }, 'The text is then handled like anything you type.')),
      h('div', { class: 'dlg-foot' },
        h('button', { type: 'button', class: 'btn', onclick: () => dlg.close() }, 'Not now'),
        h('button', {
          type: 'button', class: 'btn btn-primary', id: 'voice-agree',
          onclick: () => {
            try { window.sessionStorage.setItem('ls.voiceOk', '1'); } catch { /* asked again next time */ }
            dlg.close();
            startTalk();
          },
        }, 'Use voice'))));
    dlg.showModal();
  }
  let voiceNoteTimer = null;
  function renderVoice() {
    for (const b of document.querySelectorAll('.talk-btn')) b.setAttribute('aria-pressed', String(Boolean(voice.session)));
    const strip = $('voice-strip');
    if (!strip) return;
    const word = VOICE_STATE[voice.state];
    strip.hidden = !word && !voice.note;
    strip.dataset.state = voice.state;
    window.clearTimeout(voiceNoteTimer);
    if (!word && voice.note) voiceNoteTimer = window.setTimeout(() => { voice.note = ''; renderVoice(); }, 4000);
    const button = (label, fk, run) => h('button', { type: 'button', class: 'btn btn-small', dataset: { fk }, onclick: (e) => { e.stopPropagation(); run(); } }, label);
    keepFocus(() => {
      clear($('voice-state'));
      add($('voice-state'), word || voice.note);
      add(clear($('voice-text')),
        voice.heard && word ? h('span', { class: 'voice-heard' }, voice.heard) : null,
        voice.caption ? h('span', null, voice.caption) : null,
        voice.state === 'speaking' ? h('span', { class: 'muted small' }, 'Tap or press Esc to interrupt.') : null);
      add(clear($('voice-actions')),
        voice.state === 'sending' ? button('Cancel', 'voice-cancel', () => voice.cancel()) : null,
        voice.state === 'paused' ? button('Resume', 'voice-resume', () => { pauseMedia(); voice.resume(); }) : null,
        voice.state === 'speaking' && !voice.session ? button('Stop', 'voice-stop', () => voice.interrupt()) : null,
        voice.session ? button('End', 'voice-end', () => voice.end()) : null);
    });
  }
  function renderSettingsVoice(body) {
    const voices = englishVoices();
    const change = (key, value) => { voicePrefs[key] = value; saveVoicePrefs(); };
    add(body, h('div', { class: 'group' }, h('h3', null, 'Read aloud'),
      CAN_READ ? [
        h('label', { class: 'voice-check' }, h('input', { type: 'checkbox', id: 'voice-read-aloud', dataset: { fk: 'voice-read-aloud' }, checked: voicePrefs.readAloud, onchange: (e) => { change('readAloud', Boolean(e.target.checked)); if (!voicePrefs.readAloud && !voice.session) voice.interrupt(); } }),
          h('span', null, "Read the teacher's lines and checks when a step opens.")),
        h('div', { class: 'field' }, h('label', { for: 'voice-name' }, 'Voice'),
          h('select', { id: 'voice-name', dataset: { fk: 'voice-name' }, onchange: (e) => change('voice', e.target.value) },
            h('option', { value: '' }, 'Automatic'),
            voices.map((x) => h('option', { value: x.name, selected: x.name === voicePrefs.voice }, x.localService ? x.name : `${x.name} (online)`)))),
        h('div', { class: 'field' }, h('label', { for: 'voice-rate' }, 'Speed'),
          h('select', { id: 'voice-rate', dataset: { fk: 'voice-rate' }, onchange: (e) => change('rate', Number(e.target.value)) },
            [0.8, 1, 1.2, 1.5].map((r) => h('option', { value: String(r), selected: r === voicePrefs.rate }, `${r}×`)))),
        h('div', null, h('button', { type: 'button', class: 'btn', dataset: { fk: 'voice-test' }, onclick: () => voice.say(['This is how I sound.']) }, 'Test voice')),
      ] : h('p', { class: 'muted' }, "This browser can't read aloud.")),
    h('div', { class: 'group' }, h('h3', null, 'Talk'),
      h('p', null, CAN_TALK ? (voice.local ? PRIVACY_LOCAL : PRIVACY_REMOTE) : "This browser can't turn speech into text. Reading aloud still works.")));
  }
  if (voice) {
    if (CAN_TALK && typeof Recognition.available === 'function') {
      // On-device recognition is used, and promised, only when the browser says it is ready.
      Promise.resolve(Recognition.available({ langs: ['en-US'], processLocally: true })).then((s) => { voice.local = s === 'available'; }).catch(() => {});
    }
    window.setInterval(() => voice.check(), 500);
    document.addEventListener('visibilitychange', () => voice.check());
    window.addEventListener('pagehide', () => voice.end());
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && voice.state === 'speaking' && !document.querySelector('dialog[open]')) { e.preventDefault(); voice.interrupt(); }
    });
  }

  const STAGE = {
    video() {}, manim() {},
    diagram(root, seg) {
      if (seg.content.notes_md) add(root, h('p', { class: 'takeaway' }, h('span', { class: 'eyebrow' }, 'Takeaway'), inline(firstSentence(seg.content.notes_md), h('span'))));
    },
    reading(root, seg) {
      add(root, h('div', { class: 'idea' }, h('div', { class: 'eyebrow' }, 'Central idea'), md(splitLead(seg.content.body_md).lead)));
    },
    paper(root, seg) {
      const obj = objectiveOf(seg);
      const r = base().resources.find((x) => x.resource_id === seg.content.resource_id) || null;
      add(root, h('div', { class: 'idea' }, h('div', { class: 'eyebrow' }, 'The claim'), md(splitLead(seg.content.excerpt_md).lead),
        obj ? h('p', { class: 'why' }, h('strong', null, 'Why it matters here: '), inline(obj.text, h('span'))) : null,
        h('div', { class: 'row', style: 'margin-top:4px' },
          h('button', {
            type: 'button', class: 'btn btn-small btn-primary', id: 'stage-read-paper', dataset: { act: 'read-paper', fk: 'stage-read-paper' },
            onclick: () => openPaperFromRef({
              arxiv_id_or_url: (r && r.arxiv_id) || seg.content.arxiv_id || undefined,
              pdf_url: (r && r.pdf_url) || seg.content.pdf_url || undefined,
              url: (r && r.url) || seg.content.url || undefined,
              title: (r && r.title) || seg.title,
              series_id: S.seriesId || undefined,
              lecture_id: S.lectureId || undefined,
              segment_id: seg.segment_id,
              resource_id: (r && r.resource_id) || seg.content.resource_id || undefined,
              recommended_section: recommendedSectionForSegment(seg, r) || undefined,
              concept_ids: seg.concept_ids || undefined,
            }),
          }, 'Read in Paper Reader'))));
    },
    exercise(root, seg) {
      const ex = base().exercises.find((e) => e.exercise_id === seg.content.exercise_id);
      if (!ex) { add(root, h('div', { class: 'idea' }, 'This exercise is not part of the installed course.')); return; }
      const st = (S.lecture.exercise_status[ex.exercise_id] || {}).status || 'not_started';
      const finished = st === 'self_reported_done' || st === 'tests_passed';
      const control = h('div', { class: 'seg-control', role: 'group', 'aria-label': 'Your progress, self-reported' }, EX_STATES.map(([v, label]) => h('button', {
        type: 'button', 'aria-pressed': String(v === 'self_reported_done' ? finished : st === v), dataset: { fk: `ex-${v}` },
        onclick: () => write('/api/exercise/update', { lecture_id: S.lectureId, exercise_id: ex.exercise_id, status: v }),
      }, v === 'self_reported_done' && finished ? 'Done' : label)));
      const mode = exerciseMode(ex);
      const next = finished ? 'continue to the next step.'
        : mode.kind === 'lab' ? (st === 'in_progress' ? 'when your own test run passes, choose Mark done.' : 'copy the test command below and run it in your own terminal.')
          : mode.kind === 'guided' ? `implement the functions below in your own ${workspaceOf(ex)} workspace and verify the expected result, then choose Mark done.`
            : mode.kind === 'missing' ? `the lab folder ${mode.folder} was not found on this machine. See Starter pointers below.`
              : ex.test_command ? 'work through the task. Review the tutor’s suggested command below before you run anything, then choose Mark done.'
                : 'work through the task and check it against the expected result, then choose Mark done.';
      add(root, h('article', { class: 'task', dataset: { ex: ex.exercise_id, mode: mode.kind } },
        h('div', { class: 'task-head' },
          h('span', { class: 'eyebrow' }, `Your task${ex.est_min ? ` · about ${ex.est_min} min` : ''}`),
          mode.kind === 'guided' ? h('span', { class: 'badge', dataset: { sev: 'quiet' } }, GUIDED_LABEL) : null,
          mode.kind === 'tutor' ? h('span', { class: 'badge', dataset: { sev: 'quiet' } }, 'Written by the tutor · self-assessed') : null),
        ex.brief_md ? md(ex.brief_md) : null,
        ex.done_when_md ? h('div', { class: 'expected' }, h('strong', null, 'Expected result: '), inline(ex.done_when_md, h('span'))) : null,
        h('div', { class: 'task-progress' }, control,
          st === 'tests_passed' ? h('span', { class: 'badge', dataset: { sev: 'ok' } }, 'Tests passed (observed)')
            : h('span', { class: 'muted small' }, 'Self-reported. The Studio does not run your code.')),
        h('p', { class: 'next-action' }, h('strong', null, 'Next: '), next)));
    },
    quiz(root, seg) {
      const b = base();
      const band = { baseline: ['quiet', 'Baseline'], remedial: ['minor', 'Remedial'], stretch: ['stretch', 'Stretch'] };
      let shown = 0;
      for (const id of seg.content.quiz_ids || []) {
        const q = b.quizzes.find((x) => x.quiz_id === id);
        if (!q || !S.lecture.quiz_visibility[q.quiz_id]) continue;
        shown += 1;
        const [sev, label] = band[q.band] || ['quiet', q.band];
        add(root, quizCard({
          key: quizKey(S.lectureId, q.quiz_id), lectureId: S.lectureId, quizId: q.quiz_id, rev: isSupplemental() ? lessonRev() : null,
          conceptId: q.concept_id || (Array.isArray(q.concept_ids) && q.concept_ids[0]) || null,
          type: q.type, prompt: q.prompt, choices: q.choices,
          result: S.lecture.quiz_results[q.quiz_id] || null,
          badges: [h('span', { class: 'badge', dataset: { sev } }, label), h('span', { class: 'muted small' }, `Question ${shown}`)],
        }));
      }
      if (!shown) add(root, h('div', { class: 'idea' }, 'No question is due in this check.'));
    },
    break(root, seg) {
      const next = neighbor(1);
      add(root, h('div', { class: 'pause' }, h('div', { class: 'eyebrow' }, `Pause · ${seg.duration_min} min`), md(splitLead(seg.content.body_md).lead),
        h('div', { class: 'row' }, timerControl(seg),
          next ? h('button', { type: 'button', class: 'btn btn-primary', dataset: { fk: 'resume' }, onclick: () => goStep(next.segment_id) }, 'Resume') : null,
          next ? h('button', { type: 'button', class: 'btn btn-ghost', dataset: { fk: 'skip' }, onclick: () => goStep(next.segment_id) }, 'Skip') : null)));
    },
    recap(root, seg) {
      const finished = isDone(seg.segment_id);
      const n = steps().filter((s) => isDone(s.segment_id)).length;
      add(root, h('div', { class: 'pause' }, h('div', { class: 'eyebrow' }, 'Recap'), md(splitLead(seg.content.body_md).lead),
        h('div', { class: 'row' },
          h('button', { type: 'button', class: 'btn btn-primary', disabled: finished, dataset: { fk: 'finish' }, onclick: () => write('/api/progress/update', { lecture_id: S.lectureId, segment_id: seg.segment_id, done: true }) }, finished ? 'Lecture finished' : 'Finish'),
          h('span', { class: 'muted small' }, `${n}/${steps().length} steps marked done`))));
    },
  };

  const SUP_STATUS = { active: ['primary', 'Active'], completed: ['ok', 'Completed'], dismissed: ['quiet', 'Dismissed'], unavailable: ['moderate', 'Unavailable'], orphaned: ['moderate', 'Anchor removed'] };

  function reviewStage(root, d) {
    const ops = reviewOps(d);
    const active = ops.filter((o) => o.status === 'active');
    const completed = ops.filter((o) => o.status === 'completed');
    const dismissed = ops.filter((o) => o.status === 'dismissed');
    const withdrawn = !active.length && (!ops.length || (!completed.length && dismissed.length === ops.length && dismissed.some((o) => o.dismissed_reason === 'superseded_by_tutor')));
    const learnerDismissed = !active.length && !withdrawn && !completed.length && dismissed.length > 0;
    const statusBadge = active.length ? null
      : withdrawn ? ['quiet', 'Withdrawn']
        : learnerDismissed ? ['quiet', 'Dismissed']
          : completed.length ? ['ok', 'Review complete']
            : ['quiet', 'Unavailable'];
    const why = withdrawn ? 'This suggestion was withdrawn after the tutor reviewed your question.'
      : learnerDismissed ? 'You dismissed this optional review. You can restore it from Gaps & Roadmap.'
        : reviewWhy(ops);
    const n = stepIndex(d.returnId || S.segmentId) + 1;
    const back = n ? `Return to step ${n}` : 'Return';
    add(root, h('div', { class: 'detour' },
      h('div', { class: 'eyebrow' }, active.length ? `Optional review · +${sumMin(active)} min` : 'Optional review'),
      h('p', { class: 'detour-why' }, why),
      n ? h('p', { class: 'muted small' }, `Your place is kept: step ${n} resumes where you left it.`) : null,
      h('div', { class: 'row' },
        !d.started && active.length ? h('button', { type: 'button', class: 'btn btn-primary', dataset: { fk: 'rv-start' }, onclick: () => { d.started = true; refreshStep(); } }, 'Start') : null,
        statusBadge ? h('span', { class: 'badge', dataset: { sev: statusBadge[0] } }, statusBadge[1]) : null,
        h('button', { type: 'button', class: 'btn', dataset: { fk: 'rv-back' }, onclick: closeReview }, d.started || !active.length ? back : 'Later'))));
  }

  function plannedStage(root, b) {
    add(root, h('div', { class: 'idea' }, h('div', { class: 'eyebrow' }, 'Planned lecture'),
      h('p', null, 'This lecture is outlined but not available yet. Its goals are below, with anything the Studio has already scheduled for you here.'),
      inline(b.summary || '', h('p', { class: 'muted' }))));
  }

  function renderMeta(seg) {
    const root = clear($('step-meta'));
    if (S.detour) { add(root, h('span', { class: 'badge', dataset: { sev: 'minor' } }, 'Optional'), h('span', { class: 'muted' }, 'Not one of the authored steps')); return; }
    if (!seg) return;
    const obj = objectiveOf(seg);
    const done = isDone(seg.segment_id);
    const visited = isVisited(seg.segment_id);
    const segTimeS = S.lecture && S.lecture.segment_time_s ? (S.lecture.segment_time_s[seg.segment_id] || 0) : 0;
    add(root, h('span', { class: 'kind-tag' }, icon(seg.kind), KIND_LABEL[seg.kind] || seg.kind),
      done
        ? h('span', { class: 'status-pill', dataset: { status: 'done' } }, icon('check', ''), 'Done')
        : visited
          ? h('span', { class: 'status-pill', dataset: { status: 'visited' } }, h('span', { class: 'ol-visited', 'aria-hidden': 'true' }), 'Visited')
          : null,
      segTimeS >= 1 ? h('span', { class: 'chip chip-quiet kbd-time', title: 'Time spent on this section' }, formatDuration(segTimeS)) : null,
      obj ? h('span', { class: 'muted step-goal', title: plain(obj.text) }, `Goal: ${goalLabel(obj)}`) : null,
      h('span', { class: 'spacer' }),
      h('button', {
        type: 'button', class: done ? 'btn btn-small is-done' : 'btn btn-small', 'aria-pressed': String(done), dataset: { fk: 'step-done' },
        onclick: () => write('/api/progress/update', { lecture_id: S.lectureId, segment_id: seg.segment_id, done: !done }),
      }, done ? icon('check', '') : null, done ? 'Done' : 'Mark done'));
  }

  /** Next base lecture to continue into after finishing the current lecture or supplemental lesson. */
  function nextLectureTarget() {
    if (!S.course || !Array.isArray(S.course.roadmap)) return null;
    const road = S.course.roadmap;
    if (isSupplemental()) {
      const aIdx = road.findIndex((l) => l.lecture_id === S.lecture.anchor_lecture_id);
      if (aIdx < 0) return road.find((l) => l.status === 'full') || road[0] || null;
      return S.lecture.position === 'after' ? (road[aIdx + 1] || road[aIdx]) : road[aIdx];
    }
    const idx = road.findIndex((l) => l.lecture_id === S.lectureId);
    return idx >= 0 ? (road[idx + 1] || null) : null;
  }

  function renderNav(seg) {
    const root = clear($('step-nav'));
    const ask = h('button', { type: 'button', class: 'btn nav-ask', id: 'ask-open', dataset: { fk: 'ask-open' }, 'aria-expanded': String(Boolean(S.ask)), onclick: () => openAsk() }, icon('chat', ''), h('span', null, 'Ask about this'));
    if (S.detour) {
      const n = stepIndex(S.detour.returnId || S.segmentId) + 1;
      add(root, h('button', { type: 'button', class: 'btn nav-prev', dataset: { fk: 'nav-prev' }, onclick: closeReview }, n ? `← Step ${n}` : '← Back'), ask, h('span', { class: 'nav-next' }));
      return;
    }
    const prev = neighbor(-1);
    const next = neighbor(1);
    const nextLec = !next && seg && (isSupplemental() || seg.kind !== 'recap') ? nextLectureTarget() : null;
    add(root,
      h('button', { type: 'button', class: 'btn nav-prev', disabled: !prev, title: prev ? stepDisplayTitle(prev) : null, dataset: { fk: 'nav-prev' }, onclick: () => { if (prev) goStep(prev.segment_id); } }, '← Prev'),
      ask,
      next ? h('button', { type: 'button', class: 'btn btn-primary nav-next', dataset: { fk: 'nav-next' }, onclick: () => goStep(next.segment_id) }, h('span', null, `Next: ${stepDisplayTitle(next)} →`))
        : nextLec ? h('button', {
          type: 'button', class: 'btn btn-primary nav-next', dataset: { fk: 'nav-next-lec' },
          onclick: () => (nextLec.status === 'full' ? studyLecture(nextLec.lecture_id) : openLectureDetail(nextLec.lecture_id)),
        }, h('span', null, `Continue to ${nextLec.lecture_id} · ${lectureName(nextLec)} →`))
          : h('span', { class: 'nav-next muted' }, seg ? 'Last step' : ''));
  }

  function relatedSteps(seg, kinds) {
    const i = stepIndex(seg.segment_id);
    const obj = seg.objective_ids || [];
    const list = steps().slice(i + 1).filter((s) => kinds.includes(s.kind) && (s.objective_ids || []).some((o) => obj.includes(o))).slice(0, 3);
    if (!list.length) return null;
    return h('div', { class: 'related' }, list.map((s) => h('button', { type: 'button', onclick: () => goStep(s.segment_id) }, `Step ${stepIndex(s.segment_id) + 1} · ${KIND_LABEL[s.kind] || s.kind}: ${stepDisplayTitle(s)}`)));
  }

  function renderDetails(seg) {
    const root = clear($('details'));
    const b = base();
    const sec = (title, ...children) => {
      const kids = children.flat(Infinity).filter(Boolean);
      return kids.length ? h('section', { class: 'd-sec' }, h('h3', null, title), kids) : null;
    };
    const materials = h('div', { class: 'd-foot' }, h('button', { type: 'button', class: 'btn btn-small', onclick: openMaterials }, 'All lecture materials'));
    add(root, h('h2', { class: 'details-title', id: 'details-title' }, S.detour ? 'Review details' : 'Details for this step'));
    if (S.detour) {
      const ops = reviewOps(S.detour);
      const active = ops.filter((o) => o.status === 'active');
      if (!S.detour.started && active.length) add(root, h('p', { class: 'muted' }, 'Start the review to see its worked explanation, checks and resources.'));
      else add(root, ops.map((op) => opCard(op, S.lectureId)));
      if (active.length) {
        add(root, h('div', { class: 'd-foot' }, h('button', {
          type: 'button', class: 'btn btn-small btn-ghost', dataset: { fk: 'rv-dismiss' },
          onclick: async () => { for (const op of active) await mutateOp(S.lectureId, op.op_id, 'dismiss'); },
        }, 'Not needed'), h('span', { class: 'muted small' }, 'Removes this review. You can restore it from Gaps & Roadmap.')));
      }
      return;
    }
    if (!seg) {
      const tl = S.lecture.timeline;
      add(root,
        b.objectives.length ? sec('Goals', h('ol', { class: 'plain-list' }, b.objectives.map((o) => inline(o.text, h('li'))))) : null,
        b.builds_on ? sec('Builds on', h('dl', { class: 'kv' }, ['math', 'mental_model', 'codebase'].filter((k) => b.builds_on[k]).flatMap((k) => [h('dt', null, k.replace('_', ' ')), h('dd', null, b.builds_on[k])]))) : null,
        sec('Scheduled for you', [...tl.start, ...tl.end].map(opById).filter(Boolean).map((op) => opCard(op, S.lectureId))),
        materials);
      return;
    }
    const c = seg.content || {};
    if (isPredictionGated(seg)) {
      add(root, h('p', { class: 'muted' }, 'Step details unlock after you commit a prediction or choose Skip & show above.'), materials);
      return;
    }
    const m = c.media_id ? mediaById(c.media_id) : null;
    const primaryRes = c.resource_id ? b.resources.find((x) => x.resource_id === c.resource_id) || null : null;
    const resCtx = { lectureId: S.lectureId, segmentId: seg.segment_id, recommendedSection: recommendedSectionForSegment(seg, primaryRes), conceptIds: seg.concept_ids };
    const res = (ids) => resourceList((ids || []).map((id) => b.resources.find((r) => r.resource_id === id)).filter(Boolean), resCtx);
    const transcript = m && m.transcript_md ? disclosure(`tr:${m.media_id}`, false, 'more', 'Transcript', md(m.transcript_md, 'prose compact')) : null;
    const k = seg.kind;
    if (k === 'video') {
      add(root, sec('Key ideas', c.notes_md ? md(c.notes_md) : null), transcript,
        sec('Source', m ? h('p', { class: 'small' }, [m.speaker || m.credit, m.title].filter(Boolean).join(' · ')) : null, m && m.resource_id ? res([m.resource_id]) : null));
    } else if (k === 'manim') {
      add(root, sec('What to watch for', c.notes_md ? md(c.notes_md) : null), transcript,
        sec('Derivation and check', relatedSteps(seg, ['reading', 'quiz', 'exercise'])));
    } else if (k === 'diagram') {
      add(root, sec('What the figure shows', m && m.alt ? h('p', { class: 'prose' }, m.alt) : null),
        sec('Walkthrough', c.notes_md ? md(c.notes_md) : null),
        sec('See it used', relatedSteps(seg, ['reading', 'exercise'])));
    } else if (k === 'reading' || k === 'break') {
      const rest = splitLead(c.body_md).rest;
      add(root, rest ? md(rest) : null, sec('References', res(c.resource_ids)));
    } else if (k === 'paper') {
      const rest = splitLead(c.excerpt_md).rest;
      const r = b.resources.find((x) => x.resource_id === c.resource_id);
      add(root, sec('Excerpt or paraphrase, as labelled', rest ? md(rest) : null, c.attribution ? h('p', { class: 'muted small' }, c.attribution) : null),
        sec('Source and limits', r ? resourceList([r], resCtx) : null,
          h('p', { class: 'muted small' }, 'A short attributed excerpt or a labelled paraphrase, not the paper. Read the source before relying on a detail or a number.')));
    } else if (k === 'exercise') {
      const ex = b.exercises.find((e) => e.exercise_id === c.exercise_id);
      const copyLine = (text, okText) => h('div', { class: 'codeline' }, h('code', null, text),
        h('button', { type: 'button', class: 'btn btn-small', onclick: async () => toast(await copyText(text) ? okText : 'Copy failed; select the text instead.') }, 'Copy'));
      if (ex) {
        const mode = exerciseMode(ex);
        const fns = (ex.functions || []).length || (ex.stretch_functions || []).length
          ? h('div', { class: 'fnlist', 'aria-label': 'Functions to implement' }, (ex.functions || []).map((f) => h('code', null, f)), (ex.stretch_functions || []).map((f) => h('code', { title: 'Stretch' }, `${f} ★`))) : null;
        if (mode.kind === 'lab') {
          // A real lab folder for this lecture: the only case with a cd line and a runnable test command.
          add(root,
            sec('Starter pointers',
              copyLine(`cd ${shellQuote(mode.dir)}`, 'Copied.'),
              mode.own ? null : h('p', { class: 'muted small' }, 'Copy the lab folder somewhere of your own before editing, so the course checkout stays clean for updates.'),
              fns,
              h('p', { class: 'muted small' }, `Your code goes in ${ex.starter_file}.`)),
            ex.test_command ? sec('Test command', copyLine(ex.test_command, 'Test command copied.'),
              h('p', { class: 'muted small' }, /\bLAB_STARTER=1\b/.test(ex.test_command)
                ? 'Run it in your own terminal. Without LAB_STARTER=1 the suite checks the reference solutions, which is not your work.'
                : 'Run it in your own terminal, from the lab folder above.')) : null);
        } else if (mode.kind === 'guided') {
          // No files ship for this exercise: say so, and show what to build and how to judge it.
          add(root,
            sec('Guided implementation spec',
              h('p', null, h('span', { class: 'badge', dataset: { sev: 'quiet' } }, GUIDED_LABEL)),
              h('p', { class: 'muted small' }, 'No starter or test files ship with this exercise. Build it in your own workspace and judge it against the expected result yourself.'),
              ex.target_module ? h('p', { class: 'small' }, 'Suggested module: ', h('code', null, ex.target_module)) : null,
              fns,
              ex.suggested_test_class ? h('p', { class: 'muted small' }, 'If you write your own tests, a fitting test class name is ', h('code', null, ex.suggested_test_class), '.') : null,
              h('p', { class: 'muted small' }, 'The expected result on the task card above is the whole check: there is nothing to run from the course.')));
        } else if (mode.kind === 'missing') {
          add(root,
            sec('Starter pointers',
              h('div', { class: 'notice', dataset: { tone: 'warn' } }, `This exercise has a runnable lab (${mode.folder}), but that folder was not found on this machine. Run the plugin installer again to restore your lab copy, or copy labs/${mode.folder} out of the course, then reopen this step.`),
              fns,
              h('p', { class: 'muted small' }, `Your code goes in ${ex.starter_file}.`)),
            ex.test_command ? sec('Test command', copyLine(ex.test_command, 'Test command copied.'),
              h('p', { class: 'muted small' }, `Run it from inside the ${mode.folder} lab folder once it is in place.`)) : null);
        } else {
          // A supplemental lesson: its exercise text and any command come from the tutor, not from the reviewed course.
          add(root,
            fns || ex.starter_file ? sec('Starter pointers', fns,
              ex.starter_file ? h('p', { class: 'muted small' }, 'Suggested file, in a workspace of your own: ', h('code', null, ex.starter_file)) : null) : null,
            ex.test_command ? sec('Suggested check',
              h('div', { class: 'notice', dataset: { tone: 'warn' } }, TUTOR_COMMAND_LABEL),
              copyLine(ex.test_command, 'Command copied. Read it before you run it.'),
              h('p', { class: 'muted small' }, 'This command was written by the tutor for this lesson. It is not part of the reviewed course and no lab folder ships with it.')) : null);
        }
        add(root, ex.hints_md ? disclosure(`hint:${ex.exercise_id}`, false, 'more', 'Hints', md(ex.hints_md, 'prose compact')) : null);
      }
    } else if (k === 'quiz') {
      const hidden = { remedial: 0, stretch: 0 };
      for (const id of c.quiz_ids || []) { const q = b.quizzes.find((x) => x.quiz_id === id); if (q && !S.lecture.quiz_visibility[id]) hidden[q.band] = (hidden[q.band] || 0) + 1; }
      add(root, sec('After you answer',
        h('p', { class: 'muted' }, 'The explanation appears under a question once you answer it, and a missed question can be retried.'),
        hidden.remedial || hidden.stretch ? h('p', { class: 'muted small' }, [
          hidden.remedial ? `${plural(hidden.remedial, 'remedial question')} held back until needed` : null,
          hidden.stretch ? `${plural(hidden.stretch, 'stretch question')} unlock later` : null].filter(Boolean).join(' · ')) : null));
    } else if (k === 'recap') {
      const rest = splitLead(c.body_md).rest;
      const nextLec = nextLectureTarget();
      add(root, sec('Takeaways', rest ? md(rest) : null),
        sec('Go back to', h('div', { class: 'related' }, outlineGroups().filter((g) => g.key !== 'wrap').map((g) => {
          const obj = b.objectives.find((o) => o.objective_id === g.key);
          return h('button', { type: 'button', onclick: () => goStep(g.items[0].seg.segment_id) }, `Step ${g.items[0].i + 1} · ${obj ? goalLabel(obj) : 'Start here'}`);
        }))),
        nextLec ? sec('Next lecture', h('p', null, `${nextLec.lecture_id} · ${lectureName(nextLec)} `,
          h('span', { class: 'badge', dataset: { sev: nextLec.status === 'full' ? 'ok' : 'quiet' } }, nextLec.status === 'full' ? 'Available' : 'Planned')),
        h('button', { type: 'button', class: 'btn btn-small', onclick: () => (nextLec.status === 'full' ? studyLecture(nextLec.lecture_id) : openLectureDetail(nextLec.lecture_id)) }, nextLec.status === 'full' ? 'Study next lecture' : 'See its outline')) : null);
    }
    const active = reviewsFor(stepIndex(seg.segment_id)).filter((o) => o.status === 'active');
    if (active.length) {
      add(root, sec('Optional review', h('div', { class: 'row' },
        h('span', null, `${reviewTitle({ ids: active.map((o) => o.op_id) })} · ${sumMin(active)} min`),
        h('button', { type: 'button', class: 'btn btn-small', dataset: { fk: 'd-review' }, onclick: () => openReview(active.map((o) => o.op_id)) }, 'Open review'))));
    }
    if (isSupplemental() && !neighbor(1)) {
      const nextLec = nextLectureTarget();
      if (nextLec) {
        add(root, sec('Next lecture', h('p', null, `${nextLec.lecture_id} · ${lectureName(nextLec)} `,
          h('span', { class: 'badge', dataset: { sev: nextLec.status === 'full' ? 'ok' : 'quiet' } }, nextLec.status === 'full' ? 'Available' : 'Planned')),
        h('button', { type: 'button', class: 'btn btn-small', dataset: { fk: 'd-next-lec' }, onclick: () => (nextLec.status === 'full' ? studyLecture(nextLec.lecture_id) : openLectureDetail(nextLec.lecture_id)) }, `Continue to ${nextLec.lecture_id}`)));
      }
    }
    add(root, renderStepNotesSection(seg), materials);
  }

  /** Repaints the text of the current step from fresh data. Never touches the player, the cursor or the ask draft. */
  function refreshStep() {
    if (!$('step-title') || !base()) return;
    const b = base();
    const seg = currentSegment();
    const d = S.detour;
    const i = stepIndex();
    const total = steps().length;
    keepFocus(() => {
      const sup = $('sup-banner');
      if (sup) {
        if (isSupplemental()) {
          const anchorId = S.lecture.anchor_lecture_id;
          const pos = S.lecture.position === 'after' ? 'after' : 'before';
          const meta = supplementalMeta(S.lectureId);
          const status = S.lecture.supplemental_status || (meta && meta.status) || 'active';
          const orphaned = Boolean(S.lecture.orphaned || (meta && meta.orphaned) || (anchorId && !lectureMeta(anchorId)));
          const backId = anchorId && lectureMeta(anchorId) ? anchorId : fallbackLectureId(S.course, S.lectureId);
          const [sev, label] = SUP_STATUS[status] || ['quiet', status];
          const readable = !(meta && meta.unavailable) && status !== 'unavailable';
          const act = (action, text, cls) => h('button', {
            type: 'button', class: cls || 'btn btn-small', dataset: { fk: `sup-${action}` }, onclick: () => mutateSupplemental(S.lectureId, action),
          }, text);
          sup.hidden = false;
          sup.dataset.status = orphaned && status !== 'dismissed' ? 'orphaned' : status;
          add(clear(sup),
            h('span', { class: 'sup-banner-text' }, `Supplemental lesson added for you · Anchor: ${pos} ${anchorId} · `),
            backId ? h('button', { type: 'button', class: 'linkish sup-back', dataset: { fk: 'sup-back' }, onclick: () => studyLecture(backId) }, '← Return to base course') : null,
            h('span', { class: 'badge', dataset: { sev } }, label),
            orphaned && status !== 'orphaned' ? h('span', { class: 'badge', dataset: { sev: 'moderate' } }, 'Anchor removed') : null,
            h('span', { class: 'spacer' }),
            status === 'active' || status === 'orphaned' ? act('complete', 'Mark complete') : null,
            status === 'completed' && readable ? act('restore', 'Reopen') : null,
            status === 'dismissed' && readable && !orphaned ? act('restore', 'Restore') : null,
            status !== 'dismissed' ? act('dismiss', 'Dismiss', 'btn btn-small btn-ghost') : null,
            S.lecture.reason_md ? h('span', { class: 'sup-note sup-reason', id: 'sup-reason' }, inline(S.lecture.reason_md, h('span'))) : null,
            orphaned ? h('span', { class: 'sup-note' }, `Its anchor lecture (${anchorId}) was removed by a course update. You can still review or dismiss this lesson.`) : null,
            status === 'dismissed' ? h('span', { class: 'sup-note' }, 'Dismissed: answers and progress here are not saved until you restore it.') : null);
        } else {
          sup.hidden = true;
          delete sup.dataset.status;
          clear(sup);
        }
      }
      $('step-pos').textContent = !seg ? 'Planned lecture'
        : `${d ? 'Optional review at step' : 'Step'} ${i + 1} of ${total} · ${seg.start_min}–${seg.start_min + seg.duration_min} min`;
      const stepTitleEl = $('step-title');
      stepTitleEl.textContent = d ? reviewTitle(d) : seg ? stepDisplayTitle(seg) : lectureName(b);
      stepTitleEl.dataset.locked = String(Boolean(!d && seg && isPredictionGated(seg)));
      renderMeta(seg);
      const body = clear($('stage-body'));
      const mediaEl = $('stage-media');
      const resizerEl = $('stage-resizer');
      const hasMedia = Boolean(seg && !d && seg.content && seg.content.media_id && mediaById(seg.content.media_id));
      if (d) {
        if (mediaEl) mediaEl.hidden = false;
        if (resizerEl) resizerEl.hidden = true;
        reviewStage(body, d);
      } else if (!seg) {
        if (mediaEl) mediaEl.hidden = false;
        if (resizerEl) resizerEl.hidden = true;
        plannedStage(body, b);
      } else {
        const gated = isPredictionGated(seg);
        if (mediaEl) mediaEl.hidden = gated;
        if (resizerEl) resizerEl.hidden = !hasMedia || gated;
        if (hasPrediction(seg)) renderPredictionGate(body, seg);
        if (!gated) (STAGE[seg.kind] || STAGE.reading)(body, seg);
      }
      renderToday();
      renderTeacherLine();
      $('reply-slot').hidden = Boolean(S.ask) || !seg;
      renderNav(seg);
      renderAskStatus();
      renderDetails(seg);
    });
    S.flash.clear();
  }

  /** Shows a step: stops the previous media first, then builds this step's own stage. */
  function renderEmptyCourseCard(root, title, subtitle) {
    add(clear(root), h('div', { class: 'empty-course-card', style: 'max-width:640px;margin:48px auto;padding:28px;border:1px solid var(--border);border-radius:12px;background:var(--card)' },
      h('div', { class: 'eyebrow' }, 'No course mounted yet'),
      h('h1', { style: 'margin:6px 0 8px' }, title),
      h('p', { class: 'muted', style: 'margin-bottom:16px' }, subtitle),
      h('div', { class: 'row', style: 'flex-wrap:wrap;gap:8px' },
        h('button', { type: 'button', class: 'btn btn-primary', dataset: { fk: 'empty-browse-catalog' }, onclick: () => setLayout('explore') }, 'Explore Catalog'),
        h('button', { type: 'button', class: 'btn', dataset: { fk: 'empty-open-papers' }, onclick: () => setLayout('papers') }, 'Open Paper Reader'),
        h('button', { type: 'button', class: 'btn', dataset: { fk: 'empty-mount-git' }, onclick: () => openMountFromGit('') }, 'Add Course by Git URL'),
        h('button', { type: 'button', class: 'btn', dataset: { fk: 'empty-create-course' }, onclick: () => openCreateCourseModal() }, '+ Create Course'))));
  }

  const LESSON_SHELL_IDS = ['outline', 'outline-resizer', 'outline-scrim', 'workspace'];
  function renderStep() {
    if (noCourseMounted()) {
      stopPlayer();
      const lesson = $('lesson');
      if (lesson) {
        for (const id of LESSON_SHELL_IDS) {
          const el = $(id);
          if (el) el.hidden = true;
        }
        let empty = $('lesson-empty');
        if (!empty) {
          empty = h('div', { id: 'lesson-empty', class: 'lesson-empty' });
          add(lesson, empty);
        }
        empty.hidden = false;
        renderEmptyCourseCard(
          empty,
          'Connect a course repository to start learning',
          'Courses live in their own Git repositories and are mounted read-only as submodules in your private learner repo. Explore the catalog, mount a course Git URL, or create a new course from a topic or book.');
      }
      return;
    }
    const empty = $('lesson-empty');
    if (empty) empty.remove();
    for (const id of LESSON_SHELL_IDS) {
      const el = $(id);
      if (el) el.hidden = false;
    }
    buildLessonShell();
    if (!base()) return;
    const seg = currentSegment();
    const m = seg && !S.detour && seg.content && seg.content.media_id ? mediaById(seg.content.media_id) : null;
    stopPlayer();
    clear($('stage-media'));
    const area = $('stage-area');
    area.dataset.kind = S.detour ? 'review' : seg ? seg.kind : 'planned';
    area.dataset.media = String(Boolean(m));
    $('stage-resizer').hidden = !m || Boolean(seg && !S.detour && isPredictionGated(seg));
    if (m) renderMedia(seg, m);
    refreshStep();
    renderOutline();
    renderAsk();
  }

  function openMaterials() {
    const dlg = $('materials-dialog');
    const b = base();
    if (!b) return;
    const row = (seg) => {
      const st = segmentStatus(seg.segment_id);
      return h('button', { type: 'button', class: 'mat-row', 'aria-current': seg.segment_id === S.segmentId ? 'step' : null, dataset: { status: st }, onclick: () => { dlg.close(); goStep(seg.segment_id); } },
        h('span', { class: 'mono muted' }, String(stepIndex(seg.segment_id) + 1)),
        h('span', { class: 'row', style: 'gap:6px;flex-wrap:nowrap' },
          st === 'done' ? icon('check', 'ol-check') : st === 'visited' ? h('span', { class: 'ol-visited', title: 'Visited', 'aria-hidden': 'true' }) : null,
          h('span', null, stepDisplayTitle(seg))),
        h('span', { class: 'muted small' }, `${seg.duration_min} min`));
    };
    const body = h('div', { class: 'dlg-body' });
    add(body, inline(b.summary || '', h('p', { class: 'muted' })));
    for (const [label, kinds] of [['Videos, animations and diagrams', ['video', 'manim', 'diagram']], ['Readings', ['reading']], ['Papers', ['paper']], ['Exercises', ['exercise']], ['Checks', ['quiz']], ['Pause and recap', ['break', 'recap']]]) {
      const list = b.segments.filter((s) => kinds.includes(s.kind));
      if (list.length) add(body, h('div', { class: 'group' }, h('h3', null, `${label} (${list.length})`), list.map(row)));
    }
    const reviews = overlayOps().filter((o) => o.status === 'active' || o.status === 'completed');
    if (reviews.length) {
      add(body, h('div', { class: 'group' }, h('h3', null, `Optional reviews (${reviews.length})`), reviews.map((op) => h('button', { type: 'button', class: 'mat-row', onclick: () => { dlg.close(); showOp(op.op_id); } },
        h('span', { class: 'mono muted' }, '+'), h('span', null, clipText(opTitle(op), 90)), h('span', { class: 'muted small' }, op.status === 'completed' ? 'done' : `${op.est_min || 0} min`)))));
    }
    for (const [kind, label] of [['paper', 'Papers'], ['book', 'Books'], ['video', 'Lectures and videos'], ['doc', 'Documentation']]) {
      const items = b.resources.filter((r) => (r.kind || 'doc') === kind);
      if (!items.length) continue;
      add(body, h('div', { class: 'group' }, h('h3', null, `References · ${label}`), h('ul', { class: 'res-list' }, items.map((r) => h('li', { style: 'display:block' },
        h('div', { class: 'row', style: 'gap:6px' },
          r.url ? extLink(r.url, r.title) : h('span', null, r.title),
          isPaperResource(r) ? h('button', {
            type: 'button', class: 'btn btn-small btn-ghost',
            onclick: () => openPaperFromRef({
              arxiv_id_or_url: r.arxiv_id || undefined, pdf_url: r.pdf_url || undefined, url: r.url || undefined, title: r.title,
              series_id: S.seriesId || undefined, lecture_id: S.lectureId || undefined, resource_id: r.resource_id || undefined,
            }),
          }, 'Read in Paper Reader') : null),
        h('div', { class: 'muted small' }, [r.authors, r.year, r.note].filter(Boolean).join(' · ')))))));
    }
    add(clear(dlg), h('div', { class: 'dlg' },
      h('div', { class: 'dlg-head' }, h('h2', { id: 'materials-dialog-title' }, `All lecture materials · ${isSupplemental() ? lectureName(b) : b.lecture_id}`),
        h('button', { type: 'button', class: 'btn btn-small', onclick: () => dlg.close() }, 'Close')),
      body));
    dlg.showModal();
  }

  // ---------------------------------------------------------------------
  // Ask about this: a one-shot pinned question, then the host owns the chat
  // ---------------------------------------------------------------------
  /** Freezes where the learner is, in words they can check. Called on click, not on send. */
  function freezePin(itemPin) {
    const seg = currentSegment();
    const d = S.detour;
    const pin = { segment_id: seg ? seg.segment_id : null };
    const t = playerTime();
    if (t) { pin.media_id = S.player.mediaId; pin.media_time_s = Math.round(t.t * 10) / 10; pin.time_kind = t.kind; }
    pin.tab = d ? 'bridges' : seg ? PIN_TAB[seg.kind] || 'reading' : 'roadmap';
    if (d && d.ids[0]) pin.item_id = d.ids[0];
    else if (seg && seg.kind === 'exercise' && seg.content.exercise_id) pin.item_id = seg.content.exercise_id;
    if (itemPin) Object.assign(pin, itemPin);
    const name = d ? reviewTitle(d) : seg ? stepDisplayTitle(seg) : lectureName(base());
    const timeLabel = t ? `${clock(t.t)} (${t.kind === 'playhead' ? 'playhead' : 'chapter start'})` : null;
    const where = timeLabel || (seg ? shortId(seg.segment_id) : lectureDisplay(S.lectureId));
    return { pin, label: `${clipText(name, 48)} · ${where}` };
  }
  const availableAgents = () => (S.settings && S.settings.ask && Array.isArray(S.settings.ask.agents) && S.settings.ask.agents.length
    ? S.settings.ask.agents : DEFAULT_SETTINGS.ask.agents);
  const defaultAskAgent = () => (S.settings && S.settings.ask && typeof S.settings.ask.default_agent === 'string'
    ? S.settings.ask.default_agent : '');
  const agentLabel = (id) => {
    const hit = availableAgents().find((x) => x.id === id);
    return hit ? hit.label : (id || 'Host default');
  };
  function buildAgentSelect({ id, cls, value, disabled, fk, ariaLabel = 'Agent or model', onchange }) {
    const list = availableAgents();
    const cur = typeof value === 'string' ? value : '';
    const hasCur = list.some((x) => x.id === cur);
    const opts = hasCur ? list : [...list, { id: cur, label: cur || 'Host default' }];
    const sel = h('select', {
      id, class: cls, 'aria-label': ariaLabel, disabled: Boolean(disabled), dataset: fk ? { fk } : null,
      onchange: (e) => { if (onchange) onchange(e.target.value); },
    }, opts.map((opt) => h('option', { value: opt.id, selected: opt.id === cur }, opt.label)));
    sel.value = cur;
    return sel;
  }

  function newAsk(itemPin, text) {
    const snap = freezePin(itemPin);
    const agent = defaultAskAgent();
    // A new pin is a new request: one idempotency key per pin, reused only by an explicit retry.
    // The pin also freezes the course it was taken in (series id and switch generation) and
    // that course's tutor session key, so nothing started here can be delivered into another course.
    return { request_id: uuid(), lecture_id: S.lectureId, series_id: S.seriesId, pin: snap.pin, label: snap.label, text, question_id: null, busy: false, error: null, itemPin: itemPin || null, gen: S.seriesGen, tutor_key: tutorKey(), agent, initial_agent: agent, start_new_chat: false };
  }
  /** True while the course an ask (or a saved question) was pinned in is still the active one. */
  const sameCourse = (x) => x.gen === S.seriesGen && x.series_id === S.seriesId;
  function openAsk(itemPin, prefix) {
    if (!base() || (S.ask && S.ask.busy)) return;
    const keep = S.ask && !S.ask.question_id ? S.ask.text : S.draft;
    pauseMedia();
    S.ask = newAsk(itemPin, keep || prefix || '');
    renderAsk();
    renderAskStatus();
    const ta = $('ask-text');
    if (ta) { ta.focus(); ta.setSelectionRange(ta.value.length, ta.value.length); }
  }
  /** From a card or another destination: go to the lecture, then pin. */
  function askFromCard(itemPin, prefix) {
    for (const d of [$('detail-dialog'), $('lecture-dialog')]) if (d.open) d.close();
    if (VIEW !== 'companion' && S.layout !== 'lecture') setLayout('lecture');
    openAsk(itemPin, prefix);
  }
  /**
   * Ask about one overlay item (a review, a check, a note). A card of another
   * lecture opens that lecture first, so the pin names the lecture and the item
   * the question is really about instead of whatever step happened to be open.
   */
  async function askAboutOp(lectureId, op) {
    if (S.ask && S.ask.busy) return;
    const prefix = `About “${opTitle(op).slice(0, 60)}”: `;
    if (lectureId !== S.lectureId) {
      if (VIEW === 'companion' || !(await studyLecture(lectureId))) return;
    }
    const here = Boolean(opById(op.op_id));
    // Show the item where it is anchored, then pin to it. An item that is no longer in this lecture gets a plain step pin.
    if (here && VIEW !== 'companion') showOp(op.op_id);
    askFromCard(here ? { item_id: op.op_id } : null, prefix);
  }
  function closeAsk() {
    const a = S.ask;
    if (!a || a.busy) return;
    if (!a.question_id) S.draft = a.text;
    S.ask = null;
    renderAsk();
    renderAskStatus();
    const b = $('ask-open');
    if (b) b.focus({ preventScroll: true });
    // The Companion holds its position while a question is being written; catch up with the Studio now.
    if (VIEW === 'companion') sync({ force: true });
  }

  const canSplit = () => {
    const bridge = window.sidecar || sc;
    return VIEW === 'studio' && document.documentElement.dataset.previewHost !== 'true' && Boolean(bridge && bridge.ui && typeof bridge.ui.toggleConversation === 'function');
  };
  /** A request, not a confirmation: hosts without split view ignore it or navigate. */
  function requestSplit(id) {
    const bridge = window.sidecar || sc;
    if (id && canSplit()) bridge.ui.toggleConversation(id, { split: 'right', replace: true });
  }

  /**
   * Starts a new host conversation. When a specific model/agent ID is chosen,
   * calls `/_sidecar/new-conversation` with `model` so the host passes it to
   * `startConversation(..., { model })`; falls back cleanly to `agent.startConversation`.
   */
  async function startAgentConversation(prompt, { title, model } = {}) {
    const bridge = window.sidecar || sc;
    if (!bridge) throw new Error('no_bridge');
    const chosen = typeof model === 'string' ? model.trim() : '';
    let result;
    if (chosen && typeof bridge.fetch === 'function') {
      const payload = { message: prompt, model: chosen };
      if (title) payload.title = title;
      const res = await bridge.fetch('/_sidecar/new-conversation', { method: 'POST', body: JSON.stringify(payload) });
      if (!res.ok) throw new Error('start_failed');
      result = await res.json();
    } else if (bridge.agent && typeof bridge.agent.startConversation === 'function') {
      result = await bridge.agent.startConversation(prompt, title);
    } else {
      throw new Error('no_bridge');
    }
    if (result && result.error) throw new Error('start_failed');
    const r = result && result.response;
    const id = (r && r.newConversation && r.newConversation.conversationId)
      || (r && r.new_conversation && r.new_conversation.conversation_id)
      || (result && result.conversationId)
      || null;
    if (typeof id !== 'string' || !id) throw new Error('no_conversation_id');
    return id;
  }

  /**
   * Hands a saved question to the tutor conversation of the course it was asked
   * in. Never sends twice silently. The session is read and remembered under the
   * key the pin captured, never under the live course, and nothing is sent once
   * the course has been switched.
   */
  async function handOff(item) {
    const bridge = window.sidecar || sc;
    if (!bridge || (!bridge.agent && !bridge.fetch)) throw new Error('no_bridge');
    if (!sameCourse(item)) throw new Error('series_changed');
    const key = item.tutor_key;
    const known = tutorId(key);
    let id = item.start_new_chat ? null : (known || bridge.conversationId || null);
    if (id && bridge.agent && typeof bridge.agent.sendMessage === 'function') {
      let result;
      try { result = await bridge.agent.sendMessage(item.prompt, id); } catch (e) { if (known) rememberTutor(null, key); throw e; }
      if (result && result.error) { if (known) rememberTutor(null, key); throw new Error('send_failed'); }
    } else {
      id = await startAgentConversation(item.prompt, {
        title: item.title || (S.course && S.course.course ? S.course.course.title : 'Learning Studio'),
        model: item.agent || '',
      });
      rememberTutor(id, key);
    }
    // The split view belongs to the course on screen; a course switched meanwhile keeps its own layout.
    if (sameCourse(item)) requestSplit(id);
    return id;
  }

  async function deliver(item) {
    // A question saved in a course that is no longer active is kept, but never auto-delivered into the new course's chat.
    if (!sameCourse(item)) { item.delivery = 'held'; return false; }
    item.delivery = 'sending';
    renderAskStatus();
    try { await handOff(item); item.delivery = 'sent'; } catch { item.delivery = sameCourse(item) ? 'failed' : 'held'; }
    return item.delivery === 'sent';
  }
  /** An explicit retry of the same saved question: same request, same Q-… record. */
  async function retrySend(item) {
    if (item.delivery === 'sending') return;
    if (!sameCourse(item)) { toast('That question belongs to another course. Switch back to that course to send it.'); return; }
    const ok = await deliver(item);
    if (ok && S.ask && S.ask.request_id === item.request_id) S.ask = null;
    renderAsk(); renderAskStatus(); renderTopbar();
    if (ok) toast(`Sent to ${PREVIEW ? 'the simulated tutor' : HOST_NAME}.`);
  }

  async function submitAsk() {
    const a = S.ask;
    if (!a || a.busy || a.question_id) return;
    const ta = $('ask-text');
    const text = (ta ? ta.value : a.text).trim();
    if (!text) { if (ta) ta.focus(); return; }
    const agentSel = $('ask-agent');
    const newChatChk = $('ask-new-chat');
    if (agentSel) a.agent = agentSel.value;
    if (newChatChk) a.start_new_chat = Boolean(newChatChk.checked);
    const chosenAgent = typeof a.agent === 'string' ? a.agent.trim() : '';
    const startNewChat = Boolean(a.start_new_chat);
    a.text = text; a.busy = true; a.error = null;
    renderAsk();
    try {
      // Attach optional agent/start_new_chat synchronously inside api() before its first await.
      S.pendingAskOptions = (chosenAgent || startNewChat)
        ? { ...(chosenAgent ? { agent: chosenAgent } : {}), ...(startNewChat ? { start_new_chat: true } : {}) }
        : null;
      // Local first: the record, its Q-… id and any immediate review exist before anything is sent.
      const res = await api('/api/ask', { request_id: a.request_id, lecture_id: a.lecture_id, question_text: text, pin: a.pin, series_id: a.series_id });
      a.question_id = res.question_id;
      const effectiveAgent = typeof res.agent === 'string' ? res.agent : chosenAgent;
      S.lastAskAgent.set(a.series_id, effectiveAgent);
      // The saved question carries the course it belongs to; every step below re-checks it after its await.
      const item = {
        request_id: a.request_id, question_id: res.question_id, text, label: a.label, lecture_id: a.lecture_id,
        series_id: a.series_id, gen: a.gen, tutor_key: a.tutor_key, prompt: res.prompt, local: res.local,
        agent: effectiveAgent, start_new_chat: startNewChat, title: S.course && S.course.course ? S.course.course.title : 'Learning Studio', delivery: 'saved',
      };
      if (sameCourse(a)) {
        S.asked.unshift(item);
        S.asked = S.asked.slice(0, 5);
        S.draft = '';
      }
      await sync({ force: true });
      if (!sameCourse(a)) {
        // The course was switched while this was being saved. The question is in the study plan of the
        // course it was asked in; it is not sent to the new course's tutor and the new draft is left alone.
        item.delivery = 'held';
        toast(`Saved as ${res.question_id} in the course you asked it in. It was not sent, because the course changed meanwhile.`);
      } else if (PREVIEW && !SIMULATED) { item.delivery = 'local'; if (S.ask === a) S.ask = null; } // no tutor is connected in this preview
      else if (await deliver(item)) { if (S.ask === a) S.ask = null; }
    } catch (e) {
      a.error = e.code === 'invalid_question' ? 'Questions can be up to 4,000 characters.'
        : e.code === 'unreachable' ? 'Not saved: the Studio backend is not reachable. Your draft is kept.' : `Not saved. ${errorText(e)}`;
      if (e.code === 'request_id_conflict') a.request_id = uuid();
    } finally {
      S.pendingAskOptions = null;
      a.busy = false;
      // Only the composer this request belongs to is repainted or refocused.
      if (S.ask === a || sameCourse(a)) {
        const hadFocus = !document.activeElement || document.activeElement === document.body || $('ask-slot').contains(document.activeElement);
        renderAsk(); renderAskStatus(); renderTopbar();
        if (!S.ask && hadFocus) { const b = $('ask-open'); if (b) b.focus({ preventScroll: true }); }
      }
    }
  }

  function privacyNote() {
    return h('details', { class: 'more' }, h('summary', null, 'What is shared?'),
      h('ul', { class: 'plain-list small' },
        h('li', null, h('strong', null, 'Host chat: '), PREVIEW ? 'nothing in this preview. In a host, ' : '', 'your question and this step’s lecture context (titles, the pinned time, related concepts) go to the conversation, where the host’s normal chat history applies.'),
        h('li', null, h('strong', null, 'This machine: '), 'the question, your progress and your answers are saved in your local study plan. A Git backup uploads them only if you set one up and press Pull & push.'),
        h('li', null, h('strong', null, 'Separate requests: '), 'loading a YouTube clip contacts YouTube; a remote catalog or a course update contacts that host.')));
  }

  function renderAsk() {
    const root = $('ask-slot');
    if (!root) return;
    const a = S.ask;
    const openBtn = $('ask-open');
    if (openBtn) openBtn.setAttribute('aria-expanded', String(Boolean(a)));
    const reply = $('reply-slot');
    if (reply) reply.hidden = Boolean(a) || !currentSegment();
    if (!a) { clear(root); return; }
    const item = a.question_id ? S.asked.find((x) => x.request_id === a.request_id) : null;
    const ta = h('textarea', {
      id: 'ask-text', maxlength: '4000', rows: '3', dataset: { fk: 'ask-text' }, readonly: Boolean(a.question_id) || a.busy, 'aria-describedby': 'ask-note',
      placeholder: 'What would you like explained? Basic questions are welcome.',
      oninput: (e) => { a.text = e.target.value; },
      onkeydown: (e) => {
        if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); submitAsk(); }
        else if (e.key === 'Escape') { e.preventDefault(); closeAsk(); }
      },
    });
    ta.value = a.text;
    const note = PREVIEW
      ? (SIMULATED ? 'Saves this question to your study plan. Simulated tutor: this preview replies with a scripted proposal and contacts no agent.'
        : 'Saves this question to your study plan and runs the local checks. No tutor is connected in this preview.')
      : `Saves this question to your study plan and sends it to ${HOST_NAME}. Chat follow-ups aren’t tracked. The first time, the host may ask your permission before the tutor writes its suggestion to the Studio’s private inbox.`;
    const failed = item && item.delivery === 'failed';
    const allowManualTime = !a.question_id && Boolean(a.pin.media_id) && (a.pin.time_kind === 'chapter' || a.pin.time_kind === 'manual');
    const timeInput = allowManualTime ? h('input', {
      type: 'text', id: 'ask-time', class: 'ask-time-input', dataset: { fk: 'ask-time' },
      placeholder: 'm:ss', 'aria-label': 'Manual timestamp (m:ss)', disabled: a.busy,
      value: a.pin.time_kind === 'manual' && typeof a.pin.media_time_s === 'number' ? clock(a.pin.media_time_s) : '',
      onkeydown: (e) => { if (e.key === 'Enter') { e.preventDefault(); applyManualTime(); } },
    }) : null;
    const applyManualTime = () => {
      if (!timeInput || a.busy || a.question_id) return;
      const secs = parseClock(timeInput.value);
      if (secs === null || secs < 0 || secs > 86400) {
        a.error = 'Enter a timestamp such as 1:25 or 1:02:15.';
        renderAsk();
        return;
      }
      a.pin = { ...a.pin, media_time_s: secs, time_kind: 'manual' };
      const prefix = a.label.includes(' · ') ? a.label.slice(0, a.label.lastIndexOf(' · ')) : a.label;
      a.label = `${prefix} · ${clock(secs)} (manual)`;
      // Changing the pinned timestamp creates a distinct question pin with a fresh request ID.
      a.request_id = uuid();
      a.error = null;
      renderAsk();
    };
    const hasExistingChat = Boolean(tutorId(a.tutor_key) || (sc && sc.conversationId));
    const askAgentSelect = !a.question_id ? buildAgentSelect({
      id: 'ask-agent', cls: 'ask-agent-select', value: a.agent || '', disabled: a.busy, fk: 'ask-agent',
      ariaLabel: 'Agent or model',
      onchange: (val) => {
        a.agent = val;
        const prev = S.lastAskAgent.has(a.series_id) ? S.lastAskAgent.get(a.series_id) : (a.initial_agent || '');
        if (hasExistingChat && val !== prev) {
          a.start_new_chat = true;
          const chk = $('ask-new-chat');
          if (chk) chk.checked = true;
        }
      },
    }) : null;
    const newChatInput = !a.question_id ? h('input', {
      type: 'checkbox', id: 'ask-new-chat', dataset: { fk: 'ask-new-chat' }, disabled: a.busy, checked: Boolean(a.start_new_chat),
      onchange: (e) => { a.start_new_chat = Boolean(e.target.checked); },
    }) : null;
    add(clear(root), h('div', { class: 'ask', id: 'ask-form', role: 'group', 'aria-label': 'Ask about this' },
      h('div', { class: 'ask-pin' }, icon('pin', 'kind'), h('span', null, 'Pinned to '), h('strong', { id: 'ask-pin-label' }, a.label),
        a.question_id ? h('span', { class: 'mono muted' }, a.question_id) : h('button', {
          type: 'button', class: 'btn btn-small btn-ghost', dataset: { fk: 'ask-repin' }, disabled: a.busy, title: 'Pin this question to where you are now instead',
          // Repin means "where I am now": an item override taken somewhere else is dropped, not carried along.
          onclick: () => { S.ask = newAsk(null, a.text); renderAsk(); },
        }, 'Repin'),
        h('span', { class: 'spacer' }),
        h('button', { type: 'button', class: 'btn btn-small btn-ghost', 'aria-label': 'Close', dataset: { fk: 'ask-close' }, disabled: a.busy, onclick: closeAsk }, icon('close', ''))),
      allowManualTime ? h('div', { class: 'ask-time-row' },
        h('label', { for: 'ask-time' }, 'Playhead unavailable — optional timestamp:'),
        timeInput,
        h('button', { type: 'button', class: 'btn btn-small', id: 'ask-time-apply', dataset: { fk: 'ask-time-apply' }, disabled: a.busy, onclick: applyManualTime }, 'Set time')) : null,
      h('label', { class: 'sr-only', for: 'ask-text' }, 'Your question'), ta,
      !a.question_id ? h('div', { class: 'ask-model-row' },
        h('label', { class: 'ask-agent-label', for: 'ask-agent' }, 'Agent / model'),
        askAgentSelect,
        h('label', { class: 'ask-new-chat', title: 'Start a fresh conversation instead of continuing the active course chat' }, newChatInput, h('span', null, 'New chat'))) : (a.agent ? h('div', { class: 'ask-model-row' }, h('span', { class: 'chip chip-quiet' }, `Agent: ${agentLabel(a.agent)}`)) : null),
      a.question_id ? null : h('button', {
        type: 'button', class: 'quick', dataset: { fk: 'ask-quick' }, disabled: a.busy, title: 'Puts exactly this wording in the box. Nothing is sent until you choose Ask & save.',
        onclick: () => { a.text = QUICK_QUESTION; renderAsk(); $('ask-text').focus(); },
      }, h('span', { class: 'muted' }, 'Quick question: '), `“${QUICK_QUESTION}”`),
      a.error ? h('div', { class: 'notice', dataset: { tone: 'err' }, role: 'alert' }, a.error) : null,
      failed ? h('div', { class: 'fallback', role: 'alert' },
        h('p', null, h('strong', null, `Saved as ${a.question_id}, but not sent. `), `Your question and any immediate review are in your study plan. ${PREVIEW ? 'The preview bridge' : 'The host'} did not accept the hand-off, and nothing is resent on its own.`),
        h('div', { class: 'row', style: 'margin-top:8px' },
          h('button', { type: 'button', class: 'btn btn-small btn-primary', dataset: { fk: 'ask-retry' }, onclick: () => retrySend(item) }, 'Retry'),
          h('button', { type: 'button', class: 'btn btn-small', dataset: { fk: 'ask-copy' }, onclick: async () => toast(await copyText(item.prompt) ? 'Prompt copied. Paste it into your agent conversation.' : 'Copy failed.') }, 'Copy prompt'),
          h('button', { type: 'button', class: 'btn btn-small', dataset: { fk: 'ask-import' }, onclick: openImport }, 'Import proposal…')))
        : h('div', { class: 'ask-actions' },
          h('button', { type: 'button', class: 'btn btn-primary', id: 'ask-send', dataset: { fk: 'ask-send' }, disabled: a.busy || Boolean(a.question_id), onclick: submitAsk }, a.busy ? (a.question_id ? 'Sending…' : 'Saving…') : 'Ask & save'),
          h('button', { type: 'button', class: 'btn btn-ghost', dataset: { fk: 'ask-cancel' }, disabled: a.busy, onclick: closeAsk }, 'Cancel'),
          talkButton('talk-ask')),
      h('p', { class: 'ask-note', id: 'ask-note' }, note), privacyNote()));
  }

  /** saved → sent → review pending → applied (or withdrawn), each shown separately. */
  function askStates(item) {
    const row = S.gaps ? S.gaps.audit.find((r) => r.question_id === item.question_id) : null;
    const ops = row ? row.ops : [];
    const out = [['ok', 'Saved']];
    if (item.delivery === 'sent') out.push(['ok', 'Sent']);
    else if (item.delivery === 'sending') out.push(['quiet', 'Sending…']);
    else if (item.delivery === 'failed') out.push(['moderate', 'Not sent']);
    else if (item.delivery === 'local') out.push(['quiet', 'Local check only']);
    else if (item.delivery === 'held') out.push(['quiet', 'Not sent · course changed']);
    if (row && row.status === 'invalid_proposal') out.push(['moderate', 'Proposal rejected']);
    else if (row && !row.provisional) {
      if (ops.some((o) => o.status === 'active' || o.status === 'completed')) out.push(['primary', 'Applied']);
      else if (ops.length || row.downgraded || (item.local && item.local.summary)) out.push(['quiet', 'Suggestion withdrawn']);
      else out.push(['primary', 'Reviewed · no change']);
    } else if (item.delivery === 'sent') out.push(['minor', 'Review pending']);
    return out;
  }

  function renderAskStatus() {
    const root = $('ask-status');
    if (!root) return;
    clear(root);
    if (!S.asked.length) return;
    const rows = h('div', { class: 'ask-rows' });
    for (const item of S.asked) {
      const row = S.gaps ? S.gaps.audit.find((r) => r.question_id === item.question_id) : null;
      const live = (row ? row.ops : []).filter((o) => o.status === 'active');
      const mine = live.filter((o) => o.lecture_id === S.lectureId).map((o) => opById(o.op_id)).filter(Boolean);
      // What this question placed on a lecture other than the one it was asked in. A question asked inside a
      // supplemental lesson puts its reviews on the lesson's anchor lecture, so without this line the learner
      // would see nothing happen where they are.
      const away = live.filter((o) => o.lecture_id && o.lecture_id !== S.lectureId && o.lecture_id !== item.lecture_id && o.type !== 'insert_lesson');
      const lesson = live.find((o) => o.type === 'insert_lesson' && o.lesson_id && o.lesson_id !== S.lectureId) || null;
      if ((away.length || lesson) && !S.later.has(`away:${item.question_id}`)) {
        const target = away.length ? away[0].lecture_id : null;
        const n = away.filter((o) => o.lecture_id === target).length;
        const isAnchor = Boolean(target) && isSupplemental() && S.lecture.anchor_lecture_id === target;
        add(rows, h('div', { class: 'review-banner', role: 'status', dataset: { q: item.question_id, away: target || lesson.lesson_id } },
          h('span', null,
            target ? [h('strong', null, `${plural(n, 'review')} added to ${target}`), isAnchor ? ', the lecture this lesson prepares you for' : ''] : null,
            target && lesson ? ' · ' : null,
            lesson ? h('strong', null, 'A supplemental lesson was added for you') : null),
          h('span', { class: 'spacer' }),
          target && VIEW !== 'companion' ? h('button', { type: 'button', class: 'btn btn-small', dataset: { fk: `ra-open-${item.question_id}` }, onclick: () => openLectureDetail(target, 'evolved') }, `Open ${target}`) : null,
          lesson && VIEW !== 'companion' ? h('button', { type: 'button', class: 'btn btn-small', dataset: { fk: `ra-lesson-${item.question_id}` }, onclick: () => studyLecture(lesson.lesson_id) }, 'Start lesson') : null,
          h('button', { type: 'button', class: 'btn btn-small btn-ghost', dataset: { fk: `ra-later-${item.question_id}` }, onclick: () => { S.later.add(`away:${item.question_id}`); renderAskStatus(); } }, 'Later')));
      }
      // A non-blocking offer; it never moves the learner or takes focus.
      if (mine.length && !S.later.has(item.question_id) && !(S.detour && mine.some((o) => S.detour.ids.includes(o.op_id)))) {
        const name = (item.local && item.local.concept_title) || (row && row.concept_title) || 'A short';
        add(rows, h('div', { class: 'review-banner', role: 'status', dataset: { q: item.question_id } },
          h('span', null, h('strong', null, `${name} review suggested`), ` · ${sumMin(mine)} min`),
          h('span', { class: 'spacer' }),
          VIEW === 'companion' ? null : h('button', { type: 'button', class: 'btn btn-small btn-primary', dataset: { fk: `rb-go-${item.question_id}` }, onclick: () => showOp(mine[0].op_id) }, 'Review'),
          h('button', { type: 'button', class: 'btn btn-small', dataset: { fk: `rb-later-${item.question_id}` }, onclick: () => { S.later.add(item.question_id); renderAskStatus(); } }, 'Later')));
      }
      add(rows, h('div', { class: 'ask-row', dataset: { q: item.question_id, delivery: item.delivery } },
        h('q', null, clipText(item.text, 120)),
        h('span', { class: 'muted small' }, `pinned to ${item.label}`),
        h('span', { class: 'spacer' }),
        askStates(item).map(([sev, label]) => h('span', { class: 'badge', dataset: { sev } }, label)),
        item.delivery === 'failed' && !(S.ask && S.ask.request_id === item.request_id) ? [
          h('button', { type: 'button', class: 'btn btn-small', dataset: { fk: `as-retry-${item.question_id}` }, onclick: () => retrySend(item) }, 'Retry'),
          h('button', { type: 'button', class: 'btn btn-small', dataset: { fk: `as-copy-${item.question_id}` }, onclick: async () => toast(await copyText(item.prompt) ? 'Prompt copied. Paste it into your agent conversation.' : 'Copy failed.') }, 'Copy prompt'),
          h('button', { type: 'button', class: 'btn btn-small', dataset: { fk: `as-import-${item.question_id}` }, onclick: openImport }, 'Import proposal…')] : null,
        item.delivery !== 'sending' ? h('button', { type: 'button', class: 'btn btn-small btn-ghost', 'aria-label': 'Hide this question status', title: 'Hide. The question stays in your study plan.', dataset: { fk: `as-hide-${item.question_id}` }, onclick: () => { S.asked = S.asked.filter((x) => x !== item); renderAskStatus(); } }, icon('close', '')) : null));
    }
    add(root, rows);
  }

  function openImport() {
    const dlg = $('import-dialog');
    const area = h('textarea', { id: 'import-text', spellcheck: 'false', placeholder: '{ "question_id": "Q-…", "decision": "bridge", … }' });
    const out = h('div', { 'aria-live': 'polite' });
    const submit = async () => {
      let proposal;
      try { proposal = JSON.parse(area.value); } catch { add(clear(out), h('div', { class: 'notice', dataset: { tone: 'err' } }, 'That is not valid JSON.')); return; }
      try {
        const res = await api('/api/overlay/mutate', { action: 'import', proposal, series_id: S.seriesId });
        await sync({ force: true });
        dlg.close();
        toast(res.applied ? 'Proposal imported.' : 'That question was already reconciled; nothing changed.');
      } catch (e) {
        const errs = (e.body && e.body.errors) || [];
        add(clear(out), h('div', { class: 'notice', dataset: { tone: 'err' } }, errorText(e),
          errs.length ? h('ul', { style: 'margin:6px 0 0;padding-left:1.2em' }, errs.slice(0, 8).map((x) => h('li', { class: 'mono' }, `${x.code} at ${x.path}`))) : null));
      }
    };
    add(clear(dlg), h('div', { class: 'dlg' },
      h('div', { class: 'dlg-head' }, h('h2', { id: 'import-dialog-title' }, 'Import a tutor proposal'),
        h('button', { type: 'button', class: 'btn btn-small', onclick: () => dlg.close() }, 'Close')),
      h('div', { class: 'dlg-body' },
        h('p', { class: 'muted' }, 'If the agent could not write to the private inbox, paste the proposal JSON it showed you. It goes through exactly the same validation; the Studio recomputes every tier and severity itself.'),
        h('div', { class: 'field' }, h('label', { for: 'import-text' }, 'Proposal JSON'), area), out),
      h('div', { class: 'dlg-foot' }, h('button', { type: 'button', class: 'btn btn-primary', onclick: submit }, 'Validate and import'))));
    dlg.showModal();
    area.focus();
  }


  // ---------------------------------------------------------------------
  // Gaps & Roadmap: reviews first, the audit on demand
  // ---------------------------------------------------------------------
  /** Active additions grouped into one actionable review per lecture and concept. */
  function reviewGroups() {
    const out = new Map();
    const overlays = (S.gaps && S.gaps.overlays) || {};
    for (const [lectureId, ov] of Object.entries(overlays)) {
      for (const op of ov.ops) {
        if (op.status !== 'active') continue;
        const concept = (op.payload && op.payload.concept_id) || null;
        const key = `${lectureId}|${concept || op.op_id}`;
        if (!out.has(key)) out.set(key, { key, lectureId, concept, ops: [] });
        out.get(key).ops.push(op);
      }
    }
    const order = (id) => (id === S.lectureId ? -1 : S.course.roadmap.findIndex((l) => l.lecture_id === id));
    return [...out.values()].sort((a, b) => order(a.lectureId) - order(b.lectureId));
  }

  function whyBlock(g) {
    const audit = S.gaps ? S.gaps.audit : [];
    const qids = [...new Set(g.ops.map((o) => o.origin && o.origin.question_id).filter(Boolean))];
    const rows = qids.map((id) => audit.find((r) => r.question_id === id)).filter(Boolean);
    if (!rows.length) return h('p', { class: 'muted small' }, 'Added by Learning Studio from your recent answers. The full record is in the audit log below.');
    return rows.map((r) => h('div', { class: 'why-row' },
      h('p', null, r.kind === 'question' ? 'You asked ' : 'A check was missed: ', h('q', null, clipText(r.question_text, 160)),
        h('span', { class: 'muted' }, ` at ${lectureDisplay(r.lecture_id)}${r.segment_id ? ` · ${shortId(r.segment_id)}` : ''}${typeof r.media_time_s === 'number' ? ` · ${clock(r.media_time_s)}` : ''}`)),
      h('dl', { class: 'kv' },
        r.concept_title ? [h('dt', null, 'Concept'), h('dd', null, `${r.concept_title}${r.t_q ? ` (tier ${r.t_q})` : ''}`)] : null,
        r.contrast_delta !== null && r.contrast_delta !== undefined ? [h('dt', null, 'Contrast'), h('dd', null, `Δ ${signed(r.contrast_delta)} = lecture tier ${r.t_lec} − concept tier ${r.t_q}`)] : null,
        r.gap_score !== null && r.gap_score !== undefined ? [h('dt', null, 'Score'), h('dd', null, `${r.gap_score.toFixed(2)} = depth ${r.depth} × probe ${r.probe_weight} × (1 − mastery ${r.mastery_before})`)] : null,
        [h('dt', null, 'Decided by'), h('dd', null, r.provisional ? 'local check; tutor review pending' : r.source === 'manual_import' ? 'tutor (imported proposal)' : 'tutor',
          typeof r.confidence === 'number' ? `, confidence ${r.confidence.toFixed(2)}` : '')],
        r.rationale ? [h('dt', null, 'Tutor'), h('dd', null, r.rationale)] : null)));
  }

  async function startReviewGroup(g) {
    if (g.lectureId === S.lectureId) showOp(g.ops[0].op_id);
    else openLectureDetail(g.lectureId, 'evolved'); // a review is personal material, whatever the roadmap toggle says
  }

  function reviewCard(g, later) {
    const l = lectureMeta(g.lectureId);
    const name = g.concept ? conceptTitle(g.concept) : clipText(opTitle(g.ops[0]), 60);
    const title = g.lectureId === S.lectureId ? `Review ${name} in ${g.lectureId}` : `Review ${name} before ${g.lectureId}${l ? ` · ${lectureName(l)}` : ''}`;
    return h('article', { class: 'review-card', dataset: { key: g.key } },
      h('div', { class: 'rc-main' }, h('h3', null, title),
        h('p', { class: 'muted small' }, `${sumMin(g.ops)} min · optional · ${g.lectureId === S.lectureId ? 'opens beside your current step' : 'opens that lecture’s outline'}`)),
      h('div', { class: 'rc-actions' },
        h('button', { type: 'button', class: 'btn btn-primary', dataset: { fk: `rc-start-${g.key}` }, onclick: () => startReviewGroup(g) }, 'Start'),
        later ? h('button', { type: 'button', class: 'btn', dataset: { fk: `rc-later-${g.key}` }, onclick: () => { S.later.delete(`g:${g.key}`); renderGaps(); } }, 'Bring back')
          : h('button', { type: 'button', class: 'btn', dataset: { fk: `rc-later-${g.key}` }, onclick: () => { S.later.add(`g:${g.key}`); renderGaps(); } }, 'Later'),
        h('button', { type: 'button', class: 'btn btn-ghost', dataset: { fk: `rc-no-${g.key}` }, onclick: async () => { for (const op of g.ops) await mutateOp(g.lectureId, op.op_id, 'dismiss'); } }, 'Not needed')),
      disclosure(`why:${g.key}`, false, 'more rc-why', 'Why suggested?', whyBlock(g)));
  }

  const AUDIT_HEADS = ['When', 'Where', 'Question', 'Concept asked about', 'Contrast Δ = T lec − T q', 'Relation · probe', 'Score', 'Severity', 'Decided by', 'Remedial overlay'];
  function auditTable(audit) {
    const table = h('table', { class: 'audit' },
      h('thead', null, h('tr', null, ['When', 'Where', 'Question', 'Concept asked about', 'Contrast Δ = T lec − T q', 'Relation · probe', 'Score', 'Severity', 'Decided by', 'Remedial overlay'].map((t) => h('th', { scope: 'col' }, t)))));
    const body = h('tbody');
    for (const r of audit) {
      const when = new Date(r.asked_at);
      const decided = r.kind !== 'question' ? 'check missed' : r.status === 'invalid_proposal' ? 'proposal rejected' : r.provisional ? (r.acted ? 'local · tutor pending' : 'awaiting tutor') : (r.source === 'manual_import' ? 'tutor (imported)' : 'tutor');
      add(body, h('tr', null,
        h('td', { class: 'num' }, Number.isNaN(when.getTime()) ? '' : when.toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })),
        h('td', { class: 'num' }, `${lectureDisplay(r.lecture_id)}${r.segment_id ? ` · ${shortId(r.segment_id)}` : ''}${typeof r.media_time_s === 'number' ? ` · ${clock(r.media_time_s)}` : ''}`),
        h('td', { class: 'q' }, r.question_text.length > 180 ? `${r.question_text.slice(0, 179)}…` : r.question_text,
          r.rationale ? h('div', { class: 'muted small', style: 'font-family:var(--font-ui);margin-top:3px' }, `Tutor: ${r.rationale}`) : null,
          r.downgraded ? h('div', { class: 'muted small', style: 'font-family:var(--font-ui)' }, `Local reading was ${r.derived_severity}; tutor decided ${r.downgraded.replace('_', ' ')}.`) : null,
          r.unmapped_concept ? h('div', { class: 'muted small', style: 'font-family:var(--font-ui)' }, `Unmapped concept suggested: ${r.unmapped_concept.label}`) : null,
          r.proposal_errors ? h('div', { class: 'small', style: 'font-family:var(--font-mono);color:var(--sev-severe)' }, r.proposal_errors.slice(0, 3).map((x) => `${x.code} at ${x.path}`).join('; ')) : null),
        h('td', null, r.concept_id ? h('button', { type: 'button', class: 'linkish', onclick: () => openConceptMap(r.concept_id) }, r.concept_title) : h('span', { class: 'muted' }, 'not mapped')),
        h('td', { class: 'num' }, r.contrast_delta === null || r.contrast_delta === undefined
          ? h('span', { class: 'muted' }, r.t_lec ? `lecture tier ${r.t_lec}` : '–')
          : [h('span', { class: 'delta', dataset: { sign: r.contrast_delta > 0 ? 'pos' : r.contrast_delta < 0 ? 'neg' : 'zero' } }, signed(r.contrast_delta)),
            h('span', { class: 'muted' }, ` = ${r.t_lec} − ${r.t_q}`)]),
        h('td', null, r.relation ? `${r.relation} · ${r.probe}` : '–'),
        h('td', { class: 'num', title: r.gap_score !== null && r.depth !== null ? `depth ${r.depth} × probe ${r.probe_weight} × (1 − mastery ${r.mastery_before})` : '' }, r.gap_score === null || r.gap_score === undefined ? '–' : r.gap_score.toFixed(2)),
        h('td', null, h('span', { class: 'badge', dataset: { sev: r.severity } }, SEVERITY_LABEL[r.severity] || r.severity)),
        h('td', null, decided, typeof r.confidence === 'number' ? h('div', { class: 'muted small' }, `confidence ${r.confidence.toFixed(2)}`) : null),
        h('td', null, r.ops.length ? h('div', { class: 'oplist' }, r.ops.map((o) => h('button', {
          type: 'button', class: 'opchip', dataset: { status: o.status }, title: `${o.title} (${o.status})`,
          onclick: () => (o.type === 'insert_lesson' && o.lesson_id ? studyLecture(o.lesson_id) : (o.lecture_id === S.lectureId ? showOp(o.op_id) : openLectureDetail(o.lecture_id, 'evolved'))),
        }, `${o.lecture_id} · ${OP_LABEL[o.type] || o.type}`))) : h('span', { class: 'muted' }, 'none'))));
    }
    if (!audit.length) add(body, h('tr', null, h('td', { colspan: '10', class: 'empty' }, 'No questions yet. Use Ask about this on a step and every decision is listed here, with the numbers behind it.')));
    add(table, body);
    // Wrap cell contents so the stacked narrow-width layout pairs one label with one value block.
    for (const tr of body.rows) [...tr.cells].forEach((td, i) => {
      if (tr.cells.length > 1) {
        const val = h('div', { class: 'audit-val' });
        while (td.firstChild) val.appendChild(td.firstChild);
        td.appendChild(val);
        td.dataset.label = AUDIT_HEADS[i];
      }
    });
    return table;
  }

  function openConceptMap(conceptId) {
    X.tab = 'graph';
    X.seriesId = S.seriesId;
    X.want = conceptId || null;
    if (X.graph && X.graph.series_id !== S.seriesId) { X.graph = null; X.lay = null; }
    rememberExplore();
    setLayout('explore');
  }

  function renderGaps() {
    if (VIEW === 'companion' || S.layout !== 'gaps' || !S.course) return;
    const root = $('gaps');
    if (noCourseMounted()) {
      renderEmptyCourseCard(
        root,
        'No gaps or roadmap yet',
        'Once you mount a course repository or create a course, its roadmap, concept mastery, and adaptive reviews appear here.');
      return;
    }
    const top = root.scrollTop;
    const inner = h('div', { class: 'gaps-inner' });
    const st = S.course.learner_state;
    const audit = S.gaps ? S.gaps.audit : [];
    const groups = reviewGroups();
    const now = groups.filter((g) => !S.later.has(`g:${g.key}`));
    const later = groups.filter((g) => S.later.has(`g:${g.key}`));
    const activeSup = supplementalLessons().filter((s) => s.status === 'active' && !s.orphaned && !s.unavailable);
    const supNow = activeSup.filter((s) => !S.later.has(`sup:${s.lesson_id}`));
    const supLater = activeSup.filter((s) => S.later.has(`sup:${s.lesson_id}`));
    const supReviewCard = (s, isLater) => {
      const anchor = lectureMeta(s.anchor_lecture_id);
      return h('article', { class: 'review-card review-card-sup', dataset: { lesson: s.lesson_id } },
        h('div', { class: 'rc-main' },
          h('div', { class: 'row', style: 'margin-bottom:4px' }, h('span', { class: 'evo' }, 'Supplemental lesson · Added for you')),
          h('h3', null, plain(s.title)),
          h('p', { class: 'muted small' }, `~${s.est_min} min · optional · ${s.position === 'after' ? 'after' : 'before'} ${s.anchor_lecture_id}${anchor ? ` · ${lectureName(anchor)}` : ''}`)),
        h('div', { class: 'rc-actions' },
          h('button', { type: 'button', class: 'btn btn-primary', dataset: { fk: `rc-sup-start-${s.lesson_id}` }, onclick: () => studyLecture(s.lesson_id) }, 'Start'),
          isLater ? h('button', { type: 'button', class: 'btn', dataset: { fk: `rc-sup-later-${s.lesson_id}` }, onclick: () => { S.later.delete(`sup:${s.lesson_id}`); renderGaps(); } }, 'Bring back')
            : h('button', { type: 'button', class: 'btn', dataset: { fk: `rc-sup-later-${s.lesson_id}` }, onclick: () => { S.later.add(`sup:${s.lesson_id}`); renderGaps(); } }, 'Later'),
          h('button', { type: 'button', class: 'btn btn-ghost', dataset: { fk: `rc-sup-dismiss-${s.lesson_id}` }, onclick: () => mutateSupplemental(s.lesson_id, 'dismiss') }, 'Not needed')),
        disclosure(`why-sup:${s.lesson_id}`, false, 'more rc-why', 'Why suggested?',
          s.reason_md ? md(s.reason_md, 'prose compact') : h('p', { class: 'muted small' }, 'Added by your tutor to strengthen prerequisites for the anchor lecture.')));
    };
    const totalNow = now.length + supNow.length;
    const totalLater = later.length + supLater.length;
    const gapsOpen = openGaps();

    // --- FSRS Spaced-Repetition Deck & Diagnostic Probe -----------------------
    const roadMetas = S.course.roadmap.map((r) => lectureProgressInfo(r.lecture_id));
    const lecDoneTotal = roadMetas.filter((m) => m.state === 'completed').length;
    const lecVisitedTotal = roadMetas.filter((m) => m.state === 'visited').length;
    const secDoneTotal = roadMetas.reduce((n, m) => n + m.done, 0);
    const secVisitedTotal = roadMetas.reduce((n, m) => n + Math.max(0, m.visited - m.done), 0);
    const timeTotalS = Math.max(
      (S.activity.stats && S.activity.stats.total_time_s) || 0,
      roadMetas.reduce((n, m) => n + m.time_spent_s, 0),
    );
    const actionsTotal = (S.activity.stats && S.activity.stats.actions_count) || 0;
    const summaryBar = h('div', { class: 'stats-summary-bar', id: 'gaps-stats-summary' },
      h('span', { class: 'stats-summary-item' }, h('strong', null, formatDuration(timeTotalS)), 'time spent'),
      h('span', { class: 'stats-summary-item' }, icon('check', 'ol-check'), h('strong', null, String(lecDoneTotal)), 'lessons done'),
      h('span', { class: 'stats-summary-item' }, h('span', { class: 'ol-visited', 'aria-hidden': 'true' }), h('strong', null, String(lecVisitedTotal)), 'lessons visited'),
      h('span', { class: 'stats-summary-item' }, icon('check', 'ol-check'), h('strong', null, String(secDoneTotal)), 'sections done'),
      secVisitedTotal > 0 ? h('span', { class: 'stats-summary-item' }, h('span', { class: 'ol-visited', 'aria-hidden': 'true' }), h('strong', null, String(secVisitedTotal)), 'visited') : null,
      h('span', { class: 'stats-summary-item' }, h('strong', null, String(actionsTotal)), 'actions'),
      h('span', { class: 'spacer' }),
      h('button', { type: 'button', class: 'btn btn-small', id: 'gaps-open-stats', onclick: () => openStatsDialog() }, 'View stats & activity'));
    add(inner, h('h1', { id: 'gaps-title' }, 'Gaps & Roadmap'), summaryBar, renderFsrsSection(), renderProbeSection());

    // --- Reviews: the one thing to do next -----------------------------------
    add(inner, h('section', { 'aria-labelledby': 'reviews-title' },
      h('div', { class: 'block-head' }, h('div', null, h('h2', { id: 'reviews-title' }, 'Suggested reviews'),
        h('p', { class: 'lede' }, totalNow
          ? 'Short optional reviews and supplemental lessons for ideas your questions touched. Each one keeps your place in the lecture.'
          : 'Nothing to review right now.'))),
      totalNow ? h('div', { class: 'review-list' }, ...supNow.map((s) => supReviewCard(s, false)), ...now.map((g) => reviewCard(g, false)))
        : h('div', { class: 'empty' }, 'When something does not click, use Ask about this on that step. If an earlier idea is missing, a short review appears here.'),
      totalLater ? disclosure('later', false, 'more', `Later (${totalLater})`, h('div', { class: 'review-list', style: 'margin-top:8px' }, ...supLater.map((s) => supReviewCard(s, true)), ...later.map((g) => reviewCard(g, true)))) : null));

    // --- Held for a bridge session -------------------------------------------
    if (st.bridge_session.length) {
      add(inner, h('section', null,
        h('div', { class: 'block-head' }, h('div', null, h('h2', null, 'Held for later'),
          h('p', { class: 'lede' }, 'Reviews that did not fit a lecture’s +30 minute cap. Nothing is dropped: take them between lectures, or add them back.'))),
        st.bridge_session.map((op) => h('div', null, h('p', { class: 'muted small' }, `For ${op.lecture_id}`), opCard(op, op.lecture_id)))));
    }

    // --- Why suggested? / Audit log ------------------------------------------
    const dismissed = Object.entries((S.gaps && S.gaps.overlays) || {}).flatMap(([lectureId, ov]) => ov.ops.filter((o) => o.status === 'dismissed').map((op) => ({ lectureId, op })));
    const dismissedSup = supplementalLessons().filter((s) => s.status === 'dismissed');
    // A lesson whose file is missing or unreadable is reported by the backend instead of breaking the Studio.
    const brokenSup = supplementalLessons().filter((s) => s.status === 'unavailable' || (s.unavailable && s.status !== 'dismissed'));
    // A lesson whose anchor lecture was removed by a course update stays visible and dismissible.
    const orphanedSup = supplementalLessons().filter((s) => s.orphaned && s.status !== 'dismissed' && s.status !== 'unavailable' && !s.unavailable);
    add(inner, disclosure('audit', false, 'audit-log', [h('span', { class: 'audit-sum' }, 'Why suggested? / Audit log'),
      h('span', { class: 'muted small' }, ` ${plural(audit.length, 'question')} · ${plural(gapsOpen.length, 'open gap')}`)],
    h('div', { class: 'audit-body' },
      h('div', { class: 'statline' },
        h('div', { class: 'stat' }, h('b', null, String(audit.length)), h('span', null, 'questions in your history')),
        h('div', { class: 'stat' }, h('b', null, String(gapsOpen.length)), h('span', null, 'open gaps')),
        h('div', { class: 'stat' }, h('b', null, String(st.gaps.filter((g) => g.status === 'resolved').length)), h('span', null, 'gaps closed')),
        h('div', { class: 'stat' }, h('b', null, st.pace && st.pace.mode === 'remedial' ? 'Remedial' : 'Standard'), h('span', null, 'pace'))),
      h('p', { class: 'lede' }, 'Every pinned question and what it led to. Contrast Δ = lecture tier − concept tier. Score = depth × probe weight × (1 − mastery). The Studio derives all of it; the tutor supplies the reading of your question. Chat follow-ups are not listed because they are not tracked.'),
      h('div', { class: 'table-wrap' }, auditTable(audit)),
      dismissed.length ? h('div', null, h('h3', { class: 'sub-head' }, `Dismissed reviews (${dismissed.length})`), dismissed.map(({ lectureId, op }) => opCard(op, lectureId))) : null,
      dismissedSup.length ? h('div', null, h('h3', { class: 'sub-head' }, `Dismissed supplemental lessons (${dismissedSup.length})`), dismissedSup.map((s) => h('div', { class: 'card bridge sup-dismissed' },
        h('div', { class: 'row' },
          h('strong', null, plain(s.title)),
          h('span', { class: 'muted small' }, `${s.position === 'after' ? 'After' : 'Before'} ${s.anchor_lecture_id} · ~${s.est_min} min`),
          h('span', { class: 'spacer' }),
          s.unavailable ? h('span', { class: 'muted small' }, 'Its file can no longer be read, so it cannot be restored.')
            : s.orphaned ? h('span', { class: 'muted small' }, 'Its anchor lecture was removed by a course update, so it cannot be restored.')
              : h('button', { type: 'button', class: 'btn btn-small', dataset: { fk: `sup-restore-${s.lesson_id}` }, onclick: () => mutateSupplemental(s.lesson_id, 'restore') }, 'Restore'))))) : null,
      brokenSup.length ? h('div', null, h('h3', { class: 'sub-head' }, `Unavailable supplemental lessons (${brokenSup.length})`), brokenSup.map((s) => h('div', { class: 'card bridge sup-dismissed' },
        h('div', { class: 'row' },
          h('strong', null, plain(s.title)),
          h('span', { class: 'muted small' }, `${s.position === 'after' ? 'After' : 'Before'} ${s.anchor_lecture_id} · its file is missing or unreadable`),
          h('span', { class: 'spacer' }),
          h('button', { type: 'button', class: 'btn btn-small', dataset: { fk: `sup-unavail-dismiss-${s.lesson_id}` }, onclick: () => mutateSupplemental(s.lesson_id, 'dismiss') }, 'Dismiss'))))) : null,
      h('div', null, h('button', { type: 'button', class: 'btn btn-small', onclick: openImport }, 'Import a tutor proposal…')))));

    // --- Roadmap ----------------------------------------------------------------
    const supCard = (s) => h('article', { class: 'lec lec-sup', dataset: { current: String(s.lesson_id === S.lectureId), status: s.status, lesson: s.lesson_id } },
      h('div', { class: 'lec-id' },
        h('span', { class: 'evo' }, 'Supplemental lesson · Added for you'),
        s.status === 'completed' ? h('span', { class: 'badge', dataset: { sev: 'ok' } }, 'Completed') : null,
        s.lesson_id === S.lectureId ? h('span', { class: 'badge', dataset: { sev: 'primary' } }, 'Current') : null),
      h('div', { class: 'lec-title' }, plain(s.title)),
      h('div', { class: 'muted small' }, `${s.position === 'after' ? 'After' : 'Before'} ${s.anchor_lecture_id} · ~${s.est_min} min`),
      h('div', { class: 'lec-sup-actions' },
        h('button', { type: 'button', class: 'btn btn-small btn-primary', dataset: { fk: `sup-start-${s.lesson_id}` }, onclick: () => studyLecture(s.lesson_id) }, s.status === 'completed' ? 'Review' : 'Start'),
        s.status === 'completed' ? h('button', { type: 'button', class: 'btn btn-small', dataset: { fk: `sup-reopen-${s.lesson_id}` }, title: 'Make this lesson active again', onclick: () => mutateSupplemental(s.lesson_id, 'restore') }, 'Reopen') : null,
        s.status === 'active' || s.status === 'completed' ? h('button', { type: 'button', class: 'btn btn-small btn-ghost', dataset: { fk: `sup-dismiss-${s.lesson_id}` }, onclick: () => mutateSupplemental(s.lesson_id, 'dismiss') }, 'Dismiss') : null));
    const map = h('div');
    for (const [i, ph] of S.course.course.phases.entries()) {
      const metas = ph.lecture_ids.map(lectureMeta).filter(Boolean);
      const avail = metas.filter((l) => l.status === 'full').length;
      const hasCurrentSup = ph.lecture_ids.some((id) => supplementalLessons().some((s) => s.lesson_id === S.lectureId && s.anchor_lecture_id === id));
      const cards = [];
      for (const l of metas) {
        for (const s of supplementalFor(l.lecture_id, 'before', ['active', 'completed'])) cards.push(supCard(s));
        const a = l.adjustments;
        const evo = [];
        for (const [type, n] of Object.entries(a.types)) evo.push(h('span', { class: 'evo' }, `${n > 1 ? `${n} × ` : ''}${OP_LABEL[type] || type}`));
        if (a.added_min) evo.push(h('span', { class: 'evo' }, `+${a.added_min} min`));
        if (a.overflow) evo.push(h('span', { class: 'evo' }, `${a.overflow} held`));
        // The sheet opens in the view the roadmap is in: Base shows the authored lecture only.
        const lp = lectureProgressInfo(l.lecture_id);
        cards.push(h('button', { type: 'button', class: 'lec', dataset: { current: String(l.lecture_id === S.lectureId), status: l.status, progress: lp.state }, onclick: () => openLectureDetail(l.lecture_id, S.roadmapMode) },
          h('span', { class: 'lec-id' }, h('span', null, l.lecture_id),
            lp.state === 'completed'
              ? h('span', { class: 'status-pill', dataset: { status: 'done' } }, icon('check', ''), 'Done')
              : lp.state === 'visited'
                ? h('span', { class: 'status-pill', dataset: { status: 'visited' } }, h('span', { class: 'ol-visited', 'aria-hidden': 'true' }), lp.total ? `Visited · ${lp.done}/${lp.total}` : 'Visited')
                : h('span', { class: 'badge', dataset: { sev: l.status === 'full' ? 'ok' : 'quiet' } }, l.status === 'full' ? 'Available' : 'Planned'),
            lp.time_spent_s >= 1 ? h('span', { class: 'muted small kbd-time' }, formatDuration(lp.time_spent_s)) : null,
            l.lecture_id === S.lectureId ? h('span', { class: 'badge', dataset: { sev: 'primary' } }, 'Current') : null),
          h('span', { class: 'lec-title' }, lectureName(l)),
          h('span', { class: 'lec-evo' }, evo)));
        for (const s of supplementalFor(l.lecture_id, 'after', ['active', 'completed'])) cards.push(supCard(s));
      }
      add(map, disclosure(`phase:${i}`, ph.lecture_ids.includes(S.lectureId) || hasCurrentSup, 'phase',
        h('span', { class: 'phase-title' }, h('b', null, `Phase ${i + 1}`), h('span', null, ph.title.replace(/^Phase \d+\s*[·:]\s*/, '')),
          h('span', { class: 'muted small' }, `${avail} available · ${metas.length - avail} planned`)),
        h('div', { class: 'phase-grid' }, cards)));
    }
    const mode = h('div', { class: 'seg-control', role: 'group', 'aria-label': 'Roadmap view' }, [['base', 'Base'], ['evolved', 'Personalized']].map(([v, label]) => h('button', {
      type: 'button', 'aria-pressed': String(S.roadmapMode === v), dataset: { fk: `rm-${v}` },
      onclick: () => { S.roadmapMode = v; renderGaps(); },
    }, label)));
    const authored = S.course.roadmap.filter((l) => l.status === 'full').length;
    add(inner, h('section', { 'aria-labelledby': 'map-title' },
      h('div', { class: 'block-head' }, h('div', null, h('h2', { id: 'map-title' }, 'Roadmap'),
        h('p', { class: 'lede' }, `${plural(authored, 'lecture')} available · ${S.course.roadmap.length - authored} planned, in ${S.course.course.phases.length} phases. Personalized shows what was added for you as dashed badges; the lectures underneath never change.`)),
        h('span', { class: 'spacer' }), mode,
        S.seriesId ? h('button', { type: 'button', class: 'btn', id: 'roadmap-evolve-btn', dataset: { fk: 'roadmap-evolve' }, onclick: () => openEvolveCourseModal(S.seriesId) }, 'Update / Evolve course') : null,
        h('button', { type: 'button', class: 'btn', onclick: () => openConceptMap(null) }, icon('diagram', ''), h('span', null, 'Open concept map'))),
      map,
      orphanedSup.length ? h('div', { class: 'sup-orphaned', id: 'sup-orphaned' },
        h('h3', { class: 'sub-head' }, `Unanchored supplemental lessons (${orphanedSup.length})`),
        orphanedSup.map((s) => h('div', { class: 'card bridge sup-orphaned-card', dataset: { lesson: s.lesson_id } },
          h('div', { class: 'row' },
            h('span', { class: 'badge', dataset: { sev: 'moderate' } }, 'Anchor removed'),
            s.status === 'completed' ? h('span', { class: 'badge', dataset: { sev: 'ok' } }, 'Completed') : null,
            h('strong', null, plain(s.title)),
            h('span', { class: 'muted small' }, `Previously ${s.position === 'after' ? 'after' : 'before'} ${s.anchor_lecture_id} · ~${s.est_min} min`),
            h('span', { class: 'spacer' }),
            h('button', { type: 'button', class: 'btn btn-small btn-primary', dataset: { fk: `sup-orphan-start-${s.lesson_id}` }, onclick: () => studyLecture(s.lesson_id) }, s.status === 'completed' ? 'Review' : 'Start'),
            h('button', { type: 'button', class: 'btn btn-small btn-ghost', dataset: { fk: `sup-orphan-dismiss-${s.lesson_id}` }, onclick: () => mutateSupplemental(s.lesson_id, 'dismiss') }, 'Dismiss')),
          s.reason_md ? h('p', { class: 'muted small', style: 'margin-top:4px' }, plain(s.reason_md)) : null))) : null));
    add(inner, renderPropositionsSection());
    $('app').dataset.roadmap = S.roadmapMode;
    keepFocus(() => add(clear(root), inner));
    root.scrollTop = top;
  }

  // ---------------------------------------------------------------------
  // Dialogs: lecture list, lecture detail, Courses & data
  // ---------------------------------------------------------------------
  /**
   * Opens a lecture or supplemental lesson. Nothing on screen changes until the
   * load has succeeded: a 404 or an unreadable lesson leaves the learner exactly
   * where they were, with the step cursor, the review and the scroll intact.
   * Resolves to true when the lecture is now open.
   */
  async function studyLecture(id, { keepLayout = false } = {}) {
    const gen = S.seriesGen;
    let l;
    try {
      l = await api('/api/lecture', { lecture_id: id });
    } catch (e) { toast(errorText(e)); return false; }
    if (gen !== S.seriesGen) return false; // the course was switched while this was loading
    if (voice && id !== S.lectureId) voice.end();
    stopPlayer();
    flushStudyTime({ force: true });
    S.segmentId = null; S.detour = null; S.resume = null; S.scroll.clear();
    endToday();
    setLecture(id, l);
    logClientAction('lecture_open', { lecture_id: id, label: `Opened ${id} · ${lectureName(l.base || l)}` });
    S.navGen += 1;
    for (const d of [$('lecture-dialog'), $('detail-dialog')]) if (d.open) d.close();
    S.detailLecture = null;
    if (!keepLayout && S.layout !== 'lecture') setLayout('lecture');
    renderAll();
    setScroll(0);
    checkpointPosition(id, S.segmentId);
    return true;
  }

  function openLectureList() {
    if (noCourseMounted() || !S.course || !S.course.course) {
      if (S.layout !== 'explore' && S.layout !== 'papers' && S.layout !== 'topics') setLayout('explore');
      return;
    }
    const dlg = $('lecture-dialog');
    const list = h('div', { class: 'lec-list' });
    const supRow = (s) => h('button', { type: 'button', class: 'lec-row lec-row-sup', 'aria-current': String(s.lesson_id === S.lectureId), dataset: { lesson: s.lesson_id, status: s.status }, onclick: () => studyLecture(s.lesson_id) },
      h('span', { class: 'mono muted' }, 'SUP'),
      h('span', null, `Supplemental · ${plain(s.title)} (added for you)`),
      h('span', { class: 'row', style: 'gap:4px;flex-wrap:nowrap' },
        s.status === 'completed' ? h('span', { class: 'badge', dataset: { sev: 'ok' } }, 'Completed') : null,
        s.orphaned ? h('span', { class: 'badge', dataset: { sev: 'moderate' } }, 'Anchor removed') : null,
        h('span', { class: 'evo' }, `${s.orphaned ? 'Previously ' : ''}${s.position === 'after' ? 'After' : 'Before'} ${s.anchor_lecture_id} · ~${s.est_min} min`)));
    for (const [i, ph] of S.course.course.phases.entries()) {
      add(list, h('div', { class: 'eyebrow', style: 'margin:10px 0 2px' }, `Phase ${i + 1} · ${ph.title.replace(/^Phase \d+\s*[·:]\s*/, '')}`));
      for (const id of ph.lecture_ids) {
        const l = lectureMeta(id);
        const a = l.adjustments;
        const lp = lectureProgressInfo(id);
        for (const s of supplementalFor(id, 'before', ['active', 'completed'])) add(list, supRow(s));
        add(list, h('button', { type: 'button', class: 'lec-row', 'aria-current': String(id === S.lectureId), dataset: { lecture: id, progress: lp.state }, onclick: () => studyLecture(id) },
          h('span', { class: 'mono muted' }, id),
          h('span', null, lectureName(l)),
          h('span', { class: 'row', style: 'gap:4px;flex-wrap:nowrap' },
            lp.time_spent_s >= 1 ? h('span', { class: 'muted small kbd-time' }, formatDuration(lp.time_spent_s)) : null,
            a.active ? h('span', { class: 'evo' }, `${a.active} for you`) : null,
            lp.state === 'completed'
              ? h('span', { class: 'status-pill', dataset: { status: 'done' } }, icon('check', ''), 'Done')
              : lp.state === 'visited'
                ? h('span', { class: 'status-pill', dataset: { status: 'visited' } }, h('span', { class: 'ol-visited', 'aria-hidden': 'true' }), lp.total ? `Visited · ${lp.done}/${lp.total}` : 'Visited')
                : h('span', { class: 'badge', dataset: { sev: l.status === 'full' ? 'ok' : 'quiet' } }, l.status === 'full' ? 'Available' : 'Planned'))));
        for (const s of supplementalFor(id, 'after', ['active', 'completed'])) add(list, supRow(s));
      }
    }
    const orphaned = supplementalLessons().filter((s) => s.orphaned && s.status !== 'dismissed' && s.status !== 'unavailable' && !s.unavailable);
    if (orphaned.length) {
      add(list, h('div', { class: 'eyebrow', style: 'margin:10px 0 2px' }, 'Unanchored supplemental lessons'));
      for (const s of orphaned) add(list, supRow(s));
    }
    add(clear(dlg), h('div', { class: 'dlg' },
      h('div', { class: 'dlg-head' }, h('h2', { id: 'lecture-dialog-title' }, 'Lectures'), h('button', { type: 'button', class: 'btn btn-small', onclick: () => dlg.close() }, 'Close')),
      h('div', { class: 'dlg-body' }, list)));
    dlg.showModal();
  }
  $('lecture-switch').addEventListener('click', openLectureList);

  /**
   * The lecture sheet. `view` is 'base' (the authored lecture only) or 'evolved'
   * (with what was added for the learner). Opened from the roadmap it follows the
   * roadmap toggle; a re-render keeps the view the sheet was opened in.
   */
  async function openLectureDetail(id, view) {
    const dlg = $('detail-dialog');
    const gen = S.seriesGen;
    let data;
    try { data = await api('/api/lecture', { lecture_id: id }); } catch (e) { toast(errorText(e)); return; }
    if (gen !== S.seriesGen) return;
    const mode = view || (S.detailLecture === id ? S.detailView : 'evolved');
    const personal = mode !== 'base';
    S.detailLecture = id;
    S.detailView = mode;
    const b = data.base;
    // Base view: no supplemental lessons, no Dismiss controls, no personalized items.
    const ops = personal ? data.overlay.ops.filter((o) => o.status !== 'dismissed') : [];
    const sups = personal ? [...supplementalFor(id, 'before', ['active', 'completed']), ...supplementalFor(id, 'after', ['active', 'completed'])] : [];
    const chips = (ids) => (ids && ids.length ? h('div', { class: 'linklist' }, ids.map((c) => h('span', { class: 'chip chip-quiet' }, conceptTitle(c)))) : h('span', { class: 'muted' }, '—'));
    const scroll = dlg.querySelector('.dlg-body') ? dlg.querySelector('.dlg-body').scrollTop : 0;
    add(clear(dlg), h('div', { class: 'dlg' },
      h('div', { class: 'dlg-head' },
        h('h2', { id: 'detail-dialog-title' }, `${id} · ${lectureName(b)}`),
        h('span', { class: 'badge', dataset: { sev: b.status === 'full' ? 'ok' : 'quiet' } }, b.status === 'full' ? 'Available' : 'Planned'),
        h('button', { type: 'button', class: 'btn btn-small', onclick: () => { S.detailLecture = null; dlg.close(); } }, 'Close')),
      h('div', { class: 'dlg-body' },
        inline(b.summary || '', h('p', { class: 'prose compact' })),
        h('dl', { class: 'kv' },
          h('dt', null, 'Tier'), h('dd', null, String(b.expected_tier)),
          h('dt', null, 'Teaches'), h('dd', null, chips(b.teaches)),
          h('dt', null, 'Reviews'), h('dd', null, chips(b.reviews)),
          h('dt', null, 'Assumes'), h('dd', null, chips(b.assumes))),
        b.objectives.length ? h('div', null, h('div', { class: 'eyebrow' }, 'Objectives'), h('ol', { style: 'margin:4px 0 0;padding-left:1.3em' }, b.objectives.map((o) => inline(o.text, h('li'))))) : null,
        sups.length ? h('div', null,
          h('div', { class: 'eyebrow' }, 'Supplemental lessons anchored here'),
          h('div', { style: 'margin-top:8px;display:grid;gap:8px' }, sups.map((s) => h('div', { class: 'card bridge' },
            h('div', { class: 'row' },
              h('span', { class: 'evo' }, `${s.position === 'after' ? 'After' : 'Before'} ${id} · ~${s.est_min} min`),
              h('strong', null, plain(s.title)),
              h('span', { class: 'spacer' }),
              h('button', { type: 'button', class: 'btn btn-small btn-primary', dataset: { fk: `sup-det-start-${s.lesson_id}` }, onclick: () => studyLecture(s.lesson_id) }, s.status === 'completed' ? 'Review' : 'Start'),
              s.status === 'active' || s.status === 'completed' ? h('button', { type: 'button', class: 'btn btn-small btn-ghost', dataset: { fk: `sup-det-dismiss-${s.lesson_id}` }, onclick: () => mutateSupplemental(s.lesson_id, 'dismiss') }, 'Dismiss') : null),
            s.reason_md ? h('p', { class: 'muted small', style: 'margin-top:4px' }, plain(s.reason_md)) : null)))) : null,
        personal ? h('div', null,
          h('div', { class: 'eyebrow' }, `Personalized for you · +${data.added_min} of ${data.cap_min} min`),
          ops.length ? h('div', { style: 'margin-top:8px' }, ops.map((op) => opCard(op, id)))
            : h('p', { class: 'muted', style: 'margin-top:4px' }, 'No personal changes yet. When a question in an earlier lecture shows a gap in something this lecture relies on, a warm-up or prerequisite check appears here.'))
          : h('div', { class: 'notice base-note', id: 'detail-base-note' },
            h('span', null, 'Base view: the lecture as authored. Anything added for you is not shown here.'),
            h('button', {
              type: 'button', class: 'btn btn-small', dataset: { fk: 'detail-personal' },
              onclick: () => { S.roadmapMode = 'evolved'; renderGaps(); openLectureDetail(id, 'evolved'); },
            }, 'Switch to Personalized view'))),
      h('div', { class: 'dlg-foot' },
        id === S.lectureId ? h('span', { class: 'muted small' }, 'You are studying this lecture.') : null,
        h('button', { type: 'button', class: 'btn btn-primary', onclick: () => studyLecture(id) }, b.status === 'full' ? 'Study this lecture' : 'Open planned lecture'))));
    if (!dlg.open) dlg.showModal();
    dlg.querySelector('.dlg-body').scrollTop = scroll;
  }
  $('detail-dialog').addEventListener('close', () => { S.detailLecture = null; });

  // ---------------------------------------------------------------------
  // Settings, course drafts, and authoring workflows (create / review / evolve)
  // ---------------------------------------------------------------------
  const DRAFT_STAGE = {
    explore: ['stretch', 'Explore', 'Exploring'],
    graph_review: ['minor', 'Graph review', 'Graph review'],
    approved: ['primary', 'Approved', 'Approved'],
    building: ['primary', 'Building', 'Building'],
    ready: ['ok', 'Ready', 'Ready'],
  };
  const draftBySeries = (id) => (id ? (S.drafts || []).find((d) => d.series_id === id) || null : null);
  const slugifyTitle = (text) => String(text || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48);
  const splitList = (text) => String(text || '').split(/[\n,]+/).map((s) => s.trim()).filter(Boolean);
  const splitLines = (text) => String(text || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  function parseBookLines(text) {
    return splitLines(text).map((line) => {
      const parts = line.split('|').map((p) => p.trim());
      const source = parts[2] || '';
      return { title: parts[0] || source, authors: parts[1] || '', source, chapters: parts[3] || '' };
    }).filter((b) => b.title);
  }
  function sanitizeBookRows(rows) {
    return (rows || []).map((r) => {
      const source = String(r.source || '').trim();
      const title = String(r.title || '').trim() || source;
      return { title, authors: String(r.authors || '').trim(), source, chapters: String(r.chapters || '').trim() };
    }).filter((b) => b.title);
  }
  function renderBookRows(container, rows, prefix) {
    clear(container);
    rows.forEach((row, idx) => {
      const field = (key, placeholder, label) => {
        const inp = h('input', {
          type: 'text', placeholder, 'aria-label': `${label} (book ${idx + 1})`,
          dataset: { fk: `${prefix}-book-${idx}-${key}` },
          oninput: (e) => { row[key] = e.target.value; },
        });
        inp.value = row[key] || '';
        return inp;
      };
      add(container, h('div', { class: 'book-row' },
        field('title', 'Book title', 'Book title'),
        field('authors', 'Author(s)', 'Author'),
        field('source', 'Link, ISBN, or path', 'Link or path'),
        field('chapters', 'Chapters (e.g. 1–4)', 'Chapters'),
        h('button', {
          type: 'button', class: 'btn btn-small btn-ghost', 'aria-label': `Remove book ${idx + 1}`,
          dataset: { fk: `${prefix}-book-rm-${idx}` },
          onclick: () => { rows.splice(idx, 1); renderBookRows(container, rows, prefix); },
        }, 'Remove')));
    });
  }

  async function loadSettings({ resetDraft = false } = {}) {
    try {
      const res = await api('/api/settings/get', {});
      if (res && res.settings) {
        S.settings = normalizeSettings(res.settings);
        S.settingsLoaded = true;
        if (resetDraft && !S.settingsDirty) S.settingsDraft = cloneSettings(S.settings);
      }
      return S.settings;
    } catch {
      return S.settings;
    }
  }
  async function loadDrafts() {
    try {
      const res = await api('/api/author/list', {});
      if (res && Array.isArray(res.drafts)) {
        S.drafts = res.drafts;
        S.draftsLoaded = true;
      }
      return S.drafts;
    } catch {
      return S.drafts;
    }
  }
  function upsertDraft(draft) {
    if (!draft || !draft.series_id) return;
    const idx = S.drafts.findIndex((d) => d.series_id === draft.series_id);
    if (idx >= 0) S.drafts[idx] = draft;
    else S.drafts.unshift(draft);
    S.draftsLoaded = true;
    if (X.graph && X.graph.series_id === draft.series_id) X.graph.authoring = draft;
  }

  async function handOffAuthorPrompt(res, { seriesId, agent, title, okMessage } = {}) {
    const prompt = res && typeof res.prompt === 'string' ? res.prompt : '';
    const chosen = typeof agent === 'string' ? agent.trim() : (typeof (res && res.agent) === 'string' ? res.agent.trim() : '');
    const copyAction = prompt ? {
      label: 'Copy prompt',
      run: async () => toast(await copyText(prompt) ? 'Prompt copied. Paste it into your agent conversation.' : 'Copy failed.'),
    } : null;
    if (!prompt) { if (okMessage) toast(okMessage); return false; }
    const inPreview = document.documentElement.dataset.previewHost === 'true';
    if (inPreview && !SIMULATED) {
      toast(`${okMessage || 'Prepared authoring brief.'} No agent is connected in this preview.`, copyAction);
      return false;
    }
    try {
      const convId = await startAgentConversation(prompt, { title: (res && res.title) || title || seriesId || 'Course authoring', model: chosen });
      if (seriesId && !tutorId(tutorKey(seriesId))) rememberTutor(convId, tutorKey(seriesId));
      requestSplit(convId);
      toast(`${okMessage || 'Sent authoring brief'} to ${inPreview ? 'the simulated tutor' : HOST_NAME}${chosen ? ` (${agentLabel(chosen)})` : ''}.`);
      return true;
    } catch {
      toast(`${okMessage || 'Saved locally,'} but could not hand off automatically.`, copyAction);
      return false;
    }
  }

  function openDraftConceptMap(seriesId) {
    if (!seriesId) return;
    for (const d of [$('repo-dialog'), $('create-course-dialog'), $('evolve-course-dialog')]) if (d && d.open) d.close();
    X.tab = 'graph';
    X.seriesId = seriesId;
    X.want = null;
    X.graph = null;
    X.lay = null;
    rememberExplore();
    if (S.layout !== 'explore') {
      setLayout('explore');
    } else {
      renderExplore();
      Promise.all([loadDrafts(), loadCatalog().catch(() => {})]).then(async () => {
        await loadGraph(seriesId);
        renderExplore();
      });
    }
  }

  async function saveDraftRemotes(seriesId, originUrl, upstreamUrl, onDone) {
    const key = `remotes:${seriesId}`;
    if (S.authorBusy.has(key)) return null;
    S.authorBusy.add(key);
    if (onDone) onDone();
    try {
      const res = await api('/api/author/remotes', {
        series_id: seriesId,
        origin_url: String(originUrl || '').trim(),
        upstream_url: String(upstreamUrl || '').trim(),
      });
      if (res && res.draft) upsertDraft(res.draft);
      S.remoteDrafts.delete(seriesId);
      toast(`Saved remotes for ${seriesId}.`);
      return res;
    } catch (e) {
      toast(errorText(e));
      return null;
    } finally {
      S.authorBusy.delete(key);
      if (onDone) onDone();
    }
  }

  async function pushDraftBranch(seriesId, branch, onDone) {
    const key = `push:${seriesId}`;
    if (S.authorBusy.has(key)) return null;
    const draft = draftBySeries(seriesId);
    const targetBranch = branch || (draft && draft.branch) || 'main';
    S.authorBusy.add(key);
    if (onDone) onDone();
    try {
      const res = await api('/api/author/push', { series_id: seriesId, remote: 'origin', branch: targetBranch });
      const info = { remote: (res && res.remote) || 'origin', branch: (res && res.branch) || targetBranch, pr_hint: (res && res.pr_hint) || null, at: new Date().toISOString() };
      S.pushResults.set(seriesId, info);
      toast(`Pushed ${info.branch} to ${info.remote}.`);
      return info;
    } catch (e) {
      S.pushResults.set(seriesId, { error: errorText(e), detail: (e.body && e.body.detail) || null });
      toast(errorText(e));
      return null;
    } finally {
      S.authorBusy.delete(key);
      if (onDone) onDone();
    }
  }

  function renderPushResult(seriesId) {
    const info = S.pushResults.get(seriesId);
    if (!info) return null;
    if (info.error) {
      return h('div', { class: 'notice', dataset: { tone: 'err' }, role: 'alert' }, info.error, info.detail ? h('span', { class: 'mono' }, ` (${info.detail})`) : null);
    }
    return h('div', { class: 'notice', dataset: { tone: 'ok' }, role: 'status' },
      `Pushed branch `, h('span', { class: 'mono' }, info.branch), ` to `, h('span', { class: 'mono' }, info.remote), '. ',
      info.pr_hint ? extLink(info.pr_hint, 'Open PR / compare ↗', 'pr-link') : null);
  }

  function renderRemotesEditor(seriesId, draft, prefix, onRefresh) {
    const saved = S.remoteDrafts.get(seriesId) || {
      origin: (draft && draft.remotes && draft.remotes.origin) || '',
      upstream: (draft && draft.remotes && draft.remotes.upstream) || '',
    };
    const originInput = h('input', {
      type: 'url', id: `${prefix}-origin-${seriesId}`, placeholder: 'https://github.com/you/course-fork.git',
      autocomplete: 'off', spellcheck: 'false', dataset: { fk: `${prefix}-origin-${seriesId}` },
      oninput: (e) => { saved.origin = e.target.value; S.remoteDrafts.set(seriesId, saved); },
    });
    originInput.value = saved.origin;
    const upstreamInput = h('input', {
      type: 'url', id: `${prefix}-upstream-${seriesId}`, placeholder: 'https://github.com/org/parent-course.git',
      autocomplete: 'off', spellcheck: 'false', dataset: { fk: `${prefix}-upstream-${seriesId}` },
      oninput: (e) => { saved.upstream = e.target.value; S.remoteDrafts.set(seriesId, saved); },
    });
    upstreamInput.value = saved.upstream;
    const busySave = S.authorBusy.has(`remotes:${seriesId}`);
    const busyPush = S.authorBusy.has(`push:${seriesId}`);
    const branch = (draft && draft.branch) || 'main';
    return h('div', { class: 'series-remotes' },
      h('div', { class: 'field' }, h('label', { for: originInput.id }, 'origin (your fork / repo, HTTPS)'), originInput),
      h('div', { class: 'field' }, h('label', { for: upstreamInput.id }, 'upstream (parent course, HTTPS)'), upstreamInput),
      h('div', { class: 'row' },
        h('button', {
          type: 'button', class: 'btn btn-small', disabled: busySave, dataset: { fk: `${prefix}-save-rem-${seriesId}` },
          onclick: () => saveDraftRemotes(seriesId, originInput.value, upstreamInput.value, onRefresh),
        }, busySave ? 'Saving…' : 'Save remotes'),
        h('button', {
          type: 'button', class: 'btn btn-small btn-primary', disabled: busyPush || !originInput.value.trim(),
          dataset: { fk: `${prefix}-push-${seriesId}` },
          onclick: () => pushDraftBranch(seriesId, branch, onRefresh),
        }, busyPush ? 'Pushing…' : `Push branch to fork (${branch})`)),
      renderPushResult(seriesId));
  }

  async function repoCall(path, body, busyText) {
    const out = $('repo-out');
    if (out) add(clear(out), h('div', { class: 'notice' }, busyText || 'Working…'));
    try {
      S.repo = await api(path, body || {});
      if (Object.prototype.hasOwnProperty.call(S.repo || {}, 'active_series_id')
        && (S.repo.active_series_id || null) !== (S.seriesId || null)) await switchSeriesView();
      else await sync({ force: true });
      renderSettings();
      return true;
    } catch (e) {
      renderSettings(e);
      return false;
    }
  }

  function renderSettingsCatalogSection() {
    const cat = X.catalog;
    const src = cat ? cat.source : null;
    const busy = X.busy === 'source';
    const mode = src ? src.mode : 'bundled';
    const tone = mode === 'remote' ? 'primary' : mode === 'remote_blocked_fallback' ? 'moderate' : 'quiet';
    const draft = X.urlDraft !== null ? X.urlDraft : ((src && src.catalog_url) || '');
    const input = h('input', {
      type: 'text', inputmode: 'url', id: 'settings-catalog-url', autocomplete: 'off', spellcheck: 'false',
      placeholder: 'https://raw.githubusercontent.com/learning-studio-app/catalog/main/catalog.json',
      dataset: { fk: 'settings-catalog-url' }, disabled: src ? !src.can_configure : false,
      oninput: (e) => { X.urlDraft = e.target.value; },
      onkeydown: (e) => { if (e.key === 'Enter' && e.target.value.trim()) { e.preventDefault(); connectCatalog(e.target.value.trim()); } },
    });
    input.value = draft;
    return h('div', { class: 'group' },
      h('div', { class: 'row' },
        h('h3', null, 'Parent course catalog (catalog.json)'),
        h('span', { class: 'spacer' }),
        h('span', { class: 'badge', dataset: { sev: tone } }, src ? (SOURCE_LABEL[mode] || mode) : 'Loading…')),
      src && mode === 'remote_blocked_fallback' ? h('div', { class: 'notice', dataset: { tone: 'warn' } }, src.message || 'Remote catalog unavailable; using bundled snapshot.') : null,
      h('div', { class: 'field' }, h('label', { for: 'settings-catalog-url' }, 'Catalog JSON URL (HTTPS)'), input),
      h('div', { class: 'row' },
        h('button', {
          type: 'button', class: 'btn btn-primary btn-small', id: 'settings-catalog-save', disabled: busy || (src ? !src.can_configure : false),
          dataset: { fk: 'settings-catalog-save' },
          onclick: () => { const v = input.value.trim(); if (v) connectCatalog(v); else toast('Enter the https:// address of a catalog.json.'); },
        }, busy ? 'Fetching…' : 'Save & fetch'),
        h('button', {
          type: 'button', class: 'btn btn-small', id: 'settings-catalog-refresh', disabled: busy, dataset: { fk: 'settings-catalog-refresh' },
          onclick: refreshCatalog,
        }, 'Refresh'),
        src && src.catalog_url ? h('button', {
          type: 'button', class: 'btn btn-small btn-ghost', id: 'settings-catalog-reset', disabled: busy, dataset: { fk: 'settings-catalog-reset' },
          onclick: () => connectCatalog(''),
        }, 'Reset to bundled') : null));
  }

  function renderSettingsRepos(body) {
    const st = S.repo;
    const gitOk = st && st.git && st.git.state === 'ok';
    const courseTitle = S.course && S.course.course ? S.course.course.title : 'No course mounted yet';
    const copyBtn = (text, ok) => h('button', { type: 'button', class: 'btn btn-small', onclick: async () => toast(await copyText(text) ? ok : 'Copy failed.') }, 'Copy');
    const b = base();
    add(body, h('div', { class: 'group data-lead' },
      h('div', { class: 'eyebrow' }, 'Current course'),
      h('div', { class: 'data-course' }, courseTitle),
      b && steps().length ? h('p', { class: 'muted small' }, `${isSupplemental() ? `Supplemental · ${lectureName(b)}` : b.lecture_id} · ${steps().filter((s) => isDone(s.segment_id)).length}/${steps().length} steps done`) : null,
      S.course && S.course.host && S.course.host.inbox_grant_mismatch ? h('div', { class: 'notice', dataset: { tone: 'warn' } },
        'PLUGIN_DATA was not set by the host, so the sidecar fell back to ANTIGRAVITY_EXECUTABLE_DATA_DIR. If the tutor cannot write proposals automatically, use Import proposal…') : null,
      h('div', { class: 'row' },
        h('span', { class: 'badge', dataset: { sev: 'ok' } }, 'Progress saved locally'),
        st && st.remote ? h('span', { class: 'badge', dataset: { sev: 'primary' } }, 'Private Git backup set up') : null,
        gitOk ? h('span', { class: 'badge', dataset: { sev: st.dirty ? 'minor' : 'quiet' } }, st.dirty ? 'Checkpoint pending' : 'All committed') : null)));

    const courseSource = S.course && S.course.host ? S.course.host.course_source : null;
    if (courseSource === 'submodule_modified' || courseSource === 'submodule_drifted') {
      add(body, h('div', { class: 'notice', dataset: { tone: 'warn' }, id: 'course-integrity' },
        courseSource === 'submodule_modified'
          ? 'The files of this course were changed on disk and no longer match the commit your learner repository pins. The Studio is showing the files as they are now. Use Update to return to a pinned, validated version.'
          : 'This course is checked out at a different commit than the one your learner repository pins. Use Update to bring the two back in line.'));
    }

    if (!st) {
      add(body, h('div', { class: 'notice' }, 'Loading repository status…'));
    } else if (!gitOk) {
      const isBundled = !noCourseMounted() && courseSource === 'bundled_read_only';
      const gitState = (st.git && st.git.state) || 'unknown';
      const msg = gitState === 'git_unavailable'
        ? (isBundled
          ? 'Git is not installed, so there is no history, no course updates and no backup yet. The Studio is running on the course bundled with the plugin (read-only) and saves your progress as plain files.'
          : (noCourseMounted()
            ? 'Git is not installed, so course repositories cannot be mounted and there is no Git history or backup yet. No course is mounted; Papers and Study Notes still save locally as plain files.'
            : 'Git is not installed, so there is no Git history, course updates, or backup yet. Your progress is saved locally as plain files.'))
        : (isBundled
          ? `The learner repository is unavailable (${gitState}). The Studio is using the bundled course as a read-only fallback; your progress is still saved as plain files.`
          : (noCourseMounted()
            ? `Git repository sync is not active (${gitState}). No course is mounted yet; standalone Papers and Study Notes are saved locally as plain files.`
            : `Git repository sync is not active (${gitState}). Your progress for this course is saved locally as plain files.`));
      add(body, h('div', { class: 'notice', dataset: { tone: 'warn' } }, msg));
    } else {
      // Private learner backup Git URL (origin)
      const origin = h('input', { type: 'url', id: 'origin-url', placeholder: 'https://git.example.com/you/learning-private.git', autocomplete: 'off', spellcheck: 'false', dataset: { fk: 'origin-url' } });
      origin.value = st.remote || '';
      add(body, h('div', { class: 'group' },
        h('div', { class: 'row' },
          h('h3', null, 'Private learner backup Git URL (origin)'),
          h('span', { class: 'spacer' }),
          h('span', { class: 'badge', dataset: { sev: st.remote ? 'primary' : 'quiet' } }, st.remote ? 'Configured' : 'Not set')),
        h('div', { class: 'notice', dataset: { tone: 'warn' } }, 'A push uploads your full learning history: every question you asked, your progress and your gaps. Only use a repository you know is private.'),
        h('div', { class: 'field' }, h('label', { for: 'origin-url' }, 'origin (HTTPS)'), origin),
        h('div', { class: 'row' },
          h('button', {
            type: 'button', class: 'btn btn-small', id: 'origin-save-btn', dataset: { fk: 'origin-save' },
            onclick: () => {
              const replace = Boolean(st.remote) && st.remote !== origin.value.trim();
              if (replace && !window.confirm(`Replace the current origin\n${st.remote}\nwith\n${origin.value.trim()}?`)) return;
              repoCall('/api/repo/remote', { remote_url: origin.value.trim(), replace }, 'Saving origin…');
            },
          }, 'Save remote'),
          h('span', { class: 'spacer' }),
          h('button', {
            type: 'button', class: 'btn btn-small', disabled: !st.remote, dataset: { fk: 'origin-pull' },
            onclick: () => repoCall('/api/repo/sync', { push: false }, 'Pulling…').then((ok) => { if (ok && S.repo.sync) toast(S.repo.sync.pulled ? `Pulled ${plural(S.repo.sync.pulled, 'commit')}.` : 'Already up to date.'); }),
          }, 'Pull'),
          h('button', {
            type: 'button', class: 'btn btn-small btn-primary', disabled: !st.remote, dataset: { fk: 'origin-push' },
            onclick: () => { if (window.confirm(`Push your full private learning history to\n${st.remote}?`)) repoCall('/api/repo/sync', { push: true }, 'Pulling and pushing…').then((ok) => { if (ok) toast('Pushed to your private remote.'); }); },
          }, 'Pull & push'))));
    }

    // Parent Course Catalog URL
    add(body, renderSettingsCatalogSection());

    if (gitOk) {
      // Installed Course Series
      const series = h('div', { class: 'group' },
        h('div', { class: 'row' },
          h('h3', null, 'Installed course series'),
          h('span', { class: 'spacer' }),
          h('button', { type: 'button', class: 'btn btn-small btn-primary', id: 'settings-create-course', dataset: { fk: 'settings-create-course' }, onclick: () => openCreateCourseModal() }, '+ Create Course')));
      for (const s of st.series) {
        const active = s.series_id === st.active_series_id;
        const draft = draftBySeries(s.series_id);
        const stageInfo = draft ? (DRAFT_STAGE[draft.stage] || DRAFT_STAGE.explore) : null;
        add(series, h('div', { class: 'series-item', dataset: { series: s.series_id } },
          h('div', { class: 'row' },
            h('strong', null, s.series_id),
            active ? h('span', { class: 'badge', dataset: { sev: 'primary' } }, 'Current') : null,
            s.update_available ? h('span', { class: 'badge', dataset: { sev: 'minor' } }, 'Update available') : null,
            stageInfo ? h('span', { class: 'badge', dataset: { sev: stageInfo[0] } }, stageInfo[1]) : null,
            draft && draft.branch ? h('span', { class: 'chip chip-quiet mono' }, draft.branch) : null,
            h('span', { class: 'spacer' }),
            active ? null : h('button', { type: 'button', class: 'btn btn-small', onclick: () => repoCall('/api/repo/series/select', { series_id: s.series_id }, 'Switching course…') }, 'Switch'),
            h('button', {
              type: 'button', class: 'btn btn-small',
              onclick: () => {
                const remote = s.source === 'remote';
                if (remote && !window.confirm(`Fetch the latest commit of ${s.series_id} from ${s.git_url}?`)) return;
                repoCall('/api/repo/series/update', { series_id: s.series_id }, 'Updating course…').then((ok) => { if (ok) toast(S.repo.update && S.repo.update.changed ? 'Course updated. Your reviews were kept; any whose place no longer exists are listed in Gaps & Roadmap.' : 'Course is already up to date.'); });
              },
            }, 'Update'),
            h('button', { type: 'button', class: 'btn btn-small btn-ghost', onclick: () => openEvolveCourseModal(s.series_id) }, 'Evolve'),
            h('button', {
              type: 'button', class: 'btn btn-small btn-ghost btn-danger',
              dataset: { fk: `series-remove-${s.series_id}`, act: 'series-remove' },
              onclick: () => {
                if (!window.confirm(`Unmount course series “${s.series_id}” from your learner repository? Your learner history stays in the repository.`)) return;
                repoCall('/api/repo/series/remove', { series_id: s.series_id }, 'Unmounting course…').then((ok) => { if (ok) toast(`Unmounted ${s.series_id}.`); });
              },
            }, 'Unmount')),
          draft ? disclosure(`rem:${s.series_id}`, false, 'more', 'Fork & upstream remotes / Push branch',
            renderRemotesEditor(s.series_id, draft, 'sr', () => { if ($('repo-dialog').open) renderSettings(); })) : null));
      }
      const slug = h('input', { type: 'text', id: 'series-slug', placeholder: 'e.g. llm-research-engineer-2027', autocomplete: 'off', spellcheck: 'false' });
      if (S.pendingMountSlug) slug.value = S.pendingMountSlug;
      const url = h('input', { type: 'url', id: 'series-url', placeholder: 'https://git.example.com/org/course-series.git', autocomplete: 'off', spellcheck: 'false' });
      add(series, disclosure('add-course-git', Boolean(S.pendingMountSlug) || st.series.length === 0, 'more', 'Add Course by Git URL',
        h('div', { style: 'display:grid;gap:8px;margin-top:8px' },
          h('div', { class: 'field' }, h('label', { for: 'series-slug' }, 'Local name (slug)'), slug),
          h('div', { class: 'field' }, h('label', { for: 'series-url' }, 'HTTPS repository URL'), url),
          h('p', { class: 'muted small' }, 'The repository is added as a submodule and validated as course data before it is committed. Course content is never executed.'),
          h('div', null, h('button', {
            type: 'button', class: 'btn btn-small',
            onclick: () => { if (window.confirm(`Clone ${url.value.trim()} as “${slug.value.trim()}”? This contacts that host.`)) { S.pendingMountSlug = ''; repoCall('/api/repo/series/add', { series_id: slug.value.trim(), git_url: url.value.trim() }, 'Adding course…'); } },
          }, 'Add course')))));
      add(body, series);

      add(body, disclosure('repo-adv', false, 'more advanced', 'Advanced (paths & commits)',
        h('div', { class: 'adv-body' },
          h('div', { class: 'group' }, h('h3', null, 'Learner repository'),
            h('div', { class: 'row' }, h('span', { class: 'badge', dataset: { sev: 'quiet' } }, `branch ${st.branch || '?'}`)),
            h('div', { class: 'codeline wrap' }, h('code', null, st.repo_path), copyBtn(st.repo_path, 'Path copied.')),
            h('p', { class: 'muted small' }, 'Each course is a Git submodule under courses/, pinned to an exact commit.')),
          h('div', { class: 'group' }, h('h3', null, 'Course sources'),
            st.series.map((s) => h('div', { class: 'adv-series' }, h('strong', null, s.series_id),
              h('span', { class: 'mono muted' }, s.sha ? s.sha.slice(0, 10) : 'not committed'),
              h('div', { class: 'muted small' }, s.git_url)))),
          h('div', { class: 'group' }, h('h3', null, 'Recent commits'),
            st.commits.length ? st.commits.map((c) => h('div', { class: 'commit' }, h('span', { class: 'sha' }, c.sha.slice(0, 8)), h('span', { class: 'subj' }, c.subject), h('span', { class: 'muted' }, c.date ? new Date(c.date).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '')))
              : h('p', { class: 'muted' }, 'No commits yet.')))));
    }
  }

  function renderSettingsAgents(body) {
    if (!S.settingsDraft) S.settingsDraft = cloneSettings(S.settings);
    const draft = S.settingsDraft;
    const out = h('div', { id: 'settings-agents-out', 'aria-live': 'polite' });
    if (S.settingsNotice) {
      add(out, h('div', { class: 'notice', dataset: { tone: S.settingsNotice.tone || 'warn' } }, S.settingsNotice.text));
    }
    const range = h('input', {
      type: 'range', id: 'settings-parallel-range', min: '1', max: '8', step: '1', 'aria-label': 'Parallel authoring agents slider',
      dataset: { fk: 'settings-parallel-range' },
    });
    const num = h('input', {
      type: 'number', id: 'settings-parallel-workers', min: '1', max: '8', step: '1',
      dataset: { fk: 'settings-parallel-workers' },
    });
    range.value = String(draft.authoring.parallel_workers);
    num.value = String(draft.authoring.parallel_workers);
    const setWorkers = (raw) => {
      const n = Number(raw);
      if (Number.isInteger(n) && n >= 1 && n <= 8) {
        draft.authoring.parallel_workers = n;
        range.value = String(n);
        num.value = String(n);
        S.settingsDirty = true;
      }
    };
    range.addEventListener('input', (e) => setWorkers(e.target.value));
    num.addEventListener('input', (e) => setWorkers(e.target.value));

    const defSelect = h('select', {
      id: 'settings-default-agent', dataset: { fk: 'settings-default-agent' },
      onchange: (e) => { draft.ask.default_agent = e.target.value; S.settingsDirty = true; },
    }, draft.ask.agents.map((a) => h('option', { value: a.id, selected: a.id === draft.ask.default_agent }, a.id ? `${a.label} (${a.id})` : a.label)));
    defSelect.value = draft.ask.default_agent;

    const agentList = h('div', { class: 'agent-list', id: 'settings-agent-list' });
    draft.ask.agents.forEach((a, idx) => {
      const labelInput = h('input', {
        type: 'text', placeholder: 'Display label (e.g. Fast)', 'aria-label': `Agent ${idx + 1} label`,
        dataset: { fk: `settings-agent-label-${idx}` },
        oninput: (e) => { a.label = e.target.value; S.settingsDirty = true; },
      });
      labelInput.value = a.label;
      const idInput = h('input', {
        type: 'text', placeholder: 'Model ID (blank = default)', 'aria-label': `Agent ${idx + 1} ID`,
        dataset: { fk: `settings-agent-id-${idx}` },
        oninput: (e) => { a.id = e.target.value; S.settingsDirty = true; },
      });
      idInput.value = a.id;
      add(agentList, h('div', { class: 'agent-row', dataset: { idx: String(idx) } },
        labelInput, idInput,
        h('button', {
          type: 'button', class: 'btn btn-small btn-ghost', disabled: draft.ask.agents.length <= 1,
          dataset: { fk: `settings-agent-rm-${idx}` },
          onclick: () => {
            const removed = draft.ask.agents.splice(idx, 1)[0];
            if (removed && draft.ask.default_agent === removed.id) draft.ask.default_agent = draft.ask.agents[0] ? draft.ask.agents[0].id : '';
            S.settingsDirty = true;
            renderSettings();
          },
        }, 'Remove')));
    });

    const saveBtn = h('button', {
      type: 'button', class: 'btn btn-primary', id: 'settings-save', dataset: { fk: 'settings-save' },
      onclick: async () => {
        const pw = Number(num.value);
        if (!Number.isInteger(pw) || pw < 1 || pw > 8) {
          S.settingsNotice = { tone: 'err', text: 'Parallel authoring agents must be a whole number from 1 to 8.' };
          renderSettings();
          return;
        }
        const cleanedAgents = draft.ask.agents
          .map((a) => ({ id: String(a.id || '').trim(), label: String(a.label || '').trim() }))
          .filter((a) => a.label || a.id === '')
          .map((a) => ({ id: a.id, label: a.label || (a.id || 'Host default') }))
          .slice(0, 12);
        if (!cleanedAgents.length) cleanedAgents.push({ id: '', label: 'Host default' });
        const defId = String(defSelect.value || '').trim();
        const next = {
          authoring: { ...draft.authoring, parallel_workers: pw },
          ask: { default_agent: cleanedAgents.some((a) => a.id === defId) ? defId : cleanedAgents[0].id, agents: cleanedAgents },
          git: { ...draft.git },
        };
        saveBtn.disabled = true;
        saveBtn.textContent = 'Saving…';
        try {
          const res = await api('/api/settings/update', { settings: next });
          S.settings = normalizeSettings((res && res.settings) || next);
          S.settingsDraft = cloneSettings(S.settings);
          S.settingsDirty = false;
          S.settingsNotice = { tone: 'ok', text: 'Settings saved.' };
          renderAsk();
          if (S.layout === 'explore' && X.tab === 'graph') renderAuthorBar();
          renderSettings();
          toast('Settings saved.');
        } catch (e) {
          S.settingsNotice = { tone: 'err', text: errorText(e) };
          renderSettings();
        }
      },
    }, 'Save settings');

    add(body, out,
      h('div', { class: 'group' },
        h('h3', null, 'Course authoring swarm'),
        h('div', { class: 'field' },
          h('label', { for: 'settings-parallel-workers' }, 'Parallel authoring agents (n at a time)'),
          h('div', { class: 'field-range' }, range, num),
          h('p', { class: 'field-hint' }, 'How many lectures the agent swarm generates concurrently after you approve a concept graph.'))),
      h('div', { class: 'group' },
        h('h3', null, 'Ask agent / model'),
        h('div', { class: 'field' },
          h('label', { for: 'settings-default-agent' }, 'Default Ask agent / model'),
          defSelect),
        h('div', { class: 'row', style: 'margin-top:4px' },
          h('h3', null, 'Available agents / models'),
          h('span', { class: 'spacer' }),
          h('button', {
            type: 'button', class: 'btn btn-small', id: 'settings-agent-add', disabled: draft.ask.agents.length >= 12,
            dataset: { fk: 'settings-agent-add' },
            onclick: () => {
              if (draft.ask.agents.length >= 12) return;
              draft.ask.agents.push({ id: '', label: '' });
              S.settingsDirty = true;
              renderSettings();
            },
          }, '+ Add agent')),
        h('p', { class: 'field-hint' }, 'List the exact model or agent IDs available in your host (Antigravity, Claude Code, VS Code, Zed, or ChatGPT). Up to 12 entries.'),
        agentList),
      h('div', { class: 'row' }, saveBtn, h('span', { class: 'muted small' }, 'Stored locally in settings.json (never committed to Git).')));
  }

  function renderSettingsDrafts(body) {
    add(body, h('div', { class: 'row' },
      h('span', { class: 'muted small' }, `${plural(S.drafts.length, 'active draft or contribution')}`),
      h('span', { class: 'spacer' }),
      h('button', { type: 'button', class: 'btn btn-small', dataset: { fk: 'drafts-refresh' }, onclick: async () => { await loadDrafts(); renderSettings(); } }, 'Refresh'),
      h('button', { type: 'button', class: 'btn btn-small btn-primary', dataset: { fk: 'drafts-create' }, onclick: () => openCreateCourseModal() }, '+ Create Course')));
    if (!S.draftsLoaded && !S.drafts.length) {
      add(body, h('div', { class: 'empty' }, 'Loading course drafts…'));
      return;
    }
    if (!S.drafts.length) {
      add(body, h('div', { class: 'empty' }, 'No locally authored courses or active evolution branches yet. Use + Create Course or Update / Evolve course to start one.'));
      return;
    }
    for (const d of S.drafts) {
      const [sev, stageLabel] = DRAFT_STAGE[d.stage] || DRAFT_STAGE.explore;
      const busyPush = S.authorBusy.has(`push:${d.series_id}`);
      const hasOrigin = Boolean(d.remotes && d.remotes.origin);
      const branch = d.branch || 'main';
      add(body, h('article', { class: 'draft-card', dataset: { series: d.series_id, stage: d.stage } },
        h('div', { class: 'row' },
          h('h4', null, d.title || d.series_id),
          h('span', { class: 'spacer' }),
          h('span', { class: 'badge', dataset: { sev } }, stageLabel),
          h('span', { class: 'badge', dataset: { sev: 'quiet' } }, d.mode === 'evolve' ? 'Evolve' : 'Create')),
        h('div', { class: 'draft-meta' },
          h('span', { class: 'mono' }, d.series_id),
          h('span', null, '·'),
          h('span', null, 'Branch: ', h('span', { class: 'mono' }, branch)),
          d.parallel_workers ? [h('span', null, '·'), h('span', null, `${d.parallel_workers} agents`)] : null,
          d.updated_at ? [h('span', null, '·'), h('span', null, dateLabel(d.updated_at))] : null),
        d.learning_objective ? h('p', { class: 'small muted' }, clipText(d.learning_objective, 160)) : null,
        h('div', { class: 'row' },
          h('button', { type: 'button', class: 'btn btn-small btn-primary', dataset: { fk: `draft-map-${d.series_id}` }, onclick: () => openDraftConceptMap(d.series_id) }, 'Open Concept Map'),
          h('button', {
            type: 'button', class: 'btn btn-small', disabled: busyPush || !hasOrigin,
            title: hasOrigin ? `Push ${branch} to ${d.remotes.origin}` : 'Configure an origin URL under Remotes first',
            dataset: { fk: `draft-push-${d.series_id}` },
            onclick: () => pushDraftBranch(d.series_id, branch, () => { if ($('repo-dialog').open) renderSettings(); }),
          }, busyPush ? 'Pushing…' : 'Push to Fork')),
        renderPushResult(d.series_id),
        disclosure(`draft-rem:${d.series_id}`, false, 'more', 'Remotes (origin / upstream)',
          renderRemotesEditor(d.series_id, d, 'dr', () => { if ($('repo-dialog').open) renderSettings(); }))));
    }
  }

  function renderSettings(failure) {
    const dlg = $('repo-dialog');
    const st = S.repo;
    const prevBody = dlg.querySelector('.dlg-body');
    const scrollTop = prevBody ? prevBody.scrollTop : 0;
    const body = h('div', { class: 'dlg-body', role: 'tabpanel', 'aria-labelledby': `settings-tab-${S.settingsTab}` });
    const copyBtn = (text, ok) => h('button', { type: 'button', class: 'btn btn-small', onclick: async () => toast(await copyText(text) ? ok : 'Copy failed.') }, 'Copy');
    const out = h('div', { id: 'repo-out', 'aria-live': 'polite' });
    if (failure) {
      const cmds = (failure.body && failure.body.manual_commands) || [];
      add(out, h('div', { class: 'notice', dataset: { tone: 'err' } }, errorText(failure),
        failure.body && failure.body.detail ? h('span', { class: 'mono' }, ` (${failure.body.detail})`) : null,
        cmds.length ? h('div', { style: 'margin-top:8px;display:grid;gap:6px' },
          h('span', null, 'To do this yourself, run in a terminal you control (with the Studio closed for pulls), then reopen the Studio:'),
          cmds.map((c) => h('div', { class: 'codeline' }, h('code', null, c), copyBtn(c, 'Command copied.')))) : null));
    }
    add(body, out);
    if (S.settingsTab === 'agents') renderSettingsAgents(body);
    else if (S.settingsTab === 'drafts') renderSettingsDrafts(body);
    else if (S.settingsTab === 'prompts') renderSettingsPrompts(body);
    else if (S.settingsTab === 'voice') renderSettingsVoice(body);
    else renderSettingsRepos(body);

    const STABS = [
      ['repos', 'Repositories & Sync'],
      ['agents', 'Agents & Swarm'],
      ['drafts', 'Course Drafts & Contributions'],
      ['prompts', 'Prompts'],
      ...(voice ? [['voice', 'Voice']] : []),
    ];
    const tablist = h('div', { class: 'settings-tabs', role: 'tablist', 'aria-label': 'Settings sections' },
      STABS.map(([id, label]) => {
        const on = S.settingsTab === id;
        return h('button', {
          type: 'button', role: 'tab', id: `settings-tab-${id}`, 'aria-selected': String(on), tabindex: on ? '0' : '-1',
          dataset: { stab: id, fk: `stab-${id}` },
          onclick: () => {
            S.settingsTab = id; S.settingsNotice = null; renderSettings();
            if (id === 'drafts') loadDrafts().then(() => { if (dlg.open) renderSettings(); });
            if (id === 'prompts' && !S.prompts.loading && !S.prompts.dirty) loadPromptRoles().then(() => { if (dlg.open) renderSettings(); });
          },
        }, label, id === 'drafts' && S.drafts.length ? h('span', { class: 'badge', dataset: { sev: 'primary' } }, String(S.drafts.length)) : null);
      }));
    tablist.addEventListener('keydown', (e) => {
      if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
      e.preventDefault();
      const idx = STABS.findIndex(([id]) => id === S.settingsTab);
      const next = STABS[(idx + (e.key === 'ArrowRight' ? 1 : -1) + STABS.length) % STABS.length][0];
      S.settingsTab = next;
      renderSettings();
      const btn = $(`settings-tab-${next}`);
      if (btn) btn.focus();
    });

    keepFocus(() => {
      add(clear(dlg), h('div', { class: 'dlg' },
        h('div', { class: 'dlg-head' },
          h('h2', { id: 'repo-dialog-title' }, 'Settings'),
          h('button', { type: 'button', class: 'btn btn-small', dataset: { fk: 'settings-close' }, onclick: () => dlg.close() }, 'Close')),
        tablist,
        body));
    });
    const nextBody = dlg.querySelector('.dlg-body');
    if (nextBody) nextBody.scrollTop = scrollTop;
    const dot = $('repo-dot');
    if (dot) dot.hidden = !(st && st.series && st.series.some((s) => s.update_available));
  }

  async function openSettings(tab = 'repos') {
    if (tab === 'repos' || tab === 'agents' || tab === 'drafts' || tab === 'prompts' || tab === 'voice') S.settingsTab = tab;
    S.settingsDirty = false;
    S.settingsNotice = null;
    S.settingsDraft = cloneSettings(S.settings);
    const dlg = $('repo-dialog');
    renderSettings();
    if (!dlg.open) dlg.showModal();
    const jobs = [
      api('/api/repo/status', {}).then((r) => { S.repo = r; }).catch((e) => {
        S.repo = { git: { state: (e.body && e.body.detail) || e.code }, series: [], commits: [] };
      }),
      loadSettings({ resetDraft: true }),
      loadDrafts(),
      tab === 'prompts' ? loadPromptRoles() : Promise.resolve(),
      X.catalog ? Promise.resolve() : loadCatalog().catch(() => {}),
    ];
    await Promise.all(jobs);
    if (dlg.open) renderSettings();
  }
  const openRepo = () => openSettings('repos');

  // --- Create Course / Book-to-Course modal ----------------------------------
  function openCreateCourseModal() {
    const settingsDlg = $('repo-dialog');
    if (settingsDlg && settingsDlg.open) settingsDlg.close();
    const dlg = $('create-course-dialog');
    const state = {
      title: '', slug: '', slugTouched: false, objective: '', topics: '', seeds: '',
      books: [{ title: '', authors: '', source: '', chapters: '' }],
      workers: S.settings.authoring.parallel_workers || 3,
      agent: defaultAskAgent(),
      remote: '',
      busy: false,
    };
    const out = h('div', { id: 'cc-out', 'aria-live': 'polite' });
    const titleInput = h('input', { type: 'text', id: 'cc-input-title', placeholder: 'e.g. Diffusion Models from Scratch', autocomplete: 'off' });
    const slugInput = h('input', { type: 'text', id: 'cc-input-slug', placeholder: 'e.g. diffusion-models', autocomplete: 'off', spellcheck: 'false' });
    titleInput.addEventListener('input', (e) => {
      state.title = e.target.value;
      if (!state.slugTouched) { state.slug = slugifyTitle(state.title); slugInput.value = state.slug; }
    });
    slugInput.addEventListener('input', (e) => { state.slugTouched = true; state.slug = e.target.value.trim().toLowerCase(); });

    const objInput = h('textarea', { id: 'cc-input-objective', class: 'field-prose', placeholder: 'What should you be able to build or master?' });
    objInput.addEventListener('input', (e) => { state.objective = e.target.value; });
    const topicsInput = h('textarea', { id: 'cc-input-topics', class: 'field-short', placeholder: 'Comma- or newline-separated topics (e.g. score matching, DDPM, CFG, flow matching)' });
    topicsInput.addEventListener('input', (e) => { state.topics = e.target.value; });
    const seedsInput = h('textarea', { id: 'cc-input-seeds', class: 'field-mono-short', placeholder: 'Optional HTTPS URLs (papers, lectures, existing courses), one per line', spellcheck: 'false' });
    seedsInput.addEventListener('input', (e) => { state.seeds = e.target.value; });
    const booksWrap = h('div', { class: 'book-list', id: 'cc-books-list' });
    renderBookRows(booksWrap, state.books, 'cc');
    const workersInput = h('input', { type: 'number', id: 'cc-input-workers', min: '1', max: '8', step: '1' });
    workersInput.value = String(state.workers);
    workersInput.addEventListener('input', (e) => { state.workers = Number(e.target.value); });
    const agentSel = buildAgentSelect({
      id: 'cc-input-agent', value: state.agent, ariaLabel: 'Authoring agent or model',
      onchange: (v) => { state.agent = v; },
    });
    const remoteInput = h('input', { type: 'url', id: 'cc-input-remote', placeholder: 'https://github.com/you/my-course.git (optional)', autocomplete: 'off', spellcheck: 'false' });
    remoteInput.addEventListener('input', (e) => { state.remote = e.target.value; });

    const showErr = (msg) => add(clear(out), h('div', { class: 'notice', dataset: { tone: 'err' }, role: 'alert' }, msg));
    const submitBtn = h('button', { type: 'button', class: 'btn btn-primary', id: 'cc-submit' }, 'Create course & start agent');
    submitBtn.addEventListener('click', async () => {
      if (state.busy) return;
      clear(out);
      const title = titleInput.value.trim();
      const slug = slugInput.value.trim().toLowerCase() || slugifyTitle(title);
      const learning_objective = objInput.value.trim();
      const parallel_workers = Number(workersInput.value);
      const agent = agentSel.value.trim();
      const remote_url = remoteInput.value.trim();
      if (!title) { showErr('Enter a course title.'); titleInput.focus(); return; }
      if (!/^[a-z0-9][a-z0-9-]{1,48}$/.test(slug)) { showErr(ERROR_TEXT.invalid_slug); slugInput.focus(); return; }
      if (!learning_objective) { showErr('Enter a learning objective.'); objInput.focus(); return; }
      if (!Number.isInteger(parallel_workers) || parallel_workers < 1 || parallel_workers > 8) { showErr('Parallel agents must be a whole number from 1 to 8.'); workersInput.focus(); return; }
      state.busy = true;
      submitBtn.disabled = true;
      submitBtn.textContent = 'Creating…';
      try {
        const res = await api('/api/author/create', {
          slug, title, learning_objective,
          topics: splitList(topicsInput.value),
          seed_urls: splitLines(seedsInput.value),
          books: sanitizeBookRows(state.books),
          parallel_workers,
          remote_url: remote_url || '',
          agent,
        });
        if (res && res.draft) upsertDraft(res.draft);
        dlg.close();
        const sid = (res && res.draft && res.draft.series_id) || slug;
        await Promise.all([loadDrafts(), loadCatalog().catch(() => {})]);
        await handOffAuthorPrompt(res, { seriesId: sid, agent, title, okMessage: `Created draft “${title}”` });
        openDraftConceptMap(sid);
      } catch (e) {
        showErr(errorText(e));
      } finally {
        state.busy = false;
        submitBtn.disabled = false;
        submitBtn.textContent = 'Create course & start agent';
      }
    });

    const hasUnsavedInputs = () => Boolean(
      titleInput.value.trim()
      || (state.slugTouched && slugInput.value.trim())
      || objInput.value.trim()
      || topicsInput.value.trim()
      || seedsInput.value.trim()
      || remoteInput.value.trim()
      || state.books.some((b) => (b.title || b.authors || b.source || b.chapters || '').trim()),
    );
    const tryClose = () => {
      if (state.busy) return;
      if (hasUnsavedInputs() && !window.confirm('Discard your unsaved course inputs?')) return;
      dlg.close();
    };
    if (dlg._cancelGuard) dlg.removeEventListener('cancel', dlg._cancelGuard);
    dlg._cancelGuard = (e) => {
      if (state.busy || (hasUnsavedInputs() && !window.confirm('Discard your unsaved course inputs?'))) e.preventDefault();
    };
    dlg.addEventListener('cancel', dlg._cancelGuard);

    add(clear(dlg), h('div', { class: 'dlg' },
      h('div', { class: 'dlg-head' },
        h('h2', { id: 'create-course-title' }, 'Create a new course'),
        h('button', { type: 'button', class: 'btn btn-small', onclick: tryClose }, 'Close')),
      h('div', { class: 'dlg-body' },
        out,
        h('div', { class: 'field-grid' },
          h('div', { class: 'field' }, h('label', { for: 'cc-input-title' }, 'Course title'), titleInput),
          h('div', { class: 'field' }, h('label', { for: 'cc-input-slug' }, 'Slug (folder & series ID)'), slugInput, h('span', { class: 'field-hint' }, 'Lowercase letters, digits, and hyphens (2–49 chars).'))),
        h('div', { class: 'field' }, h('label', { for: 'cc-input-objective' }, 'Learning objective'), objInput),
        h('div', { class: 'field' }, h('label', { for: 'cc-input-topics' }, 'Topics / scope'), topicsInput),
        h('div', { class: 'field' }, h('label', { for: 'cc-input-seeds' }, 'Seed links / existing courses (optional)'), seedsInput),
        h('div', { class: 'group' },
          h('div', { class: 'row' },
            h('h3', null, 'Books to include (optional)'),
            h('span', { class: 'spacer' }),
            h('button', {
              type: 'button', class: 'btn btn-small', id: 'cc-add-book',
              onclick: () => { state.books.push({ title: '', authors: '', source: '', chapters: '' }); renderBookRows(booksWrap, state.books, 'cc'); },
            }, '+ Add book')),
          h('p', { class: 'field-hint' }, 'Add books, textbooks, or local TOC notes (Title | Author | Link/Path | Chapters) for the book-to-course workflow.'),
          booksWrap),
        h('div', { class: 'field-grid' },
          h('div', { class: 'field' }, h('label', { for: 'cc-input-workers' }, 'Parallel agents (n)'), workersInput, h('span', { class: 'field-hint' }, 'Lectures generated concurrently after you approve the concept graph.')),
          h('div', { class: 'field' }, h('label', { for: 'cc-input-agent' }, 'Agent choice'), agentSel)),
        h('div', { class: 'field' }, h('label', { for: 'cc-input-remote' }, 'Your Git repo URL (origin, optional)'), remoteInput)),
      h('div', { class: 'dlg-foot' },
        h('button', { type: 'button', class: 'btn btn-ghost', onclick: tryClose }, 'Cancel'),
        submitBtn)));
    dlg.showModal();
    titleInput.focus();
  }

  // --- Update / Evolve Current Course modal ----------------------------------
  function openEvolveCourseModal(seriesId) {
    const sid = seriesId || S.seriesId;
    if (!sid) return;
    const settingsDlg = $('repo-dialog');
    if (settingsDlg && settingsDlg.open) settingsDlg.close();
    const dlg = $('evolve-course-dialog');
    const existingDraft = draftBySeries(sid);
    const meta = courseById(sid) || (S.course && S.course.course && S.seriesId === sid ? { title: S.course.course.title } : null);
    const courseTitle = (meta && meta.title) || (existingDraft && existingDraft.title) || sid;
    const initialFork = (existingDraft && existingDraft.remotes && existingDraft.remotes.origin) || '';
    const state = {
      books: [{ title: '', authors: '', source: '', chapters: '' }],
      agent: defaultAskAgent(),
      busy: false,
      done: false,
    };
    const out = h('div', { id: 'ev-out', 'aria-live': 'polite' });
    const reqInput = h('textarea', { id: 'ev-input-request', class: 'field-prose', placeholder: 'What topics, books, or lecture updates do you want to add to the base course?' });
    const topicsInput = h('textarea', { id: 'ev-input-topics', class: 'field-short', placeholder: 'Optional new topics (comma- or newline-separated)' });
    const booksWrap = h('div', { class: 'book-list', id: 'ev-books-list' });
    renderBookRows(booksWrap, state.books, 'ev');
    const lecturesInput = h('input', { type: 'text', id: 'ev-input-lectures', placeholder: 'e.g. L05, L12 (optional)', autocomplete: 'off' });
    const forkInput = h('input', { type: 'url', id: 'ev-input-fork', placeholder: 'https://github.com/you/course-fork.git (optional)', autocomplete: 'off', spellcheck: 'false' });
    forkInput.value = initialFork;
    const agentSel = buildAgentSelect({
      id: 'ev-input-agent', value: state.agent, ariaLabel: 'Evolution agent or model',
      onchange: (v) => { state.agent = v; },
    });

    const renderDoneView = (branch, draft) => {
      state.done = true;
      const originUrl = (draft && draft.remotes && draft.remotes.origin) || '';
      const busyPush = S.authorBusy.has(`push:${sid}`);
      const originQuick = !originUrl ? h('input', { type: 'url', id: 'ev-done-origin', placeholder: 'https://github.com/you/course-fork.git', autocomplete: 'off', spellcheck: 'false' }) : null;
      add(clear(dlg), h('div', { class: 'dlg' },
        h('div', { class: 'dlg-head' },
          h('h2', { id: 'evolve-course-title' }, `Contribution branch ready · ${courseTitle}`),
          h('button', { type: 'button', class: 'btn btn-small', onclick: () => dlg.close() }, 'Close')),
        h('div', { class: 'dlg-body' },
          h('div', { class: 'evolve-result' },
            h('div', { class: 'notice', dataset: { tone: 'ok' } },
              'Created contribution branch ', h('strong', { class: 'mono', id: 'ev-branch-name' }, branch),
              ' on your local editable copy of ', h('strong', null, sid), '.'),
            originUrl ? h('p', { class: 'small muted' }, 'Fork remote (origin): ', h('span', { class: 'mono' }, originUrl))
              : h('div', { class: 'field' }, h('label', { for: 'ev-done-origin' }, 'Add your fork Git URL (origin) to push'), originQuick),
            h('div', { class: 'row' },
              originQuick ? h('button', {
                type: 'button', class: 'btn btn-small',
                onclick: async () => {
                  const res = await saveDraftRemotes(sid, originQuick.value, (draft && draft.remotes && draft.remotes.upstream) || '');
                  if (res && res.draft) renderDoneView(branch, res.draft);
                },
              }, 'Save fork URL') : null,
              h('button', {
                type: 'button', class: 'btn btn-primary btn-small', id: 'ev-push-btn', disabled: busyPush || (!originUrl && (!originQuick || !originQuick.value.trim())),
                onclick: async () => {
                  if (originQuick && originQuick.value.trim() && !originUrl) {
                    const saved = await saveDraftRemotes(sid, originQuick.value, (draft && draft.remotes && draft.remotes.upstream) || '');
                    if (!saved) return;
                  }
                  await pushDraftBranch(sid, branch, () => { if (dlg.open) renderDoneView(branch, draftBySeries(sid) || draft); });
                },
              }, busyPush ? 'Pushing…' : 'Push to Fork'),
              h('button', { type: 'button', class: 'btn btn-small', onclick: () => openDraftConceptMap(sid) }, 'Open Concept Map')),
            renderPushResult(sid))),
        h('div', { class: 'dlg-foot' },
          h('button', { type: 'button', class: 'btn', onclick: () => dlg.close() }, 'Done'))));
      if (originQuick) {
        originQuick.addEventListener('input', () => {
          const btn = $('ev-push-btn');
          if (btn) btn.disabled = !originQuick.value.trim();
        });
      }
    };

    const showErr = (msg) => add(clear(out), h('div', { class: 'notice', dataset: { tone: 'err' }, role: 'alert' }, msg));
    const submitBtn = h('button', { type: 'button', class: 'btn btn-primary', id: 'ev-submit' }, 'Create branch & start agent');
    submitBtn.addEventListener('click', async () => {
      if (state.busy) return;
      clear(out);
      const request = reqInput.value.trim();
      if (!request) { showErr('Describe what you want to add or update.'); reqInput.focus(); return; }
      const agent = agentSel.value.trim();
      state.busy = true;
      submitBtn.disabled = true;
      submitBtn.textContent = 'Starting…';
      try {
        const res = await api('/api/author/evolve', {
          series_id: sid,
          request,
          topics: splitList(topicsInput.value),
          books: sanitizeBookRows(state.books),
          target_lectures: splitList(lecturesInput.value).map((s) => s.toUpperCase()),
          fork_url: forkInput.value.trim(),
          agent,
        });
        if (res && res.draft) upsertDraft(res.draft);
        const branch = (res && res.branch) || (res && res.draft && res.draft.branch) || 'main';
        await loadDrafts();
        if (S.layout === 'explore' && X.tab === 'graph') renderAuthorBar();
        await handOffAuthorPrompt(res, { seriesId: sid, agent, title: `Evolve ${courseTitle}`, okMessage: `Created branch ${branch}` });
        renderDoneView(branch, (res && res.draft) || draftBySeries(sid));
      } catch (e) {
        showErr(errorText(e));
        state.busy = false;
        submitBtn.disabled = false;
        submitBtn.textContent = 'Create branch & start agent';
      }
    });

    const hasUnsavedInputs = () => !state.done && Boolean(
      reqInput.value.trim()
      || topicsInput.value.trim()
      || lecturesInput.value.trim()
      || forkInput.value.trim() !== initialFork.trim()
      || state.books.some((b) => (b.title || b.authors || b.source || b.chapters || '').trim()),
    );
    const tryClose = () => {
      if (state.busy && !state.done) return;
      if (hasUnsavedInputs() && !window.confirm('Discard your unsaved course evolution inputs?')) return;
      dlg.close();
    };
    if (dlg._cancelGuard) dlg.removeEventListener('cancel', dlg._cancelGuard);
    dlg._cancelGuard = (e) => {
      if ((state.busy && !state.done) || (hasUnsavedInputs() && !window.confirm('Discard your unsaved course evolution inputs?'))) e.preventDefault();
    };
    dlg.addEventListener('cancel', dlg._cancelGuard);

    add(clear(dlg), h('div', { class: 'dlg' },
      h('div', { class: 'dlg-head' },
        h('h2', { id: 'evolve-course-title' }, `Update / Evolve · ${courseTitle}`),
        h('button', { type: 'button', class: 'btn btn-small', onclick: tryClose }, 'Close')),
      h('div', { class: 'dlg-body' },
        out,
        h('p', { class: 'muted small' }, 'Creates a clean local contribution branch on an editable copy of this course (leaving your mounted base course intact) so you can later push to your fork and open a pull request.'),
        h('div', { class: 'field' }, h('label', { for: 'ev-input-request' }, 'What topics, books, or lecture updates do you want to add to the base course?'), reqInput),
        h('div', { class: 'field' }, h('label', { for: 'ev-input-topics' }, 'New topics (optional)'), topicsInput),
        h('div', { class: 'group' },
          h('div', { class: 'row' },
            h('h3', null, 'Books to incorporate (optional)'),
            h('span', { class: 'spacer' }),
            h('button', {
              type: 'button', class: 'btn btn-small', id: 'ev-add-book',
              onclick: () => { state.books.push({ title: '', authors: '', source: '', chapters: '' }); renderBookRows(booksWrap, state.books, 'ev'); },
            }, '+ Add book')),
          booksWrap),
        h('div', { class: 'field-grid' },
          h('div', { class: 'field' }, h('label', { for: 'ev-input-lectures' }, 'Target lecture IDs (optional)'), lecturesInput),
          h('div', { class: 'field' }, h('label', { for: 'ev-input-agent' }, 'Agent choice'), agentSel)),
        h('div', { class: 'field' }, h('label', { for: 'ev-input-fork' }, 'Fork Git URL (origin, optional)'), forkInput)),
      h('div', { class: 'dlg-foot' },
        h('button', { type: 'button', class: 'btn btn-ghost', onclick: tryClose }, 'Cancel'),
        submitBtn)));
    dlg.showModal();
    reqInput.focus();
  }

  // ---------------------------------------------------------------------
  // v2 Shared handoff helper
  // ---------------------------------------------------------------------
  async function handOffPromptEnvelope(prompt, { title, agent, okMessage, seriesId, start_new_chat } = {}) {
    const text = typeof prompt === 'string' ? prompt : '';
    const chosen = typeof agent === 'string' ? agent.trim() : '';
    const copyAction = text ? {
      label: 'Copy prompt',
      run: async () => toast(await copyText(text) ? 'Prompt copied. Paste it into your agent conversation.' : 'Copy failed.'),
    } : null;
    if (!text) { if (okMessage) toast(okMessage); return { handedOff: false, preview: false, prompt: '' }; }
    const inPreview = document.documentElement.dataset.previewHost === 'true';
    if (inPreview && !SIMULATED) {
      toast(`${okMessage || 'Prepared agent prompt.'} Copy it below to paste into a chat.`, copyAction);
      return { handedOff: false, preview: true, prompt: text };
    }
    try {
      const bridge = window.sidecar || sc;
      const key = tutorKey(seriesId);
      const known = tutorId(key);
      let convId = start_new_chat !== true ? (known || (bridge && bridge.conversationId) || null) : null;
      let startedNew = false;
      if (convId && bridge && bridge.agent && typeof bridge.agent.sendMessage === 'function') {
        let result;
        try { result = await bridge.agent.sendMessage(text, convId); } catch (e) { if (known) rememberTutor(null, key); throw e; }
        if (result && result.error) { if (known) rememberTutor(null, key); throw new Error('send_failed'); }
      } else {
        convId = await startAgentConversation(text, { title: title || 'Learning Studio', model: chosen });
        startedNew = true;
        if (typeof start_new_chat === 'boolean' || !known) rememberTutor(convId, key);
      }
      requestSplit(convId);
      toast(`${okMessage || 'Sent'} to ${inPreview ? 'the simulated tutor' : HOST_NAME}${startedNew && chosen ? ` (${agentLabel(chosen)})` : ''}.`);
      return { handedOff: true, preview: false, conversationId: convId, prompt: text };
    } catch {
      toast(`${okMessage || 'Saved locally,'} could not hand off automatically.`, copyAction);
      return { handedOff: false, preview: false, prompt: text };
    }
  }

  function promptPreviewBox(prompt, label = 'Agent prompt (copy & paste)', onDismiss) {
    if (!prompt) return null;
    return h('div', { class: 'prompt-preview', role: 'region', 'aria-label': label },
      h('div', { class: 'row' },
        h('strong', { class: 'small' }, label),
        h('span', { class: 'spacer' }),
        h('button', { type: 'button', class: 'btn btn-small', onclick: async () => toast(await copyText(prompt) ? 'Prompt copied.' : 'Copy failed.') }, 'Copy prompt'),
        onDismiss ? h('button', { type: 'button', class: 'btn btn-small btn-ghost', onclick: onDismiss }, 'Hide') : null),
      h('pre', null, prompt));
  }

  // ---------------------------------------------------------------------
  // v2 Spaced Repetition (FSRS), Diagnostic Probe & Cited Propositions
  // ---------------------------------------------------------------------
  async function loadFsrsDue() {
    if (noCourseMounted() || !S.seriesId) return S.fsrs;
    const gen = S.seriesGen;
    S.fsrs.loading = true;
    try {
      const res = await api('/api/fsrs/due', { limit: 20, series_id: S.seriesId });
      if (gen !== S.seriesGen) return S.fsrs;
      S.fsrs.items = Array.isArray(res.items) ? res.items : [];
      S.fsrs.total_due = Number.isInteger(res.total_due) ? res.total_due : S.fsrs.items.length;
      S.fsrs.loadedSeries = S.seriesId;
      S.fsrs.error = null;
      if (S.fsrs.index >= S.fsrs.items.length) S.fsrs.index = 0;
    } catch (e) {
      if (gen === S.seriesGen) S.fsrs.error = e;
    } finally {
      if (gen === S.seriesGen) S.fsrs.loading = false;
    }
    return S.fsrs;
  }

  function renderFsrsSection() {
    const f = S.fsrs;
    const fallbackLid = S.lectureId || (S.course && S.course.roadmap && S.course.roadmap[0] && S.course.roadmap[0].lecture_id) || 'L01';
    const sec = h('section', { id: 'fsrs-section', 'aria-labelledby': 'fsrs-title' },
      h('div', { class: 'block-head' },
        h('div', null,
          h('h2', { id: 'fsrs-title' }, `Due for Review (${f.total_due}) — Spaced Repetition (FSRS)`),
          h('p', { class: 'lede' }, 'Short un-cued retrieval checks scheduled by FSRS. Concept names stay hidden until after you answer.')),
        h('span', { class: 'spacer' }),
        h('button', {
          type: 'button', class: 'btn btn-small', id: 'fsrs-refresh', dataset: { fk: 'fsrs-refresh' },
          onclick: () => { S.fsrs.lastAnswered = null; loadFsrsDue().then(renderGaps); },
        }, 'Refresh')));

    const deck = h('div', { class: 'fsrs-deck', id: 'fsrs-deck' });
    if (f.lastAnswered) {
      const { item, key } = f.lastAnswered;
      add(deck, quizCard({
        key,
        lectureId: item.lecture_id || fallbackLid,
        quizId: item.quiz_id,
        propositionId: item.proposition_id || null,
        conceptId: item.concept_id || null,
        type: item.type || 'mcq',
        prompt: item.prompt,
        choices: item.choices,
        unCued: true,
        conceptTitleOnReveal: item.concept_id ? conceptTitle(item.concept_id) : null,
        badges: [h('span', { class: 'badge', dataset: { sev: 'primary' } }, `FSRS · ${item.state || 'review'}`), h('span', { class: 'muted small' }, 'Just reviewed')],
        footer: f.items.length
          ? h('button', { type: 'button', class: 'btn btn-small btn-primary', id: 'fsrs-next', dataset: { fk: 'fsrs-next' }, onclick: () => { S.fsrs.lastAnswered = null; S.fsrs.index = 0; renderGaps(); } }, `Next due card (${f.items.length}) →`)
          : h('button', { type: 'button', class: 'btn btn-small', id: 'fsrs-done', dataset: { fk: 'fsrs-done' }, onclick: () => { S.fsrs.lastAnswered = null; renderGaps(); } }, 'Done'),
      }));
      add(sec, deck);
      return sec;
    }
    if (!f.items.length) {
      add(sec, h('div', { class: 'empty', id: 'fsrs-empty' }, f.loading ? 'Checking due cards…' : 'No cards are due for review right now.'));
      return sec;
    }
    const idx = Math.max(0, Math.min(f.index, f.items.length - 1));
    const item = f.items[idx];
    const key = `fsrs:${S.seriesId}:${item.card_id}:${item.reps}:${item.last_reviewed_at || 'new'}`;
    const card = quizCard({
      key,
      lectureId: item.lecture_id || fallbackLid,
      quizId: item.quiz_id,
      propositionId: item.proposition_id || null,
      conceptId: item.concept_id || null,
      type: item.type || 'mcq',
      prompt: item.prompt,
      choices: item.choices,
      unCued: true,
      conceptTitleOnReveal: item.concept_id ? conceptTitle(item.concept_id) : null,
      badges: [
        h('span', { class: 'badge', dataset: { sev: 'primary' } }, `FSRS · ${item.state || 'review'}`),
        h('span', { class: 'muted small' }, `Card ${idx + 1} of ${f.items.length}`),
      ],
      footer: f.items.length > 1 ? h('div', { class: 'row', style: 'gap:4px' },
        h('button', { type: 'button', class: 'btn btn-small btn-ghost', disabled: idx === 0, onclick: () => { S.fsrs.index = idx - 1; renderGaps(); } }, '← Prev'),
        h('button', { type: 'button', class: 'btn btn-small btn-ghost', disabled: idx >= f.items.length - 1, onclick: () => { S.fsrs.index = idx + 1; renderGaps(); } }, 'Skip →')) : null,
      onSubmitted: async () => {
        S.fsrs.lastAnswered = { item, key };
        await loadFsrsDue();
        if (S.layout === 'gaps') renderGaps();
      },
    });
    add(deck, card);
    add(sec, deck);
    return sec;
  }

  function activeServerProbe() {
    const a = (S.gaps && S.gaps.learner_state && S.gaps.learner_state.active_probe)
      || (S.course && S.course.learner_state && S.course.learner_state.active_probe)
      || null;
    return a && a.status === 'active' ? a : null;
  }

  async function startProbe({ restart = false } = {}) {
    const p = S.probe;
    if (p.busy || noCourseMounted() || !S.seriesId) return;
    p.busy = true; p.error = null; p.lastResult = null; p.summary = null;
    p.pick = null; p.confidence = null; p.reasoning = '';
    renderGaps();
    try {
      const res = await api('/api/probe/start', omitEmpty({
        phase_id: p.phaseId || undefined,
        max_questions: 8,
        series_id: S.seriesId,
        ...(restart ? { restart: true } : {}),
      }));
      p.sessionId = res.session_id || null;
      p.activePhaseId = res.phase_id || '';
      p.maxQuestions = res.max_questions || 8;
      p.totalCandidates = res.total_candidates || 0;
      p.question = res.question || null;
      p.summary = res.summary || null;
      if (res.question) {
        p.status = 'active';
        p.pausedSessionId = p.sessionId;
        p.pausedPhaseId = p.activePhaseId;
      } else {
        p.status = 'completed';
        p.pausedSessionId = null;
        p.pausedPhaseId = '';
      }
    } catch (e) {
      p.error = errorText(e);
      p.status = 'idle';
    } finally {
      p.busy = false;
      renderGaps();
    }
  }

  async function submitProbeAnswer() {
    const p = S.probe;
    const q = p.question;
    if (!q || p.busy || p.pick === null || p.pick === undefined || p.pick === '') return;
    const body = omitEmpty({
      session_id: p.sessionId || undefined,
      concept_id: q.concept_id,
      quiz_id: q.quiz_id,
      confidence: p.confidence || undefined,
      reasoning_md: p.reasoning.trim() || undefined,
      series_id: S.seriesId,
    });
    if (q.type === 'numeric') {
      const n = Number(String(p.pick).replace(/,/g, ''));
      if (!Number.isFinite(n)) { p.error = 'Enter a valid number.'; renderGaps(); return; }
      body.answer = n;
    } else {
      body.answer_index = p.pick;
    }
    p.busy = true; p.error = null;
    renderGaps();
    try {
      const res = await api('/api/probe/answer', body);
      p.lastResult = res.result ? { ...res.result, submitted_reasoning: p.reasoning.trim(), prompt: q.prompt } : null;
      p.pick = null; p.confidence = null; p.reasoning = '';
      if (res.done || !res.next_question) {
        p.status = 'completed';
        p.question = null;
        p.summary = res.summary || null;
        p.pausedSessionId = null;
        p.pausedPhaseId = '';
      } else {
        p.question = res.next_question;
        p.status = 'active';
      }
      await sync({ force: true });
      await loadFsrsDue();
    } catch (e) {
      p.error = errorText(e);
    } finally {
      p.busy = false;
      if (S.layout === 'gaps') renderGaps();
    }
  }

  function renderProbeSection() {
    const p = S.probe;
    const recommended = Boolean(S.course && S.course.probe_recommended);
    const phases = (S.course && S.course.course && Array.isArray(S.course.course.phases)) ? S.course.course.phases : [];
    const card = h('article', { class: 'probe-card', id: 'probe-card', dataset: { recommended: String(recommended), status: p.status } });

    if (p.status === 'idle') {
      const srv = activeServerProbe();
      const hasInProgress = Boolean(srv || p.pausedSessionId);
      const activeScope = srv ? (srv.phase_id || '') : (p.pausedPhaseId || '');
      const selectedScope = p.phaseId || '';
      const scopeChanged = hasInProgress && selectedScope !== activeScope;
      const scopeLabel = (pid) => {
        if (!pid) return 'All phases';
        const hit = phases.find((ph, i) => (ph.phase_id || `P${i + 1}`) === pid);
        return hit ? `${pid} · ${hit.title.replace(/^Phase \d+\s*[·:]\s*/, '')}` : pid;
      };
      const sel = h('select', {
        id: 'probe-phase', 'aria-label': 'Diagnostic probe scope', dataset: { fk: 'probe-phase' },
        onchange: (e) => { p.phaseId = e.target.value; renderGaps(); },
      },
      h('option', { value: '', selected: !p.phaseId }, 'All phases'),
      phases.map((ph, i) => {
        const pid = ph.phase_id || `P${i + 1}`;
        return h('option', { value: pid, selected: p.phaseId === pid }, `${pid} · ${ph.title.replace(/^Phase \d+\s*[·:]\s*/, '')}`);
      }));
      sel.value = p.phaseId || '';
      const confirmRestart = () => {
        if (hasInProgress && !window.confirm(`Discard your in-progress diagnostic probe (${scopeLabel(activeScope)}) and start a new probe for ${scopeLabel(selectedScope)}?`)) return;
        startProbe({ restart: true });
      };
      add(card,
        h('div', { class: 'row' },
          h('div', null,
            h('div', { class: 'row', style: 'gap:6px;margin-bottom:2px' },
              h('h3', { style: 'font-family:var(--font-read);font-size:17px' }, 'Quick Diagnostic Probe'),
              recommended ? h('span', { class: 'badge', dataset: { sev: 'primary' } }, 'Recommended') : null,
              hasInProgress ? h('span', { class: 'badge', dataset: { sev: 'minor' } }, `In progress · ${activeScope || 'All phases'}`) : null),
            h('p', { class: 'muted small' }, 'A short adaptive check over prerequisites. High-confidence passes skip earlier material; misses pinpoint exact gaps.'))),
        p.error ? h('div', { class: 'notice', dataset: { tone: 'err' }, role: 'alert' }, p.error) : null,
        h('div', { class: 'row' },
          h('label', { class: 'muted small', for: 'probe-phase' }, 'Scope:'),
          sel,
          hasInProgress ? [
            h('button', {
              type: 'button', class: `btn btn-small${scopeChanged ? '' : ' btn-primary'}`, id: 'probe-resume', disabled: p.busy, dataset: { fk: 'probe-resume' },
              onclick: () => startProbe({ restart: false }),
            }, p.busy ? 'Resuming…' : `Resume (${activeScope || 'All phases'})`),
            h('button', {
              type: 'button', class: `btn btn-small${scopeChanged ? ' btn-primary' : ''}`, id: 'probe-restart', disabled: p.busy, dataset: { fk: 'probe-restart' },
              onclick: confirmRestart,
            }, p.busy ? 'Starting…' : (scopeChanged ? `Restart (${selectedScope || 'All phases'})` : 'Restart')),
          ] : h('button', { type: 'button', class: 'btn btn-primary btn-small', id: 'probe-start', disabled: p.busy, dataset: { fk: 'probe-start' }, onclick: () => startProbe({ restart: false }) }, p.busy ? 'Starting…' : 'Run Diagnostic Probe')));
    } else if (p.status === 'active' && p.question) {
      const q = p.question;
      const num = (Number.isInteger(q.index) ? q.index : 0) + 1;
      const submitBtn = h('button', {
        type: 'button', class: 'btn btn-primary btn-small', id: 'probe-submit', dataset: { fk: 'probe-submit' },
        disabled: p.busy || p.pick === null || p.pick === undefined || p.pick === '',
        onclick: submitProbeAnswer,
      }, p.busy ? 'Checking…' : 'Submit answer');
      const fs = h('fieldset', { disabled: p.busy, style: 'border:0;margin:0;padding:0' },
        h('legend', { class: 'prompt' }, inline(q.prompt, h('span'))));
      if (q.type === 'numeric') {
        const inp = h('input', {
          class: 'num-input', id: 'probe-num', type: 'text', inputmode: 'decimal', 'aria-label': 'Your answer',
          value: p.pick !== null && p.pick !== undefined ? String(p.pick) : '',
          oninput: (e) => { p.pick = e.target.value; submitBtn.disabled = !e.target.value.trim(); },
        });
        add(fs, inp);
      } else {
        add(fs, h('div', { class: 'choices' }, (q.choices || []).map((text, i) => {
          const r = h('input', {
            type: 'radio', name: 'probe-choice', value: String(i), checked: p.pick === i,
            dataset: { fk: `probe-choice-${i}` },
            onchange: () => { p.pick = i; submitBtn.disabled = false; },
          });
          return h('label', { class: 'choice' }, r, inline(text, h('span')));
        })));
      }
      const pillsWrap = h('span');
      const paintPills = () => add(clear(pillsWrap), confidencePills({
        value: p.confidence, fkPrefix: 'probe-conf',
        onChange: (v) => { p.confidence = v; paintPills(); },
      }));
      paintPills();
      const reasonTa = h('textarea', {
        class: 'quiz-reasoning', id: 'probe-reasoning', maxlength: '600', rows: '2',
        'aria-label': 'Think out loud (optional)', placeholder: 'Think out loud (optional)…',
        dataset: { fk: 'probe-reasoning' },
        oninput: (e) => { p.reasoning = e.target.value; },
      });
      reasonTa.value = p.reasoning;

      add(card,
        h('div', { class: 'row' },
          h('span', { class: 'badge', dataset: { sev: 'primary' } }, `Diagnostic Probe · ${num} of ${p.maxQuestions}`),
          h('span', { class: 'muted small' }, q.reason === 'prerequisite_frontier' ? 'Prerequisite check' : 'Adaptive split'),
          h('span', { class: 'spacer' }),
          h('button', { type: 'button', class: 'btn btn-small btn-ghost', id: 'probe-cancel', onclick: () => { p.pausedSessionId = p.sessionId || p.pausedSessionId; p.pausedPhaseId = p.activePhaseId || ''; p.status = 'idle'; p.question = null; p.lastResult = null; renderGaps(); } }, 'End probe')),
        p.lastResult ? h('div', { class: 'verdict', dataset: { ok: String(Boolean(p.lastResult.correct)) }, role: 'status' },
          h('strong', null, p.lastResult.correct ? 'Previous: Correct.' : 'Previous: Missed.'),
          p.lastResult.concept_title ? h('span', null, ` (${p.lastResult.concept_title}) `) : null,
          inline(p.lastResult.explanation || '', h('span')),
          Array.isArray(p.lastResult.skipped_concepts) && p.lastResult.skipped_concepts.length
            ? h('div', { class: 'small muted', style: 'margin-top:4px' }, `Skipped ${plural(p.lastResult.skipped_concepts.length, 'prerequisite')} based on high-confidence mastery.`) : null) : null,
        p.lastResult && p.lastResult.high_confidence_misconception ? h('div', { class: 'misconception-callout', role: 'alert' },
          h('strong', null, 'High-confidence mismatch'),
          h('span', null, 'Noted as a high-confidence mismatch — worth revisiting once the probe finishes.')) : null,
        p.error ? h('div', { class: 'notice', dataset: { tone: 'err' }, role: 'alert' }, p.error) : null,
        fs,
        h('div', { class: 'quiz-meta-inputs' },
          h('div', { class: 'conf-row' }, h('span', null, 'Confidence (optional):'), pillsWrap),
          reasonTa),
        h('div', { class: 'row' }, submitBtn));
    } else if (p.status === 'completed') {
      const sum = p.summary || {};
      const skipped = Array.isArray(sum.inferred_skipped) ? sum.inferred_skipped : [];
      const missing = Array.isArray(sum.missing_concepts) ? sum.missing_concepts : [];
      const hcm = Array.isArray(sum.high_confidence_misconceptions) ? sum.high_confidence_misconceptions : [];
      add(card,
        h('div', { class: 'row' },
          h('h3', { style: 'font-family:var(--font-read);font-size:17px' }, 'Diagnostic Probe Complete'),
          h('span', { class: 'badge', dataset: { sev: 'ok' } }, 'Summary'),
          h('span', { class: 'spacer' }),
          h('button', { type: 'button', class: 'btn btn-small', id: 'probe-again', onclick: () => { p.status = 'idle'; p.summary = null; p.lastResult = null; renderGaps(); } }, 'Run again')),
        h('div', { class: 'probe-summary-grid', id: 'probe-summary' },
          h('div', { class: 'stat' }, h('b', null, `${sum.correct_count || 0}/${sum.questions_answered || 0}`), h('span', null, 'correct')),
          h('div', { class: 'stat' }, h('b', null, String(sum.skipped_count ?? skipped.length)), h('span', null, 'prerequisites skipped')),
          h('div', { class: 'stat' }, h('b', null, String(missing.length)), h('span', null, 'gaps detected')),
          hcm.length ? h('div', { class: 'stat' }, h('b', null, String(hcm.length)), h('span', null, 'high-confidence mismatches')) : null),
        skipped.length ? h('div', null,
          h('div', { class: 'eyebrow', style: 'margin-bottom:4px' }, 'Skipped prerequisites (inferred mastered)'),
          h('div', { class: 'row' }, skipped.map((cid) => h('span', { class: 'chip chip-quiet' }, conceptTitle(cid))))) : null,
        missing.length ? h('div', null,
          h('div', { class: 'eyebrow', style: 'margin-bottom:4px' }, 'Detected gaps'),
          h('div', { class: 'row' }, missing.map((mc) => h('button', {
            type: 'button', class: 'chip-btn', onclick: () => openConceptMap(mc.concept_id),
          }, `${mc.title || conceptTitle(mc.concept_id)}${mc.is_root_cause ? ' · root' : ''}`)))) : h('p', { class: 'muted small' }, 'No prerequisite gaps detected in this check.'),
        sum.recommended_starting_lecture ? h('div', { class: 'row' },
          h('span', { class: 'small muted' }, 'Recommended starting lecture:'),
          h('button', { type: 'button', class: 'btn btn-small btn-primary', onclick: () => studyLecture(sum.recommended_starting_lecture) }, `Study ${sum.recommended_starting_lecture}`)) : null);
    }
    return h('section', { id: 'probe-section', 'aria-label': 'Diagnostic probe' }, card);
  }

  async function loadPropositions(filters = null) {
    if (noCourseMounted() || !S.seriesId) return S.props.items;
    const gen = S.seriesGen;
    S.props.loading = true;
    try {
      const f = filters || {};
      const res = await api('/api/propositions/list', omitEmpty({
        concept_id: f.concept_id, status: f.status ?? (S.props.status || undefined),
        paper_id: f.paper_id, query: f.query ?? (S.props.query.trim() || undefined),
        series_id: S.seriesId,
      }));
      if (gen !== S.seriesGen) return S.props.items;
      S.props.items = Array.isArray(res.propositions) ? res.propositions : [];
      S.props.summary = res.summary || null;
      S.props.loadedSeries = S.seriesId;
      S.props.error = null;
    } catch (e) {
      if (gen === S.seriesGen) S.props.error = e;
    } finally {
      if (gen === S.seriesGen) S.props.loading = false;
    }
    return S.props.items;
  }

  const PROP_STATUS_SEV = { mastered: 'ok', verified: 'primary', tentative: 'minor', misconception: 'moderate' };
  function propositionCard(p, { compact = false } = {}) {
    const cites = Array.isArray(p.citations) ? p.citations : [];
    const premises = Array.isArray(p.premises) ? p.premises : [];
    const mPct = typeof p.mastery === 'number' && Number.isFinite(p.mastery) && p.evidence_count > 0 ? `${Math.round(p.mastery * 100)}%` : null;
    return h('article', { class: 'prop-card', dataset: { proposition: p.proposition_id } },
      h('div', { class: 'row', style: 'gap:5px' },
        h('span', { class: 'badge mono', dataset: { sev: 'quiet' } }, p.proposition_id),
        p.kind ? h('span', { class: 'badge', dataset: { sev: 'quiet' } }, p.kind) : null,
        p.status ? h('span', { class: 'badge', dataset: { sev: PROP_STATUS_SEV[p.status] || 'quiet' } }, p.status) : null,
        mPct ? h('span', { class: 'chip chip-quiet' }, `mastery ${mPct}`) : null,
        !compact && p.concept_id && !noCourseMounted() ? h('button', { type: 'button', class: 'linkish small', onclick: () => openConceptMap(p.concept_id) }, conceptTitle(p.concept_id)) : null),
      md(p.claim_md, 'prose compact'),
      premises.length ? h('div', { class: 'row', style: 'gap:4px' },
        h('span', { class: 'muted small' }, 'Premises:'),
        premises.map((pid) => h('span', { class: 'chip chip-quiet mono' }, pid))) : null,
      cites.length ? h('ul', { class: 'prop-cites' }, cites.map((c) => h('li', null,
        h('span', null, c.title || 'Citation'),
        c.section ? h('span', { class: 'badge', dataset: { sev: 'primary' } }, formatSectionLabel(c.section)) : null,
        c.pages ? h('span', { class: 'muted small' }, `p. ${c.pages}`) : null,
        c.url ? extLink(c.url, 'Source ↗', 'small') : null,
        isPaperResource(c) ? h('button', {
          type: 'button', class: 'btn btn-small btn-ghost',
          dataset: { act: 'read-paper', proposition: p.proposition_id },
          onclick: () => openPaperFromRef({
            arxiv_id_or_url: c.arxiv_id || undefined,
            pdf_url: c.pdf_url || undefined,
            url: c.url || undefined,
            title: c.title || undefined,
            year: c.year || undefined,
            series_id: S.seriesId || undefined,
            recommended_section: c.section || undefined,
            concept_ids: p.concept_id ? [p.concept_id] : undefined,
            proposition_id: p.proposition_id,
          }),
        }, 'Read in Paper Reader') : null))) : null);
  }

  function renderPropositionsSection() {
    const pr = S.props;
    const search = h('input', {
      type: 'search', class: 'search', id: 'props-search', placeholder: 'Search propositions or citations…',
      value: pr.query, dataset: { fk: 'props-search' },
      oninput: (e) => { pr.query = e.target.value; },
      onkeydown: (e) => { if (e.key === 'Enter') loadPropositions().then(renderGaps); },
    });
    const statusSel = h('select', {
      id: 'props-status', 'aria-label': 'Filter propositions by status', dataset: { fk: 'props-status' },
      style: 'padding:5px 8px;border:1px solid var(--line);border-radius:var(--r-m);background:var(--card);font-size:12px',
      onchange: (e) => { pr.status = e.target.value; loadPropositions().then(renderGaps); },
    }, [['', 'All statuses'], ['verified', 'Verified'], ['tentative', 'Tentative'], ['mastered', 'Mastered'], ['misconception', 'Misconception']]
      .map(([v, label]) => h('option', { value: v, selected: pr.status === v }, label)));
    statusSel.value = pr.status || '';
    const q = pr.query.trim().toLowerCase();
    const list = q ? pr.items.filter((p) => `${p.proposition_id} ${p.claim_md} ${(p.citations || []).map((c) => `${c.title} ${c.section || ''}`).join(' ')}`.toLowerCase().includes(q)) : pr.items;
    return h('section', { id: 'propositions-section', 'aria-labelledby': 'props-title' },
      h('div', { class: 'block-head' },
        h('div', null,
          h('h2', { id: 'props-title' }, 'Cited Propositions & Recommended Paper Sections'),
          h('p', { class: 'lede' }, 'Atomic claims with prerequisite premises and exact paper sections. Jump straight into any cited paper.')),
        h('span', { class: 'spacer' }),
        search, statusSel,
        h('button', { type: 'button', class: 'btn btn-small', onclick: () => loadPropositions().then(renderGaps) }, 'Filter')),
      list.length ? h('div', { class: 'prop-list' }, list.slice(0, 40).map((p) => propositionCard(p)))
        : h('div', { class: 'empty' }, pr.loading ? 'Loading propositions…' : 'No cited propositions recorded yet. Extract them from a paper or ask the tutor.'));
  }

  function renderInspectorPropositions(conceptId) {
    if (!conceptId || !S.seriesId) return null;
    if (S.props.loadedSeries !== S.seriesId && !S.props.loading) {
      loadPropositions().then(() => { if (S.layout === 'explore' && X.tab === 'graph') renderInspector(); });
    }
    const graphProps = (X.graph && Array.isArray(X.graph.propositions)) ? X.graph.propositions : [];
    const source = S.props.items.length ? S.props.items : graphProps;
    const list = source.filter((p) => p && p.concept_id === conceptId);
    if (!list.length) return null;
    return h('div', { class: 'insp-block', id: 'insp-propositions' },
      h('div', { class: 'eyebrow' }, `Cited propositions (${list.length})`),
      h('div', { class: 'prop-list' }, list.map((p) => propositionCard(p, { compact: true }))));
  }

  // ---------------------------------------------------------------------
  // v2 Settings -> Prompts tab (editable persona fragments + diff + revert)
  // ---------------------------------------------------------------------
  const PROMPT_ROLE_ORDER = ['tutor', 'course_author', 'course_evolve', 'book_to_course', 'paper_reader', 'study_notes', 'prober'];
  const PROMPT_ROLE_META = {
    tutor: { title: 'Tutor', desc: 'Style and rigor when answering pinned lecture questions.' },
    course_author: { title: 'Course Author', desc: 'Curriculum planning, concept graphs, and lecture authoring.' },
    course_evolve: { title: 'Course Evolve', desc: 'Preparing minimal contribution branches for existing courses.' },
    book_to_course: { title: 'Book to Course', desc: 'Distilling textbooks and chapters into active lectures.' },
    paper_reader: { title: 'Paper Reader', desc: 'Co-reading research papers, probing equations, and scaffolding code.' },
    study_notes: { title: 'Study Notes', desc: 'Refining, critiquing, and extracting propositions from notes.' },
    prober: { title: 'Diagnostic Prober', desc: 'Tone and pacing for upfront diagnostic checks.' },
  };
  function normPromptRole(r) {
    if (!r || typeof r !== 'object') return null;
    const customized = Boolean(r.customized ?? r.is_custom);
    const revision = Number.isInteger(r.revision) ? r.revision : (Number.isInteger(r.current_revision) ? r.current_revision : 0);
    return { ...r, customized, revision };
  }
  async function loadPromptRoles() {
    const pm = S.prompts;
    pm.loading = true;
    try {
      const res = await api('/api/prompts/list', {});
      const raw = Array.isArray(res && res.roles) ? res.roles : (Array.isArray(res) ? res : []);
      pm.roles = raw.map(normPromptRole).filter(Boolean);
      pm.loaded = true;
      await selectPromptRole(pm.selected || 'tutor', { silent: true });
    } catch (e) {
      pm.notice = { tone: 'err', text: errorText(e) };
    } finally {
      pm.loading = false;
    }
  }
  async function selectPromptRole(role, { silent = false } = {}) {
    const pm = S.prompts;
    pm.selected = role;
    const seq = (pm.reqSeq || 0) + 1;
    pm.reqSeq = seq;
    pm.notice = silent ? pm.notice : null;
    try {
      const res = await api('/api/prompts/get', { role });
      if (pm.selected !== role || pm.reqSeq !== seq) return;
      const rec = normPromptRole(res);
      if (rec) {
        pm.detail = rec;
        pm.draftText = rec.effective_text ?? rec.custom_text ?? rec.default_text ?? '';
        pm.draftNote = '';
        pm.dirty = false;
        const idx = pm.roles.findIndex((x) => x.role === role);
        if (idx >= 0) pm.roles[idx] = { ...pm.roles[idx], ...rec };
      }
    } catch (e) {
      if (pm.selected !== role || pm.reqSeq !== seq) return;
      if (!silent) pm.notice = { tone: 'err', text: errorText(e) };
    }
    if (pm.selected !== role || pm.reqSeq !== seq) return;
    if (!silent && $('repo-dialog') && $('repo-dialog').open) renderSettings();
  }
  function renderDiffView(diff) {
    const wrap = h('div', { id: 'prompt-diff' });
    if (!diff) { add(wrap, h('p', { class: 'muted small' }, 'No diff available.')); return wrap; }
    const hunks = Array.isArray(diff.hunks) ? diff.hunks : null;
    const flatLines = Array.isArray(diff) ? diff : (Array.isArray(diff.lines) ? diff.lines : null);
    const added = diff.added ?? 0;
    const removed = diff.removed ?? 0;
    add(wrap, h('div', { class: 'row', style: 'margin-bottom:6px' },
      h('span', { class: 'eyebrow' }, 'Diff vs. shipped default'),
      h('span', { class: 'spacer' }),
      added || removed
        ? [h('span', { class: 'badge', dataset: { sev: 'ok' } }, `+${added}`), h('span', { class: 'badge', dataset: { sev: 'severe' } }, `−${removed}`)]
        : h('span', { class: 'badge', dataset: { sev: 'quiet' } }, 'Matches default')));
    const view = h('div', { class: 'diff-view' });
    const renderLine = (ln) => {
      if (typeof ln === 'string') {
        const cls = ln.startsWith('+') ? 'diff-add' : ln.startsWith('-') ? 'diff-remove' : 'diff-ctx';
        return h('div', { class: `diff-line ${cls}` }, h('span', { class: 'diff-ln' }, ''), h('span', { class: 'diff-sig' }, ln[0] || ' '), h('span', null, ln.slice(1)));
      }
      const t = ln.type || 'context';
      const cls = t === 'add' || t === 'added' ? 'diff-add' : t === 'remove' || t === 'removed' ? 'diff-remove' : 'diff-ctx';
      const sig = cls === 'diff-add' ? '+' : cls === 'diff-remove' ? '−' : ' ';
      const num = cls === 'diff-remove' ? (ln.old_line ?? '') : (ln.new_line ?? ln.old_line ?? '');
      return h('div', { class: `diff-line ${cls}` },
        h('span', { class: 'diff-ln' }, num ? String(num) : ''),
        h('span', { class: 'diff-sig' }, sig),
        h('span', null, ln.text ?? ''));
    };
    if (hunks && hunks.length) {
      for (const hk of hunks) {
        add(view, h('div', { class: 'diff-hunk-head' }, `@@ -${hk.old_start ?? 1},${hk.old_lines ?? 0} +${hk.new_start ?? 1},${hk.new_lines ?? 0} @@`));
        for (const ln of hk.lines || []) add(view, renderLine(ln));
      }
    } else if (flatLines && flatLines.length) {
      for (const ln of flatLines) add(view, renderLine(ln));
    } else {
      add(view, h('div', { class: 'diff-line diff-ctx' }, h('span', { class: 'diff-ln' }, ''), h('span', { class: 'diff-sig' }, ' '), h('span', { class: 'muted' }, 'No differences from shipped default.')));
    }
    add(wrap, view);
    return wrap;
  }
  function renderSettingsPrompts(body) {
    const pm = S.prompts;
    if (!pm.loaded && !pm.loading) loadPromptRoles().then(() => { if ($('repo-dialog') && $('repo-dialog').open) renderSettings(); });
    if (pm.notice) add(body, h('div', { class: 'notice', id: 'prompt-notice', dataset: { tone: pm.notice.tone || 'warn' }, role: 'status' }, pm.notice.text));
    const roleMap = new Map(pm.roles.map((r) => [r.role, r]));
    const roles = pm.roles.length ? pm.roles.map((r) => r.role) : PROMPT_ROLE_ORDER;
    const sel = h('select', {
      id: 'prompt-role-select', 'aria-label': 'Prompt role', dataset: { fk: 'prompt-role-select' },
      onchange: (e) => selectPromptRole(e.target.value),
    }, roles.map((r) => {
      const meta = PROMPT_ROLE_META[r] || { title: r };
      const rec = roleMap.get(r);
      return h('option', { value: r, selected: r === pm.selected }, `${(rec && rec.title) || meta.title}${rec && rec.customized ? ' (customized)' : ''}`);
    }));
    sel.value = pm.selected;
    add(body, h('div', { class: 'group' },
      h('div', { class: 'row' },
        h('h3', null, 'Agent persona overrides'),
        h('span', { class: 'spacer' }),
        h('span', { class: 'badge', dataset: { sev: 'primary' } }, 'Editable Persona Fragment'),
        h('span', { class: 'badge', dataset: { sev: 'quiet' }, title: 'Protocol headers, CONTEXT_JSON, proposal paths, and security boundaries are locked and cannot be overridden.' }, 'Immutable Protocol Envelope')),
      h('p', { class: 'field-hint' }, 'Customize tone, depth, and pedagogical style for each role. Saved locally outside Git. Protocol envelopes and security boundaries remain immutable.'),
      h('div', { class: 'field' }, h('label', { for: 'prompt-role-select' }, 'Role'), sel),
      h('div', { class: 'prompt-role-pills' }, roles.map((r) => {
        const meta = PROMPT_ROLE_META[r] || { title: r };
        const rec = roleMap.get(r);
        return h('button', {
          type: 'button', class: 'chip-btn', 'aria-pressed': String(r === pm.selected),
          dataset: { role: r, fk: `prompt-role-${r}` },
          onclick: () => selectPromptRole(r),
        }, meta.title, rec && rec.customized ? ' •' : '');
      }))));

    const detail = pm.detail && pm.detail.role === pm.selected ? pm.detail : null;
    if (!detail) {
      add(body, h('div', { class: 'empty' }, pm.loading ? 'Loading prompt roles…' : 'Select a role to view or customize its persona fragment.'));
      return;
    }
    const meta = PROMPT_ROLE_META[detail.role] || { title: detail.role, desc: '' };
    const ta = h('textarea', {
      id: 'prompt-editor', class: 'field-prose', maxlength: '4000', rows: '7',
      'aria-label': `Persona fragment for ${meta.title}`, dataset: { fk: 'prompt-editor' }, disabled: pm.busy,
      oninput: (e) => { pm.draftText = e.target.value; pm.dirty = true; },
    });
    ta.value = pm.draftText;
    const noteIn = h('input', {
      type: 'text', id: 'prompt-note', maxlength: '240',
      placeholder: 'Optional change note (e.g. Shorter math steps)', dataset: { fk: 'prompt-note' }, disabled: pm.busy,
      oninput: (e) => { pm.draftNote = e.target.value; },
    });
    noteIn.value = pm.draftNote;

    const saveOverride = async () => {
      if (pm.busy) return;
      const text = ta.value.trim();
      if (!text) { pm.notice = { tone: 'err', text: 'Enter persona text before saving.' }; renderSettings(); return; }
      pm.busy = true; pm.notice = null; renderSettings();
      try {
        const res = await api('/api/prompts/update', { role: detail.role, text, note: noteIn.value.trim() });
        const rec = normPromptRole(res);
        pm.detail = rec; pm.draftText = rec.effective_text ?? text; pm.draftNote = ''; pm.dirty = false;
        const idx = pm.roles.findIndex((x) => x.role === detail.role);
        if (idx >= 0) pm.roles[idx] = { ...pm.roles[idx], ...rec }; else pm.roles.push(rec);
        pm.notice = { tone: 'ok', text: `Saved ${meta.title} persona override (rev ${rec.revision}).` };
      } catch (e) {
        pm.notice = { tone: 'err', text: errorText(e) };
      } finally {
        pm.busy = false;
        if ($('repo-dialog') && $('repo-dialog').open) renderSettings();
      }
    };
    const revertRev = async (revision) => {
      if (pm.busy) return;
      pm.busy = true; pm.notice = null; renderSettings();
      try {
        const res = await api('/api/prompts/revert', { role: detail.role, revision });
        const rec = normPromptRole(res);
        pm.detail = rec; pm.draftText = rec.effective_text ?? rec.default_text ?? ''; pm.draftNote = ''; pm.dirty = false;
        const idx = pm.roles.findIndex((x) => x.role === detail.role);
        if (idx >= 0) pm.roles[idx] = { ...pm.roles[idx], ...rec };
        pm.notice = { tone: 'ok', text: `Reverted ${meta.title} to revision ${revision}.` };
      } catch (e) {
        pm.notice = { tone: 'err', text: errorText(e) };
      } finally {
        pm.busy = false;
        if ($('repo-dialog') && $('repo-dialog').open) renderSettings();
      }
    };
    const resetDefault = async () => {
      if (pm.busy) return;
      pm.busy = true; pm.notice = null; renderSettings();
      try {
        const res = await api('/api/prompts/reset', { role: detail.role });
        const rec = normPromptRole(res);
        pm.detail = rec; pm.draftText = rec.effective_text ?? rec.default_text ?? ''; pm.draftNote = ''; pm.dirty = false;
        const idx = pm.roles.findIndex((x) => x.role === detail.role);
        if (idx >= 0) pm.roles[idx] = { ...pm.roles[idx], ...rec };
        pm.notice = { tone: 'ok', text: `Reset ${meta.title} to the shipped default.` };
      } catch (e) {
        pm.notice = { tone: 'err', text: errorText(e) };
      } finally {
        pm.busy = false;
        if ($('repo-dialog') && $('repo-dialog').open) renderSettings();
      }
    };

    const history = Array.isArray(detail.history) ? detail.history : [];
    add(body, h('div', { class: 'group' },
      h('div', { class: 'row' },
        h('h3', null, detail.title || meta.title),
        h('span', { class: 'badge', id: 'prompt-status-badge', dataset: { sev: detail.customized ? 'primary' : 'quiet' } }, detail.customized ? `Customized · rev ${detail.revision}` : 'Default'),
        detail.updated_at ? h('span', { class: 'muted small' }, dateLabel(detail.updated_at)) : null),
      meta.desc ? h('p', { class: 'small muted' }, detail.description || meta.desc) : null,
      h('div', { class: 'field' }, h('label', { for: 'prompt-editor' }, 'Editable persona fragment'), ta),
      h('div', { class: 'field' }, h('label', { for: 'prompt-note' }, 'Change note (optional)'), noteIn),
      h('div', { class: 'row' },
        h('button', { type: 'button', class: 'btn btn-primary btn-small', id: 'prompt-save', disabled: pm.busy, dataset: { fk: 'prompt-save' }, onclick: saveOverride }, pm.busy ? 'Saving…' : 'Save override'),
        h('button', { type: 'button', class: 'btn btn-small', id: 'prompt-reset', disabled: pm.busy || !detail.customized, dataset: { fk: 'prompt-reset' }, onclick: resetDefault }, 'Reset to Default')),
      renderDiffView(detail.diff),
      h('div', { id: 'prompt-history', style: 'display:grid;gap:6px;margin-top:4px' },
        h('div', { class: 'eyebrow' }, `Revision history (${history.length})`),
        history.length ? [...history].reverse().slice(0, 15).map((entry) => h('div', { class: 'prompt-rev-row', dataset: { rev: String(entry.revision) } },
          h('span', { class: 'mono' }, `rev ${entry.revision}`),
          entry.action ? h('span', { class: 'badge', dataset: { sev: 'quiet' } }, entry.action) : null,
          entry.note ? h('span', { class: 'small' }, entry.note) : null,
          entry.updated_at ? h('span', { class: 'muted small' }, dateLabel(entry.updated_at)) : null,
          h('span', { class: 'spacer' }),
          h('button', {
            type: 'button', class: 'btn btn-small btn-ghost', disabled: pm.busy || entry.revision === detail.revision,
            dataset: { fk: `prompt-revert-${entry.revision}`, revert: String(entry.revision) },
            onclick: () => revertRev(entry.revision),
          }, 'Revert'))) : h('p', { class: 'muted small' }, 'No revisions saved yet.'))));
  }

  // ---------------------------------------------------------------------
  // v2 Human & LLM-Directed Study Notes (inline step panel + topbar drawer)
  // ---------------------------------------------------------------------
  const makeNoteDraft = () => ({ title: '', body: '', tags: '', pinned: false, instruction: '', agent: '', directOpen: false, editingId: null, editingScope: null, editingHadInstruction: false, error: null });
  const NOTE_QUICK_INSTRUCTIONS = [
    'Check my intuition for gaps',
    'Extract cited propositions',
    'Summarize & quiz me',
    'Expand with concrete examples',
  ];
  const N = {
    stepKey: null, stepNotes: [], stepLoading: false, stepDraft: makeNoteDraft(), stepHandoff: null,
    drawerNotes: [], drawerLoading: false, drawerDraft: makeNoteDraft(), drawerHandoff: null,
    filters: { scope: '', tag: '', query: '', pinned_only: false },
    exportedMd: null, exportedCount: 0,
  };

  function formatAnchor(a) {
    if (!a || typeof a !== 'object' || a.kind === 'general') return 'General';
    const bits = [];
    if (a.paper_id) bits.push(`Paper ${a.paper_id}`);
    if (a.lecture_id) bits.push(lectureDisplay(a.lecture_id));
    if (a.segment_id) bits.push(shortId(a.segment_id));
    if (a.page) bits.push(`p. ${a.page}`);
    if (a.section) bits.push(clipText(a.section, 40));
    return bits.join(' · ') || a.kind;
  }

  function buildNotesWidget({
    idPrefix, notes, loading, draft, handoffPrompt, onClearHandoff, onSetHandoff,
    scope, anchor, onRefresh, showFilters = false, showExport = false, emptyText = 'No notes here yet.',
  }) {
    const wrap = h('div', { class: 'notes-widget', id: `${idPrefix}-widget` });

    if (showFilters) {
      const f = N.filters;
      const scopeSel = h('select', {
        id: `${idPrefix}-filter-scope`, 'aria-label': 'Filter notes by scope', dataset: { fk: `${idPrefix}-f-scope` },
        onchange: (e) => { f.scope = e.target.value; onRefresh(); },
      },
      h('option', { value: '', selected: !f.scope }, 'All scopes'),
      S.seriesId ? h('option', { value: S.seriesId, selected: f.scope === S.seriesId }, `Current course (${S.seriesId})`) : null,
      h('option', { value: 'standalone', selected: f.scope === 'standalone' }, 'Standalone'));
      scopeSel.value = f.scope || '';
      const qIn = h('input', {
        type: 'search', id: `${idPrefix}-filter-query`, placeholder: 'Search notes…',
        value: f.query, dataset: { fk: `${idPrefix}-f-query` },
        oninput: (e) => { f.query = e.target.value; },
        onkeydown: (e) => { if (e.key === 'Enter') onRefresh(); },
      });
      const tagIn = h('input', {
        type: 'text', id: `${idPrefix}-filter-tag`, placeholder: 'Tag', style: 'width:96px',
        value: f.tag, dataset: { fk: `${idPrefix}-f-tag` },
        oninput: (e) => { f.tag = e.target.value; },
        onkeydown: (e) => { if (e.key === 'Enter') onRefresh(); },
      });
      const pinChk = h('input', {
        type: 'checkbox', id: `${idPrefix}-filter-pinned`, checked: Boolean(f.pinned_only),
        onchange: (e) => { f.pinned_only = Boolean(e.target.checked); onRefresh(); },
      });
      add(wrap, h('div', { class: 'notes-filters' },
        scopeSel, qIn, tagIn,
        h('label', { class: 'ask-new-chat' }, pinChk, h('span', null, 'Pinned')),
        h('button', { type: 'button', class: 'btn btn-small', id: `${idPrefix}-filter-apply`, onclick: onRefresh }, 'Filter')));
    }

    const errBox = h('div', {
      class: 'notice', id: `${idPrefix}-error`, dataset: { tone: 'err' }, role: 'alert', hidden: !draft.error,
    }, draft.error || '');
    const setComposerError = (msg) => {
      draft.error = msg || null;
      errBox.textContent = msg || '';
      errBox.hidden = !msg;
    };
    const titleIn = h('input', {
      type: 'text', id: `${idPrefix}-title`, maxlength: '200', placeholder: 'Note title',
      'aria-label': 'Note title', dataset: { fk: `${idPrefix}-title` },
      oninput: (e) => { draft.title = e.target.value; if (draft.error) setComposerError(null); },
    });
    titleIn.value = draft.title || '';
    const bodyTa = h('textarea', {
      id: `${idPrefix}-body`, maxlength: '24000', rows: '3',
      placeholder: 'Write a study note in Markdown…', 'aria-label': 'Note body', dataset: { fk: `${idPrefix}-body` },
      oninput: (e) => { draft.body = e.target.value; if (draft.error) setComposerError(null); },
    });
    bodyTa.value = draft.body || '';
    const tagsIn = h('input', {
      type: 'text', id: `${idPrefix}-tags`, placeholder: 'Tags (comma-separated)',
      'aria-label': 'Tags', dataset: { fk: `${idPrefix}-tags` },
      oninput: (e) => { draft.tags = e.target.value; },
    });
    tagsIn.value = draft.tags || '';
    const pinIn = h('input', {
      type: 'checkbox', id: `${idPrefix}-pin`, checked: Boolean(draft.pinned),
      onchange: (e) => { draft.pinned = Boolean(e.target.checked); },
    });
    const instIn = h('input', {
      type: 'text', id: `${idPrefix}-instruction`, maxlength: '1000',
      placeholder: 'Instruction for agent (e.g. Check my intuition for gaps)', 'aria-label': 'Directed instruction',
      dataset: { fk: `${idPrefix}-instruction` },
      oninput: (e) => { draft.instruction = e.target.value; if (draft.error) setComposerError(null); },
    });
    instIn.value = draft.instruction || '';
    const agentSel = buildAgentSelect({
      id: `${idPrefix}-agent`, cls: 'ask-agent-select', value: draft.agent || defaultAskAgent(),
      fk: `${idPrefix}-agent`, ariaLabel: 'Agent for study note',
      onchange: (v) => { draft.agent = v; },
    });
    const directBox = h('div', { class: 'notes-direct-box', id: `${idPrefix}-direct-box`, hidden: !draft.directOpen },
      h('div', { class: 'probe-chips' }, NOTE_QUICK_INSTRUCTIONS.map((txt) => h('button', {
        type: 'button', class: 'chip-btn',
        onclick: () => { draft.instruction = txt; instIn.value = txt; instIn.focus(); },
      }, txt))),
      instIn,
      h('div', { class: 'row' },
        h('label', { class: 'muted small', for: `${idPrefix}-agent` }, 'Agent:'),
        agentSel,
        h('button', {
          type: 'button', class: 'btn btn-primary btn-small', id: `${idPrefix}-send-agent`,
          dataset: { fk: `${idPrefix}-send-agent` },
          onclick: () => saveNote(true),
        }, 'Save & send to agent')));

    const saveNote = async (directToLlm) => {
      const title = titleIn.value.trim();
      const bodyMd = bodyTa.value.trim();
      const instruction = instIn.value.trim();
      if (!title && !bodyMd && !(directToLlm && instruction)) {
        const msg = 'Enter a title or note body first.';
        setComposerError(msg);
        toast(msg);
        return;
      }
      setComposerError(null);
      const tags = splitList(tagsIn.value).slice(0, 16);
      const chosenAgent = (agentSel.value || '').trim();
      const isEdit = Boolean(draft.editingId);
      const targetScope = isEdit ? (draft.editingScope || scope) : scope;
      const resolvedAnchor = typeof anchor === 'function' ? anchor() : anchor;
      const payload = omitEmpty({
        scope: targetScope || 'standalone',
        title,
        body_md: bodyMd,
        tags,
        pinned: Boolean(pinIn.checked),
        anchor: !isEdit && resolvedAnchor ? resolvedAnchor : undefined,
        ...(directToLlm ? {
          direct_to_llm: true,
          directed_instruction: instruction || undefined,
          agent: chosenAgent || undefined,
        } : {}),
      });
      if (!payload.tags) payload.tags = [];
      payload.pinned = Boolean(pinIn.checked);
      if (isEdit) {
        payload.note_id = draft.editingId;
        payload.title = title;
        payload.body_md = bodyMd;
        if (instruction || draft.editingHadInstruction || draft.directOpen) {
          payload.directed_instruction = instruction;
        }
      }
      try {
        const res = await api(draft.editingId ? '/api/notes/update' : '/api/notes/create', payload);
        Object.assign(draft, makeNoteDraft());
        if (directToLlm && res && res.agent_handoff && res.agent_handoff.prompt) {
          const ho = await handOffPromptEnvelope(res.agent_handoff.prompt, {
            title: res.agent_handoff.title || `Study note: ${title || 'Note'}`,
            agent: chosenAgent,
            okMessage: 'Saved note & prepared handoff',
            seriesId: S.seriesId || undefined,
          });
          if (!ho.handedOff && onSetHandoff) onSetHandoff(res.agent_handoff.prompt);
        } else {
          toast(payload.note_id ? 'Note updated.' : 'Note saved.');
        }
        await onRefresh();
      } catch (e) {
        const msg = errorText(e);
        setComposerError(msg);
        toast(msg);
      }
    };

    const composer = h('div', { class: 'notes-composer', id: `${idPrefix}-composer` },
      draft.editingId ? h('div', { class: 'eyebrow' }, `Editing note ${draft.editingId}`) : null,
      errBox,
      titleIn,
      bodyTa,
      h('div', { class: 'field-grid' },
        tagsIn,
        h('label', { class: 'ask-new-chat' }, pinIn, h('span', null, 'Pin note'))),
      h('div', { class: 'row' },
        h('button', { type: 'button', class: 'btn btn-primary btn-small', id: `${idPrefix}-save`, dataset: { fk: `${idPrefix}-save` }, onclick: () => saveNote(false) }, draft.editingId ? 'Update note' : 'Save note'),
        h('button', {
          type: 'button', class: 'btn btn-small', id: `${idPrefix}-direct-toggle`, dataset: { fk: `${idPrefix}-direct-toggle` },
          'aria-expanded': String(Boolean(draft.directOpen)),
          onclick: () => {
            draft.directOpen = !draft.directOpen;
            directBox.hidden = !draft.directOpen;
            const t = $(`${idPrefix}-direct-toggle`);
            if (t) t.setAttribute('aria-expanded', String(draft.directOpen));
            if (draft.directOpen) instIn.focus();
          },
        }, 'Send to Agent…'),
        draft.editingId ? h('button', { type: 'button', class: 'btn btn-small btn-ghost', onclick: () => { Object.assign(draft, makeNoteDraft()); onRefresh(); } }, 'Cancel edit') : null),
      directBox);
    add(wrap, composer);

    if (handoffPrompt) {
      add(wrap, promptPreviewBox(handoffPrompt, 'LEARNING_STUDIO_NOTE_V1 prompt', onClearHandoff));
    }

    if (showExport) {
      const expBtn = h('button', {
        type: 'button', class: 'btn btn-small', id: `${idPrefix}-export`, dataset: { fk: `${idPrefix}-export` },
        onclick: async () => {
          try {
            const f = N.filters;
            const res = await api('/api/notes/export', omitEmpty({
              scope: f.scope || undefined,
              tag: f.tag.trim() || undefined,
              query: f.query.trim() || undefined,
              ...(f.pinned_only ? { pinned_only: true } : {}),
            }));
            N.exportedMd = res.markdown || '';
            N.exportedCount = res.count || 0;
            renderNotesDrawer();
            toast(`Exported ${plural(N.exportedCount, 'note')} as Markdown.`);
          } catch (e) { toast(errorText(e)); }
        },
      }, 'Export Markdown');
      add(wrap, h('div', { class: 'row' },
        h('span', { class: 'muted small' }, plural(notes.length, 'note')),
        h('span', { class: 'spacer' }),
        expBtn));
      if (N.exportedMd !== null) {
        add(wrap, h('div', { class: 'notes-export-box', id: `${idPrefix}-export-box` },
          h('div', { class: 'row', style: 'margin-bottom:4px' },
            h('strong', { class: 'small' }, `Markdown export (${N.exportedCount})`),
            h('span', { class: 'spacer' }),
            h('button', { type: 'button', class: 'btn btn-small', onclick: async () => toast(await copyText(N.exportedMd) ? 'Markdown copied.' : 'Copy failed.') }, 'Copy Markdown'),
            h('button', { type: 'button', class: 'btn btn-small btn-ghost', onclick: () => { N.exportedMd = null; renderNotesDrawer(); } }, 'Hide')),
          h('pre', null, N.exportedMd)));
      }
    }

    const list = h('div', { class: 'notes-list', id: `${idPrefix}-list` });
    if (!notes.length) {
      add(list, h('p', { class: 'muted small' }, loading ? 'Loading notes…' : emptyText));
    } else {
      for (const n of notes) {
        if (n && n.unreadable) {
          const nid = n.note_id || n.id || 'unknown';
          const nScope = n.scope || scope || 'standalone';
          const errMsg = typeof n.error === 'string' && n.error.trim()
            ? `Could not read this note (${n.error.trim()}).`
            : 'Could not read this note (corrupt or oversized file).';
          add(list, h('article', { class: 'note-item note-unreadable', dataset: { noteId: nid, unreadable: 'true' } },
            h('div', { class: 'row', style: 'gap:5px' },
              h('span', { class: 'badge', dataset: { sev: 'severe' } }, 'Unreadable'),
              h('h4', { class: 'mono' }, nid),
              h('span', { class: 'chip chip-quiet' }, nScope)),
            h('p', { class: 'small muted' }, `${errMsg} Your readable notes remain intact. Retry loading, inspect notes/${nScope}.jsonl, or quarantine corrupt entries to a backup file.`),
            h('div', { class: 'row', style: 'gap:6px' },
              h('button', {
                type: 'button', class: 'btn btn-small',
                dataset: { act: 'retry-unreadable-note', noteId: nid },
                onclick: () => onRefresh(),
              }, 'Retry'),
              h('button', {
                type: 'button', class: 'btn btn-small btn-ghost btn-danger',
                dataset: { act: 'repair-unreadable-note', noteId: nid, scope: nScope },
                onclick: async () => {
                  if (!window.confirm(`Quarantine unreadable entries in “${nScope}” to a backup file and keep all readable notes?`)) return;
                  try {
                    const res = await api('/api/notes/repair', { scope: nScope });
                    const q = res && Number.isInteger(res.quarantined_count) ? res.quarantined_count : 0;
                    toast(q ? `Quarantined ${plural(q, 'unreadable entry', 'unreadable entries')} to backup and repaired ${nScope}.` : `No unreadable entries found in ${nScope}.`);
                    await onRefresh();
                  } catch (e) {
                    const msg = e && e.status === 404
                      ? `Repair route unavailable. Inspect or restore notes/${nScope}.jsonl from backup manually.`
                      : errorText(e);
                    toast(msg);
                  }
                },
              }, 'Quarantine & repair'))));
          continue;
        }
        const nid = n.note_id;
        add(list, h('article', { class: 'note-item', dataset: { noteId: nid, pinned: String(Boolean(n.pinned)) } },
          h('div', { class: 'row', style: 'gap:5px' },
            n.pinned ? h('span', { class: 'badge', dataset: { sev: 'primary' } }, 'Pinned') : null,
            h('h4', null, n.title || 'Untitled note'),
            h('span', { class: 'badge', dataset: { sev: 'quiet' } }, n.author || 'human'),
            h('span', { class: 'chip chip-quiet' }, formatAnchor(n.anchor)),
            h('span', { class: 'spacer' }),
            n.updated_at ? h('span', { class: 'muted small' }, dateLabel(n.updated_at)) : null),
          n.anchor && n.anchor.quote ? h('blockquote', { class: 'note-quote' }, `“${clipText(n.anchor.quote, 260)}”`) : null,
          n.body_md ? md(n.body_md, 'prose compact') : null,
          n.directed_instruction ? h('div', { class: 'small muted' }, h('strong', null, 'Agent instruction: '), n.directed_instruction) : null,
          Array.isArray(n.tags) && n.tags.length ? h('div', { class: 'row', style: 'gap:4px' }, n.tags.map((t) => h('span', { class: 'chip chip-quiet' }, `#${t}`))) : null,
          h('div', { class: 'row', style: 'gap:4px' },
            h('button', {
              type: 'button', class: 'btn btn-small btn-ghost',
              onclick: async () => {
                try { await api('/api/notes/update', { note_id: nid, scope: n.scope, pinned: !n.pinned }); await onRefresh(); } catch (e) { toast(errorText(e)); }
              },
            }, n.pinned ? 'Unpin' : 'Pin'),
            h('button', {
              type: 'button', class: 'btn btn-small btn-ghost',
              onclick: () => {
                draft.editingId = nid; draft.editingScope = n.scope;
                draft.editingHadInstruction = Boolean(n.directed_instruction);
                draft.title = n.title || ''; draft.body = n.body_md || '';
                draft.tags = (n.tags || []).join(', '); draft.pinned = Boolean(n.pinned);
                draft.instruction = n.directed_instruction || ''; draft.directOpen = Boolean(n.directed_instruction);
                onRefresh();
              },
            }, 'Edit'),
            h('button', {
              type: 'button', class: 'btn btn-small btn-ghost',
              onclick: async () => {
                try {
                  const res = await api('/api/notes/update', omitEmpty({
                    note_id: nid, scope: n.scope, direct_to_llm: true,
                    directed_instruction: n.directed_instruction || 'Review, clarify, and check this note for gaps.',
                    agent: defaultAskAgent() || undefined,
                  }));
                  if (res && res.agent_handoff && res.agent_handoff.prompt) {
                    const ho = await handOffPromptEnvelope(res.agent_handoff.prompt, {
                      title: res.agent_handoff.title || `Study note: ${n.title || nid}`,
                      agent: defaultAskAgent(), okMessage: 'Prepared note handoff', seriesId: S.seriesId || undefined,
                    });
                    if (!ho.handedOff && onSetHandoff) onSetHandoff(res.agent_handoff.prompt);
                  }
                  await onRefresh();
                } catch (e) { toast(errorText(e)); }
              },
            }, 'Send to agent'),
            h('button', {
              type: 'button', class: 'btn btn-small btn-ghost btn-danger',
              onclick: async () => {
                if (!window.confirm(`Delete note “${n.title || nid}”?`)) return;
                try { await api('/api/notes/delete', { note_id: nid, scope: n.scope }); toast('Note deleted.'); await onRefresh(); } catch (e) { toast(errorText(e)); }
              },
            }, 'Delete'))));
      }
    }
    add(wrap, list);
    return wrap;
  }

  async function loadStepNotes(force = false) {
    if (!S.seriesId || !S.lectureId || !S.segmentId) { N.stepNotes = []; return; }
    const key = `${S.seriesId}|${S.lectureId}|${S.segmentId}`;
    if (!force && N.stepKey === key) return;
    N.stepKey = key;
    N.stepLoading = true;
    try {
      const res = await api('/api/notes/list', { scope: S.seriesId, lecture_id: S.lectureId, segment_id: S.segmentId });
      if (N.stepKey === key) N.stepNotes = Array.isArray(res.notes) ? res.notes : [];
    } catch {
      if (N.stepKey === key) N.stepNotes = [];
    } finally {
      if (N.stepKey === key) N.stepLoading = false;
      const host = $('notes-panel-body');
      if (host && N.stepKey === key) {
        const seg = currentSegment();
        if (seg) keepFocus(() => { add(clear(host), buildStepNotesWidget(seg)); });
      }
    }
  }
  function buildStepNotesWidget(seg) {
    return buildNotesWidget({
      idPrefix: 'step-note',
      notes: N.stepNotes,
      loading: N.stepLoading,
      draft: N.stepDraft,
      handoffPrompt: N.stepHandoff,
      onSetHandoff: (p) => { N.stepHandoff = p; const b = $('notes-panel-body'); if (b) add(clear(b), buildStepNotesWidget(seg)); },
      onClearHandoff: () => { N.stepHandoff = null; const b = $('notes-panel-body'); if (b) add(clear(b), buildStepNotesWidget(seg)); },
      scope: S.seriesId || 'standalone',
      anchor: () => omitEmpty({ kind: 'segment', series_id: S.seriesId || undefined, lecture_id: S.lectureId || undefined, segment_id: seg.segment_id }),
      onRefresh: () => loadStepNotes(true),
      emptyText: 'No notes on this step yet.',
    });
  }
  function renderStepNotesSection(seg) {
    if (!seg || !S.seriesId) return null;
    const key = `${S.seriesId}|${S.lectureId}|${seg.segment_id}`;
    if (N.stepKey !== key) {
      N.stepNotes = [];
      N.stepHandoff = null;
      N.stepDraft = makeNoteDraft();
      loadStepNotes(false);
    }
    return h('section', { class: 'd-sec', id: 'notes-panel', 'aria-labelledby': 'notes-panel-title' },
      h('h3', { id: 'notes-panel-title' }, 'Your notes on this step'),
      h('div', { id: 'notes-panel-body' }, buildStepNotesWidget(seg)));
  }

  async function loadDrawerNotes() {
    N.drawerLoading = true;
    try {
      const f = N.filters;
      const res = await api('/api/notes/list', omitEmpty({
        scope: f.scope || undefined,
        tag: f.tag.trim() || undefined,
        query: f.query.trim() || undefined,
        ...(f.pinned_only ? { pinned_only: true } : {}),
      }));
      N.drawerNotes = Array.isArray(res.notes) ? res.notes : [];
    } catch {
      N.drawerNotes = [];
    } finally {
      N.drawerLoading = false;
      const dlg = $('notes-dialog');
      if (dlg && dlg.open) renderNotesDrawer();
    }
  }
  function renderNotesDrawer() {
    const dlg = $('notes-dialog');
    if (!dlg) return;
    const resolveDrawerAnchor = () => {
      const pg = pinnedPage();
      return S.layout === 'papers' && P.paper
        ? omitEmpty({ kind: 'paper', paper_id: P.paper.paper_id, page: pg !== null ? pg : undefined, section: P.pin.section.trim() || undefined, quote: P.pin.quote.trim() || undefined })
        : (S.seriesId && S.lectureId && S.segmentId ? { kind: 'segment', series_id: S.seriesId, lecture_id: S.lectureId, segment_id: S.segmentId } : { kind: 'general' });
    };
    const body = h('div', { class: 'dlg-body' },
      buildNotesWidget({
        idPrefix: 'drawer-note',
        notes: N.drawerNotes,
        loading: N.drawerLoading,
        draft: N.drawerDraft,
        handoffPrompt: N.drawerHandoff,
        onSetHandoff: (p) => { N.drawerHandoff = p; renderNotesDrawer(); },
        onClearHandoff: () => { N.drawerHandoff = null; renderNotesDrawer(); },
        scope: N.filters.scope || S.seriesId || 'standalone',
        anchor: resolveDrawerAnchor,
        onRefresh: loadDrawerNotes,
        showFilters: true,
        showExport: true,
        emptyText: 'No study notes match these filters.',
      }));
    keepFocus(() => {
      add(clear(dlg), h('div', { class: 'dlg' },
        h('div', { class: 'dlg-head' },
          h('h2', { id: 'notes-dialog-title' }, 'Study Notes'),
          h('button', { type: 'button', class: 'btn btn-small', dataset: { fk: 'notes-close' }, onclick: () => dlg.close() }, 'Close')),
        body));
    });
  }
  async function openNotesDrawer() {
    const dlg = $('notes-dialog');
    if (!dlg) return;
    renderNotesDrawer();
    if (!dlg.open) dlg.showModal();
    await loadDrawerNotes();
  }

  // ---------------------------------------------------------------------
  // v2 Immersive Research Paper Reader (standalone & course-integrated)
  // ---------------------------------------------------------------------
  const PAPER_STATUSES = [['queued', 'Queued'], ['reading', 'Reading'], ['studied', 'Studied'], ['implemented', 'Implemented']];
  const PROBE_FOCUS_CHIPS = [
    ['explain_at_level', 'Explain at my level'],
    ['check_prereqs', 'Check prerequisite gaps'],
    ['hidden_assumptions', 'Hidden assumptions'],
    ['derive_math', 'Derive math'],
    ['quiz_section', 'Quiz this section'],
    ['compare_related', 'Compare related'],
  ];
  const makePropDraft = () => ({ claim: '', kind: 'mechanism', concept: null, section: null, premises: '' });
  const makeRelDraft = () => ({ title: '', relation: 'prerequisite', ref: '', note: '' });
  const makeProbeDraft = () => ({ text: '', focus: 'general', agent: '', startNewChat: false, busy: false, lastPrompt: null });
  const makeScaffoldDraft = () => ({ algorithm: '', section: '', framework: 'jax', notes: '', agent: '', startNewChat: false, busy: false, lastPrompt: null });
  const PROBE_DELIVERY_SEV = { pending: 'minor', applied: 'ok', error: 'severe' };
  const PROBE_DELIVERY_LABEL = { pending: 'Pending', applied: 'Applied', error: 'Error' };
  const P = {
    papers: [], loaded: false, loading: false, listError: null, filterStatus: '',
    activeId: null, paper: null, pdfCached: false, pdfBlobUrl: null, pdfPaperId: null, pdfLoading: false, pdfError: null,
    pdfBytes: null, pdfTicketUrl: null, pdfFetching: false, pdfViewMode: 'auto', pdfNumPages: null,
    pdfScale: 'fit-width', pdfResolvedScale: 1,
    pdfCanvasError: null, pdfDoc: null, pdfDocPaperId: null, pdfRenderGen: 0, pdfjsPromise: null, pdfWorkerBlobUrl: null,
    pdfPageDims: new Map(), pdfRenderedPages: new Set(), pdfRenderTasks: new Map(),
    pdfIO: null, pdfRO: null, pdfScrollTimer: null, pdfProgressTimer: null, pdfResizeTimer: null,
    pdfOutline: null, pdfOutlineOpen: false,
    pdfFindOpen: false, pdfFindQuery: '', pdfFindMatches: [], pdfFindIndex: -1, pdfTextCache: new Map(),
    pdfSideOpen: (() => { try { return window.sessionStorage.getItem('ls.paperSide') !== 'closed'; } catch { return true; } })(),
    pdfPinOpen: false, pdfStagePaperId: null, pdfStageDoc: null,
    visitedSections: new Set(),
    fetchStatus: null,
    paperGen: 0, codeGen: 0, codeEditRev: 0, codeSaveOpId: 0,
    openingRef: false, openRefTitle: '', openRefSeq: 0,
    progressChains: new Map(), progressSeq: new Map(), progressPending: new Map(),
    paperDrafts: new Map(),
    tab: 'probe',
    pin: { page: null, section: '', quote: '' },
    activeSectionId: null,
    probeDraft: makeProbeDraft(),
    notes: [], notesLoading: false, notesDraft: makeNoteDraft(), notesHandoff: null,
    props: [], propsLoading: false, propFormOpen: false, propDraft: makePropDraft(),
    codeFiles: [], codeFilename: '', codeLang: 'python', codeSection: '', codeNote: '', codeContent: '', codeDirty: false, codeBusy: false,
    scaffold: makeScaffoldDraft(),
    relatedFormOpen: false, relDraft: makeRelDraft(),
    addOpen: false, addInput: '', addTitle: '', addBusy: false, addError: null,
    copyrightRow: null,
  };

  function paperDraftsFor(paperId) {
    if (!paperId) return null;
    if (!P.paperDrafts.has(paperId)) {
      P.paperDrafts.set(paperId, {
        notesDraft: makeNoteDraft(),
        notesHandoff: null,
        probeDraft: makeProbeDraft(),
        scaffold: makeScaffoldDraft(),
        propDraft: makePropDraft(),
        relDraft: makeRelDraft(),
        visitedSections: new Set(),
      });
    }
    return P.paperDrafts.get(paperId);
  }
  function bindPaperDrafts(paperId) {
    const entry = paperDraftsFor(paperId);
    if (!entry) {
      P.notesDraft = makeNoteDraft();
      P.notesHandoff = null;
      P.probeDraft = makeProbeDraft();
      P.scaffold = makeScaffoldDraft();
      P.propDraft = makePropDraft();
      P.relDraft = makeRelDraft();
      P.visitedSections = new Set();
      return;
    }
    P.notesDraft = entry.notesDraft;
    P.notesHandoff = entry.notesHandoff;
    P.probeDraft = entry.probeDraft;
    P.scaffold = entry.scaffold;
    P.propDraft = entry.propDraft;
    P.relDraft = entry.relDraft;
    P.visitedSections = entry.visitedSections;
  }

  const pinnedPage = () => (Number.isInteger(P.pin.page) && P.pin.page >= 1 ? P.pin.page : null);
  function inferCodeLang(filename) {
    const f = String(filename || '').toLowerCase();
    if (f.endsWith('.py')) return 'python';
    if (f.endsWith('.jax')) return 'jax';
    if (f.endsWith('.ts')) return 'typescript';
    if (f.endsWith('.js')) return 'javascript';
    if (f.endsWith('.md')) return 'markdown';
    if (f.endsWith('.json')) return 'json';
    if (f.endsWith('.txt')) return 'text';
    return 'python';
  }
  function resetCodeEditor(defaultLang = 'python') {
    P.codeGen += 1;
    P.codeEditRev += 1;
    P.codeSaveOpId += 1;
    P.codeBusy = false;
    P.codeFilename = '';
    P.codeLang = defaultLang;
    P.codeSection = '';
    P.codeNote = '';
    P.codeContent = '';
    P.codeDirty = false;
  }
  function markCodeDirty() {
    P.codeEditRev += 1;
    P.codeDirty = true;
    const badge = $('paper-code-dirty');
    if (badge) badge.hidden = false;
  }
  function confirmDiscardCode() {
    if (!P.codeDirty) return true;
    return window.confirm('You have unsaved code snippet edits. Discard them?');
  }
  function findPaperSection(paper, ref, activeId) {
    const secs = paper && Array.isArray(paper.sections) ? paper.sections : [];
    if (!secs.length) return null;
    if (activeId) {
      const byId = secs.find((s) => s.section_id === activeId);
      if (byId && (!ref || byId.title === ref || byId.section_id === ref)) return byId;
    }
    const raw = String(ref || '').trim();
    if (!raw) return null;
    const norm = (x) => String(x || '').trim().replace(/^§+\s*/, '').replace(/\s*\([^)]*\)\s*$/g, '').trim().toLowerCase();
    const needle = norm(raw);
    if (!needle) return null;
    const parts = needle.split(/\s*(?:&|[–—]|,)\s*|\s+-\s+/).filter(Boolean);
    for (const part of [needle, ...parts]) {
      const exact = secs.find((s) => norm(s.section_id) === part || norm(s.title) === part);
      if (exact) return exact;
      const num = /^(appendix\s+[a-z0-9.]+|\d+(?:\.\d+)*)/i.exec(part);
      if (num) {
        const tok = num[1].toLowerCase().replace(/\s+/g, ' ');
        const hit = secs.find((s) => {
          const sid = norm(s.section_id).replace(/\s+/g, ' ');
          const st = norm(s.title).replace(/\s+/g, ' ');
          return sid === tok || st === tok || st.startsWith(`${tok} `) || st.startsWith(`${tok}:`) || st.startsWith(`${tok}.`);
        });
        if (hit) return hit;
      }
    }
    return secs.find((s) => norm(s.title).includes(needle) || needle.includes(norm(s.title))) || null;
  }

  const PDFJS_BASE = 'https://cdn.jsdelivr.net/npm/pdfjs-dist@3.4.120';
  const PDFJS_CDN_URL = `${PDFJS_BASE}/build/pdf.min.js`;
  const PDFJS_WORKER_URL = `${PDFJS_BASE}/build/pdf.worker.min.js`;
  const PDF_ZOOM_STEPS = [0.5, 0.67, 0.75, 0.9, 1.0, 1.15, 1.3, 1.5, 1.75, 2.0, 2.5, 3.0];
  function hasPdfHeader(bytes) {
    return bytes && bytes.length >= 5 && bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46 && bytes[4] === 0x2d;
  }
  function localPdfOrigin() {
    const hostPort = S.course && S.course.host && Number.isInteger(S.course.host.local_http_port) && S.course.host.local_http_port > 0
      ? S.course.host.local_http_port
      : null;
    if (hostPort) return `http://127.0.0.1:${hostPort}`;
    if (window.location && /^https?:$/.test(window.location.protocol)) return window.location.origin;
    return null;
  }
  function supportsCanvasPdf() {
    try {
      if (typeof document.createElement !== 'function') return false;
      const c = document.createElement('canvas');
      return Boolean(c && typeof c.getContext === 'function' && c.getContext('2d'));
    } catch { return false; }
  }
  function nativePdfFrameBaseUrl() {
    const isHttp = window.location && /^https?:$/.test(window.location.protocol);
    if (!isHttp && P.pdfTicketUrl) return P.pdfTicketUrl;
    return P.pdfBlobUrl || P.pdfTicketUrl || null;
  }
  async function ensurePdfWorkerSrc(lib) {
    if (!lib || !lib.GlobalWorkerOptions) return;
    if (P.pdfWorkerBlobUrl) {
      lib.GlobalWorkerOptions.workerSrc = P.pdfWorkerBlobUrl;
      return;
    }
    try {
      const res = await fetch(PDFJS_WORKER_URL);
      if (res && res.ok) {
        const src = await res.text();
        if (src && src.length > 1000) {
          P.pdfWorkerBlobUrl = URL.createObjectURL(new Blob([src], { type: 'application/javascript' }));
          lib.GlobalWorkerOptions.workerSrc = P.pdfWorkerBlobUrl;
          return;
        }
      }
    } catch { /* fall back to CDN URL */ }
    lib.GlobalWorkerOptions.workerSrc = PDFJS_WORKER_URL;
  }
  function ensurePdfJs() {
    if (window.pdfjsLib) return Promise.resolve(window.pdfjsLib);
    if (P.pdfjsPromise) return P.pdfjsPromise;
    P.pdfjsPromise = new Promise((resolve, reject) => {
      if (typeof document.createElement !== 'function' || !document.head) {
        reject(new Error('no_dom_head'));
        return;
      }
      const script = document.createElement('script');
      script.src = PDFJS_CDN_URL;
      script.async = true;
      let done = false;
      const timer = window.setTimeout(() => {
        if (done) return;
        done = true;
        reject(new Error('pdfjs_timeout'));
      }, 8000);
      script.onload = async () => {
        if (done) return;
        done = true;
        window.clearTimeout(timer);
        if (window.pdfjsLib) {
          await ensurePdfWorkerSrc(window.pdfjsLib);
          resolve(window.pdfjsLib);
        } else {
          reject(new Error('pdfjs_missing'));
        }
      };
      script.onerror = () => {
        if (done) return;
        done = true;
        window.clearTimeout(timer);
        reject(new Error('pdfjs_load_failed'));
      };
      document.head.appendChild(script);
    }).catch((err) => {
      P.pdfjsPromise = null;
      throw err;
    });
    return P.pdfjsPromise;
  }

  function removePdfSelPopover() {
    if (typeof document.querySelectorAll !== 'function') return;
    for (const el of document.querySelectorAll('.pdf-sel-popover')) {
      try { el.remove(); } catch { /* ignore */ }
    }
  }
  function cancelPdfPageTask(pageNum) {
    const task = P.pdfRenderTasks.get(pageNum);
    if (!task) return;
    if (task.canvasTask && typeof task.canvasTask.cancel === 'function') {
      try { task.canvasTask.cancel(); } catch { /* ignore */ }
    }
    if (task.textTask && typeof task.textTask.cancel === 'function') {
      try { task.textTask.cancel(); } catch { /* ignore */ }
    }
    P.pdfRenderTasks.delete(pageNum);
  }
  function pausePdfCanvas() {
    removePdfSelPopover();
    for (const pageNum of [...P.pdfRenderTasks.keys()]) cancelPdfPageTask(pageNum);
    if (P.pdfIO) { try { P.pdfIO.disconnect(); } catch { /* ignore */ } P.pdfIO = null; }
    if (P.pdfRO) { try { P.pdfRO.disconnect(); } catch { /* ignore */ } P.pdfRO = null; }
    if (P.pdfScrollTimer) { window.clearTimeout(P.pdfScrollTimer); P.pdfScrollTimer = null; }
    if (P.pdfProgressTimer) { window.clearTimeout(P.pdfProgressTimer); P.pdfProgressTimer = null; }
    if (P.pdfResizeTimer) { window.clearTimeout(P.pdfResizeTimer); P.pdfResizeTimer = null; }
  }
  function teardownPdfCanvas() {
    pausePdfCanvas();
    P.pdfRenderedPages.clear();
    P.pdfPageDims.clear();
    P.pdfTextCache.clear();
    P.pdfOutline = null;
    P.pdfFindMatches = [];
    P.pdfFindIndex = -1;
    P.pdfStagePaperId = null;
    P.pdfStageDoc = null;
    if (P.pdfDoc) {
      const doc = P.pdfDoc;
      P.pdfDoc = null;
      P.pdfDocPaperId = null;
      try { if (typeof doc.cleanup === 'function') doc.cleanup(); } catch { /* ignore */ }
      try { if (typeof doc.destroy === 'function') doc.destroy(); } catch { /* ignore */ }
    }
    P.pdfRenderGen += 1;
  }
  function revokePaperBlob() {
    if (P.pdfBlobUrl) {
      try { URL.revokeObjectURL(P.pdfBlobUrl); } catch { /* ignore */ }
      P.pdfBlobUrl = null;
    }
    P.pdfPaperId = null;
    teardownPdfCanvas();
    P.pdfBytes = null;
    P.pdfTicketUrl = null;
    P.pdfNumPages = null;
    P.pdfCanvasError = null;
  }

  async function loadPaperPdf(paperId, paperGen = P.paperGen) {
    if (!paperId) return;
    if (P.pdfPaperId === paperId && (P.pdfBlobUrl || P.pdfTicketUrl)) return;
    if (P.pdfLoading && P.pdfLoadingId === paperId && P.pdfLoadingGen === paperGen) return;
    revokePaperBlob();
    P.pdfLoading = true; P.pdfLoadingId = paperId; P.pdfLoadingGen = paperGen; P.pdfError = null;
    if (S.layout === 'papers' && P.activeId === paperId && P.paperGen === paperGen) renderPaperPdf();
    try {
      let bytes = null;
      let blob = null;
      try {
        const res = await rawPost('/api/papers/pdf', { paper_id: paperId });
        if (res && res.ok) {
          if (typeof res.arrayBuffer === 'function') {
            const ab = await res.arrayBuffer();
            if (ab) bytes = new Uint8Array(ab);
          }
          if (bytes) {
            blob = new Blob([bytes], { type: 'application/pdf' });
          } else if (typeof res.blob === 'function') {
            const rawBlob = await res.blob();
            blob = rawBlob && rawBlob.type === 'application/pdf' ? rawBlob : new Blob([rawBlob], { type: 'application/pdf' });
          }
        }
      } catch { /* fall through to ticket recovery */ }

      const isHttp = window.location && /^https?:$/.test(window.location.protocol);
      const needsTicket = supportsCanvasPdf() || !isHttp || !blob || (bytes && !hasPdfHeader(bytes));
      let ticketUrl = null;
      if (needsTicket) {
        const origin = localPdfOrigin();
        if (origin) {
          try {
            const tRes = await api('/api/papers/pdf/ticket', { paper_id: paperId });
            if (tRes && tRes.ticket) ticketUrl = `${origin}/api/papers/pdf-view?ticket=${encodeURIComponent(tRes.ticket)}`;
          } catch { /* ticket optional when blob works */ }
        }
      }
      if ((!blob || (bytes && !hasPdfHeader(bytes))) && ticketUrl) {
        const tFetch = await fetch(ticketUrl);
        if (tFetch && tFetch.ok) {
          const ab = await tFetch.arrayBuffer();
          const tBytes = new Uint8Array(ab);
          if (hasPdfHeader(tBytes)) {
            bytes = tBytes;
            blob = new Blob([bytes], { type: 'application/pdf' });
          }
        }
      }
      if (!blob && !ticketUrl) throw new Error('pdf_load_failed');
      if (P.activeId !== paperId || P.paperGen !== paperGen) return;
      const url = blob ? URL.createObjectURL(blob) : null;
      revokePaperBlob();
      P.pdfBlobUrl = url;
      P.pdfBytes = bytes && hasPdfHeader(bytes) ? bytes : null;
      P.pdfTicketUrl = ticketUrl;
      P.pdfPaperId = paperId;
      if (typeof logClientAction === 'function') {
        logClientAction('paper_pdf_view', { paper_id: paperId, label: (P.paper && P.paper.title) || paperId });
      }
    } catch {
      if (P.activeId === paperId && P.paperGen === paperGen) P.pdfError = 'Could not load the cached PDF. Try Fetch PDF or upload a local .pdf file.';
    } finally {
      if (P.pdfLoadingId === paperId && P.pdfLoadingGen === paperGen) { P.pdfLoadingId = null; P.pdfLoadingGen = null; }
      if (P.activeId === paperId && P.paperGen === paperGen) { P.pdfLoading = false; if (S.layout === 'papers') renderPaperPdf(); }
    }
  }

  async function fetchPaperPdf(paperId) {
    const paper = P.paper && P.paper.paper_id === paperId ? P.paper : null;
    if (!paperId || !paper || P.pdfFetching) return;
    const gen = P.paperGen;
    P.pdfFetching = true;
    P.pdfError = null;
    P.fetchStatus = null;
    if (S.layout === 'papers') renderPaperPdf();
    try {
      const payload = omitEmpty({
        paper_id: paperId,
        arxiv_id_or_url: paper.arxiv_id || undefined,
        pdf_url: paper.pdf_url || undefined,
        fetch_remote: true,
        fetch_pdf: true,
      });
      const res = await api('/api/papers/open', payload);
      if (P.activeId !== paperId || P.paperGen !== gen) return;
      P.paper = res.paper || P.paper;
      P.fetchStatus = res.fetch_status || null;
      P.pdfCached = Boolean(res.paper && res.paper.pdf_local);
      const idx = P.papers.findIndex((x) => x && x.paper_id === paperId);
      if (idx >= 0 && res.paper) P.papers[idx] = res.paper;
      if (P.pdfCached) {
        revokePaperBlob();
        await loadPaperPdf(paperId, gen);
        toast('PDF fetched and cached locally.');
      } else {
        P.pdfError = (res.fetch_status && res.fetch_status.manual_hint) || 'Could not fetch the PDF automatically. You can upload a local .pdf file instead.';
      }
    } catch (e) {
      if (P.activeId === paperId && P.paperGen === gen) {
        P.pdfError = errorText(e);
        toast(P.pdfError);
      }
    } finally {
      if (P.activeId === paperId && P.paperGen === gen) {
        P.pdfFetching = false;
        if (S.layout === 'papers') renderPaperPdf();
      }
    }
  }

  async function loadPapers() {
    P.loading = true;
    try {
      const res = await api('/api/papers/list', omitEmpty({ status: P.filterStatus || undefined }));
      P.papers = Array.isArray(res.papers) ? res.papers : [];
      P.listError = null;
      P.loaded = true;
    } catch (e) {
      P.listError = errorText(e);
      if (!P.loaded) P.papers = [];
    } finally {
      P.loading = false;
      if (S.layout === 'papers') renderPapers();
    }
  }

  async function selectPaper(paperId, { recommendedSection = null, fetchStatus = null, preservePin = false, force = false } = {}) {
    if (!paperId) return false;
    const isUnreadable = P.papers.some((x) => x && x.unreadable && (x.paper_id || x.id) === paperId);
    if (isUnreadable && !force) {
      toast('That paper record is unreadable. Use Delete or Retry in the unreadable banner.');
      return false;
    }
    const isSame = P.activeId === paperId;
    if (!isSame && P.activeId && !force && !confirmDiscardCode()) return false;
    const gen = ++P.paperGen;
    if (!isSame) {
      revokePaperBlob();
      P.pdfCached = false;
      P.pdfError = null;
      P.propFormOpen = false;
      P.relatedFormOpen = false;
      P.copyrightRow = null;
      bindPaperDrafts(paperId);
      resetCodeEditor();
    } else if (!preservePin) {
      P.copyrightRow = null;
      P.probeDraft.lastPrompt = null;
      P.scaffold.lastPrompt = null;
      P.notesHandoff = null;
      const entry = paperDraftsFor(paperId);
      if (entry) entry.notesHandoff = null;
    }
    P.activeId = paperId;
    if (fetchStatus !== null || !isSame || !preservePin) P.fetchStatus = fetchStatus || null;
    try {
      const res = await api('/api/papers/get', { paper_id: paperId });
      if (P.activeId !== paperId || P.paperGen !== gen) return false;
      P.paper = res.paper;
      P.pdfCached = Boolean(res.pdf_cached || (res.paper && res.paper.pdf_local));
      P.codeFiles = Array.isArray(res.code_files) ? res.code_files : [];
      if (!(isSame && preservePin)) {
        const linkSec = (res.paper && Array.isArray(res.paper.course_links) && res.paper.course_links.find((l) => l.recommended_section))?.recommended_section || '';
        P.pin = { page: null, section: recommendedSection || linkSec || '', quote: '' };
        P.activeSectionId = null;
        resetCodeEditor();
        if (P.codeFiles[0]) loadPaperCodeFile(P.codeFiles[0], { paperId, paperGen: gen, skipConfirm: true });
      } else if (!P.codeDirty) {
        if (P.codeFilename && P.codeFiles.includes(P.codeFilename)) {
          loadPaperCodeFile(P.codeFilename, { paperId, paperGen: gen, skipConfirm: true });
        } else if (!P.codeFilename && P.codeFiles[0]) {
          loadPaperCodeFile(P.codeFiles[0], { paperId, paperGen: gen, skipConfirm: true });
        }
      }
      if (P.pdfCached) loadPaperPdf(paperId, gen);
      else revokePaperBlob();
      loadPaperNotes(paperId, gen);
      loadPaperPropositions(paperId, gen);
      const idx = P.papers.findIndex((x) => x && x.paper_id === paperId);
      if (idx >= 0) P.papers[idx] = res.paper;
      else if (!P.filterStatus) P.papers.unshift(res.paper);
    } catch (e) {
      if (P.activeId === paperId && P.paperGen === gen) toast(errorText(e));
      return false;
    }
    if (S.layout === 'papers') renderPapers();
    return true;
  }

  function refreshActivePaper() {
    if (!P.activeId) return Promise.resolve(false);
    return selectPaper(P.activeId, { preservePin: true, force: true });
  }

  async function loadPaperNotes(paperId, paperGen = P.paperGen) {
    if (!paperId) return;
    P.notesLoading = true;
    try {
      const res = await api('/api/notes/list', { paper_id: paperId });
      if (P.activeId === paperId && P.paperGen === paperGen) P.notes = Array.isArray(res.notes) ? res.notes : [];
    } catch {
      if (P.activeId === paperId && P.paperGen === paperGen) P.notes = [];
    } finally {
      if (P.activeId === paperId && P.paperGen === paperGen) { P.notesLoading = false; if (S.layout === 'papers' && P.tab === 'notes') renderPaperSidebar(); }
    }
  }

  async function loadPaperPropositions(paperId, paperGen = P.paperGen) {
    if (!paperId) return;
    P.propsLoading = true;
    try {
      const res = await api('/api/propositions/list', omitEmpty({ paper_id: paperId, series_id: S.seriesId || undefined }));
      if (P.activeId === paperId && P.paperGen === paperGen) P.props = Array.isArray(res.propositions) ? res.propositions : [];
    } catch {
      if (P.activeId === paperId && P.paperGen === paperGen) P.props = [];
    } finally {
      if (P.activeId === paperId && P.paperGen === paperGen) { P.propsLoading = false; if (S.layout === 'papers' && P.tab === 'notes') renderPaperSidebar(); }
    }
  }

  async function loadPaperCodeFile(filename, { paperId = P.activeId, paperGen = P.paperGen, skipConfirm = false } = {}) {
    if (!paperId || !filename) return false;
    if (!skipConfirm && P.activeId === paperId) {
      if (filename === P.codeFilename && P.codeDirty) return false;
      if (filename !== P.codeFilename && !confirmDiscardCode()) return false;
    }
    const cGen = ++P.codeGen;
    const editRev = P.codeEditRev;
    try {
      const res = await api('/api/papers/code/read', { paper_id: paperId, filename });
      if (P.activeId !== paperId || P.paperGen !== paperGen || P.codeGen !== cGen || P.codeEditRev !== editRev) return false;
      P.codeFilename = res.filename || filename;
      P.codeContent = typeof res.content === 'string' ? res.content : '';
      P.codeLang = typeof res.language === 'string' ? res.language : inferCodeLang(P.codeFilename);
      P.codeSection = typeof res.section === 'string' ? res.section : '';
      P.codeNote = typeof res.note === 'string' ? res.note : '';
      P.codeDirty = false;
      if (S.layout === 'papers' && P.tab === 'code') renderPaperSidebar();
      return true;
    } catch (e) {
      if (P.activeId === paperId && P.paperGen === paperGen && P.codeGen === cGen) toast(errorText(e));
      return false;
    }
  }

  async function deletePaper(paperId, { label = null } = {}) {
    if (!paperId) return false;
    const name = label || (P.paper && P.paper.paper_id === paperId ? (P.paper.title || paperId) : paperId);
    if (!window.confirm(`Delete “${name}” and its local PDF and code snippets?`)) return false;
    try {
      await api('/api/papers/delete', { paper_id: paperId });
      const wasActive = P.activeId === paperId;
      if (wasActive) {
        P.paperGen += 1;
        revokePaperBlob();
        P.activeId = null;
        P.paper = null;
        P.pdfCached = false;
        P.pdfError = null;
        P.codeFiles = [];
        P.notes = [];
        P.props = [];
        P.fetchStatus = null;
        P.copyrightRow = null;
        P.pin = { page: null, section: '', quote: '' };
        P.activeSectionId = null;
        bindPaperDrafts(null);
        resetCodeEditor();
      }
      P.paperDrafts.delete(paperId);
      P.progressChains.delete(paperId);
      P.progressSeq.delete(paperId);
      P.progressPending.delete(paperId);
      await loadPapers();
      if (wasActive) {
        const next = P.papers.find((x) => x && !x.unreadable);
        if (next) await selectPaper(next.paper_id, { force: true });
        else if (S.layout === 'papers') renderPapers();
      }
      toast('Paper deleted.');
      return true;
    } catch (e) {
      toast(errorText(e));
      return false;
    }
  }

  async function deletePaperPdf(paperId) {
    if (!paperId) return false;
    const name = P.paper && P.paper.paper_id === paperId ? (P.paper.title || paperId) : paperId;
    if (!window.confirm(`Delete the cached local PDF for “${name}”?`)) return false;
    const gen = P.paperGen;
    try {
      const res = await api('/api/papers/pdf/delete', { paper_id: paperId });
      if (P.activeId !== paperId || P.paperGen !== gen) return true;
      revokePaperBlob();
      P.pdfCached = false;
      P.pdfError = null;
      if (res && res.paper) P.paper = res.paper;
      else if (P.paper) P.paper = { ...P.paper, pdf_local: false, pdf_bytes: 0 };
      const idx = P.papers.findIndex((x) => x && x.paper_id === paperId);
      if (idx >= 0 && P.paper) P.papers[idx] = P.paper;
      if (S.layout === 'papers') renderPaperPdf();
      toast('Local PDF deleted.');
      return true;
    } catch (e) {
      toast(errorText(e));
      return false;
    }
  }

  async function deletePaperCode(paperId, filename) {
    if (!paperId || !filename) return false;
    if (!window.confirm(`Delete code snippet “${filename}”?`)) return false;
    const gen = P.paperGen;
    try {
      const res = await api('/api/papers/code/delete', { paper_id: paperId, filename });
      if (P.activeId !== paperId || P.paperGen !== gen) return true;
      if (res && Array.isArray(res.filenames)) {
        P.codeFiles = res.filenames;
      } else {
        const listed = await api('/api/papers/code/list', { paper_id: paperId });
        if (P.activeId !== paperId || P.paperGen !== gen) return true;
        P.codeFiles = Array.isArray(listed.filenames) ? listed.filenames : [];
      }
      if (P.codeFilename === filename) resetCodeEditor();
      if (S.layout === 'papers' && P.tab === 'code') renderPaperSidebar();
      toast(`Deleted ${filename}.`);
      return true;
    } catch (e) {
      toast(errorText(e));
      return false;
    }
  }

  async function readFileHeaderBytes(file, count = 5) {
    if (typeof file.slice === 'function') {
      const head = file.slice(0, count);
      if (head && typeof head.arrayBuffer === 'function') {
        return new Uint8Array(await head.arrayBuffer());
      }
    }
    if (typeof file.arrayBuffer === 'function') {
      const buf = await file.arrayBuffer();
      return new Uint8Array(buf, 0, Math.min(count, buf.byteLength));
    }
    if (typeof file === 'string') {
      return Uint8Array.from(file.slice(0, count), (ch) => ch.charCodeAt(0) & 0xff);
    }
    return null;
  }

  async function uploadPdfFile(file, paperId) {
    if (!file) return;
    if (typeof file.size === 'number' && file.size > MAX_PDF_BYTES) {
      toast(errorText({ code: 'pdf_too_large' }));
      return;
    }
    try {
      const hdr = await readFileHeaderBytes(file, 5);
      if (!hdr || hdr.length < 5 || hdr[0] !== 0x25 || hdr[1] !== 0x50 || hdr[2] !== 0x44 || hdr[3] !== 0x46 || hdr[4] !== 0x2d) {
        toast(errorText({ code: 'invalid_pdf_magic' }));
        return;
      }
      const pdf_base64 = await fileToBase64(file);
      const filename = file.name || 'paper.pdf';
      let up;
      if (paperId) {
        up = await api('/api/papers/upload', { paper_id: paperId, pdf_base64, filename });
      } else {
        const title = P.addTitle.trim() || String(file.name || 'Uploaded paper').replace(/\.pdf$/i, '') || 'Uploaded paper';
        up = await api('/api/papers/upload', omitEmpty({ title, filename, pdf_base64 }));
        P.addOpen = false; P.addInput = ''; P.addTitle = '';
      }
      const targetId = paperId || (up && up.paper && up.paper.paper_id);
      if (!targetId) throw new Error('upload_missing_id');
      P.pdfCached = true;
      revokePaperBlob();
      if (up.paper) P.paper = up.paper;
      P.fetchStatus = null;
      await loadPapers();
      await selectPaper(targetId, { preservePin: targetId === P.activeId, force: true });
      toast(`Uploaded PDF (${Math.max(1, Math.round((up.pdf_bytes || 0) / 1024))} KB).`);
    } catch (e) {
      toast(errorText(e));
    }
  }

  async function openPaperFromInput(rawInput, rawTitle) {
    const val = String(rawInput || '').trim();
    const title = String(rawTitle || '').trim();
    if (!val && !title) { P.addError = 'Enter an arXiv ID/URL, HTTPS URL, or title.'; renderPapers(); return; }
    P.addBusy = true; P.addError = null;
    renderPapers();
    try {
      const isArxiv = isArxivRef(val);
      const derivedPdf = !isArxiv ? derivePdfUrl(val) : null;
      const isPdf = !isArxiv && (isExplicitPdfUrl(val) || Boolean(derivedPdf));
      const payload = omitEmpty({
        arxiv_id_or_url: val && (!isPdf || derivedPdf) ? val : undefined,
        pdf_url: derivedPdf || (isPdf ? val : undefined),
        title: title || undefined,
        fetch_remote: Boolean(val),
        ...(isArxiv || isPdf ? { fetch_pdf: true } : {}),
      });
      const res = await api('/api/papers/open', payload);
      P.addOpen = false; P.addInput = ''; P.addTitle = '';
      await loadPapers();
      await selectPaper(res.paper.paper_id, { fetchStatus: res.fetch_status || null });
    } catch (e) {
      P.addError = errorText(e);
    } finally {
      P.addBusy = false;
      renderPapers();
    }
  }

  async function openPaperFromRef(ref) {
    if (!ref || typeof ref !== 'object') return;
    for (const d of [$('detail-dialog'), $('materials-dialog'), $('lecture-dialog')]) if (d && d.open) d.close();
    const urlStr = typeof ref.url === 'string' ? ref.url.trim() : '';
    const refPdfUrl = typeof ref.pdf_url === 'string' ? ref.pdf_url.trim() : '';
    const isArxiv = isArxivRef(ref.arxiv_id_or_url) || isArxivRef(urlStr);
    const derivedPdf = !isArxiv && !refPdfUrl ? derivePdfUrl(urlStr) : null;
    const isPdf = Boolean(refPdfUrl) || Boolean(derivedPdf) || (!isArxiv && isExplicitPdfUrl(urlStr));
    const payload = omitEmpty({
      arxiv_id_or_url: ref.arxiv_id_or_url || (isArxiv ? urlStr : undefined),
      pdf_url: refPdfUrl || derivedPdf || (!isArxiv && isExplicitPdfUrl(urlStr) ? urlStr : undefined),
      url: !isArxiv && urlStr && !isExplicitPdfUrl(urlStr) ? urlStr : undefined,
      title: ref.title || undefined,
      authors: Array.isArray(ref.authors) ? ref.authors : undefined,
      year: Number.isInteger(ref.year) ? ref.year : undefined,
      abstract_md: ref.abstract_md || undefined,
      series_id: ref.series_id || undefined,
      lecture_id: ref.lecture_id || undefined,
      segment_id: ref.segment_id || undefined,
      resource_id: ref.resource_id || undefined,
      recommended_section: ref.recommended_section || undefined,
      concept_ids: Array.isArray(ref.concept_ids) && ref.concept_ids.length ? ref.concept_ids : undefined,
      proposition_id: ref.proposition_id || undefined,
      ...(isArxiv || isPdf ? { fetch_pdf: true } : {}),
    });
    const seq = ++P.openRefSeq;
    P.openingRef = true;
    P.openRefTitle = ref.title || ref.arxiv_id_or_url || ref.url || 'paper';
    if (S.layout !== 'papers') setLayout('papers');
    else renderPapers();
    try {
      const res = await api('/api/papers/open', payload);
      if (seq !== P.openRefSeq) return;
      await loadPapers();
      if (seq !== P.openRefSeq) return;
      await selectPaper(res.paper.paper_id, { recommendedSection: ref.recommended_section || null, fetchStatus: res.fetch_status || null });
    } catch (e) {
      if (seq === P.openRefSeq) toast(errorText(e));
    } finally {
      if (seq === P.openRefSeq) {
        P.openingRef = false;
        P.openRefTitle = '';
        if (S.layout === 'papers') renderPapers();
      }
    }
  }

  async function openPapers() {
    if (VIEW === 'companion') return;
    buildPapersShell();
    renderPapers();
    await loadPapers();
    const firstReadable = P.papers.find((x) => x && !x.unreadable);
    if (!P.activeId && !P.openingRef && firstReadable) await selectPaper(firstReadable.paper_id);
  }

  function setPaperSideOpen(open) {
    P.pdfSideOpen = Boolean(open);
    try { window.sessionStorage.setItem('ls.paperSide', P.pdfSideOpen ? 'open' : 'closed'); } catch { /* ignore */ }
    const split = $('paper-split');
    if (split) split.dataset.side = P.pdfSideOpen ? 'open' : 'closed';
    const btn = $('paper-sidebar-toggle');
    if (btn) {
      btn.setAttribute('aria-pressed', String(!P.pdfSideOpen));
      btn.textContent = P.pdfSideOpen ? 'Expand reader' : 'Show sidebar';
    }
  }

  function buildPapersShell() {
    if ($('paper-bar')) return;
    const tabs = [['probe', 'Probe'], ['notes', 'Notes & Propositions'], ['code', 'Implement & Code'], ['related', 'Related Papers']];
    const tablist = h('div', { class: 'paper-tabs', id: 'paper-tabs', role: 'tablist', 'aria-label': 'Paper tools' },
      tabs.map(([id, label]) => h('button', {
        type: 'button', role: 'tab', id: `paper-tab-${id}`, 'aria-controls': 'paper-pane',
        'aria-selected': String(P.tab === id), tabindex: P.tab === id ? '0' : '-1',
        dataset: { ptab: id, fk: `ptab-${id}` },
        onclick: () => { P.tab = id; renderPaperSidebar(); },
      }, label)));
    tablist.addEventListener('keydown', (e) => {
      if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
      e.preventDefault();
      const idx = tabs.findIndex(([id]) => id === P.tab);
      const next = tabs[(idx + (e.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length][0];
      P.tab = next;
      renderPaperSidebar();
      const btn = $(`paper-tab-${next}`);
      if (btn) btn.focus();
    });
    const resizer = h('div', {
      class: 'paper-split-resizer', id: 'paper-split-resizer', role: 'separator',
      'aria-orientation': 'vertical', 'aria-label': 'Resize co-reading sidebar',
      'aria-valuemin': '260', 'aria-valuemax': '560', 'aria-valuenow': '360', tabindex: '0',
    });
    const split = h('div', { class: 'paper-split', id: 'paper-split', hidden: true, dataset: { side: P.pdfSideOpen ? 'open' : 'closed' } },
      h('div', { class: 'paper-left', id: 'paper-left' },
        h('div', { id: 'paper-brief-slot' }),
        h('div', { class: 'paper-pdf-wrap', id: 'paper-pdf-slot' }),
        h('div', { id: 'paper-pin-slot' })),
      resizer,
      h('aside', { class: 'paper-right', id: 'paper-right', 'aria-label': 'Co-reading sidebar' },
        tablist,
        h('div', { class: 'paper-pane', id: 'paper-pane', role: 'tabpanel' })));
    try {
      const savedW = parseInt(window.sessionStorage.getItem('ls.paperSideW') || '', 10);
      if (Number.isInteger(savedW) && savedW >= 260 && savedW <= 560) {
        split.style.setProperty('--paper-side-w', `${savedW}px`);
        resizer.setAttribute('aria-valuenow', String(savedW));
      }
    } catch { /* ignore */ }
    if (typeof dragResize === 'function') {
      dragResize(resizer, ({ x, delta }) => {
        const rect = split.getBoundingClientRect();
        const rightEl = $('paper-right');
        const cur = rightEl ? rightEl.getBoundingClientRect().width : 360;
        const w = delta ? cur - delta : rect.right - x;
        const clamped = Math.round(Math.max(260, Math.min(560, w)));
        split.style.setProperty('--paper-side-w', `${clamped}px`);
        resizer.setAttribute('aria-valuenow', String(clamped));
        try { window.sessionStorage.setItem('ls.paperSideW', String(clamped)); } catch { /* ignore */ }
      });
    }
    if (typeof window.addEventListener === 'function') {
      window.addEventListener('keydown', handlePaperKeydown);
    }
    add($('papers'),
      h('div', { class: 'paper-bar', id: 'paper-bar' }),
      h('div', { class: 'paper-add-bar', id: 'paper-add-bar', hidden: true }),
      h('div', { class: 'paper-unreadable-list', id: 'paper-unreadable-list', hidden: true }),
      h('div', { id: 'paper-landing-slot' }),
      split);
  }

  function currentProgressFor(paperId) {
    const pending = P.progressPending.get(paperId);
    if (pending) return pending;
    const baseProg = P.paper && P.paper.paper_id === paperId ? P.paper.reading_progress : null;
    return {
      status: (baseProg && baseProg.status) || 'queued',
      current_page: (baseProg && baseProg.current_page) || 1,
      total_pages: baseProg && baseProg.total_pages != null ? baseProg.total_pages : null,
      completed_sections: baseProg && Array.isArray(baseProg.completed_sections) ? [...baseProg.completed_sections] : [],
    };
  }
  function syncProgressControls() {
    if (!P.paper || S.layout !== 'papers') return;
    const prog = P.paper.reading_progress || {};
    const statusSel = $('paper-status');
    if (statusSel) statusSel.value = prog.status || 'queued';
    const totalIn = $('paper-total-pages');
    if (totalIn && document.activeElement !== totalIn) totalIn.value = prog.total_pages != null ? String(prog.total_pages) : '';
  }
  function updatePaperProgress(patch, { fromPin = false } = {}) {
    if (!P.paper || !patch || typeof patch !== 'object') return;
    const paperId = P.paper.paper_id;
    const gen = P.paperGen;
    const cur = currentProgressFor(paperId);
    const hasOwn = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
    const diff = {};
    if (hasOwn(patch, 'current_page') && patch.current_page !== undefined && patch.current_page !== cur.current_page) {
      diff.current_page = patch.current_page;
    }
    if (hasOwn(patch, 'total_pages') && patch.total_pages !== undefined && patch.total_pages !== cur.total_pages) {
      diff.total_pages = patch.total_pages;
    }
    if (hasOwn(patch, 'completed_sections') && Array.isArray(patch.completed_sections)) {
      const sameArr = patch.completed_sections.length === cur.completed_sections.length
        && patch.completed_sections.every((v, i) => v === cur.completed_sections[i]);
      if (!sameArr) diff.completed_sections = [...patch.completed_sections];
    }
    if (hasOwn(patch, 'status') && patch.status !== undefined) {
      if (patch.status !== cur.status) diff.status = patch.status;
    } else if (cur.status === 'queued' && (hasOwn(diff, 'current_page') || hasOwn(diff, 'completed_sections') || (fromPin && hasOwn(patch, 'current_page') && patch.current_page !== undefined))) {
      diff.status = 'reading';
    }
    if (!Object.keys(diff).length) return;
    const optimistic = { ...cur, ...diff };
    P.progressPending.set(paperId, optimistic);
    if (P.activeId === paperId && P.paperGen === gen) {
      P.paper = { ...P.paper, reading_progress: optimistic };
      syncProgressControls();
      if (hasOwn(diff, 'completed_sections') && S.layout === 'papers') renderPaperBrief();
    }
    const seq = (P.progressSeq.get(paperId) || 0) + 1;
    P.progressSeq.set(paperId, seq);
    const prev = P.progressChains.get(paperId) || Promise.resolve();
    const chain = prev.catch(() => {}).then(async () => {
      const res = await api('/api/papers/update', { paper_id: paperId, reading_progress: diff });
      const isLatest = P.progressSeq.get(paperId) === seq;
      if (res && res.paper && isLatest) {
        const idx = P.papers.findIndex((x) => x && x.paper_id === paperId);
        if (idx >= 0) P.papers[idx] = res.paper;
        if (P.activeId === paperId && P.paperGen === gen) {
          P.paper = res.paper;
          syncProgressControls();
        }
      }
    }).catch((e) => {
      if (P.activeId === paperId && P.paperGen === gen) toast(errorText(e));
    }).finally(() => {
      if (P.progressSeq.get(paperId) === seq) P.progressPending.delete(paperId);
      if (P.progressChains.get(paperId) === chain) P.progressChains.delete(paperId);
    });
    P.progressChains.set(paperId, chain);
  }

  function setPdfFrameSrc(frame, baseUrl, page, { forceReload = false } = {}) {
    const p = Math.max(1, parseInt(page, 10) || 1);
    const target = `${baseUrl}#page=${p}`;
    const cur = frame.getAttribute('src') || '';
    if (cur === target && !forceReload) return;
    const sameDoc = cur.split('#')[0] === baseUrl;
    if (sameDoc && cur !== '' && frame.parentNode) {
      // Replace the iframe element so built-in PDF viewers honor a hash-only #page jump.
      const fresh = h('iframe', {
        id: 'paper-pdf-frame', class: 'pdf-frame', title: 'PDF Viewer',
        src: target, dataset: { paperId: frame.dataset.paperId || '', blobUrl: frame.dataset.blobUrl || baseUrl, page: String(p) },
      });
      if (typeof frame.replaceWith === 'function') frame.replaceWith(fresh);
      else { const parent = frame.parentNode; parent.removeChild(frame); parent.appendChild(fresh); }
      return;
    }
    frame.dataset.page = String(p);
    frame.setAttribute('src', target);
  }

  function syncPdfFramePage(forceReload = false) {
    const stage = $('paper-pdf-stage');
    if (stage && P.paper && P.pdfDoc && P.pdfViewMode !== 'native' && !P.pdfCanvasError && supportsCanvasPdf()) {
      scrollToPdfPage(pinnedPage() || 1, { behavior: forceReload ? 'auto' : undefined });
      updatePdfToolbarControls();
      return;
    }
    const frame = $('paper-pdf-frame');
    const baseUrl = nativePdfFrameBaseUrl();
    if (!frame || !baseUrl) return;
    setPdfFrameSrc(frame, baseUrl, pinnedPage() || 1, { forceReload });
  }

  function computePdfScale(baseW, baseH, stageEl) {
    const w = Math.max(240, (stageEl && stageEl.clientWidth) ? stageEl.clientWidth - 36 : 760);
    const hPx = Math.max(240, (stageEl && stageEl.clientHeight) ? stageEl.clientHeight - 28 : 640);
    if (P.pdfScale === 'fit-width' || P.pdfScale === 'fit') {
      return Math.max(0.5, Math.min(3.0, w / Math.max(1, baseW)));
    }
    if (P.pdfScale === 'fit-page') {
      return Math.max(0.5, Math.min(3.0, Math.min(w / Math.max(1, baseW), hPx / Math.max(1, baseH))));
    }
    const num = Number(P.pdfScale);
    return Number.isFinite(num) ? Math.max(0.5, Math.min(3.0, num)) : 1.0;
  }

  function stepPdfZoom(dir) {
    const cur = Number.isFinite(P.pdfResolvedScale) && P.pdfResolvedScale > 0 ? P.pdfResolvedScale : 1.0;
    if (dir > 0) {
      const next = PDF_ZOOM_STEPS.find((s) => s > cur + 0.03) || PDF_ZOOM_STEPS[PDF_ZOOM_STEPS.length - 1];
      P.pdfScale = next;
    } else {
      const lower = PDF_ZOOM_STEPS.filter((s) => s < cur - 0.03);
      P.pdfScale = lower.length ? lower[lower.length - 1] : PDF_ZOOM_STEPS[0];
    }
    applyPdfZoomAndResize();
  }

  function setPdfZoomMode(mode) {
    P.pdfScale = mode;
    applyPdfZoomAndResize();
  }

  function updatePdfToolbarControls() {
    const total = P.pdfNumPages || (P.paper && P.paper.reading_progress && P.paper.reading_progress.total_pages) || null;
    const pg = pinnedPage() || 1;
    const prevBtn = $('paper-pdf-prev');
    const nextBtn = $('paper-pdf-next');
    if (prevBtn) prevBtn.disabled = pg <= 1;
    if (nextBtn) nextBtn.disabled = Boolean(total && pg >= total);
    const zoomLbl = $('paper-pdf-zoom-label');
    if (zoomLbl) zoomLbl.textContent = `${Math.round((P.pdfResolvedScale || 1) * 100)}%`;
    const fwBtn = $('paper-pdf-fit-width');
    const fpBtn = $('paper-pdf-fit-page');
    if (fwBtn) fwBtn.setAttribute('aria-pressed', String(P.pdfScale === 'fit-width' || P.pdfScale === 'fit'));
    if (fpBtn) fpBtn.setAttribute('aria-pressed', String(P.pdfScale === 'fit-page'));
    const findCount = $('paper-pdf-find-count');
    if (findCount) {
      findCount.textContent = P.pdfFindQuery
        ? (P.pdfFindMatches.length ? `${P.pdfFindIndex + 1} / ${P.pdfFindMatches.length}` : '0 / 0')
        : '';
    }
    const pageIn = $('paper-page');
    if (pageIn && document.activeElement !== pageIn && pinnedPage() !== null) pageIn.value = String(pinnedPage());
    const totalIn = $('paper-total-pages');
    if (totalIn && document.activeElement !== totalIn && total != null) totalIn.value = String(total);
    const pinChip = $('paper-pin-chip');
    if (pinChip) {
      const anchor = [pinnedPage() !== null ? `p. ${pinnedPage()}` : '', (P.pin.section || '').trim()].filter(Boolean).join(' · ') || 'No page pinned';
      pinChip.textContent = anchor;
    }
  }

  function evictDistantPdfPages(centerPage) {
    const stage = $('paper-pdf-stage');
    if (!stage) return;
    for (const p of [...P.pdfRenderedPages]) {
      if (Math.abs(p - centerPage) <= 5) continue;
      cancelPdfPageTask(p);
      const slot = stage.querySelector(`.pdf-page-slot[data-page="${p}"]`);
      if (slot) {
        const c = slot.querySelector('canvas');
        if (c) { c.width = 0; c.height = 0; c.remove(); }
        const tl = slot.querySelector('.pdf-text-layer');
        if (tl) clear(tl);
        const al = slot.querySelector('.pdf-annot-layer');
        if (al) clear(al);
        const pill = slot.querySelector('.pdf-page-num-pill');
        if (pill) pill.hidden = false;
      }
      P.pdfRenderedPages.delete(p);
    }
  }

  function applyPdfZoomAndResize() {
    const stage = $('paper-pdf-stage');
    const doc = P.pdfDoc;
    if (!stage || !doc) return;
    const baseDims = P.pdfPageDims.get(1) || { width: 612, height: 792 };
    const prevTopRatio = stage.scrollHeight > 0 ? stage.scrollTop / stage.scrollHeight : 0;
    const nextScale = computePdfScale(baseDims.width, baseDims.height, stage);
    P.pdfResolvedScale = nextScale;
    const total = doc.numPages || 1;
    for (let i = 1; i <= total; i += 1) {
      const d = P.pdfPageDims.get(i) || baseDims;
      const slot = stage.querySelector(`.pdf-page-slot[data-page="${i}"]`);
      if (!slot) continue;
      slot.style.width = `${Math.floor(d.width * nextScale)}px`;
      slot.style.height = `${Math.floor(d.height * nextScale)}px`;
    }
    if (stage.scrollHeight > 0) stage.scrollTop = Math.round(prevTopRatio * stage.scrollHeight);
    for (const p of [...P.pdfRenderedPages]) {
      cancelPdfPageTask(p);
    }
    P.pdfRenderedPages.clear();
    updatePdfToolbarControls();
    renderVisiblePdfPages();
  }

  function findMostVisiblePdfPage() {
    const stage = $('paper-pdf-stage');
    if (!stage) return pinnedPage() || 1;
    const targetY = (stage.scrollTop || 0) + Math.min(180, (stage.clientHeight || 600) * 0.25);
    let best = 1;
    let bestDist = Infinity;
    const slots = stage.querySelectorAll('.pdf-page-slot');
    for (const s of slots) {
      const top = s.offsetTop || 0;
      const hPx = s.offsetHeight || 0;
      const p = parseInt(s.dataset.page, 10) || 1;
      if (targetY >= top && targetY <= top + hPx) return p;
      const dist = Math.abs(top - targetY);
      if (dist < bestDist) { bestDist = dist; best = p; }
    }
    return best;
  }

  function renderVisiblePdfPages() {
    const stage = $('paper-pdf-stage');
    if (!stage || !P.pdfDoc) return;
    const center = findMostVisiblePdfPage();
    const total = P.pdfDoc.numPages || 1;
    const start = Math.max(1, center - 2);
    const end = Math.min(total, center + 3);
    for (let p = start; p <= end; p += 1) {
      if (!P.pdfRenderedPages.has(p) && !P.pdfRenderTasks.has(p)) renderPdfPageSlot(p);
    }
    evictDistantPdfPages(center);
  }

  function scrollToPdfPage(pageNum, { behavior } = {}) {
    const total = P.pdfNumPages || (P.pdfDoc && P.pdfDoc.numPages) || 1;
    const target = Math.max(1, Math.min(total, parseInt(pageNum, 10) || 1));
    const stage = $('paper-pdf-stage');
    if (!stage) return;
    const slot = stage.querySelector(`.pdf-page-slot[data-page="${target}"]`);
    if (slot) {
      const top = Math.max(0, (slot.offsetTop || 0) - 8);
      if (typeof stage.scrollTo === 'function') {
        stage.scrollTo({ top, behavior: behavior || (REDUCED_MOTION.matches ? 'auto' : 'smooth') });
      } else {
        stage.scrollTop = top;
      }
    }
    if (!P.pdfRenderedPages.has(target)) renderPdfPageSlot(target);
    evictDistantPdfPages(target);
    updatePdfToolbarControls();
  }

  function applyFindHighlightsOnPage(pageNum) {
    const stage = $('paper-pdf-stage');
    if (!stage) return;
    const tl = stage.querySelector(`.pdf-page-slot[data-page="${pageNum}"] .pdf-text-layer`);
    if (!tl) return;
    const q = (P.pdfFindQuery || '').trim().toLowerCase();
    for (const sp of tl.querySelectorAll('span')) {
      sp.classList.remove('pdf-find-hit', 'is-current');
      if (!q) continue;
      const txt = (sp.textContent || '').toLowerCase();
      if (txt && txt.includes(q)) {
        sp.classList.add('pdf-find-hit');
        const curMatch = P.pdfFindMatches[P.pdfFindIndex];
        if (curMatch && curMatch.page === pageNum) sp.classList.add('is-current');
      }
    }
  }

  async function renderPdfPageAnnotations(doc, page, viewport, annotEl) {
    if (!annotEl || typeof page.getAnnotations !== 'function') return;
    try {
      const annots = await page.getAnnotations();
      if (!Array.isArray(annots) || !annots.length) return;
      clear(annotEl);
      for (const a of annots) {
        if (!a || a.subtype !== 'Link' || !Array.isArray(a.rect) || a.rect.length < 4) continue;
        const rect = viewport.convertToViewportRectangle ? viewport.convertToViewportRectangle(a.rect) : null;
        if (!rect) continue;
        const left = Math.min(rect[0], rect[2]);
        const top = Math.min(rect[1], rect[3]);
        const w = Math.abs(rect[2] - rect[0]);
        const hPx = Math.abs(rect[3] - rect[1]);
        if (w < 2 || hPx < 2) continue;
        const style = `left:${left.toFixed(1)}px;top:${top.toFixed(1)}px;width:${w.toFixed(1)}px;height:${hPx.toFixed(1)}px;`;
        if (a.url && /^https?:\/\//i.test(a.url)) {
          add(annotEl, h('a', {
            class: 'pdf-annot-link', href: a.url, target: '_blank', rel: 'noopener noreferrer',
            title: a.url, style,
            onclick: (e) => {
              const bridge = window.sidecar || sc;
              if (bridge && bridge.ui && typeof bridge.ui.openExternal === 'function') {
                e.preventDefault();
                bridge.ui.openExternal(a.url);
              }
            },
          }));
        } else if (a.dest) {
          add(annotEl, h('button', {
            type: 'button', class: 'pdf-annot-link', 'aria-label': 'Jump to internal PDF link', style,
            onclick: async () => {
              const p = await resolvePdfDestPage(doc, a.dest);
              if (p) {
                P.pin.page = p;
                scrollToPdfPage(p);
                updatePaperProgress({ current_page: p }, { fromPin: true });
              }
            },
          }));
        }
      }
    } catch { /* annotations are optional */ }
  }

  async function resolvePdfDestPage(doc, dest) {
    if (!doc || !dest) return null;
    try {
      let arr = dest;
      if (typeof dest === 'string' && typeof doc.getDestination === 'function') {
        arr = await doc.getDestination(dest);
      }
      if (!Array.isArray(arr) || !arr[0]) return null;
      if (typeof arr[0] === 'number') return arr[0] + 1;
      if (typeof doc.getPageIndex === 'function') {
        return (await doc.getPageIndex(arr[0])) + 1;
      }
    } catch { /* ignore */ }
    return null;
  }

  async function renderPdfPageSlot(pageNum) {
    const doc = P.pdfDoc;
    const stage = $('paper-pdf-stage');
    if (!doc || !stage || P.pdfViewMode === 'native' || P.pdfCanvasError) return;
    const slot = stage.querySelector(`.pdf-page-slot[data-page="${pageNum}"]`);
    if (!slot) return;
    cancelPdfPageTask(pageNum);
    const paperId = P.activeId;
    const pGen = P.paperGen;
    const rGen = P.pdfRenderGen;
    const taskRecord = { canvasTask: null, textTask: null };
    P.pdfRenderTasks.set(pageNum, taskRecord);
    try {
      const page = await doc.getPage(pageNum);
      if (P.pdfRenderGen !== rGen || P.activeId !== paperId || P.paperGen !== pGen || P.pdfDoc !== doc) return;
      const baseVp = page.getViewport({ scale: 1 });
      const prevDims = P.pdfPageDims.get(pageNum);
      P.pdfPageDims.set(pageNum, { width: baseVp.width, height: baseVp.height });
      const scale = P.pdfResolvedScale || computePdfScale(baseVp.width, baseVp.height, stage);
      const viewport = page.getViewport({ scale });
      const cssW = Math.floor(viewport.width);
      const cssH = Math.floor(viewport.height);
      if (!prevDims || Math.abs(prevDims.width - baseVp.width) > 1 || Math.abs(prevDims.height - baseVp.height) > 1) {
        slot.style.width = `${cssW}px`;
        slot.style.height = `${cssH}px`;
      } else {
        slot.style.width = `${cssW}px`;
        slot.style.height = `${cssH}px`;
      }
      const maxAreaScale = Math.sqrt(16_000_000 / Math.max(1, viewport.width * viewport.height));
      const maxDimScale = 4096 / Math.max(1, viewport.width, viewport.height);
      const outputScale = Math.max(1, Math.min(window.devicePixelRatio || 1, maxAreaScale, maxDimScale));

      let canvas = slot.querySelector('canvas');
      if (!canvas) {
        canvas = document.createElement('canvas');
        slot.prepend(canvas);
      }
      canvas.width = Math.floor(viewport.width * outputScale);
      canvas.height = Math.floor(viewport.height * outputScale);
      canvas.style.width = `${cssW}px`;
      canvas.style.height = `${cssH}px`;
      const ctx = canvas.getContext('2d');
      const renderParams = {
        canvasContext: ctx,
        viewport,
        ...(outputScale !== 1 ? { transform: [outputScale, 0, 0, outputScale, 0, 0] } : {}),
      };
      const canvasTask = page.render(renderParams);
      taskRecord.canvasTask = canvasTask;
      await canvasTask.promise;
      if (P.pdfRenderGen !== rGen || P.activeId !== paperId || P.paperGen !== pGen || P.pdfDoc !== doc) return;

      const pill = slot.querySelector('.pdf-page-num-pill');
      if (pill) pill.hidden = true;
      P.pdfRenderedPages.add(pageNum);

      // Selectable text layer (PDF.js v3.4.120).
      const textLayer = slot.querySelector('.pdf-text-layer');
      if (textLayer && window.pdfjsLib && typeof window.pdfjsLib.renderTextLayer === 'function') {
        clear(textLayer);
        textLayer.style.setProperty('--scale-factor', String(viewport.scale));
        textLayer.style.width = `${cssW}px`;
        textLayer.style.height = `${cssH}px`;
        try {
          const textContentSource = typeof page.streamTextContent === 'function'
            ? page.streamTextContent()
            : await page.getTextContent();
          const tTask = window.pdfjsLib.renderTextLayer({
            textContentSource,
            container: textLayer,
            viewport,
            textDivs: [],
          });
          taskRecord.textTask = tTask;
          if (tTask && tTask.promise) await tTask.promise;
        } catch { /* cancelled or optional text layer error */ }
      }
      applyFindHighlightsOnPage(pageNum);

      const annotLayer = slot.querySelector('.pdf-annot-layer');
      if (annotLayer) renderPdfPageAnnotations(doc, page, viewport, annotLayer);
    } catch (e) {
      if (e && (e.name === 'RenderingCancelledException' || /cancel/i.test(String(e.message || '')))) return;
      if (P.pdfRenderGen !== rGen || P.activeId !== paperId || P.paperGen !== pGen) return;
      P.pdfCanvasError = 'Canvas PDF renderer unavailable; using built-in viewer.';
      renderPaperPdf();
    } finally {
      if (P.pdfRenderTasks.get(pageNum) === taskRecord) P.pdfRenderTasks.delete(pageNum);
    }
  }

  async function loadPdfOutline(doc) {
    if (!doc || typeof doc.getOutline !== 'function') { P.pdfOutline = []; return; }
    try {
      const raw = await doc.getOutline();
      const flat = [];
      const walk = (items, lvl) => {
        if (!Array.isArray(items) || lvl > 3) return;
        for (const it of items) {
          if (!it || typeof it.title !== 'string') continue;
          flat.push({ title: it.title.trim() || 'Untitled', dest: it.dest || null, url: it.url || null, level: lvl });
          if (Array.isArray(it.items) && it.items.length) walk(it.items, lvl + 1);
          if (flat.length >= 250) break;
        }
      };
      walk(raw || [], 0);
      P.pdfOutline = flat;
    } catch {
      P.pdfOutline = [];
    }
    if (P.pdfOutlineOpen) renderPdfOutlineDrawer();
  }

  function renderPdfOutlineDrawer() {
    const drawer = $('paper-pdf-outline-drawer');
    if (!drawer) return;
    drawer.hidden = !P.pdfOutlineOpen;
    if (!P.pdfOutlineOpen) return;
    const doc = P.pdfDoc;
    const pdfItems = Array.isArray(P.pdfOutline) ? P.pdfOutline : [];
    const secItems = (P.paper && Array.isArray(P.paper.sections)) ? P.paper.sections : [];
    const head = h('div', { class: 'pdf-outline-head' },
      h('span', null, 'Contents'),
      h('span', { class: 'spacer' }),
      h('button', { type: 'button', class: 'btn btn-small btn-ghost', 'aria-label': 'Close outline', onclick: () => { P.pdfOutlineOpen = false; renderPdfOutlineDrawer(); } }, '×'));
    const list = [];
    if (pdfItems.length) {
      for (const it of pdfItems) {
        list.push(h('button', {
          type: 'button', class: 'pdf-outline-item', style: `--lvl:${it.level}`,
          onclick: async () => {
            if (it.dest && doc) {
              const p = await resolvePdfDestPage(doc, it.dest);
              if (p) {
                P.pin.page = p;
                scrollToPdfPage(p);
                updatePaperProgress({ current_page: p }, { fromPin: true });
              }
            }
          },
        }, it.title));
      }
    } else if (secItems.length) {
      for (const s of secItems) {
        list.push(h('button', {
          type: 'button', class: 'pdf-outline-item', style: '--lvl:0',
          onclick: () => {
            P.pin.section = s.title || s.section_id;
            P.activeSectionId = s.section_id;
            if (Number.isInteger(s.page) && s.page >= 1) {
              P.pin.page = s.page;
              scrollToPdfPage(s.page);
              updatePaperProgress({ current_page: s.page }, { fromPin: true });
            }
            renderPaperBrief();
            renderPaperPinboard();
          },
        }, `${s.page ? `p.${s.page} · ` : ''}${s.title}`));
      }
    } else {
      list.push(h('p', { class: 'muted small', style: 'padding:6px 4px' }, 'No table of contents found in this PDF.'));
    }
    add(clear(drawer), head, list);
  }

  async function runPdfFind(query, { jumpDir = 0 } = {}) {
    const q = String(query || '').trim();
    if (q !== P.pdfFindQuery) {
      P.pdfFindQuery = q;
      P.pdfFindMatches = [];
      P.pdfFindIndex = -1;
      if (!q) {
        for (const p of P.pdfRenderedPages) applyFindHighlightsOnPage(p);
        updatePdfToolbarControls();
        return;
      }
      const doc = P.pdfDoc;
      if (!doc) return;
      const needle = q.toLowerCase();
      const total = doc.numPages || 0;
      const paperId = P.activeId;
      for (let p = 1; p <= total; p += 1) {
        if (P.activeId !== paperId || P.pdfFindQuery !== q) return;
        let text = P.pdfTextCache.get(p);
        if (text === undefined) {
          try {
            const page = await doc.getPage(p);
            const tc = await page.getTextContent();
            text = (tc.items || []).map((it) => it.str || '').join(' ');
          } catch { text = ''; }
          P.pdfTextCache.set(p, text);
        }
        const hay = text.toLowerCase();
        let idx = hay.indexOf(needle);
        while (idx !== -1 && P.pdfFindMatches.length < 500) {
          P.pdfFindMatches.push({ page: p, index: idx });
          idx = hay.indexOf(needle, idx + needle.length);
        }
      }
      if (P.pdfFindMatches.length) P.pdfFindIndex = 0;
    } else if (P.pdfFindMatches.length && jumpDir !== 0) {
      P.pdfFindIndex = (P.pdfFindIndex + jumpDir + P.pdfFindMatches.length) % P.pdfFindMatches.length;
    }
    for (const p of P.pdfRenderedPages) applyFindHighlightsOnPage(p);
    if (P.pdfFindIndex >= 0 && P.pdfFindMatches[P.pdfFindIndex]) {
      const m = P.pdfFindMatches[P.pdfFindIndex];
      P.pin.page = m.page;
      scrollToPdfPage(m.page);
    }
    updatePdfToolbarControls();
  }

  function showPdfSelectionPopover(e) {
    removePdfSelPopover();
    if (typeof window.getSelection !== 'function') return;
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed) return;
    const text = String(sel.toString() || '').replace(/\s+/g, ' ').trim();
    if (text.length < 3) return;
    const anchorNode = sel.anchorNode;
    const anchorEl = anchorNode && anchorNode.nodeType === 1 ? anchorNode : anchorNode && anchorNode.parentElement;
    if (!anchorEl || typeof anchorEl.closest !== 'function' || !anchorEl.closest('.pdf-text-layer')) return;
    const pageSlot = anchorEl.closest('.pdf-page-slot');
    const pageNum = pageSlot ? parseInt(pageSlot.dataset.page, 10) || (pinnedPage() || 1) : (pinnedPage() || 1);
    const clipped = text.slice(0, 1200);
    const x = Math.max(12, Math.min((window.innerWidth || 1000) - 240, (e && e.clientX) || 160));
    const y = Math.max(12, Math.min((window.innerHeight || 700) - 48, ((e && e.clientY) || 120) - 42));
    const pop = h('div', { class: 'pdf-sel-popover', style: `left:${x}px;top:${y}px;`, role: 'toolbar', 'aria-label': 'Selection actions' },
      h('button', {
        type: 'button', class: 'btn btn-small btn-primary',
        onclick: () => {
          P.pin.quote = clipped;
          P.pin.page = pageNum;
          P.pdfPinOpen = true;
          updatePaperProgress({ current_page: pageNum }, { fromPin: true });
          renderPaperPinboard();
          updatePdfToolbarControls();
          removePdfSelPopover();
        },
      }, 'Pin quote'),
      h('button', {
        type: 'button', class: 'btn btn-small',
        onclick: () => {
          P.pin.quote = clipped;
          P.pin.page = pageNum;
          P.tab = 'probe';
          setPaperSideOpen(true);
          renderPaperPinboard();
          renderPaperSidebar();
          updatePdfToolbarControls();
          const pt = $('paper-probe-text');
          if (pt && typeof pt.focus === 'function') pt.focus();
          removePdfSelPopover();
        },
      }, 'Probe'),
      h('button', {
        type: 'button', class: 'btn btn-small btn-ghost',
        onclick: async () => {
          toast(await copyText(clipped) ? 'Copied passage.' : 'Copy failed.');
          removePdfSelPopover();
        },
      }, 'Copy'));
    if (document.body) document.body.appendChild(pop);
  }

  function handlePaperKeydown(e) {
    if (S.layout !== 'papers' || !P.paper) return;
    if (e.key === 'Escape') {
      removePdfSelPopover();
      if (P.pdfFindOpen) { P.pdfFindOpen = false; P.pdfFindQuery = ''; renderPaperFindBar(); for (const p of P.pdfRenderedPages) applyFindHighlightsOnPage(p); updatePdfToolbarControls(); return; }
      if (P.pdfOutlineOpen) { P.pdfOutlineOpen = false; renderPdfOutlineDrawer(); return; }
      return;
    }
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'f') {
      if (P.pdfCached && supportsCanvasPdf() && P.pdfViewMode !== 'native' && !P.pdfCanvasError) {
        e.preventDefault();
        P.pdfFindOpen = true;
        renderPaperFindBar();
        const fi = $('paper-pdf-find-input');
        if (fi && typeof fi.focus === 'function') fi.focus();
      }
      return;
    }
    const tgt = e.target;
    const tag = tgt && tgt.tagName ? tgt.tagName.toLowerCase() : '';
    if (tag === 'input' || tag === 'textarea' || tag === 'select' || (tgt && tgt.isContentEditable)) return;
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    if (e.key === '\\') { e.preventDefault(); setPaperSideOpen(!P.pdfSideOpen); return; }
    if (!P.pdfCached || P.pdfViewMode === 'native' || P.pdfCanvasError || !P.pdfDoc) return;
    if (e.key === 'j') { e.preventDefault(); const n = Math.min(P.pdfNumPages || 1, (pinnedPage() || 1) + 1); P.pin.page = n; scrollToPdfPage(n); updatePaperProgress({ current_page: n }, { fromPin: true }); }
    else if (e.key === 'k') { e.preventDefault(); const n = Math.max(1, (pinnedPage() || 1) - 1); P.pin.page = n; scrollToPdfPage(n); updatePaperProgress({ current_page: n }, { fromPin: true }); }
    else if (e.key === '+' || e.key === '=') { e.preventDefault(); stepPdfZoom(1); }
    else if (e.key === '-') { e.preventDefault(); stepPdfZoom(-1); }
    else if (e.key === '0') { e.preventDefault(); setPdfZoomMode('fit-width'); }
  }

  function renderPaperFindBar() {
    const bar = $('paper-pdf-find-bar');
    if (!bar) return;
    bar.hidden = !P.pdfFindOpen;
    if (!P.pdfFindOpen) return;
    const inp = h('input', {
      type: 'search', id: 'paper-pdf-find-input', placeholder: 'Find in paper…', 'aria-label': 'Find text in PDF',
      value: P.pdfFindQuery || '',
      oninput: (e) => { P.pdfFindQuery = ''; runPdfFind(e.target.value); },
      onkeydown: (e) => {
        if (e.key === 'Enter') { e.preventDefault(); runPdfFind(inp.value, { jumpDir: e.shiftKey ? -1 : 1 }); }
        if (e.key === 'Escape') { P.pdfFindOpen = false; P.pdfFindQuery = ''; renderPaperFindBar(); for (const p of P.pdfRenderedPages) applyFindHighlightsOnPage(p); updatePdfToolbarControls(); }
      },
    });
    add(clear(bar),
      inp,
      h('span', { class: 'muted small kbd-time', id: 'paper-pdf-find-count' },
        P.pdfFindQuery ? (P.pdfFindMatches.length ? `${P.pdfFindIndex + 1} / ${P.pdfFindMatches.length}` : '0 / 0') : ''),
      h('button', { type: 'button', class: 'btn btn-small btn-ghost', 'aria-label': 'Previous match', onclick: () => runPdfFind(inp.value, { jumpDir: -1 }) }, '↑'),
      h('button', { type: 'button', class: 'btn btn-small btn-ghost', 'aria-label': 'Next match', onclick: () => runPdfFind(inp.value, { jumpDir: 1 }) }, '↓'),
      h('button', { type: 'button', class: 'btn btn-small btn-ghost', 'aria-label': 'Close find', onclick: () => { P.pdfFindOpen = false; P.pdfFindQuery = ''; renderPaperFindBar(); for (const p of P.pdfRenderedPages) applyFindHighlightsOnPage(p); updatePdfToolbarControls(); } }, '×'));
  }

  async function mountPdfCanvasViewer(paperId, targetPage) {
    if (!P.pdfBytes || !supportsCanvasPdf()) return;
    const stage = $('paper-pdf-stage');
    if (!stage) return;
    const rGen = ++P.pdfRenderGen;
    const pGen = P.paperGen;
    const statusEl = $('paper-pdf-canvas-status');
    if (statusEl) { statusEl.hidden = false; statusEl.textContent = 'Loading document…'; }
    try {
      const pdfjsLib = await ensurePdfJs();
      if (P.pdfRenderGen !== rGen || P.activeId !== paperId || P.paperGen !== pGen) return;
      let doc = P.pdfDocPaperId === paperId ? P.pdfDoc : null;
      if (!doc) {
        const docOpts = {
          data: P.pdfBytes.slice(),
          cMapUrl: `${PDFJS_BASE}/cmaps/`,
          cMapPacked: true,
          standardFontDataUrl: `${PDFJS_BASE}/standard_fonts/`,
          isEvalSupported: false,
        };
        try {
          doc = await pdfjsLib.getDocument(docOpts).promise;
        } catch {
          doc = await pdfjsLib.getDocument({ ...docOpts, data: P.pdfBytes.slice(), disableWorker: true }).promise;
        }
        if (P.pdfRenderGen !== rGen || P.activeId !== paperId || P.paperGen !== pGen) {
          try { if (typeof doc.cleanup === 'function') doc.cleanup(); } catch { /* ignore */ }
          try { if (typeof doc.destroy === 'function') doc.destroy(); } catch { /* ignore */ }
          return;
        }
        P.pdfDoc = doc;
        P.pdfDocPaperId = paperId;
        P.pdfNumPages = doc.numPages || 1;
        if (P.paper && P.paper.reading_progress && P.paper.reading_progress.total_pages == null) {
          updatePaperProgress({ total_pages: doc.numPages });
        }
        loadPdfOutline(doc);
      }

      const firstPage = await doc.getPage(1);
      if (P.pdfRenderGen !== rGen || P.activeId !== paperId || P.paperGen !== pGen) return;
      const baseVp = firstPage.getViewport({ scale: 1 });
      const baseDims = { width: baseVp.width, height: baseVp.height };
      P.pdfPageDims.set(1, baseDims);
      const scale = computePdfScale(baseDims.width, baseDims.height, stage);
      P.pdfResolvedScale = scale;
      const total = doc.numPages || 1;

      clear(stage);
      const slots = [];
      for (let i = 1; i <= total; i += 1) {
        const d = P.pdfPageDims.get(i) || baseDims;
        slots.push(h('div', {
          class: 'pdf-page-slot',
          dataset: { page: String(i) },
          style: `width:${Math.floor(d.width * scale)}px;height:${Math.floor(d.height * scale)}px;`,
        }, h('span', { class: 'pdf-page-num-pill' }, `${i} / ${total}`)));
      }
      add(stage, slots);
      P.pdfStagePaperId = paperId;
      P.pdfStageDoc = doc;
      P.pdfRenderedPages.clear();

      if (typeof IntersectionObserver === 'function') {
        if (P.pdfIO) { try { P.pdfIO.disconnect(); } catch { /* ignore */ } }
        P.pdfIO = new IntersectionObserver((entries) => {
          for (const entry of entries) {
            if (!entry.isIntersecting) continue;
            const p = parseInt(entry.target.dataset.page, 10);
            if (p >= 1 && !P.pdfRenderedPages.has(p) && !P.pdfRenderTasks.has(p)) renderPdfPageSlot(p);
          }
        }, { root: stage, rootMargin: '900px 0px' });
        for (const s of slots) P.pdfIO.observe(s);
      }
      if (typeof ResizeObserver === 'function') {
        if (P.pdfRO) { try { P.pdfRO.disconnect(); } catch { /* ignore */ } }
        P.pdfRO = new ResizeObserver(() => {
          if (P.pdfScale !== 'fit-width' && P.pdfScale !== 'fit-page' && P.pdfScale !== 'fit') return;
          if (P.pdfResizeTimer) window.clearTimeout(P.pdfResizeTimer);
          P.pdfResizeTimer = window.setTimeout(() => { applyPdfZoomAndResize(); }, 120);
        });
        P.pdfRO.observe(stage);
      }

      stage.addEventListener('scroll', () => {
        if (P.pdfScrollTimer) window.clearTimeout(P.pdfScrollTimer);
        P.pdfScrollTimer = window.setTimeout(() => {
          const vis = findMostVisiblePdfPage();
          if (vis !== P.pin.page) {
            P.pin.page = vis;
            updatePdfToolbarControls();
            if (P.pdfProgressTimer) window.clearTimeout(P.pdfProgressTimer);
            P.pdfProgressTimer = window.setTimeout(() => { updatePaperProgress({ current_page: vis }, { fromPin: true }); }, 800);
          }
          renderVisiblePdfPages();
        }, 150);
      });
      stage.addEventListener('mouseup', showPdfSelectionPopover);

      if (statusEl) statusEl.hidden = true;
      updatePdfToolbarControls();
      if (targetPage > 1) scrollToPdfPage(targetPage, { behavior: 'auto' });
      else renderVisiblePdfPages();
    } catch {
      if (P.pdfRenderGen !== rGen || P.activeId !== paperId || P.paperGen !== pGen) return;
      P.pdfCanvasError = 'Canvas PDF renderer unavailable; using built-in viewer.';
      renderPaperPdf();
    }
  }

  function buildPaperPageInputs(paper) {
    const prog = (paper && paper.reading_progress) || {};
    const pg = pinnedPage();
    const pageIn = h('input', {
      type: 'number', id: 'paper-page', class: 'paper-page-in', min: '1', max: '100000', placeholder: '—',
      'aria-label': 'Current page', value: pg !== null ? String(pg) : '', dataset: { fk: 'paper-page' },
      onchange: (e) => {
        const raw = e.target.value.trim();
        if (!raw) {
          P.pin.page = null;
          updatePdfToolbarControls();
          if (!($('paper-pdf-stage') && P.pdfDoc && P.pdfViewMode !== 'native' && !P.pdfCanvasError)) {
            renderPaperPdf();
          }
          renderPaperPinboard();
          renderPaperSidebar();
          return;
        }
        const n = parseInt(raw, 10);
        if (!Number.isInteger(n) || n < 1 || n > 100000) {
          const prev = pinnedPage();
          e.target.value = prev !== null ? String(prev) : '';
          return;
        }
        P.pin.page = n;
        e.target.value = String(n);
        syncPdfFramePage(true);
        updatePaperProgress({ current_page: n }, { fromPin: true });
        if (!($('paper-pdf-stage') && P.pdfDoc && P.pdfViewMode !== 'native' && !P.pdfCanvasError)) {
          renderPaperPdf();
        }
        renderPaperPinboard();
        renderPaperSidebar();
      },
    });
    const totalPagesIn = h('input', {
      type: 'number', id: 'paper-total-pages', class: 'paper-page-in', min: '1', max: '100000', placeholder: 'total',
      'aria-label': 'Total pages', value: prog.total_pages != null ? String(prog.total_pages) : '', dataset: { fk: 'paper-total-pages' },
      onchange: (e) => {
        const raw = e.target.value.trim();
        if (!raw) { updatePaperProgress({ total_pages: null }); return; }
        const n = parseInt(raw, 10);
        if (!Number.isInteger(n) || n < 1 || n > 100000) {
          const cur = P.paper && P.paper.reading_progress && P.paper.reading_progress.total_pages;
          e.target.value = cur != null ? String(cur) : '';
          return;
        }
        e.target.value = String(n);
        updatePaperProgress({ total_pages: n });
      },
    });
    return { pageIn, totalPagesIn };
  }

  function renderPaperPdf() {
    const slot = $('paper-pdf-slot');
    if (!slot) return;
    const paper = P.paper;
    if (!paper) { clear(slot); return; }
    if (paper.kind === 'image') {
      add(clear(slot), h('div', { class: 'notice', style: 'margin:8px' }, 'A picture added in the app. Open it there to see it.'));
      return;
    }
    const makeUploadBtn = (id, label, cls = 'btn btn-small file-btn') => {
      const inp = h('input', {
        type: 'file', id, accept: 'application/pdf,.pdf', 'aria-label': label,
        onchange: (e) => { const f = e.target.files && e.target.files[0]; if (f) uploadPdfFile(f, paper.paper_id); },
      });
      return h('label', { class: cls }, h('span', null, label), inp);
    };
    const fs = P.fetchStatus;
    const warn = fs && (fs.pdf === 'failed' || fs.metadata === 'failed')
      ? h('div', { class: 'notice', dataset: { tone: 'warn' }, style: 'margin:8px' },
        fs.manual_hint || 'Automatic download was blocked or unavailable. You can upload a local .pdf file below or continue studying from metadata.')
      : null;

    const pg = pinnedPage();
    const targetPage = pg || 1;
    const canFetch = Boolean(paper.pdf_url || paper.arxiv_id);
    const useCanvas = P.pdfCached && supportsCanvasPdf() && Boolean(P.pdfBytes) && P.pdfViewMode !== 'native' && !P.pdfCanvasError;
    const showModeToggle = P.pdfCached && supportsCanvasPdf() && Boolean(P.pdfBytes) && !P.pdfCanvasError;
    const totalPages = P.pdfNumPages || (paper.reading_progress && paper.reading_progress.total_pages) || null;
    const frameBase = nativePdfFrameBaseUrl();

    // Reuse active canvas stage without tearing it down on unrelated re-renders.
    if (useCanvas && P.pdfStagePaperId === paper.paper_id && $('paper-pdf-stage') && P.pdfDocPaperId === paper.paper_id && !P.pdfLoading && !P.pdfFetching) {
      updatePdfToolbarControls();
      return;
    }

    const { pageIn, totalPagesIn } = buildPaperPageInputs(paper);
    const pdfMoreMenu = h('details', { class: 'paper-more-menu', id: 'paper-pdf-more' },
      h('summary', { class: 'btn btn-small btn-ghost', title: 'PDF options', 'aria-label': 'PDF options' }, '⋯'),
      h('div', { class: 'paper-more-pop' },
        showModeToggle ? h('button', {
          type: 'button', class: 'btn btn-small btn-ghost', id: 'paper-pdf-mode-toggle',
          onclick: () => { P.pdfViewMode = P.pdfViewMode === 'native' ? 'canvas' : 'native'; if (P.pdfViewMode === 'native') pausePdfCanvas(); renderPaperPdf(); },
        }, useCanvas ? 'Switch to native viewer' : 'Switch to canvas viewer') : null,
        P.pdfCached && P.pdfTicketUrl ? extLink(P.pdfTicketUrl, 'Open local ↗', 'btn btn-small btn-ghost') : null,
        paper.pdf_url ? extLink(paper.pdf_url, 'Open PDF ↗', 'btn btn-small btn-ghost') : null,
        makeUploadBtn('paper-upload-input', P.pdfCached ? 'Replace .pdf' : 'Upload local .pdf', 'btn btn-small btn-ghost file-btn'),
        P.pdfCached ? h('button', {
          type: 'button', class: 'btn btn-small btn-ghost btn-danger', id: 'paper-pdf-delete', dataset: { fk: 'paper-pdf-delete' },
          onclick: () => deletePaperPdf(paper.paper_id),
        }, 'Delete PDF') : null));

    const goPage = (nextPg) => {
      const total = P.pdfNumPages || totalPages || 9999;
      const clamped = Math.max(1, Math.min(total, nextPg));
      P.pin.page = clamped;
      updatePaperProgress({ current_page: clamped }, { fromPin: true });
      if (useCanvas) scrollToPdfPage(clamped);
      else syncPdfFramePage(true);
      updatePdfToolbarControls();
      renderPaperPinboard();
    };

    const head = h('div', { class: 'paper-pdf-head' },
      h('div', { class: 'pdf-tool-group' },
        (useCanvas || (paper.sections && paper.sections.length)) ? h('button', {
          type: 'button', class: 'btn btn-small btn-ghost', id: 'paper-pdf-outline-btn',
          'aria-pressed': String(P.pdfOutlineOpen), title: 'Table of contents',
          onclick: () => { P.pdfOutlineOpen = !P.pdfOutlineOpen; renderPdfOutlineDrawer(); const ob = $('paper-pdf-outline-btn'); if (ob) ob.setAttribute('aria-pressed', String(P.pdfOutlineOpen)); },
        }, 'TOC') : null,
        h('button', { type: 'button', class: 'btn btn-small btn-ghost', id: 'paper-pdf-prev', 'aria-label': 'Previous page', disabled: targetPage <= 1, onclick: () => goPage((pinnedPage() || 1) - 1) }, '‹'),
        pageIn,
        h('span', { class: 'muted small' }, '/'),
        totalPagesIn,
        h('button', { type: 'button', class: 'btn btn-small btn-ghost', id: 'paper-pdf-next', 'aria-label': 'Next page', disabled: Boolean(totalPages && targetPage >= totalPages), onclick: () => goPage((pinnedPage() || 1) + 1) }, '›')),
      useCanvas ? [
        h('span', { class: 'pdf-tool-sep', 'aria-hidden': 'true' }),
        h('div', { class: 'pdf-tool-group' },
          h('button', { type: 'button', class: 'btn btn-small btn-ghost', 'aria-label': 'Zoom out', onclick: () => stepPdfZoom(-1) }, '−'),
          h('span', { class: 'small muted kbd-time', id: 'paper-pdf-zoom-label' }, `${Math.round((P.pdfResolvedScale || 1) * 100)}%`),
          h('button', { type: 'button', class: 'btn btn-small btn-ghost', 'aria-label': 'Zoom in', onclick: () => stepPdfZoom(1) }, '+'),
          h('button', { type: 'button', class: 'btn btn-small btn-ghost', id: 'paper-pdf-fit-width', 'aria-pressed': String(P.pdfScale === 'fit-width' || P.pdfScale === 'fit'), onclick: () => setPdfZoomMode('fit-width') }, 'Fit W'),
          h('button', { type: 'button', class: 'btn btn-small btn-ghost', id: 'paper-pdf-fit-page', 'aria-pressed': String(P.pdfScale === 'fit-page'), onclick: () => setPdfZoomMode('fit-page') }, 'Fit P')),
      ] : null,
      h('span', { class: 'spacer' }),
      useCanvas ? h('button', {
        type: 'button', class: 'btn btn-small btn-ghost', id: 'paper-pdf-find-btn', title: 'Find in paper (Cmd/Ctrl+F)',
        'aria-pressed': String(P.pdfFindOpen),
        onclick: () => {
          P.pdfFindOpen = !P.pdfFindOpen;
          renderPaperFindBar();
          const fb = $('paper-pdf-find-btn');
          if (fb) fb.setAttribute('aria-pressed', String(P.pdfFindOpen));
          if (P.pdfFindOpen) { const fi = $('paper-pdf-find-input'); if (fi && typeof fi.focus === 'function') fi.focus(); }
        },
      }, 'Find') : null,
      !P.pdfCached && canFetch ? h('button', {
        type: 'button', class: 'btn btn-small btn-primary', id: 'paper-pdf-fetch', disabled: P.pdfFetching,
        dataset: { fk: 'paper-pdf-fetch' },
        onclick: () => fetchPaperPdf(paper.paper_id),
      }, P.pdfFetching ? 'Fetching…' : 'Fetch PDF') : null,
      pdfMoreMenu);

    const existingFrame = $('paper-pdf-frame');
    const wantedSrc = frameBase ? `${frameBase}#page=${targetPage}` : null;
    if (!useCanvas && P.pdfCached && frameBase && !P.pdfLoading && !P.pdfFetching && existingFrame && existingFrame.dataset.paperId === paper.paper_id && (existingFrame.dataset.blobUrl === (P.pdfBlobUrl || frameBase))) {
      const oldHead = slot.querySelector('.paper-pdf-head');
      if (oldHead) slot.removeChild(oldHead);
      slot.prepend(head);
      setPdfFrameSrc(existingFrame, frameBase, targetPage);
      return;
    }

    clear(slot);
    add(slot, head, warn);
    if (P.pdfFetching) {
      add(slot, h('div', { class: 'paper-pdf-empty' }, 'Fetching PDF from source…'));
    } else if (P.pdfLoading) {
      add(slot, h('div', { class: 'paper-pdf-empty' }, 'Loading cached PDF…'));
    } else if (useCanvas) {
      const findBar = h('div', { class: 'pdf-find-bar', id: 'paper-pdf-find-bar', hidden: !P.pdfFindOpen });
      const outlineDrawer = h('aside', { class: 'pdf-outline-drawer', id: 'paper-pdf-outline-drawer', hidden: !P.pdfOutlineOpen, 'aria-label': 'PDF Table of Contents' });
      const statusEl = h('div', { class: 'pdf-canvas-status muted small', id: 'paper-pdf-canvas-status', hidden: true });
      const stage = h('div', { class: 'pdf-canvas-stage', id: 'paper-pdf-stage' });
      add(slot, findBar, h('div', { class: 'pdf-body' }, outlineDrawer, statusEl, stage));
      renderPaperFindBar();
      renderPdfOutlineDrawer();
      mountPdfCanvasViewer(paper.paper_id, targetPage);
    } else if (P.pdfCached && frameBase) {
      add(slot, h('iframe', {
        id: 'paper-pdf-frame', class: 'pdf-frame', title: 'PDF Viewer',
        src: wantedSrc, dataset: { paperId: paper.paper_id, blobUrl: P.pdfBlobUrl || frameBase, page: String(targetPage) },
      }));
    } else {
      add(slot, h('div', { class: 'paper-pdf-empty' },
        h('p', null, P.pdfError || (canFetch ? 'No local PDF cached yet. Fetch it automatically or upload a local .pdf file.' : 'No local PDF cached yet. Upload a local .pdf file to read it right here.')),
        h('div', { class: 'row', style: 'justify-content:center' },
          canFetch ? h('button', {
            type: 'button', class: 'btn btn-small btn-primary', id: 'paper-pdf-fetch-empty', disabled: P.pdfFetching,
            dataset: { fk: 'paper-pdf-fetch-empty' },
            onclick: () => fetchPaperPdf(paper.paper_id),
          }, P.pdfFetching ? 'Fetching…' : 'Fetch PDF') : null,
          makeUploadBtn('paper-upload-empty-input', 'Upload local .pdf'),
          paper.pdf_url ? extLink(paper.pdf_url, 'Open PDF ↗') : null)));
    }
  }

  function renderPaperSidebar() {
    const paper = P.paper;
    const tabs = $('paper-tabs');
    if (tabs) {
      for (const b of tabs.querySelectorAll('button')) {
        const on = b.dataset.ptab === P.tab;
        b.setAttribute('aria-selected', String(on));
        b.tabIndex = on ? 0 : -1;
      }
    }
    const pane = $('paper-pane');
    if (!pane || !paper) return;
    keepFocus(() => {
    clear(pane);

    if (P.tab === 'probe') {
      const pd = P.probeDraft;
      const ta = h('textarea', {
        id: 'paper-probe-text', rows: '3', maxlength: '4000',
        placeholder: 'Ask a question anchored to the current page, section, and quote…',
        'aria-label': 'Paper probe question', dataset: { fk: 'paper-probe-text' },
        oninput: (e) => { pd.text = e.target.value; },
      });
      ta.value = pd.text || '';
      const agentSel = buildAgentSelect({
        id: 'paper-probe-agent', cls: 'inline-select', value: pd.agent || defaultAskAgent(),
        fk: 'paper-probe-agent', ariaLabel: 'Agent for paper probe',
        onchange: (v) => { pd.agent = v; },
      });
      const newChatChk = h('input', {
        type: 'checkbox', id: 'paper-probe-new-chat', dataset: { fk: 'paper-probe-new-chat' }, checked: Boolean(pd.startNewChat),
        onchange: (e) => { pd.startNewChat = Boolean(e.target.checked); },
      });
      const sendProbe = async () => {
        if (pd.busy) return;
        const qText = ta.value.trim();
        if (!qText && pd.focus === 'general') { toast('Enter a question or pick a quick-probe focus.'); ta.focus(); return; }
        const paperId = paper.paper_id;
        const pGen = P.paperGen;
        pd.busy = true; renderPaperSidebar();
        const pg = pinnedPage();
        const chosenAgent = (agentSel.value || '').trim();
        try {
          const res = await api('/api/papers/probe', omitEmpty({
            paper_id: paperId,
            question_text: qText || undefined,
            page: pg !== null ? pg : undefined,
            section: P.pin.section.trim() || undefined,
            quote: P.pin.quote.trim() || undefined,
            focus: pd.focus || 'general',
            agent: chosenAgent || undefined,
            ...(pd.startNewChat ? { start_new_chat: true } : {}),
          }));
          if (P.activeId === paperId && P.paperGen === pGen && res.paper) P.paper = res.paper;
          pd.text = '';
          pd.focus = 'general';
          const ho = await handOffPromptEnvelope(res.prompt, {
            title: res.title || `Paper probe: ${paper.title}`,
            agent: chosenAgent,
            okMessage: 'Saved paper probe',
            seriesId: S.seriesId || undefined,
            start_new_chat: Boolean(pd.startNewChat),
          });
          if (P.activeId === paperId && P.paperGen === pGen) pd.lastPrompt = ho.handedOff ? null : res.prompt;
        } catch (e) {
          toast(errorText(e));
        } finally {
          pd.busy = false;
          renderPaperSidebar();
        }
      };
      const curPg = pinnedPage();
      const anchorText = [curPg !== null ? `p. ${curPg}` : '', P.pin.section.trim(), P.pin.quote.trim() ? `“${clipText(P.pin.quote.trim(), 60)}”` : ''].filter(Boolean).join(' · ') || 'Paper (general)';
      const probes = Array.isArray(paper.probes) ? [...paper.probes].reverse() : [];
      add(pane,
        h('div', { class: 'probe-chips', id: 'paper-probe-chips', role: 'group', 'aria-label': 'Quick probe focus' },
          PROBE_FOCUS_CHIPS.map(([id, label]) => h('button', {
            type: 'button', class: 'chip-btn', 'aria-pressed': String(pd.focus === id),
            dataset: { focus: id, fk: `pfocus-${id}` },
            onclick: () => { pd.focus = pd.focus === id ? 'general' : id; renderPaperSidebar(); },
          }, label))),
        h('div', { class: 'small muted' }, 'Anchored to: ', h('strong', null, anchorText)),
        ta,
        h('div', { class: 'row' },
          h('label', { class: 'muted small', for: 'paper-probe-agent' }, 'Agent:'),
          agentSel,
          h('label', { class: 'ask-new-chat' }, newChatChk, h('span', null, 'New chat'))),
        h('div', { class: 'row' },
          h('button', { type: 'button', class: 'btn btn-primary btn-small', id: 'paper-probe-send', disabled: pd.busy, dataset: { fk: 'paper-probe-send' }, onclick: sendProbe }, pd.busy ? 'Probing…' : 'Probe paper')),
        pd.lastPrompt ? promptPreviewBox(pd.lastPrompt, 'LEARNING_STUDIO_PAPER_PROBE_V1 prompt', () => { pd.lastPrompt = null; renderPaperSidebar(); }) : null,
        h('div', { style: 'display:grid;gap:6px' },
          h('div', { class: 'eyebrow' }, `Probe history (${probes.length})`),
          probes.length ? probes.map((pr) => h('div', { class: 'probe-item', dataset: { probeId: pr.probe_id || '' } },
            h('div', { class: 'row', style: 'gap:5px' },
              pr.focus ? h('span', { class: 'badge', dataset: { sev: 'primary' } }, pr.focus.replace(/_/g, ' ')) : null,
              pr.delivery_status ? h('span', {
                class: 'badge probe-delivery-badge',
                dataset: { sev: PROBE_DELIVERY_SEV[pr.delivery_status] || 'quiet', delivery: pr.delivery_status },
                title: pr.delivery_error || undefined,
              }, PROBE_DELIVERY_LABEL[pr.delivery_status] || pr.delivery_status) : null,
              h('span', { class: 'muted small' }, [pr.page ? `p. ${pr.page}` : '', pr.section || ''].filter(Boolean).join(' · ') || 'General'),
              h('span', { class: 'spacer' }),
              pr.created_at ? h('span', { class: 'muted small' }, dateLabel(pr.created_at)) : null),
            pr.quote ? h('blockquote', { class: 'note-quote' }, `“${clipText(pr.quote, 180)}”`) : null,
            h('p', null, pr.question_text))) : h('p', { class: 'muted small' }, 'No probes recorded on this paper yet.')));
      return;
    }

    if (P.tab === 'notes') {
      const setPaperHandoff = (p) => {
        P.notesHandoff = p;
        const entry = paperDraftsFor(paper.paper_id);
        if (entry) entry.notesHandoff = p;
        renderPaperSidebar();
      };
      add(pane,
        h('div', { class: 'eyebrow' }, 'Paper notes'),
        buildNotesWidget({
          idPrefix: 'paper-note',
          notes: P.notes,
          loading: P.notesLoading,
          draft: P.notesDraft,
          handoffPrompt: P.notesHandoff,
          onSetHandoff: (p) => setPaperHandoff(p),
          onClearHandoff: () => setPaperHandoff(null),
          scope: S.seriesId || 'standalone',
          anchor: () => {
            const curPg = pinnedPage();
            return omitEmpty({
              kind: 'paper',
              paper_id: paper.paper_id,
              page: curPg !== null ? curPg : undefined,
              section: P.pin.section.trim() || undefined,
              quote: P.pin.quote.trim() || undefined,
            });
          },
          onRefresh: () => loadPaperNotes(paper.paper_id),
          emptyText: 'No notes anchored to this paper yet.',
        }));
      let propForm = null;
      if (P.propFormOpen) {
        const pd = P.propDraft;
        const courseConcepts = !noCourseMounted() && S.course && S.course.concept_graph && Array.isArray(S.course.concept_graph.concepts)
          ? S.course.concept_graph.concepts : [];
        const claimIn = h('textarea', {
          id: 'paper-prop-claim', placeholder: 'Atomic claim (Markdown)…', rows: '2', dataset: { fk: 'paper-prop-claim' },
          oninput: (e) => { pd.claim = e.target.value; },
        });
        claimIn.value = pd.claim || '';
        const kindSel = h('select', {
          id: 'paper-prop-kind', dataset: { fk: 'paper-prop-kind' },
          onchange: (e) => { pd.kind = e.target.value; },
        }, ['mechanism', 'definition', 'theorem', 'tradeoff', 'empirical', 'intuition'].map((k) => h('option', { value: k, selected: (pd.kind || 'mechanism') === k }, k)));
        kindSel.value = pd.kind || 'mechanism';
        let cidIn;
        const chosenCid = pd.concept !== null ? pd.concept : '';
        if (courseConcepts.length) {
          const linked = new Set(Array.isArray(paper.concept_ids) ? paper.concept_ids : []);
          const ordered = [
            ...courseConcepts.filter((c) => linked.has(c.concept_id)),
            ...courseConcepts.filter((c) => !linked.has(c.concept_id)),
          ];
          cidIn = h('select', {
            id: 'paper-prop-concept', 'aria-label': 'Concept', dataset: { fk: 'paper-prop-concept' },
            onchange: (e) => { pd.concept = e.target.value; },
          },
          h('option', { value: '', selected: !chosenCid }, 'Select a concept…'),
          ordered.map((c) => h('option', { value: c.concept_id, selected: chosenCid === c.concept_id },
            `${c.title} (${c.concept_id})${linked.has(c.concept_id) ? ' · linked' : ''}`)));
          cidIn.value = chosenCid;
        } else {
          cidIn = h('input', {
            type: 'text', id: 'paper-prop-concept', 'aria-label': 'Concept ID', value: chosenCid,
            placeholder: 'Concept ID (e.g. paper.general)', dataset: { fk: 'paper-prop-concept' },
            oninput: (e) => { pd.concept = e.target.value; },
          });
          cidIn.value = chosenCid;
        }
        const secIn = h('input', {
          type: 'text', id: 'paper-prop-section', value: pd.section !== null ? pd.section : (P.pin.section || ''), placeholder: 'Section (e.g. 3.2.1)', dataset: { fk: 'paper-prop-section' },
          oninput: (e) => { pd.section = e.target.value; },
        });
        const premIn = h('input', {
          type: 'text', id: 'paper-prop-premises', value: pd.premises || '', placeholder: 'Premise IDs (comma-separated, e.g. P-foo)', dataset: { fk: 'paper-prop-premises' },
          oninput: (e) => { pd.premises = e.target.value; },
        });
        propForm = h('div', { class: 'prop-form', id: 'paper-prop-form' },
          claimIn,
          h('div', { class: 'field-grid' }, kindSel, cidIn),
          h('div', { class: 'field-grid' }, secIn, premIn),
          h('div', { class: 'row' },
            h('button', {
              type: 'button', class: 'btn btn-primary btn-small', id: 'paper-prop-save', dataset: { fk: 'paper-prop-save' },
              onclick: async () => {
                const claim_md = claimIn.value.trim();
                const concept_id = cidIn.value.trim();
                if (!claim_md) { toast('Enter a claim first.'); claimIn.focus(); return; }
                if (!concept_id) { toast(courseConcepts.length ? 'Select a concept first.' : 'Enter a concept ID first.'); cidIn.focus(); return; }
                const propId = `P-${slugifyTitle(paper.paper_id).slice(0, 20) || 'paper'}-${Date.now().toString(36).slice(-5)}`;
                const citePg = pinnedPage();
                const citation = omitEmpty({
                  title: paper.title,
                  arxiv_id: paper.arxiv_id || undefined,
                  url: paper.source_url || paper.pdf_url || undefined,
                  section: secIn.value.trim() || undefined,
                  pages: citePg !== null ? String(citePg) : undefined,
                });
                const proposition = {
                  proposition_id: propId,
                  concept_id,
                  claim_md,
                  kind: kindSel.value,
                  premises: splitList(premIn.value),
                  citations: [citation],
                  provenance: { paper_id: paper.paper_id },
                };
                try {
                  await api('/api/propositions/upsert', omitEmpty({ proposition, origin: 'paper', series_id: S.seriesId || undefined }));
                  P.propFormOpen = false;
                  P.propDraft = makePropDraft();
                  const entry = paperDraftsFor(paper.paper_id);
                  if (entry) entry.propDraft = P.propDraft;
                  await loadPaperPropositions(paper.paper_id);
                  if (S.seriesId) await loadPropositions();
                  toast(`Added proposition ${propId}.`);
                } catch (e) { toast(errorText(e)); }
              },
            }, 'Save proposition'),
            h('button', { type: 'button', class: 'btn btn-small btn-ghost', onclick: () => { P.propFormOpen = false; P.propDraft = makePropDraft(); const entry = paperDraftsFor(paper.paper_id); if (entry) entry.propDraft = P.propDraft; renderPaperSidebar(); } }, 'Cancel')));
      }
      add(pane,
        h('div', { class: 'row', style: 'margin-top:6px' },
          h('div', { class: 'eyebrow' }, `Cited propositions (${P.props.length})`),
          h('span', { class: 'spacer' }),
          h('button', { type: 'button', class: 'btn btn-small', id: 'paper-prop-add-toggle', dataset: { fk: 'paper-prop-add-toggle' }, onclick: () => { P.propFormOpen = !P.propFormOpen; renderPaperSidebar(); } }, P.propFormOpen ? 'Close' : '+ Add Proposition')),
        propForm,
        P.props.length ? h('div', { class: 'prop-list' }, P.props.map((pr) => propositionCard(pr, { compact: true })))
          : h('p', { class: 'muted small' }, P.propsLoading ? 'Loading propositions…' : 'No propositions extracted for this paper yet.'));
      return;
    }

    if (P.tab === 'code') {
      const fnIn = h('input', { type: 'text', id: 'paper-code-filename', 'aria-label': 'Snippet filename', dataset: { fk: 'paper-code-filename' }, placeholder: 'e.g. attention.py', value: P.codeFilename, oninput: (e) => { P.codeFilename = e.target.value; markCodeDirty(); } });
      fnIn.value = P.codeFilename || '';
      const langIn = h('input', { type: 'text', id: 'paper-code-lang', 'aria-label': 'Snippet language', dataset: { fk: 'paper-code-lang' }, placeholder: 'python', value: P.codeLang, oninput: (e) => { P.codeLang = e.target.value; markCodeDirty(); } });
      langIn.value = P.codeLang || '';
      const secIn = h('input', { type: 'text', id: 'paper-code-section', 'aria-label': 'Snippet section', dataset: { fk: 'paper-code-section' }, placeholder: 'Section (optional)', value: P.codeSection, oninput: (e) => { P.codeSection = e.target.value; markCodeDirty(); } });
      secIn.value = P.codeSection || '';
      const noteIn = h('input', { type: 'text', id: 'paper-code-note', 'aria-label': 'Snippet note', dataset: { fk: 'paper-code-note' }, placeholder: 'Snippet note (optional)', value: P.codeNote, oninput: (e) => { P.codeNote = e.target.value; markCodeDirty(); } });
      noteIn.value = P.codeNote || '';
      const codeTa = h('textarea', { class: 'code-editor', id: 'paper-code-content', 'aria-label': 'Snippet code', dataset: { fk: 'paper-code-content' }, spellcheck: 'false', placeholder: '# Write or paste a reference snippet…', oninput: (e) => { P.codeContent = e.target.value; markCodeDirty(); } });
      codeTa.value = P.codeContent || '';

      const scf = P.scaffold;
      const algoIn = h('input', { type: 'text', id: 'paper-scaffold-algo', dataset: { fk: 'paper-scaffold-algo' }, placeholder: 'Algorithm or equation (e.g. Scaled Dot-Product Attention)', value: scf.algorithm, oninput: (e) => { scf.algorithm = e.target.value; } });
      const scfSecIn = h('input', { type: 'text', id: 'paper-scaffold-section', dataset: { fk: 'paper-scaffold-section' }, placeholder: 'Section (e.g. 3.2.1)', value: scf.section || P.pin.section || '', oninput: (e) => { scf.section = e.target.value; } });
      const fwSel = h('select', { id: 'paper-scaffold-framework', dataset: { fk: 'paper-scaffold-framework' }, onchange: (e) => { scf.framework = e.target.value; } },
        [['jax', 'JAX'], ['pytorch', 'PyTorch'], ['python', 'Python']].map(([v, label]) => h('option', { value: v, selected: scf.framework === v }, label)));
      fwSel.value = scf.framework || 'jax';
      const notesTa = h('textarea', { id: 'paper-scaffold-notes', dataset: { fk: 'paper-scaffold-notes' }, rows: '2', placeholder: 'Optional target notes, shapes, or test checks…', oninput: (e) => { scf.notes = e.target.value; } });
      notesTa.value = scf.notes || '';
      const scfAgent = buildAgentSelect({ id: 'paper-scaffold-agent', cls: 'inline-select', value: scf.agent || defaultAskAgent(), ariaLabel: 'Agent for scaffolding', onchange: (v) => { scf.agent = v; } });
      const scfNewChatChk = h('input', {
        type: 'checkbox', id: 'paper-scaffold-new-chat', dataset: { fk: 'paper-scaffold-new-chat' },
        checked: Boolean(scf.startNewChat),
        onchange: (e) => { scf.startNewChat = Boolean(e.target.checked); },
      });
      const canDeleteCode = Boolean(P.codeFilename && P.codeFiles.includes(P.codeFilename));

      add(pane,
        h('div', { class: 'notice', dataset: { tone: 'quiet' } }, 'The sidecar stores code snippets locally and never executes code. Run and test implementations in your own terminal or via your host agent.'),
        h('div', { class: 'row', style: 'gap:4px' },
          h('span', { class: 'eyebrow' }, 'Saved files:'),
          P.codeFiles.map((f) => h('button', { type: 'button', class: 'chip-btn mono', 'aria-pressed': String(f === P.codeFilename), onclick: () => loadPaperCodeFile(f) }, f)),
          h('button', { type: 'button', class: 'btn btn-small btn-ghost', id: 'paper-code-new', onclick: () => { if (!confirmDiscardCode()) return; resetCodeEditor(); renderPaperSidebar(); } }, '+ New file'),
          h('span', { class: 'badge', id: 'paper-code-dirty', dataset: { sev: 'minor' }, hidden: !P.codeDirty }, 'Unsaved')),
        h('div', { class: 'field-grid' }, fnIn, langIn),
        h('div', { class: 'field-grid' }, secIn, noteIn),
        codeTa,
        h('div', { class: 'row' },
          h('button', {
            type: 'button', class: 'btn btn-primary btn-small', id: 'paper-code-save', disabled: P.codeBusy,
            onclick: async () => {
              const filename = fnIn.value.trim();
              if (!filename) { toast('Enter a filename such as attention.py.'); return; }
              const paperId = paper.paper_id;
              const cGen = P.codeGen;
              const savedEditRev = P.codeEditRev;
              const saveOpId = ++P.codeSaveOpId;
              const language = langIn.value.trim();
              const section = secIn.value.trim();
              const note = noteIn.value.trim();
              const content = codeTa.value;
              P.codeBusy = true; renderPaperSidebar();
              try {
                await api('/api/papers/code/save', {
                  paper_id: paperId,
                  filename,
                  content,
                  language: language || null,
                  section: section || null,
                  note: note || null,
                });
                if (P.activeId !== paperId || P.codeSaveOpId !== saveOpId) return;
                const unchangedSinceSave = P.codeGen === cGen && P.codeEditRev === savedEditRev;
                if (!P.codeFiles.includes(filename)) P.codeFiles = [...P.codeFiles, filename].sort();
                if (unchangedSinceSave) {
                  P.codeFilename = filename;
                  P.codeLang = language;
                  P.codeSection = section;
                  P.codeNote = note;
                  P.codeContent = content;
                  P.codeDirty = false;
                }
                const listed = await api('/api/papers/code/list', { paper_id: paperId });
                if (P.activeId !== paperId || P.codeSaveOpId !== saveOpId) return;
                P.codeFiles = Array.isArray(listed.filenames) ? listed.filenames : [];
                toast(unchangedSinceSave ? `Saved ${filename}.` : `Saved ${filename}. Newer unsaved edits kept.`);
              } catch (e) {
                if (P.activeId === paperId && P.codeSaveOpId === saveOpId) toast(errorText(e));
              } finally {
                if (P.activeId === paperId && P.codeSaveOpId === saveOpId) {
                  P.codeBusy = false;
                  if (S.layout === 'papers' && P.tab === 'code') renderPaperSidebar();
                }
              }
            },
          }, P.codeBusy ? 'Saving…' : 'Save snippet'),
          canDeleteCode ? h('button', {
            type: 'button', class: 'btn btn-small btn-ghost btn-danger', id: 'paper-code-delete', dataset: { fk: 'paper-code-delete' },
            disabled: P.codeBusy,
            onclick: () => deletePaperCode(paper.paper_id, P.codeFilename),
          }, 'Delete snippet') : null),
        h('div', { class: 'group', style: 'margin-top:4px' },
          h('h3', null, 'Scaffold & test with agent'),
          algoIn,
          h('div', { class: 'field-grid' }, scfSecIn, fwSel),
          notesTa,
          h('div', { class: 'row' },
            h('label', { class: 'muted small', for: 'paper-scaffold-agent' }, 'Agent:'),
            scfAgent,
            h('label', { class: 'ask-new-chat' }, scfNewChatChk, h('span', null, 'New chat')),
            h('button', {
              type: 'button', class: 'btn btn-primary btn-small', id: 'paper-scaffold-send', disabled: scf.busy,
              onclick: async () => {
                const algorithm_name = algoIn.value.trim();
                if (!algorithm_name) { toast('Enter an algorithm name first.'); return; }
                const paperId = paper.paper_id;
                const pGen = P.paperGen;
                scf.busy = true; renderPaperSidebar();
                const chosenAgent = (scfAgent.value || '').trim();
                const startNew = Boolean(scf.startNewChat);
                try {
                  const res = await api('/api/papers/code/scaffold', omitEmpty({
                    paper_id: paperId, algorithm_name,
                    section: scfSecIn.value.trim() || undefined,
                    framework: fwSel.value,
                    target_notes: notesTa.value.trim() || undefined,
                    agent: chosenAgent || undefined,
                    ...(startNew ? { start_new_chat: true } : {}),
                  }));
                  const ho = await handOffPromptEnvelope(res.prompt, {
                    title: res.title || `Implement ${algorithm_name}`,
                    agent: chosenAgent, okMessage: 'Prepared code scaffold request', seriesId: S.seriesId || undefined,
                    start_new_chat: startNew,
                  });
                  if (P.activeId === paperId && P.paperGen === pGen) scf.lastPrompt = ho.handedOff ? null : res.prompt;
                } catch (e) { toast(errorText(e)); } finally { scf.busy = false; renderPaperSidebar(); }
              },
            }, scf.busy ? 'Preparing…' : 'Ask Agent to Scaffold & Test')),
          scf.lastPrompt ? promptPreviewBox(scf.lastPrompt, 'LEARNING_STUDIO_PAPER_CODE_V1 prompt', () => { scf.lastPrompt = null; renderPaperSidebar(); }) : null));
      return;
    }

    if (P.tab === 'related') {
      const rels = Array.isArray(paper.related_papers) ? paper.related_papers : [];
      let relForm = null;
      if (P.relatedFormOpen) {
        const rd = P.relDraft;
        const titleIn = h('input', {
          type: 'text', id: 'paper-rel-title', value: rd.title || '', placeholder: 'Related paper title', dataset: { fk: 'paper-rel-title' },
          oninput: (e) => { rd.title = e.target.value; },
        });
        const relSel = h('select', {
          id: 'paper-rel-relation', dataset: { fk: 'paper-rel-relation' },
          onchange: (e) => { rd.relation = e.target.value; },
        },
        [['prerequisite', 'Prerequisite'], ['followup', 'Follow-up'], ['contrast', 'Contrast'], ['implementation', 'Implementation']]
          .map(([v, label]) => h('option', { value: v, selected: (rd.relation || 'prerequisite') === v }, label)));
        relSel.value = rd.relation || 'prerequisite';
        const refIn = h('input', {
          type: 'text', id: 'paper-rel-ref', value: rd.ref || '', placeholder: 'arXiv ID (e.g. 1409.0473) or https:// URL', dataset: { fk: 'paper-rel-ref' },
          oninput: (e) => { rd.ref = e.target.value; },
        });
        const noteIn = h('input', {
          type: 'text', id: 'paper-rel-note', value: rd.note || '', placeholder: 'Why it relates (optional)', dataset: { fk: 'paper-rel-note' },
          oninput: (e) => { rd.note = e.target.value; },
        });
        relForm = h('div', { class: 'prop-form', id: 'paper-rel-form' },
          titleIn,
          h('div', { class: 'field-grid' }, relSel, refIn),
          noteIn,
          h('div', { class: 'row' },
            h('button', {
              type: 'button', class: 'btn btn-primary btn-small', id: 'paper-rel-save', dataset: { fk: 'paper-rel-save' },
              onclick: async () => {
                const title = titleIn.value.trim();
                if (!title) { toast('Enter a related paper title.'); return; }
                const refVal = refIn.value.trim();
                const isUrl = /^https:\/\//i.test(refVal);
                const nextEntry = omitEmpty({
                  title, relation: relSel.value,
                  arxiv_id: refVal && !isUrl ? refVal : undefined,
                  url: isUrl ? refVal : undefined,
                  note: noteIn.value.trim() || undefined,
                });
                const cleaned = rels.map((r) => omitEmpty({ paper_id: r.paper_id, arxiv_id: r.arxiv_id, title: r.title, relation: r.relation, url: r.url, note: r.note }));
                try {
                  const res = await api('/api/papers/update', { paper_id: paper.paper_id, related_papers: [...cleaned, nextEntry] });
                  if (res.paper) P.paper = res.paper;
                  P.relatedFormOpen = false;
                  P.relDraft = makeRelDraft();
                  const entry = paperDraftsFor(paper.paper_id);
                  if (entry) entry.relDraft = P.relDraft;
                  renderPaperSidebar();
                  toast('Added related paper.');
                } catch (e) { toast(errorText(e)); }
              },
            }, 'Save related paper'),
            h('button', { type: 'button', class: 'btn btn-small btn-ghost', onclick: () => { P.relatedFormOpen = false; P.relDraft = makeRelDraft(); const entry = paperDraftsFor(paper.paper_id); if (entry) entry.relDraft = P.relDraft; renderPaperSidebar(); } }, 'Cancel')));
      }
      add(pane,
        h('div', { class: 'row' },
          h('div', { class: 'eyebrow' }, `Related papers (${rels.length})`),
          h('span', { class: 'spacer' }),
          h('button', { type: 'button', class: 'btn btn-small', id: 'paper-rel-add-toggle', dataset: { fk: 'paper-rel-add-toggle' }, onclick: () => { P.relatedFormOpen = !P.relatedFormOpen; renderPaperSidebar(); } }, P.relatedFormOpen ? 'Close' : '+ Add Related Paper')),
        relForm,
        rels.length ? rels.map((r) => h('div', { class: 'rel-item', dataset: { relation: r.relation } },
          h('div', { class: 'row', style: 'gap:5px' },
            h('span', { class: 'badge', dataset: { sev: r.relation === 'prerequisite' ? 'minor' : r.relation === 'contrast' ? 'stretch' : 'primary' } }, r.relation),
            h('strong', null, r.title),
            r.arxiv_id ? h('span', { class: 'mono muted small' }, r.arxiv_id) : null),
          r.note ? h('p', { class: 'small muted' }, r.note) : null,
          h('div', { class: 'row' },
            h('button', {
              type: 'button', class: 'btn btn-small',
              onclick: () => openPaperFromRef({ arxiv_id_or_url: r.arxiv_id || undefined, pdf_url: r.pdf_url || undefined, url: r.url || undefined, title: r.title, series_id: S.seriesId || undefined }),
            }, 'Open in Paper Reader'))))
          : h('p', { class: 'muted small' }, 'No related papers listed yet. Add prerequisites, follow-ups, contrasts, or implementations.'));
    }
    });
  }

  function renderReadinessBadges(paper) {
    if (noCourseMounted() || !S.course || !S.course.learner_state) {
      return h('p', { class: 'muted small' }, 'Standalone reading mode — mount a course to see live prerequisite readiness.');
    }
    const cids = [...new Set([...(paper.concept_ids || []), ...P.props.map((pr) => pr.concept_id).filter(Boolean)])];
    if (!cids.length) return null;
    const mastery = S.course.learner_state.concept_mastery || {};
    const openSet = new Set(openGaps().map((g) => g.concept_id));
    return h('div', { class: 'row', style: 'gap:5px;margin-top:4px', id: 'paper-readiness' },
      h('span', { class: 'muted small' }, 'Prerequisite readiness:'),
      cids.map((cid) => {
        const entry = mastery[cid];
        const hasGap = openSet.has(cid);
        const m = entry && entry.evidence_count > 0 && Number.isFinite(entry.mastery) ? entry.mastery : null;
        const sev = hasGap ? 'moderate' : m !== null && m >= 0.7 ? 'ok' : m !== null ? 'primary' : 'quiet';
        const label = hasGap ? 'Gap open' : m !== null ? `${Math.round(m * 100)}%` : 'Unseen';
        return h('span', { class: 'badge', dataset: { sev } }, `${conceptTitle(cid)} · ${label}`);
      }));
  }

  function renderPapers() {
    if (VIEW === 'companion' || S.layout !== 'papers') return;
    buildPapersShell();
    keepFocus(() => {
    const paper = P.paper;
    const bar = $('paper-bar');
    const readablePapers = P.papers.filter((x) => x && !x.unreadable);
    const unreadablePapers = P.papers.filter((x) => x && x.unreadable);
    const activeInList = Boolean(P.activeId && P.papers.some((x) => x && (x.paper_id || x.id) === P.activeId));
    const select = h('select', {
      id: 'paper-select', class: 'paper-select', 'aria-label': 'Select paper', dataset: { fk: 'paper-select' },
      onchange: async (e) => {
        const val = e.target.value;
        if (!val) return;
        const ok = await selectPaper(val);
        if (!ok) {
          const cur = $('paper-select');
          if (cur) cur.value = P.activeId || '';
        }
      },
    },
    P.activeId && paper && !activeInList
      ? h('option', { value: P.activeId, selected: true }, `${clipText(paper.title || P.activeId, 48)} (filtered out)`)
      : null,
    !P.papers.length && !(P.activeId && paper)
      ? h('option', { value: '' }, P.listError ? 'Could not load papers' : (P.filterStatus ? 'No papers match filter' : 'No papers yet'))
      : null,
    P.papers.map((x) => {
      if (!x) return null;
      const pid = x.paper_id || x.id || '';
      const label = x.unreadable
        ? `[Unreadable] ${pid}`
        : `${clipText(x.title || pid, 56)}${x.year ? ` (${x.year})` : ''}`;
      return h('option', { value: pid, selected: pid === P.activeId }, label);
    }));
    if (P.activeId && (activeInList || paper)) select.value = P.activeId;

    const filterSel = h('select', {
      id: 'paper-filter-status', 'aria-label': 'Filter library by reading status', dataset: { fk: 'paper-filter-status' },
      onchange: (e) => { P.filterStatus = e.target.value; loadPapers(); },
    }, [['', 'All statuses'], ...PAPER_STATUSES].map(([v, label]) => h('option', { value: v, selected: P.filterStatus === v }, label)));
    filterSel.value = P.filterStatus || '';

    const prog = (paper && paper.reading_progress) || {};
    const statusSel = paper ? h('select', {
      id: 'paper-status', 'aria-label': 'Reading status', dataset: { fk: 'paper-status' },
      onchange: (e) => updatePaperProgress({ status: e.target.value }),
    }, PAPER_STATUSES.map(([v, label]) => h('option', { value: v, selected: (prog.status || 'queued') === v }, label))) : null;
    if (statusSel && paper) statusSel.value = prog.status || 'queued';

    const secIn = paper ? h('input', {
      type: 'text', id: 'paper-section', class: 'paper-sec-in', placeholder: 'Section (e.g. 3.2)',
      'aria-label': 'Current section', value: P.pin.section || '', dataset: { fk: 'paper-section' },
      oninput: (e) => { P.pin.section = e.target.value; P.activeSectionId = null; renderPaperBrief(); renderPaperPinboard(); },
    }) : null;

    add(clear(bar),
      select, filterSel,
      h('button', {
        type: 'button', class: 'btn btn-small', id: 'paper-refresh-btn', dataset: { fk: 'paper-refresh-btn' },
        title: 'Reload papers and the active paper state',
        onclick: async () => {
          await loadPapers();
          if (P.activeId) {
            await refreshActivePaper();
            await Promise.allSettled([loadPaperNotes(P.activeId), loadPaperPropositions(P.activeId)]);
          }
          toast('Paper reader refreshed.');
        },
      }, 'Refresh'),
      h('button', { type: 'button', class: 'btn btn-small btn-primary', id: 'paper-add-toggle', dataset: { fk: 'paper-add-toggle' }, onclick: () => { P.addOpen = !P.addOpen; renderPapers(); } }, P.addOpen ? 'Close' : '+ Open / Add Paper'),
      paper ? [
        statusSel,
        secIn,
        h('span', { class: 'spacer' }),
        h('button', {
          type: 'button', class: 'btn btn-small btn-ghost', id: 'paper-sidebar-toggle',
          'aria-pressed': String(!P.pdfSideOpen), title: 'Toggle co-reading sidebar (\\)',
          onclick: () => setPaperSideOpen(!P.pdfSideOpen),
        }, P.pdfSideOpen ? 'Expand reader' : 'Show sidebar'),
        h('details', { class: 'paper-more-menu', id: 'paper-more-menu' },
          h('summary', { class: 'btn btn-small btn-ghost', title: 'More paper actions', 'aria-label': 'More paper actions' }, '⋯'),
          h('div', { class: 'paper-more-pop' },
            h('button', {
              type: 'button', class: 'btn btn-small btn-ghost', id: 'paper-copyright-btn', dataset: { fk: 'paper-copyright-btn' },
              onclick: async () => {
                try {
                  const res = await api('/api/papers/copyright', { paper_id: paper.paper_id });
                  const row = res.row || res.markdown || '';
                  P.copyrightRow = row;
                  toast(await copyText(row) ? 'Copied COPYRIGHT.md row.' : 'Prepared COPYRIGHT.md row below.');
                  renderPaperBrief();
                } catch (e) { toast(errorText(e)); }
              },
            }, 'Copy COPYRIGHT.md row'),
            h('button', {
              type: 'button', class: 'btn btn-small btn-ghost btn-danger', id: 'paper-delete-btn', dataset: { fk: 'paper-delete-btn' },
              onclick: () => deletePaper(paper.paper_id),
            }, 'Delete paper'))),
      ] : null);

    const addBar = $('paper-add-bar');
    const showAdd = Boolean(P.addOpen && (paper || readablePapers.length || unreadablePapers.length));
    addBar.hidden = !showAdd;
    if (showAdd) {
      add(clear(addBar), buildOpenPaperForm('paper-add'));
    }

    const unreadableSlot = $('paper-unreadable-list');
    if (unreadableSlot) {
      unreadableSlot.hidden = !unreadablePapers.length && !P.listError;
      if (unreadablePapers.length || P.listError) {
        add(clear(unreadableSlot),
          P.listError ? h('div', { class: 'paper-unreadable-item', id: 'paper-list-error', role: 'alert' },
            h('span', { class: 'badge', dataset: { sev: 'severe' } }, 'Load failed'),
            h('span', { class: 'small' }, `Could not load papers: ${P.listError}`),
            h('span', { class: 'spacer' }),
            h('button', { type: 'button', class: 'btn btn-small', id: 'paper-list-retry', onclick: () => loadPapers() }, 'Retry')) : null,
          unreadablePapers.map((u) => {
            const uid = u.paper_id || u.id || 'unknown';
            const err = typeof u.error === 'string' && u.error.trim() ? u.error.trim() : 'Record could not be read';
            return h('div', { class: 'paper-unreadable-item', dataset: { paperId: uid, unreadable: 'true' } },
              h('span', { class: 'badge', dataset: { sev: 'severe' } }, 'Unreadable paper'),
              h('span', { class: 'mono' }, uid),
              h('span', { class: 'small muted' }, err),
              h('span', { class: 'spacer' }),
              h('button', { type: 'button', class: 'btn btn-small btn-ghost', onclick: () => loadPapers() }, 'Retry'),
              h('button', {
                type: 'button', class: 'btn btn-small btn-ghost btn-danger',
                dataset: { act: 'delete-unreadable-paper', paperId: uid },
                onclick: () => deletePaper(uid, { label: uid }),
              }, 'Delete'));
          }));
      } else {
        clear(unreadableSlot);
      }
    }

    const landing = $('paper-landing-slot');
    const split = $('paper-split');
    if (P.openingRef) {
      split.hidden = true;
      landing.hidden = false;
      add(clear(landing), h('div', { class: 'paper-empty-landing', id: 'paper-opening-notice', role: 'status' },
        h('div', { class: 'eyebrow' }, 'Research Paper Reader'),
        h('h1', null, `Opening “${clipText(P.openRefTitle || 'paper', 72)}”…`),
        h('p', { class: 'muted' }, 'Loading paper metadata and reading context…')));
      return;
    }
    if (!paper) {
      split.hidden = true;
      landing.hidden = false;
      add(clear(landing), h('div', { class: 'paper-empty-landing', id: 'paper-empty-landing' },
        h('div', { class: 'eyebrow' }, noCourseMounted() ? 'Standalone Research Paper Reader' : 'Research Paper Reader'),
        h('h1', null, P.listError ? 'Could not load your paper library' : 'Read papers alongside your AI co-reader'),
        P.listError
          ? h('div', { class: 'row' },
            h('p', { class: 'muted' }, P.listError),
            h('button', { type: 'button', class: 'btn btn-small btn-primary', onclick: () => loadPapers() }, 'Retry'))
          : h('p', { class: 'muted' }, 'Paste an arXiv ID or URL (such as 1706.03762), an HTTPS PDF link, or upload a local .pdf file. Works standalone with no course mounted, or linked to your active course.'),
        buildOpenPaperForm('paper-open')));
      return;
    }

    landing.hidden = true;
    clear(landing);
    split.hidden = false;
    renderPaperBrief();
    renderPaperPdf();
    renderPaperPinboard();
    renderPaperSidebar();
    });
  }

  function buildOpenPaperForm(prefix) {
    const inp = h('input', {
      type: 'text', id: `${prefix}-input`, placeholder: 'arXiv ID/URL (e.g. 1706.03762) or HTTPS PDF URL',
      'aria-label': 'arXiv ID or PDF URL', value: P.addInput, dataset: { fk: `${prefix}-input` },
      oninput: (e) => { P.addInput = e.target.value; },
      onkeydown: (e) => { if (e.key === 'Enter') openPaperFromInput(inp.value, titleIn.value); },
    });
    const titleIn = h('input', {
      type: 'text', id: `${prefix}-title`, placeholder: 'Title (optional)',
      'aria-label': 'Paper title (optional)', value: P.addTitle, dataset: { fk: `${prefix}-title` },
      oninput: (e) => { P.addTitle = e.target.value; },
    });
    const fileIn = h('input', {
      type: 'file', id: `${prefix}-file`, accept: 'application/pdf,.pdf', 'aria-label': 'Upload local PDF',
      onchange: (e) => { const f = e.target.files && e.target.files[0]; if (f) uploadPdfFile(f, null); },
    });
    return h('div', { style: 'display:grid;gap:8px' },
      h('div', { class: 'paper-add-row' },
        inp, titleIn,
        h('button', { type: 'button', class: 'btn btn-primary btn-small', id: `${prefix}-submit`, disabled: P.addBusy, dataset: { fk: `${prefix}-submit` }, onclick: () => openPaperFromInput(inp.value, titleIn.value) }, P.addBusy ? 'Opening…' : 'Open paper'),
        h('label', { class: 'btn btn-small file-btn' }, h('span', null, 'Upload local .pdf'), fileIn)),
      P.addError ? h('div', { class: 'notice', dataset: { tone: 'err' }, role: 'alert' }, P.addError) : null);
  }

  function renderPaperBrief() {
    const slot = $('paper-brief-slot');
    const paper = P.paper;
    if (!slot || !paper) return;
    const recLinks = (paper.course_links || []).filter((l) => l.recommended_section);
    const sections = Array.isArray(paper.sections) ? paper.sections : [];
    const completedSet = new Set((paper.reading_progress && Array.isArray(paper.reading_progress.completed_sections)) ? paper.reading_progress.completed_sections : []);
    const activeSec = findPaperSection(paper, P.pin.section, P.activeSectionId);
    const activeEqs = activeSec && Array.isArray(activeSec.key_equations) ? activeSec.key_equations.filter(Boolean) : [];
    const authorsText = Array.isArray(paper.authors) ? paper.authors.slice(0, 6).join(', ') + (paper.authors.length > 6 ? ' et al.' : '') : '';
    add(clear(slot), disclosure(`pbrief:${paper.paper_id}`, false, 'paper-brief',
      `Paper Brief & Readiness · ${clipText(paper.title || paper.paper_id, 64)}`,
      h('h1', { class: 'paper-brief-title', id: 'paper-title' }, paper.title || paper.paper_id),
      h('div', { class: 'muted small' }, [authorsText, paper.year, paper.venue, paper.arxiv_id ? `arXiv:${paper.arxiv_id}` : ''].filter(Boolean).join(' · '),
        paper.source_url ? [' · ', extLink(paper.source_url, 'Source ↗')] : null),
      renderReadinessBadges(paper),
      recLinks.length ? h('div', { class: 'row', style: 'gap:4px;margin-top:2px' },
        h('span', { class: 'muted small' }, 'Recommended sections:'),
        recLinks.map((l) => h('button', {
          type: 'button', class: 'chip-btn',
          onclick: () => {
            P.pin.section = l.recommended_section;
            P.activeSectionId = null;
            const si = $('paper-section');
            if (si) si.value = P.pin.section;
            renderPaperBrief();
            renderPaperPinboard();
            renderPaperSidebar();
          },
        }, formatSectionLabel(l.recommended_section)))) : null,
      sections.length ? h('div', { class: 'row', style: 'gap:6px 8px;margin-top:2px' },
        h('span', { class: 'muted small', id: 'paper-sections-progress' }, `${sections.filter((s) => completedSet.has(s.section_id)).length}/${sections.length} sections read`),
        sections.slice(0, 24).map((s) => {
          const isDoneSec = completedSet.has(s.section_id);
          const isActiveSec = Boolean(activeSec && activeSec.section_id === s.section_id);
          if (isActiveSec) P.visitedSections.add(s.section_id);
          const isVisitedSec = isDoneSec || isActiveSec || P.visitedSections.has(s.section_id);
          return h('span', { class: 'sec-chip-wrap' },
            h('button', {
              type: 'button', class: 'chip-btn', 'aria-pressed': String(isActiveSec),
              dataset: { sectionId: s.section_id, fk: `psec-${s.section_id}`, visited: String(isVisitedSec), done: String(isDoneSec) },
              onclick: () => {
                P.pin.section = s.title || s.section_id;
                P.activeSectionId = s.section_id;
                P.visitedSections.add(s.section_id);
                const si = $('paper-section');
                if (si) si.value = P.pin.section;
                if (Number.isInteger(s.page) && s.page >= 1) {
                  P.pin.page = s.page;
                  const pi = $('paper-page');
                  if (pi) pi.value = String(s.page);
                  syncPdfFramePage(true);
                  updatePaperProgress({ current_page: s.page }, { fromPin: true });
                  if (!($('paper-pdf-stage') && P.pdfDoc && P.pdfViewMode !== 'native' && !P.pdfCanvasError)) renderPaperPdf();
                }
                renderPaperBrief();
                renderPaperPinboard();
                renderPaperSidebar();
              },
            }, `${s.page ? `p.${s.page} ` : ''}${s.title}`),
            h('button', {
              type: 'button', class: 'sec-done-btn', 'aria-pressed': String(isDoneSec),
              'aria-label': `${isDoneSec ? 'Unmark' : 'Mark'} section ${s.title} as read`,
              title: isDoneSec ? 'Marked read (click to undo)' : (isVisitedSec ? 'Visited · click to mark read' : 'Mark section read'),
              dataset: { fk: `psec-done-${s.section_id}`, sectionDone: s.section_id, visited: String(isVisitedSec) },
              onclick: () => {
                const next = new Set(completedSet);
                if (next.has(s.section_id)) next.delete(s.section_id);
                else next.add(s.section_id);
                P.visitedSections.add(s.section_id);
                updatePaperProgress({ completed_sections: [...next] });
              },
            }, isDoneSec ? '✓' : (isVisitedSec ? '●' : '✓')));
        })) : null,
      activeSec && (activeSec.summary_md || activeEqs.length) ? h('div', { class: 'paper-active-section', id: 'paper-active-section', dataset: { sectionId: activeSec.section_id } },
        h('div', { class: 'eyebrow' }, activeSec.title && activeSec.section_id && activeSec.title.toLowerCase().includes(activeSec.section_id.toLowerCase())
          ? `Active section · ${activeSec.title}`
          : `Active section · ${activeSec.section_id ? `${formatSectionLabel(activeSec.section_id)} — ` : ''}${activeSec.title}`),
        activeSec.summary_md ? md(activeSec.summary_md, 'prose compact') : null,
        activeEqs.length ? h('div', { class: 'paper-equations' },
          h('div', { class: 'eyebrow' }, 'Key equations'),
          h('ul', null, activeEqs.map((eq) => h('li', null, h('code', null, eq))))) : null) : null,
      paper.abstract_md ? md(paper.abstract_md, 'prose compact') : null,
      P.copyrightRow ? h('div', { class: 'codeline wrap', id: 'paper-copyright-row' }, h('code', null, P.copyrightRow), h('button', { type: 'button', class: 'btn btn-small', onclick: async () => toast(await copyText(P.copyrightRow) ? 'Copied.' : 'Copy failed.') }, 'Copy')) : null));
  }

  function renderPaperPinboard() {
    const slot = $('paper-pin-slot');
    if (!slot || !P.paper) return;
    const pg = pinnedPage();
    const anchor = [pg !== null ? `p. ${pg}` : '', P.pin.section.trim()].filter(Boolean).join(' · ') || 'No page pinned';
    const existing = $('paper-pin-quote');
    if (existing && document.activeElement === existing) {
      const chip = $('paper-pin-chip');
      if (chip) chip.textContent = anchor;
      return;
    }
    const ta = h('textarea', {
      id: 'paper-pin-quote', rows: '2', maxlength: '1200',
      placeholder: 'Paste or select text from the PDF to anchor probes & notes…',
      'aria-label': 'Pinned quote', dataset: { fk: 'paper-pin-quote' },
      oninput: (e) => { P.pin.quote = e.target.value; },
    });
    ta.value = P.pin.quote || '';
    const isOpen = Boolean(P.pdfPinOpen || (P.pin.quote && P.pin.quote.trim()));
    const det = h('details', { class: 'paper-pinboard', open: isOpen },
      h('summary', null,
        h('span', { class: 'eyebrow' }, 'Quote & Section Pinboard'),
        h('span', { class: 'chip chip-accent', id: 'paper-pin-chip' }, anchor),
        h('span', { class: 'spacer' }),
        P.pin.quote ? h('button', { type: 'button', class: 'btn btn-small btn-ghost', onclick: (e) => { e.preventDefault(); P.pin.quote = ''; P.pdfPinOpen = false; renderPaperPinboard(); } }, 'Clear') : null),
      ta);
    det.addEventListener('toggle', () => { P.pdfPinOpen = Boolean(det.open); });
    add(clear(slot), det);
  }

  // ---------------------------------------------------------------------
  // Explore: the course catalog and the concept map of any course
  // ---------------------------------------------------------------------
  const X = {
    tab: 'catalog', catalog: null, catalogError: null, busy: '', urlDraft: null, cardNotice: null, refreshing: false,
    seriesId: null, graph: null, graphError: null, graphBusy: false, seq: 0,
    sel: null, hover: null, tier: 'all', status: 'all', q: '', chain: 'direct',
    // Default view: the selected concept and its direct neighbours. The full map is opt-in.
    scope: 'near', view: SINGLE.matches ? 'list' : 'map', history: [], searching: false, match: 0, near: null, want: null,
    zoom: 1, fit: true, lay: null,
  };
  try {
    const saved = JSON.parse(window.sessionStorage.getItem('ls.explore') || 'null');
    if (saved && (saved.tab === 'catalog' || saved.tab === 'graph')) X.tab = saved.tab;
    if (saved && typeof saved.seriesId === 'string') X.seriesId = saved.seriesId;
  } catch { /* storage may be unavailable in a sandboxed frame */ }
  function rememberExplore() {
    try { window.sessionStorage.setItem('ls.explore', JSON.stringify({ tab: X.tab, seriesId: X.seriesId })); } catch { /* optional */ }
  }

  const SOURCE_LABEL = { bundled: 'Bundled snapshot', remote: 'Remote catalog', remote_blocked_fallback: 'Remote unavailable · bundled snapshot' };
  const CG_STATUS_LABEL = {
    gap_open: 'Open gap', remediating: 'Remediating', developing: 'Developing', proficient: 'Proficient', mastered: 'Mastered',
    unknown: 'No evidence yet', preview: 'Preview',
  };
  const CG_STATUS_SEV = { gap_open: 'moderate', remediating: 'minor', developing: 'primary', proficient: 'ok', mastered: 'ok', unknown: 'quiet', preview: 'quiet' };
  const courseById = (id) => (X.catalog ? X.catalog.courses.find((c) => c.series_id === id) || null : null);
  const dateLabel = (iso) => {
    const d = new Date(iso);
    return Number.isNaN(d.getTime()) ? '' : d.toLocaleDateString([], { year: 'numeric', month: 'short', day: 'numeric' });
  };

  async function loadCatalog({ refresh = false } = {}) {
    X.catalog = await api('/api/catalog', refresh ? { refresh: true } : {});
    X.catalogError = null;
    return X.catalog;
  }
  async function loadGraph(seriesId) {
    const seq = ++X.seq;
    X.graphBusy = true;
    try {
      const g = await api('/api/concept-graph', { series_id: seriesId });
      if (seq !== X.seq) return null;
      if (!X.graph || X.graph.series_id !== g.series_id) { X.sel = null; X.hover = null; X.history = []; X.searching = false; X.q = ''; X.match = 0; X.fit = true; X.tier = 'all'; X.status = 'all'; }
      if (X.sel && !g.nodes.some((n) => n.concept_id === X.sel)) X.sel = null;
      X.graph = g;
      if (X.want && g.nodes.some((n) => n.concept_id === X.want)) X.sel = X.want;
      X.want = null;
      X.graphError = null;
      X.seriesId = g.series_id;
      X.lay = null;
      rememberExplore();
      return g;
    } catch (e) {
      if (seq === X.seq) { X.graphError = e; X.graph = null; X.lay = null; }
      return null;
    } finally {
      if (seq === X.seq) X.graphBusy = false;
    }
  }
  /** The course whose graph to show: the remembered one, else the active one. */
  async function ensureGraph(reload = false) {
    const courses = X.catalog ? X.catalog.courses : [];
    const fallback = courses.find((c) => c.learner.active) || courses[0] || null;
    const id = (X.seriesId && (!X.catalog || courseById(X.seriesId) || draftBySeries(X.seriesId)) ? X.seriesId : null) || (fallback ? fallback.series_id : S.seriesId);
    if (!id) return;
    if (reload || !X.graph || X.graph.series_id !== id) await loadGraph(id);
  }

  function buildExploreShell() {
    if ($('ex-tabs')) return;
    const tab = (id, label) => h('button', {
      type: 'button', role: 'tab', id: `ex-tab-${id}`, 'aria-controls': `ex-pane-${id}`, dataset: { extab: id },
      'aria-selected': String(X.tab === id), tabindex: X.tab === id ? '0' : '-1', onclick: () => setExploreTab(id),
    }, label);
    const tabs = h('div', { class: 'ex-tabs', role: 'tablist', id: 'ex-tabs', 'aria-label': 'Explore' }, tab('catalog', 'Course Catalog'), tab('graph', 'Concept Map'));
    tabs.addEventListener('keydown', (e) => {
      if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
      e.preventDefault();
      setExploreTab(X.tab === 'catalog' ? 'graph' : 'catalog');
      $(`ex-tab-${X.tab}`).focus();
    });
    add($('explore'),
      h('div', { class: 'ex-head' },
        h('div', { class: 'ex-title' }, h('h1', null, 'Explore')),
        tabs, h('span', { class: 'spacer' }),
        h('span', { class: 'chip', id: 'ex-source-chip', hidden: true }),
        h('button', { type: 'button', class: 'btn btn-primary btn-small', id: 'explore-create-course', dataset: { fk: 'explore-create-course' }, onclick: () => openCreateCourseModal() }, '+ Create Course')),
      h('div', { class: 'ex-pane', id: 'ex-pane-catalog', role: 'tabpanel', 'aria-labelledby': 'ex-tab-catalog' }),
      h('div', { class: 'ex-pane', id: 'ex-pane-graph', role: 'tabpanel', 'aria-labelledby': 'ex-tab-graph' }));
  }

  async function setExploreTab(id) {
    if (id !== 'catalog' && id !== 'graph') return;
    X.tab = id;
    rememberExplore();
    renderExplore();
    if (id === 'graph') { await ensureGraph(); renderExplore(); }
  }

  /** Live refresh after learner state changed (new gap, quiz evidence, progress). */
  async function refreshExplore() {
    if (X.refreshing || !$('ex-tabs')) return;
    X.refreshing = true;
    try {
      await Promise.all([loadCatalog(), loadDrafts()]);
      if (X.graph && (X.graph.source === 'mounted' || X.graph.authoring || draftBySeries(X.graph.series_id))) await loadGraph(X.graph.series_id);
    } catch { /* the next refresh retries */ } finally {
      X.refreshing = false;
    }
    renderExplore();
  }
  /** Called whenever the Explore view is shown. */
  async function openExplore() {
    if (VIEW === 'companion') return;
    renderExplore();
    await Promise.all([
      loadCatalog().catch((e) => { X.catalogError = e; }),
      loadDrafts(),
    ]);
    if (S.layout !== 'explore') return;
    if (X.tab === 'graph') await ensureGraph(true);
    renderExplore();
  }

  function renderExplore() {
    if (VIEW === 'companion' || S.layout !== 'explore') return;
    buildExploreShell();
    for (const b of $('ex-tabs').querySelectorAll('button')) {
      const on = b.dataset.extab === X.tab;
      b.setAttribute('aria-selected', String(on));
      b.tabIndex = on ? 0 : -1;
    }
    $('ex-pane-catalog').hidden = X.tab !== 'catalog';
    $('ex-pane-graph').hidden = X.tab !== 'graph';
    // The catalog source is only worth a chip when it is not the bundled default.
    const src = X.catalog ? X.catalog.source : null;
    const chip = $('ex-source-chip');
    chip.hidden = !src || src.mode === 'bundled';
    if (src) {
      chip.textContent = `Catalog: ${SOURCE_LABEL[src.mode] || src.mode}`;
      chip.className = src.mode === 'remote' ? 'chip chip-accent' : 'chip chip-warn';
      chip.title = src.message || '';
    }
    keepFocus(() => { if (X.tab === 'catalog') renderCatalog(); else renderGraphPane(); });
  }

  // --- Course Catalog ---------------------------------------------------------

  async function connectCatalog(url) {
    X.busy = 'source';
    renderExplore();
    try {
      X.catalog = await api('/api/catalog/source', { catalog_url: url });
      X.catalogError = null;
      X.urlDraft = null;
      const s = X.catalog.source;
      toast(s.mode === 'remote' ? 'Connected to the remote parent catalog.' : s.mode === 'bundled' ? 'Using the bundled catalog snapshot.' : 'The remote catalog could not be used; showing the bundled snapshot.');
    } catch (e) {
      toast(errorText(e));
    } finally {
      X.busy = '';
      renderExplore();
      if ($('repo-dialog') && $('repo-dialog').open) renderSettings();
    }
  }

  async function refreshCatalog() {
    X.busy = 'source';
    renderExplore();
    try {
      await loadCatalog({ refresh: true });
      const s = X.catalog.source;
      toast(s.mode === 'remote_blocked_fallback' ? 'The remote catalog is still unavailable; showing the bundled snapshot.' : 'Catalog refreshed.');
    } catch (e) {
      X.catalogError = e;
    } finally {
      X.busy = '';
      renderExplore();
      if ($('repo-dialog') && $('repo-dialog').open) renderSettings();
    }
  }
  async function openCourse(c) {
    if (!c.learner.active) {
      try { S.repo = await api('/api/repo/series/select', { series_id: c.series_id }); } catch (e) { toast(errorText(e)); return; }
      await switchSeriesView();
    }
    setLayout('lecture');
  }
  /** Adds a catalog course to the learner repository as a Git submodule. */
  async function mountCourse(c) {
    if (!window.confirm(`Add “${c.title}” to your learner repository as a Git submodule?\n\n${c.git_url}\n→ courses/${c.series_id}\n\nThis contacts that host.`)) return;
    X.busy = c.series_id;
    X.cardNotice = null;
    renderExplore();
    try {
      S.repo = await api('/api/repo/series/add', { series_id: c.series_id, git_url: c.git_url });
      await switchSeriesView();
      await loadCatalog();
      toast(`${c.title} is mounted under courses/${c.series_id} and is now the active course.`);
    } catch (e) {
      X.cardNotice = { series_id: c.series_id, text: errorText(e), detail: (e.body && e.body.detail) || null, commands: (e.body && e.body.manual_commands) || [] };
    } finally {
      X.busy = '';
      renderExplore();
    }
  }

  function viewGraph(seriesId) {
    if (!X.graph || X.graph.series_id !== seriesId) { X.graph = null; X.lay = null; }
    X.seriesId = seriesId;
    setExploreTab('graph');
  }

  function sourceBar() {
    const src = X.catalog.source;
    const meta = X.catalog.catalog;
    const draft = X.urlDraft !== null ? X.urlDraft : (src.catalog_url || '');
    const busy = X.busy === 'source';
    const tone = src.mode === 'remote' ? 'primary' : src.mode === 'remote_blocked_fallback' ? 'moderate' : 'quiet';
    const input = h('input', {
      type: 'text', inputmode: 'url', id: 'catalog-url', class: 'catalog-url', value: draft, autocomplete: 'off', spellcheck: 'false',
      placeholder: 'https://raw.githubusercontent.com/learning-studio-app/catalog/main/catalog.json', dataset: { fk: 'catalog-url' },
      disabled: !src.can_configure,
      oninput: (e) => { X.urlDraft = e.target.value; },
      onkeydown: (e) => { if (e.key === 'Enter' && e.target.value.trim()) { e.preventDefault(); connectCatalog(e.target.value.trim()); } },
    });
    const active = src.mode === 'remote'
      ? h('code', null, src.catalog_url)
      : h('code', null, `Bundled snapshot${src.bundled ? ` · ${src.bundled.catalog_id} · updated ${dateLabel(src.bundled.updated_at)}` : ''}`);
    return h('section', { class: 'source-bar', 'aria-labelledby': 'source-title', dataset: { mode: src.mode } },
      h('div', { class: 'source-top' },
        h('div', null,
          h('div', { class: 'eyebrow' }, 'Remote parent catalog'),
          h('h3', { id: 'source-title' }, meta ? meta.title : 'Course catalog')),
        h('span', { class: 'spacer' }),
        h('span', { class: 'badge', id: 'source-badge', dataset: { sev: tone } }, SOURCE_LABEL[src.mode] || src.mode),
        meta ? h('span', { class: 'muted small' }, `${plural(X.catalog.courses.length, 'course')} · updated ${dateLabel(meta.updated_at)}`) : null),
      h('div', { class: 'source-active' }, h('span', { class: 'muted small' }, 'Active source'), h('div', { class: 'codeline wrap' }, active)),
      src.mode === 'remote_blocked_fallback' ? h('div', { class: 'notice', dataset: { tone: 'warn' }, role: 'status' },
        h('strong', null, 'Remote catalog not used. '), src.message,
        h('div', { class: 'mono muted', style: 'margin-top:4px' }, `${src.catalog_url}${src.detail ? ` · ${src.detail}` : ''}${src.http_status ? ` · HTTP ${src.http_status}` : ''}`)) : null,
      src.reason === 'bundled_catalog_missing' ? h('div', { class: 'notice', dataset: { tone: 'warn' } }, src.message) : null,
      h('div', { class: 'source-form' },
        h('label', { class: 'sr-only', for: 'catalog-url' }, 'HTTPS address of a remote catalog.json'),
        input,
        h('button', { type: 'button', class: 'btn btn-primary', id: 'catalog-connect', disabled: busy || !src.can_configure, onclick: () => { const v = $('catalog-url').value.trim(); if (v) connectCatalog(v); else toast('Enter the https:// address of a catalog.json.'); } }, busy ? 'Connecting…' : 'Connect Remote Catalog'),
        h('button', { type: 'button', class: 'btn', id: 'catalog-refresh', disabled: busy, onclick: refreshCatalog, title: src.catalog_url ? 'Fetch the remote catalog again' : 'Reload the catalog and your course status' }, 'Refresh'),
        src.catalog_url ? h('button', { type: 'button', class: 'btn btn-ghost', id: 'catalog-reset', disabled: busy, onclick: () => connectCatalog('') }, 'Use bundled snapshot') : null),
      h('p', { class: 'muted small source-help' },
        'The parent catalog is one small ', h('code', null, 'catalog.json'), ' that lives in its own remote repository and only lists courses. ',
        'Each course lives in its own Git repository and is mounted into your private learner repository as a submodule under ', h('code', null, 'courses/<series>'), '. ',
        'A snapshot ships with the plugin, so this page works offline. Once you connect a remote catalog, the Studio fetches that one file over HTTPS when you save the address or first open Explore in a session, then keeps that result (including a failure) cached until you press Refresh, change the URL, or restart; nothing else is contacted.',
        src.can_configure ? null : ' Private storage is unavailable, so a remote catalog cannot be saved right now.'));
  }

  const availabilityText = (c) => (c.status === 'available'
    ? `${plural(c.authored_lectures, 'lecture')} available · ${c.roadmap_lectures} planned`
    : `Preview · ${plural(c.lecture_count, 'lecture')} planned`);

  /** The first thing on the page: where the learner left off. */
  function resumeHero() {
    const c = X.catalog.courses.find((x) => x.learner.active);
    if (!c) return null;
    const mine = S.seriesId === c.series_id && base();
    const total = mine ? steps().length : 0;
    const done = mine ? steps().filter((s) => isDone(s.segment_id)).length : 0;
    const seg = mine ? currentSegment() : null;
    const curShort = mine ? (isSupplemental() ? `Supplemental · ${clipText(lectureName(base()), 32)}` : S.lectureId) : '';
    const curFull = mine ? (isSupplemental() ? `Supplemental · ${lectureName(base())}` : `${S.lectureId} · ${lectureName(base())}`) : '';
    const label = mine && total ? `Resume ${curShort} · ${done}/${total} steps` : mine ? `Open ${curShort}` : 'Open course';
    return h('section', { class: 'resume-hero', 'aria-labelledby': 'resume-title' },
      h('div', { class: 'rh-text' }, h('div', { class: 'eyebrow' }, 'Continue learning'),
        h('h2', { id: 'resume-title' }, c.title),
        h('p', { class: 'muted' }, [mine ? curFull : null, availabilityText(c)].filter(Boolean).join(' · ')),
        seg ? h('p', { class: 'small' }, `Up next: step ${stepIndex() + 1} · ${stepDisplayTitle(seg)}`) : null),
      h('button', { type: 'button', class: 'btn btn-primary btn-large', id: 'resume-button', dataset: { fk: 'resume-course' }, onclick: () => openCourse(c) }, label));
  }

  function openMountFromGit(seriesId) {
    S.pendingMountSlug = seriesId || '';
    S.disc.set('add-course-git', true);
    openSettings('repos');
  }

  function courseCard(c) {
    const l = c.learner;
    const s = c.concept_graph_summary;
    const https = typeof c.git_url === 'string' && c.git_url.startsWith('https://');
    const busy = X.busy === c.series_id;
    const pill = l.active ? h('span', { class: 'pill', dataset: { tone: 'active' } }, 'Current course')
      : l.installed ? h('span', { class: 'pill', dataset: { tone: 'installed' } }, 'Added')
        : h('span', { class: 'pill', dataset: { tone: 'none' } }, c.status === 'available' ? 'Not added' : 'Preview');
    const mapBtn = (cls) => h('button', { type: 'button', class: cls, dataset: { act: 'graph' }, disabled: !s.concept_count, onclick: () => viewGraph(c.series_id) },
      icon('diagram', ''), h('span', null, l.installed ? 'Concept map' : 'Preview map'));
    let primary;
    let second = null;
    if (l.installed) {
      primary = h('button', { type: 'button', class: 'btn btn-primary', dataset: { act: 'open' }, onclick: () => openCourse(c) }, l.started ? 'Resume course' : 'Open course');
      second = mapBtn('btn');
    } else if (https) {
      primary = h('button', { type: 'button', class: 'btn btn-primary', dataset: { act: 'mount' }, disabled: busy, title: `git submodule add ${c.git_url} courses/${c.series_id}`, onclick: () => mountCourse(c) }, busy ? 'Adding…' : 'Add course');
      second = mapBtn('btn');
    } else if (c.status === 'available') {
      primary = h('button', { type: 'button', class: 'btn btn-primary', dataset: { act: 'mount-git' }, onclick: () => openMountFromGit(c.series_id) }, 'Mount from Git URL…');
      second = mapBtn('btn');
    } else {
      // A preview course has no repository yet: its map is the thing to open.
      primary = mapBtn('btn btn-primary');
    }
    const tiers = Object.keys(s.tier_counts).sort();
    const notice = X.cardNotice && X.cardNotice.series_id === c.series_id ? X.cardNotice : null;
    return h('article', { class: 'course-card', dataset: { series: c.series_id, status: c.status, installed: String(l.installed), active: String(l.active) }, 'aria-labelledby': `cc-title-${c.series_id}` },
      h('div', { class: 'cc-badges' }, h('span', { class: 'cc-avail' }, availabilityText(c)), pill),
      h('h3', { id: `cc-title-${c.series_id}` }, c.title),
      c.subtitle ? h('p', { class: 'cc-sub' }, c.subtitle) : null,
      h('p', { class: 'cc-excerpt' }, c.excerpt),
      c.highlights.length ? h('ul', { class: 'cc-highlights', 'aria-label': 'What you will be able to do' }, c.highlights.slice(0, 3).map((t) => h('li', null, t))) : null,
      h('div', { class: 'cc-meta' },
        c.level ? h('span', null, c.level) : null,
        h('span', null, h('b', null, String(c.estimated_hours)), ' hours'),
        c.in_catalog ? null : h('span', { class: 'badge', dataset: { sev: 'quiet' } }, 'Not in this catalog')),
      l.installed ? h('div', { class: 'cc-learner' },
        h('div', { class: 'small' }, l.segments_total ? `${l.segments_done}/${l.segments_total} steps done in the available lectures` : 'No lecture is available yet'),
        h('div', { class: 'row cc-mastery' },
          l.open_gaps ? h('span', { class: 'badge', dataset: { sev: 'moderate' } }, plural(l.open_gaps, 'open gap')) : null,
          l.update_available ? h('span', { class: 'badge', dataset: { sev: 'minor' } }, 'Update available') : null)) : null,
      h('div', { class: 'cc-actions' }, primary, second),
      !l.installed && !https ? h('p', { class: 'muted small' }, c.status === 'available'
        ? 'Lives in its own course repository. Click Mount from Git URL… to add it as a submodule, or connect a remote catalog.json with its HTTPS repository URL.'
        : 'Preview course: its roadmap and concept map are published ahead of the lectures. Questions about it are not saved to your study plan.') : null,
      notice ? h('div', { class: 'notice', dataset: { tone: 'err' }, role: 'alert' }, notice.text,
        notice.detail ? h('span', { class: 'mono' }, ` (${notice.detail})`) : null,
        notice.commands.length ? h('div', { style: 'margin-top:8px;display:grid;gap:6px' },
          h('span', null, 'To add it yourself, run this in a terminal you control, then reopen the Studio:'),
          notice.commands.map((cmd) => h('div', { class: 'codeline' }, h('code', null, cmd), h('button', { type: 'button', class: 'btn btn-small', onclick: async () => toast(await copyText(cmd) ? 'Command copied.' : 'Copy failed.') }, 'Copy')))) : null) : null,
      disclosure(`cc:${c.series_id}`, false, 'more cc-details', 'Course details',
        h('div', { class: 'cc-detail-body' },
          c.stack.length || c.tags.length ? h('div', { class: 'cc-tags' },
            c.stack.map((t) => h('span', { class: 'chip chip-accent' }, t)), c.tags.map((t) => h('span', { class: 'chip chip-quiet' }, t))) : null,
          c.phases_preview.length ? h('div', { class: 'cc-phases', 'aria-label': 'Phases' }, c.phases_preview.map((p, i) =>
            h('span', { class: 'phase-chip', title: `${p.title} · ${plural(p.lecture_count, 'lecture')}` }, h('b', null, `P${i + 1}`), h('span', null, p.title), h('i', null, String(p.lecture_count))))) : null,
          h('div', { class: 'small' }, h('b', null, String(s.concept_count)), ' concepts · ', h('b', null, String(s.edge_count)), ' prerequisite links'),
          s.concept_count ? h('div', { class: 'tierbar', role: 'img', 'aria-label': tiers.map((t) => `Tier ${t}: ${s.tier_counts[t]}`).join(', ') },
            tiers.filter((t) => s.tier_counts[t]).map((t) => h('span', { style: `flex-grow:${s.tier_counts[t]}`, dataset: { tier: t }, title: `Tier ${t}: ${plural(s.tier_counts[t], 'concept')}` }, `T${t} · ${s.tier_counts[t]}`))) : null,
          https ? h('div', { class: 'cc-repo muted small' }, 'Course repository: ', h('span', { class: 'mono' }, c.git_url)) : null,
          l.installed_sha ? h('div', { class: 'muted small' }, 'Pinned course commit: ', h('span', { class: 'mono' }, l.installed_sha.slice(0, 8))) : null)));
  }

  function renderCatalog() {
    const pane = $('ex-pane-catalog');
    const old = pane.querySelector('.ex-scroll');
    const top = old ? old.scrollTop : 0;
    const inner = h('div', { class: 'ex-inner' });
    if (!X.catalog) {
      add(inner, X.catalogError
        ? h('div', { class: 'notice', dataset: { tone: 'err' } }, 'The course catalog could not be loaded. ', h('button', { type: 'button', class: 'btn btn-small', onclick: openExplore }, 'Try again'))
        : h('div', { class: 'empty' }, 'Loading the course catalog…'));
    } else {
      const courses = X.catalog.courses;
      add(inner, resumeHero(),
        h('div', { class: 'block-head' }, h('div', null, h('h2', { id: 'catalog-title' }, 'Courses'),
          h('p', { class: 'lede' }, 'Available courses have lectures you can study now. Preview courses publish their roadmap and concept map first.'))),
        courses.length ? h('div', { class: 'course-grid', id: 'course-grid' }, courses.map(courseCard)) : h('div', { class: 'empty' }, 'This catalog lists no courses.'),
        disclosure('catalog-source', X.catalog.source.mode === 'remote_blocked_fallback', 'more catalog-source', 'Catalog source', sourceBar()));
    }
    const scroll = h('div', { class: 'ex-scroll' }, inner);
    add(clear(pane), scroll);
    scroll.scrollTop = top;
  }

  // --- Concept Map: direct neighbours first, the full layered map on request ------

  const CG = { W: 176, GAP: 14, PAD: 18, GUTTER: 112, LINE: 13, ROW_GAP: 26, SUB_GAP: 12, BAND_PAD: 16, MAX_ROW: 6, FONT_PX: 11.5 };
  let cgMeasure = null;
  function textWidth(text) {
    if (!cgMeasure) {
      const ctx = document.createElement('canvas').getContext('2d');
      if (ctx) {
        ctx.font = `500 ${CG.FONT_PX}px ${window.getComputedStyle($('app')).fontFamily || 'sans-serif'}`;
        cgMeasure = (t) => ctx.measureText(t).width;
      } else {
        cgMeasure = (t) => t.length * CG.FONT_PX * 0.56;
      }
    }
    return cgMeasure(text);
  }
  /** Greedy word wrap to a pixel width; long words are split, overflow ends in an ellipsis. */
  function wrapLabel(title, maxW, maxLines = 3) {
    const lines = [];
    let cur = '';
    for (let word of String(title).split(/\s+/).filter(Boolean)) {
      if (cur && textWidth(`${cur} ${word}`) > maxW) { lines.push(cur); cur = ''; }
      while (!cur && textWidth(word) > maxW && word.length > 1) {
        let cut = word.length - 1;
        while (cut > 1 && textWidth(word.slice(0, cut)) > maxW) cut -= 1;
        lines.push(word.slice(0, cut));
        word = word.slice(cut);
      }
      cur = cur ? `${cur} ${word}` : word;
    }
    if (cur) lines.push(cur);
    if (lines.length > maxLines) {
      let last = lines[maxLines - 1];
      while (last.length > 1 && textWidth(`${last}…`) > maxW) last = last.slice(0, -1);
      lines.length = maxLines;
      lines[maxLines - 1] = `${last.trimEnd()}…`;
    }
    return lines.length ? lines : [''];
  }

  /**
   * Layered layout, top to bottom. Tiers are horizontal bands (Tier 1 first);
   * inside a band a concept sits one row below its deepest same-tier
   * prerequisite, so every prerequisite is above what it unlocks. Rows are
   * ordered by barycentre sweeps to keep edges short, then relaxed sideways
   * toward their neighbours. A row with more than six concepts is staggered
   * over extra sub-rows so labels never touch.
   */
  function layoutGraph(g) {
    const byId = new Map(g.nodes.map((n) => [n.concept_id, n]));
    const pre = new Map(g.nodes.map((n) => [n.concept_id, n.prerequisites.filter((p) => byId.has(p) && p !== n.concept_id)]));
    const kids = new Map(g.nodes.map((n) => [n.concept_id, []]));
    for (const n of g.nodes) for (const p of pre.get(n.concept_id)) kids.get(p).push(n.concept_id);
    const depth = new Map();
    const visiting = new Set();
    const depthOf = (id) => {
      if (depth.has(id)) return depth.get(id);
      if (visiting.has(id)) return 0; // a cycle in course data must not hang the pane
      visiting.add(id);
      let d = 0;
      for (const p of pre.get(id)) if (byId.get(p).tier === byId.get(id).tier) d = Math.max(d, depthOf(p) + 1);
      visiting.delete(id);
      depth.set(id, d);
      return d;
    };
    const tiers = [...new Set(g.nodes.map((n) => n.tier))].sort((a, b) => a - b);
    const layers = [];
    for (const t of tiers) {
      const list = g.nodes.filter((n) => n.tier === t);
      const max = Math.max(...list.map((n) => depthOf(n.concept_id)));
      for (let d = 0; d <= max; d += 1) {
        const ids = list.filter((n) => depth.get(n.concept_id) === d).map((n) => n.concept_id).sort();
        if (ids.length) layers.push({ tier: t, ids });
      }
    }
    // Order within rows: barycentre of the neighbours above, then below.
    const at = new Map();
    const reindex = (L) => L.ids.forEach((id, i) => at.set(id, (i + 0.5) / L.ids.length));
    layers.forEach(reindex);
    const mean = (ids, of) => ids.reduce((s, id) => s + of.get(id), 0) / ids.length;
    for (let sweep = 0; sweep < 8; sweep += 1) {
      const down = sweep % 2 === 0;
      for (const L of down ? layers : [...layers].reverse()) {
        const key = new Map(L.ids.map((id) => {
          const nb = down ? pre.get(id) : kids.get(id);
          return [id, nb.length ? mean(nb, at) : at.get(id)];
        }));
        L.ids.sort((a, b) => key.get(a) - key.get(b) || (a < b ? -1 : 1));
        reindex(L);
      }
    }
    // Horizontal positions: start centred, then pull each row toward its neighbours.
    const pitch = CG.W + CG.GAP;
    const subRows = (L) => Math.ceil(L.ids.length / CG.MAX_ROW);
    const step = (L) => pitch / subRows(L);
    const need = (L) => (L.ids.length - 1) * step(L) + CG.W;
    const innerW = Math.max(3 * pitch - CG.GAP, ...layers.map(need));
    const x = new Map();
    for (const L of layers) L.ids.forEach((id, i) => x.set(id, (innerW - need(L)) / 2 + i * step(L)));
    const pack = (L, desired) => {
      const n = desired.length;
      const s = step(L);
      const f = desired.slice();
      const b = desired.slice();
      for (let i = 1; i < n; i += 1) f[i] = Math.max(f[i], f[i - 1] + s);
      for (let i = n - 2; i >= 0; i -= 1) b[i] = Math.min(b[i], b[i + 1] - s);
      const out = f.map((v, i) => (v + b[i]) / 2);
      out[0] = Math.max(0, out[0]);
      for (let i = 1; i < n; i += 1) out[i] = Math.max(out[i], out[i - 1] + s);
      out[n - 1] = Math.min(innerW - CG.W, out[n - 1]);
      for (let i = n - 2; i >= 0; i -= 1) out[i] = Math.min(out[i], out[i + 1] - s);
      return out;
    };
    for (let it = 0; it < 6; it += 1) {
      for (const L of it % 2 ? [...layers].reverse() : layers) {
        const desired = L.ids.map((id) => {
          const nb = [...pre.get(id), ...kids.get(id)];
          return nb.length ? mean(nb, x) : x.get(id);
        });
        pack(L, desired).forEach((v, i) => x.set(L.ids[i], v));
      }
    }
    // Vertical positions: bands, rows, staggered sub-rows.
    const labels = new Map(g.nodes.map((n) => [n.concept_id, wrapLabel(n.title, CG.W - 36, 4)]));
    const pos = new Map();
    const rows = [];
    const bands = [];
    let y = 0;
    for (const t of tiers) {
      const band = { tier: t, y0: y, count: 0 };
      y += CG.BAND_PAD;
      layers.filter((L) => L.tier === t).forEach((L, li) => {
        const k = subRows(L);
        for (let sub = 0; sub < k; sub += 1) {
          const ids = L.ids.filter((_, i) => i % k === sub);
          const lines = Math.max(...ids.map((id) => labels.get(id).length));
          const hgt = Math.max(34, 15 + lines * CG.LINE);
          if (sub) y += CG.SUB_GAP; else if (li) y += CG.ROW_GAP;
          for (const id of ids) pos.set(id, { x: CG.GUTTER + CG.PAD + x.get(id), y, w: CG.W, h: hgt, row: rows.length });
          rows.push(ids);
          band.count += ids.length;
          y += hgt;
        }
      });
      y += CG.BAND_PAD;
      band.y1 = y;
      bands.push(band);
    }
    return { graph: g, byId, pre, kids, pos, rows, bands, labels, width: CG.GUTTER + CG.PAD * 2 + innerW, height: y, rel: new Map(), nodeEls: new Map(), edgeEls: [] };
  }

  /** Direct and transitive prerequisites and dependents of one concept (memoised). */
  function graphRelations(id) {
    const lay = X.lay;
    if (lay.rel.has(id)) return lay.rel.get(id);
    const walk = (start, next) => {
      const out = new Set();
      const stack = [...next.get(start)];
      while (stack.length) {
        const n = stack.pop();
        if (out.has(n) || n === start) continue;
        out.add(n);
        for (const m of next.get(n)) stack.push(m);
      }
      return out;
    };
    const r = { up1: new Set(lay.pre.get(id)), down1: new Set(lay.kids.get(id)), up: walk(id, lay.pre), down: walk(id, lay.kids) };
    lay.rel.set(id, r);
    return r;
  }
  const svgEl = (tag, attrs, ...children) => {
    const el = document.createElementNS(SVG_NS, tag);
    for (const [k, v] of Object.entries(attrs || {})) if (v !== null && v !== undefined && v !== false) el.setAttribute(k, String(v));
    return add(el, children);
  };

  function statusGroup(n) {
    if (n.status === 'gap_open' || n.status === 'remediating') return 'gaps';
    if (n.status === 'developing') return 'progress';
    if (n.status === 'proficient' || n.status === 'mastered') return 'mastered';
    return 'none';
  }

  function nodeMatches(n, q) {
    if (X.tier !== 'all' && n.tier !== Number(X.tier)) return false;
    if (X.status !== 'all' && statusGroup(n) !== X.status) return false;
    if (!q) return true;
    return n.title.toLowerCase().includes(q) || n.concept_id.toLowerCase().includes(q) || (n.keywords || []).some((k) => k.toLowerCase().includes(q));
  }

  /** Where to start when nothing is selected: the current step's concept, else an open gap. */
  function defaultConcept(g) {
    const has = (id) => g.nodes.some((n) => n.concept_id === id);
    if (g.active && S.seriesId === g.series_id) {
      const seg = currentSegment();
      const hit = seg ? (seg.concept_ids || []).find(has) : null;
      if (hit) return hit;
    }
    const gap = g.nodes.find((n) => n.status === 'gap_open' || n.status === 'remediating');
    if (gap) return gap.concept_id;
    const first = [...g.nodes].sort((a, b) => a.tier - b.tier || b.dependents.length - a.dependents.length)[0];
    return first ? first.concept_id : null;
  }
  /** The graph to draw: the selected concept with its direct prerequisites and dependents, or everything. */
  function scopedGraph() {
    const g = X.graph;
    if (!g || !g.nodes.length || X.scope === 'full') return g;
    if (!X.sel || !g.nodes.some((n) => n.concept_id === X.sel)) X.sel = defaultConcept(g);
    if (X.near && X.near.base === g && X.near.sel === X.sel) return X.near.view;
    const self = g.nodes.find((n) => n.concept_id === X.sel);
    const keep = new Set([X.sel, ...self.prerequisites, ...self.dependents]);
    const nodes = g.nodes.filter((n) => keep.has(n.concept_id)).map((n) => ({
      ...n, all_prerequisites: n.prerequisites, all_dependents: n.dependents,
      prerequisites: n.concept_id === X.sel ? n.prerequisites.filter((p) => keep.has(p)) : n.prerequisites.filter((p) => p === X.sel),
    }));
    const edges = g.edges.filter((e) => (e.from === X.sel || e.to === X.sel) && keep.has(e.from) && keep.has(e.to));
    X.near = { base: g, sel: X.sel, view: { ...g, nodes, edges } };
    return X.near.view;
  }
  const observations = (n) => (n.evidence_count ? plural(n.evidence_count, 'observation') : 'No observations yet');
  function searchMatches() {
    const q = X.q.trim().toLowerCase();
    if (!q || !X.graph) return [];
    return X.graph.nodes.filter((n) => n.title.toLowerCase().includes(q) || n.concept_id.toLowerCase().includes(q) || (n.keywords || []).some((k) => k.toLowerCase().includes(q)))
      .sort((a, b) => Number(b.title.toLowerCase().startsWith(q)) - Number(a.title.toLowerCase().startsWith(q)) || a.tier - b.tier || a.title.localeCompare(b.title))
      .map((n) => n.concept_id);
  }
  function updateSearchCount() {
    const el = $('cg-count');
    if (!el) return;
    const list = searchMatches();
    el.textContent = !X.q.trim() ? '' : list.length ? `${Math.min(X.match + 1, list.length)} of ${list.length}` : 'No match';
    for (const id of ['cg-prev', 'cg-next']) { const b = $(id); if (b) b.disabled = list.length < 2; }
  }
  /** Search jumps to a concept and selects it, rather than dimming the rest. */
  function runSearch(q) {
    X.q = q;
    X.match = 0;
    const list = searchMatches();
    if (list.length) selectGraphNode(list[0], { toggle: false, reveal: true, history: 'search' });
    else if (!q.trim()) X.searching = false;
    updateSearchCount();
  }
  function stepMatch(d) {
    const list = searchMatches();
    if (!list.length) return;
    X.match = (X.match + d + list.length) % list.length;
    selectGraphNode(list[X.match], { toggle: false, reveal: true, history: 'search' });
    updateSearchCount();
  }
  function goBack() {
    const id = X.history.pop();
    X.searching = false;
    if (X.q) {
      X.q = '';
      X.match = 0;
      const input = $('cg-search');
      if (input) input.value = '';
    }
    if (id) selectGraphNode(id, { toggle: false, reveal: true, history: 'none' });
    updateSearchCount();
    updateBack();
  }
  function updateBack() { const b = $('cg-back'); if (b) b.disabled = !X.history.length; }

  /** Applies selection, hover, filters and search to the drawn graph without redrawing it. */
  function applyGraphState() {
    const lay = X.lay;
    if (!lay || !X.graph) return;
    const q = X.q.trim().toLowerCase();
    const filtering = X.scope === 'full' && (X.tier !== 'all' || X.status !== 'all');
    const focus = X.scope === 'full' && X.hover && lay.byId.has(X.hover) ? X.hover : X.sel;
    const rel = focus ? graphRelations(focus) : null;
    const full = X.chain === 'full';
    const relOf = new Map();
    let matches = 0;
    for (const [id, el] of lay.nodeEls) {
      const hit = !filtering || nodeMatches(lay.byId.get(id), '');
      if (hit) matches += 1;
      let r = '';
      if (rel) r = id === focus ? 'self' : rel.up1.has(id) ? 'pre' : rel.down1.has(id) ? 'post' : full && rel.up.has(id) ? 'pre-far' : full && rel.down.has(id) ? 'post-far' : '';
      relOf.set(id, { r, hit });
      el.dataset.rel = r;
      el.dataset.dim = String(rel ? !r : !hit);
      el.dataset.hit = String(filtering && hit);
      el.dataset.sel = String(id === X.sel);
      el.setAttribute('aria-pressed', String(id === X.sel));
    }
    const raised = [];
    for (const e of lay.edgeEls) {
      let r = '';
      if (rel) {
        if (e.to === focus) r = 'up';
        else if (e.from === focus) r = 'down';
        else if (full && rel.up.has(e.to)) r = 'up-far';
        else if (full && rel.down.has(e.from)) r = 'down-far';
      }
      e.el.dataset.rel = r;
      e.el.dataset.dim = String(rel ? !r : filtering && !(relOf.get(e.from).hit && relOf.get(e.to).hit));
      if (r === 'up' || r === 'down') raised.push(e.el);
    }
    // Direct links are drawn last so nothing else covers them.
    for (const el of raised) el.parentNode.appendChild(el);
    const count = $('cg-filter-count');
    if (count) count.textContent = filtering ? `${matches} of ${lay.nodeEls.size} shown` : '';
  }

  function fitZoom() {
    const wrap = $('cg-canvas');
    if (!wrap || !X.lay || wrap.clientWidth < 80) return 1;
    const w = (wrap.clientWidth - 24) / X.lay.width;
    // The full map never shrinks below a legible size: it scrolls inside its own canvas instead.
    if (X.scope === 'full') return Math.max(0.8, Math.min(1.2, w));
    const hgt = wrap.clientHeight > 200 ? (wrap.clientHeight - 24) / X.lay.height : w;
    return Math.max(0.6, Math.min(1.25, w, hgt));
  }
  function applyZoom() {
    const svg = $('cg-svg');
    if (!svg || !X.lay) return;
    svg.setAttribute('width', String(Math.round(X.lay.width * X.zoom)));
    svg.setAttribute('height', String(Math.round(X.lay.height * X.zoom)));
    const label = $('cg-zoom');
    if (label) label.textContent = `${Math.round(X.zoom * 100)}%`;
  }

  function setZoom(z, fit = false) {
    X.fit = fit;
    X.zoom = fit ? fitZoom() : Math.max(0.4, Math.min(2, z));
    applyZoom();
  }
  window.addEventListener('resize', () => { if (S.layout === 'explore' && X.tab === 'graph' && X.view === 'map' && X.fit && X.lay) window.requestAnimationFrame(() => setZoom(0, true)); });

  function revealNode(id) {
    const wrap = $('cg-canvas');
    const p = X.lay && X.lay.pos.get(id);
    if (!wrap || !p) return;
    const cx = (p.x + p.w / 2) * X.zoom;
    const cy = (p.y + p.h / 2) * X.zoom;
    const inView = cx > wrap.scrollLeft + 60 && cx < wrap.scrollLeft + wrap.clientWidth - 60 && cy > wrap.scrollTop + 40 && cy < wrap.scrollTop + wrap.clientHeight - 40;
    if (!inView) wrap.scrollTo({ left: Math.max(0, cx - wrap.clientWidth / 2), top: Math.max(0, cy - wrap.clientHeight / 2), behavior: REDUCED_MOTION.matches ? 'auto' : 'smooth' });
  }

  function selectGraphNode(id, { toggle = true, reveal = false, history = 'push' } = {}) {
    const g = X.graph;
    if (!g || (id !== null && !g.nodes.some((n) => n.concept_id === id))) return;
    const near = X.scope === 'near';
    let next = id;
    if (id === null || (toggle && X.sel === id)) {
      if (near) return; // the neighbourhood view always has a centre
      next = null;
    }
    if (next !== X.sel && X.sel) {
      if (history === 'push') { X.history.push(X.sel); X.searching = false; }
      else if (history === 'search' && !X.searching) { X.history.push(X.sel); X.searching = true; }
      if (X.history.length > 40) X.history.shift();
    }
    X.sel = next;
    X.hover = null;
    if (near || X.view === 'list') renderGraphBody();
    else if (X.lay) {
      for (const [nid, el] of X.lay.nodeEls) el.setAttribute('tabindex', nid === (X.sel || X.lay.rows[0][0]) ? '0' : '-1');
      applyGraphState();
      if (reveal && X.sel) revealNode(X.sel);
    }
    renderInspector();
    renderAuthorBar();
    updateBack();
  }

  function focusNode(id) {
    const el = X.lay && X.lay.nodeEls.get(id);
    if (!el) return;
    for (const other of X.lay.nodeEls.values()) other.setAttribute('tabindex', other === el ? '0' : '-1');
    el.focus({ preventScroll: true });
    revealNode(id);
  }

  function nodeKey(e, id) {
    const lay = X.lay;
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); selectGraphNode(id); return; }
    if (e.key === 'Escape') { selectGraphNode(null); return; }
    const p = lay.pos.get(id);
    const row = lay.rows[p.row];
    const i = row.indexOf(id);
    let next = null;
    if (e.key === 'ArrowRight') next = row[i + 1] || null;
    else if (e.key === 'ArrowLeft') next = row[i - 1] || null;
    else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      const other = lay.rows[p.row + (e.key === 'ArrowDown' ? 1 : -1)];
      if (other) next = other.reduce((best, o) => (Math.abs(lay.pos.get(o).x - p.x) < Math.abs(lay.pos.get(best).x - p.x) ? o : best), other[0]);
    } else return;
    e.preventDefault();
    if (next) focusNode(next);
  }
  function drawGraph() {
    const wrap = $('cg-canvas');
    const keep = [wrap.scrollLeft, wrap.scrollTop];
    const focused = document.activeElement && document.activeElement.closest ? document.activeElement.closest('.cg-node') : null;
    const focusedId = focused ? focused.dataset.id : null;
    clear(wrap);
    const g = scopedGraph();
    if (!g) {
      add(wrap, X.graphError
        ? h('div', { class: 'notice', dataset: { tone: 'err' }, style: 'margin:16px' }, X.graphError.code === 'unknown_series' ? 'That course is not in the current catalog and is not installed.' : 'The concept graph could not be loaded.')
        : h('div', { class: 'empty' }, 'Loading the concept graph…'));
      return;
    }
    if (!g.nodes.length) { add(wrap, h('div', { class: 'empty' }, 'This course does not publish a concept graph yet.')); return; }
    if (!X.lay || X.lay.graph !== g) X.lay = layoutGraph(g);
    const lay = X.lay;
    lay.nodeEls = new Map();
    lay.edgeEls = [];
    const svg = svgEl('svg', {
      id: 'cg-svg', class: 'cg-svg', viewBox: `0 0 ${lay.width} ${lay.height}`, role: 'group',
      'aria-label': `Concept graph of ${g.title}: ${g.nodes.length} concepts in ${lay.bands.length} tiers. Prerequisites are drawn above the concepts they unlock.`,
    });
    // Tier bands and their labels.
    const bandLayer = svgEl('g', { class: 'cg-bands', 'aria-hidden': 'true' });
    lay.bands.forEach((b, i) => {
      const meta = (g.tiers || []).find((t) => t.tier === b.tier);
      add(bandLayer, svgEl('rect', { class: 'cg-band', x: 0, y: b.y0, width: lay.width, height: b.y1 - b.y0, 'data-alt': String(i % 2) }),
        svgEl('rect', { class: 'cg-band-rule', x: CG.GUTTER - 8, y: b.y0 + 10, width: 2, height: b.y1 - b.y0 - 20, rx: 1 }),
        svgEl('text', { class: 'cg-tier', x: 14, y: b.y0 + 26 }, `TIER ${b.tier}`));
      const name = meta && meta.name ? wrapLabel(meta.name, CG.GUTTER - 30, 3) : [];
      name.forEach((line, li) => add(bandLayer, svgEl('text', { class: 'cg-tier-name', x: 14, y: b.y0 + 42 + li * 12.5 }, line)));
      add(bandLayer, svgEl('text', { class: 'cg-tier-count', x: 14, y: b.y0 + 44 + name.length * 12.5 + (name.length ? 2 : 0) }, plural(b.count, 'concept')));
    });
    // A small tier mark beside every later row, so a tall band stays labelled while scrolling.
    for (const ids of lay.rows) {
      const p = lay.pos.get(ids[0]);
      const b = lay.bands.find((x) => x.tier === lay.byId.get(ids[0]).tier);
      if (p.y - b.y0 > 96) add(bandLayer, svgEl('text', { class: 'cg-tier-mark', x: CG.GUTTER - 16, y: (p.y + p.h / 2 + 3.5).toFixed(1), 'text-anchor': 'end' }, `T${b.tier}`));
    }
    // Edges under nodes: prerequisite (above) to dependent (below).
    const edgeLayer = svgEl('g', { class: 'cg-edges', 'aria-hidden': 'true' });
    for (const e of g.edges) {
      const a = lay.pos.get(e.from);
      const b = lay.pos.get(e.to);
      if (!a || !b) continue;
      const downward = a.y <= b.y;
      const x1 = a.x + a.w / 2;
      const y1 = downward ? a.y + a.h : a.y;
      const x2 = b.x + b.w / 2;
      const y2 = downward ? b.y : b.y + b.h;
      const c = Math.max(14, Math.min(96, Math.abs(y2 - y1) * 0.45)) * (downward ? 1 : -1);
      // Links that span many rows are drawn fainter until something is selected.
      const el = svgEl('path', { class: 'cg-edge', 'data-long': String(Math.abs(a.row - b.row) >= 4), d: `M${x1.toFixed(1)} ${y1.toFixed(1)} C${x1.toFixed(1)} ${(y1 + c).toFixed(1)}, ${x2.toFixed(1)} ${(y2 - c).toFixed(1)}, ${x2.toFixed(1)} ${y2.toFixed(1)}` });
      lay.edgeEls.push({ el, from: e.from, to: e.to });
      add(edgeLayer, el);
    }
    const nodeLayer = svgEl('g', { class: 'cg-nodes' });
    const first = X.sel || lay.rows[0][0];
    for (const n of g.nodes) {
      const p = lay.pos.get(n.concept_id);
      const lines = lay.labels.get(n.concept_id);
      const gap = n.status === 'gap_open' || n.status === 'remediating';
      const top = (p.h - lines.length * CG.LINE) / 2 + CG.FONT_PX - 1;
      const el = svgEl('g', {
        class: 'cg-node', transform: `translate(${p.x.toFixed(1)} ${p.y.toFixed(1)})`, 'data-id': n.concept_id, 'data-status': n.status, 'data-tier': String(n.tier),
        role: 'button', tabindex: n.concept_id === first ? '0' : '-1', 'aria-pressed': 'false',
        'aria-label': `${n.title}. Tier ${n.tier}. ${CG_STATUS_LABEL[n.status] || n.status}${n.mastery !== null ? `, mastery ${Math.round(n.mastery * 100)} percent` : ''}. ${plural((n.all_prerequisites || n.prerequisites).length, 'prerequisite')}, ${plural((n.all_dependents || n.dependents).length, 'dependent')}.`,
      },
      svgEl('title', null, `${n.title} — ${CG_STATUS_LABEL[n.status] || n.status}`),
      svgEl('rect', { class: 'ring', x: -3.5, y: -3.5, width: p.w + 7, height: p.h + 7, rx: 11 }),
      svgEl('rect', { class: 'box', x: 0, y: 0, width: p.w, height: p.h, rx: 8 }),
      svgEl('circle', { class: 'dot', cx: 13, cy: p.h / 2, r: 4 }),
      svgEl('text', { class: 'label', x: 25, y: top.toFixed(1) }, lines.map((line, i) => svgEl('tspan', { x: 25, dy: i ? CG.LINE : 0 }, line))),
      n.mastery !== null ? svgEl('rect', { class: 'bar-bg', x: 25, y: p.h - 6, width: p.w - 37, height: 2.5, rx: 1.25 }) : null,
      n.mastery !== null ? svgEl('rect', { class: 'bar', x: 25, y: p.h - 6, width: Math.max(2, (p.w - 37) * Math.max(0, Math.min(1, n.mastery))).toFixed(1), height: 2.5, rx: 1.25 }) : null,
      gap ? svgEl('g', { class: 'flag', transform: `translate(${p.w - 36} -8)` },
        svgEl('rect', { x: 0, y: 0, width: 32, height: 15, rx: 7.5 }), svgEl('text', { x: 16, y: 10.6, 'text-anchor': 'middle' }, 'GAP')) : null);
      lay.nodeEls.set(n.concept_id, el);
      add(nodeLayer, el);
    }
    add(svg, bandLayer, edgeLayer, nodeLayer);
    const idOf = (t) => { const el = t && t.closest ? t.closest('.cg-node') : null; return el ? el.dataset.id : null; };
    svg.addEventListener('click', (e) => { const id = idOf(e.target); if (id) selectGraphNode(id); else if (X.sel) selectGraphNode(null); });
    svg.addEventListener('pointerover', (e) => { const id = idOf(e.target); if (id && id !== X.hover) { X.hover = id; applyGraphState(); } });
    svg.addEventListener('pointerout', (e) => { if (idOf(e.target) && !idOf(e.relatedTarget) && X.hover) { X.hover = null; applyGraphState(); } });
    svg.addEventListener('focusin', (e) => { const id = idOf(e.target); if (id && id !== X.hover) { X.hover = id; applyGraphState(); } });
    svg.addEventListener('focusout', (e) => { if (!idOf(e.relatedTarget) && X.hover) { X.hover = null; applyGraphState(); } });
    svg.addEventListener('keydown', (e) => { const id = idOf(e.target); if (id) nodeKey(e, id); });
    add(wrap, svg);
    if (X.fit) X.zoom = fitZoom();
    applyZoom();
    wrap.scrollLeft = keep[0];
    wrap.scrollTop = keep[1];
    applyGraphState();
    if (focusedId && lay.nodeEls.has(focusedId)) lay.nodeEls.get(focusedId).focus({ preventScroll: true });
  }

  /** A readable alternative to the drawn map: the same concepts as a list. */
  function renderGraphList() {
    const wrap = clear($('cg-canvas'));
    const g = X.graph;
    if (!g) {
      add(wrap, X.graphError
        ? h('div', { class: 'notice', dataset: { tone: 'err' }, style: 'margin:16px' }, X.graphError.code === 'unknown_series' ? 'That course is not in the current catalog and is not installed.' : 'The concept map could not be loaded.')
        : h('div', { class: 'empty' }, 'Loading the concept map…'));
      return;
    }
    if (!g.nodes.length) { add(wrap, h('div', { class: 'empty' }, 'This course does not publish a concept map yet.')); return; }
    const byId = new Map(g.nodes.map((n) => [n.concept_id, n]));
    const row = (n) => h('button', {
      type: 'button', class: 'cg-row', dataset: { id: n.concept_id, status: n.status, fk: `cgr-${n.concept_id}` }, 'aria-pressed': String(n.concept_id === X.sel),
      onclick: () => selectGraphNode(n.concept_id, { toggle: false }),
    }, h('span', { class: 'cg-row-title' }, n.title),
    h('span', { class: 'muted small' }, `Tier ${n.tier} · ${CG_STATUS_LABEL[n.status] || n.status}${g.live_mastery ? ` · ${observations(n).toLowerCase()}` : ''}`));
    const block = (title, list, empty) => h('section', { class: 'cg-list-sec' }, h('h3', null, title), list.length ? list.map(row) : h('p', { class: 'muted small' }, empty));
    const list = h('div', { class: 'cg-list' });
    if (X.scope === 'near') {
      scopedGraph();
      const self = byId.get(X.sel);
      const pick = (ids) => ids.map((id) => byId.get(id)).filter(Boolean);
      add(list, block(`Needs first (${self.prerequisites.length})`, pick(self.prerequisites), 'Nothing: this is a starting point.'),
        block('Selected', [self], ''),
        block(`Unlocks (${self.dependents.length})`, pick(self.dependents), 'Nothing yet: this is an end goal.'));
    } else {
      for (const t of [...new Set(g.nodes.map((n) => n.tier))].sort((a, b) => a - b)) {
        const meta = (g.tiers || []).find((x) => x.tier === t);
        const nodes = g.nodes.filter((n) => n.tier === t && nodeMatches(n, ''));
        if (nodes.length) add(list, block(`Tier ${t}${meta && meta.name ? ` · ${meta.name}` : ''} (${nodes.length})`, nodes, ''));
      }
    }
    add(wrap, list);
  }

  function renderGraphBody() {
    const zoomer = document.querySelector('.cg-zoomer');
    if (zoomer) zoomer.hidden = X.view === 'list';
    keepFocus(() => { if (X.view === 'list') renderGraphList(); else drawGraph(); });
  }

  function resumeStepButton(cls, id = 'cg-resume') {
    const g = X.graph;
    if (!g || !g.active || S.seriesId !== g.series_id || !base()) return null;
    const seg = currentSegment();
    return h('button', { type: 'button', class: cls, id, dataset: { fk: id }, title: seg ? `${lectureDisplay(S.lectureId)} · step ${stepIndex() + 1}: ${stepDisplayTitle(seg)}` : lectureDisplay(S.lectureId), onclick: () => setLayout('lecture') }, 'Resume this step');
  }

  function renderGraphToolbar() {
    const bar = clear($('cg-toolbar'));
    const g = X.graph;
    const courses = X.catalog ? X.catalog.courses : [];
    const label = (c) => `${c.title} (${c.learner.installed ? 'your course' : 'preview'})`;
    const option = (c) => h('option', { value: c.series_id, selected: c.series_id === X.seriesId }, label(c));
    const mine = courses.filter((c) => c.learner.installed);
    const rest = courses.filter((c) => !c.learner.installed);
    const listedIds = new Set(courses.map((c) => c.series_id));
    const extraDrafts = (S.drafts || []).filter((d) => !listedIds.has(d.series_id));
    const select = h('select', {
      id: 'cg-course', class: 'cg-select', 'aria-label': 'Course', dataset: { fk: 'cg-course' },
      onchange: async (e) => { X.seriesId = e.target.value; X.graph = null; X.lay = null; renderGraphPane(); await loadGraph(e.target.value); renderExplore(); },
    },
    mine.length ? h('optgroup', { label: 'Your courses' }, mine.map(option)) : null,
    extraDrafts.length ? h('optgroup', { label: 'Drafts' }, extraDrafts.map((d) => h('option', { value: d.series_id, selected: d.series_id === X.seriesId }, `${d.title || d.series_id} (draft)`))) : null,
    rest.length ? h('optgroup', { label: 'Preview' }, rest.map(option)) : null,
    !courses.length && !extraDrafts.length && g ? h('option', { value: g.series_id, selected: true }, g.title) : null);
    if (X.seriesId) select.value = X.seriesId;
    const tiers = g ? [...new Set(g.nodes.map((n) => n.tier))].sort((a, b) => a - b) : [];
    const seg = (name, value, current, text, set, extra = {}) => h('button', {
      type: 'button', 'aria-pressed': String(current === value), dataset: { [name]: value, fk: `cg-${name}-${value}` }, ...extra,
      onclick: () => { set(value); renderGraphToolbar(); renderGraphBody(); renderInspector(); },
    }, text);
    const live = Boolean(g && g.live_mastery);
    const full = X.scope === 'full';
    add(bar,
      h('div', { class: 'cg-field' }, h('label', { for: 'cg-course' }, 'Course'), select,
        g && !live ? h('span', { class: 'badge', id: 'cg-source', dataset: { sev: 'stretch' }, title: 'Preview from the catalog: this course is not installed, so nothing here is tracked' }, 'Preview') : null),
      h('div', { class: 'cg-field' },
        h('button', { type: 'button', class: 'btn btn-small', id: 'cg-back', dataset: { fk: 'cg-back' }, disabled: !X.history.length, title: 'Back to the concept you looked at before', onclick: goBack }, '← Back'),
        h('label', { class: 'sr-only', for: 'cg-search' }, 'Find a concept'),
        h('input', {
          type: 'search', id: 'cg-search', class: 'search', placeholder: 'Find a concept…', value: X.q, dataset: { fk: 'cg-search' },
          oninput: (e) => runSearch(e.target.value),
          onkeydown: (e) => { if (e.key === 'Enter') { e.preventDefault(); stepMatch(e.shiftKey ? -1 : 1); } },
        }),
        h('button', { type: 'button', class: 'btn btn-small', id: 'cg-prev', dataset: { fk: 'cg-prev' }, 'aria-label': 'Previous match', title: 'Previous match', disabled: true, onclick: () => stepMatch(-1) }, '‹'),
        h('button', { type: 'button', class: 'btn btn-small', id: 'cg-next', dataset: { fk: 'cg-next' }, 'aria-label': 'Next match', title: 'Next match', disabled: true, onclick: () => stepMatch(1) }, '›'),
        h('span', { class: 'muted small', id: 'cg-count', 'aria-live': 'polite' })),
      h('div', { class: 'cg-field' },
        h('div', { class: 'seg-control', role: 'group', 'aria-label': 'View' },
          seg('view', 'map', X.view, 'Map', (v) => { X.view = v; }), seg('view', 'list', X.view, 'List', (v) => { X.view = v; })),
        g ? h('button', {
          type: 'button', class: 'btn btn-small', id: 'cg-scope', dataset: { fk: 'cg-scope' }, 'aria-pressed': String(full),
          title: full ? 'Back to the selected concept and its direct neighbours' : 'Show every concept in the course',
          onclick: () => { X.scope = full ? 'near' : 'full'; X.lay = null; X.fit = true; renderGraphToolbar(); renderGraphBody(); renderInspector(); if (X.scope === 'full' && X.sel && X.view === 'map') revealNode(X.sel); },
        }, full ? 'Neighbours only' : `Full map (${g.nodes.length})`) : null),
      full ? h('div', { class: 'cg-field' }, h('span', { class: 'cg-label', id: 'cg-tier-label' }, 'Tier'),
        h('div', { class: 'seg-control', role: 'group', 'aria-labelledby': 'cg-tier-label' },
          seg('tier', 'all', X.tier, 'All', (v) => { X.tier = v; }), tiers.map((t) => seg('tier', String(t), X.tier, `T${t}`, (v) => { X.tier = v; })))) : null,
      full && live ? h('div', { class: 'cg-field' }, h('span', { class: 'cg-label', id: 'cg-status-label' }, 'Status'),
        h('div', { class: 'seg-control', role: 'group', 'aria-labelledby': 'cg-status-label' },
          [['all', 'All'], ['gaps', 'Open gaps'], ['progress', 'In progress'], ['mastered', 'Mastered']].map(([v, t]) => seg('status', v, X.status, t, (val) => { X.status = val; }))),
        h('span', { class: 'muted small', id: 'cg-filter-count' })) : null,
      h('span', { class: 'spacer' }),
      resumeStepButton('btn btn-small btn-primary', 'cg-resume'));
    updateSearchCount();
  }

  async function openGraphLecture(lectureId, authored) {
    const g = X.graph;
    if (!g || g.source !== 'mounted') return;
    if (!g.active) {
      try { S.repo = await api('/api/repo/series/select', { series_id: g.series_id }); } catch (e) { toast(errorText(e)); return; }
      await switchSeriesView();
    }
    if (authored) await studyLecture(lectureId);
    else openLectureDetail(lectureId);
  }

  function renderAuthorBar() {
    const bar = $('cg-author-bar');
    if (!bar) return;
    const g = X.graph;
    const seriesId = (g && g.series_id) || X.seriesId;
    const draft = (g && g.authoring) || draftBySeries(seriesId) || null;
    const installed = Boolean(g && g.source === 'mounted');
    if (!draft && !installed) {
      bar.hidden = true;
      clear(bar);
      return;
    }
    bar.hidden = false;
    if (!draft) {
      bar.className = 'cg-author-bar cg-author-bar-compact';
      add(clear(bar), h('div', { class: 'cg-author-row' },
        h('span', { class: 'muted small' }, 'Installed base course — edits happen on a separate local contribution branch.'),
        h('span', { class: 'spacer' }),
        h('button', { type: 'button', class: 'btn btn-small', id: 'cg-evolve-btn', dataset: { fk: 'cg-evolve' }, onclick: () => openEvolveCourseModal(seriesId) }, 'Update / Evolve course')));
      return;
    }
    bar.className = 'cg-author-bar';
    const cd = S.commentDraft;
    if (cd.seriesId !== seriesId) {
      cd.seriesId = seriesId;
      cd.text = '';
      cd.urls = '';
      cd.books = '';
      cd.error = null;
      cd.busy = false;
      cd.agent = defaultAskAgent();
      cd.scope = X.sel ? 'node' : 'graph';
      cd.openTouched = false;
      cd.open = draft.stage === 'explore' || draft.stage === 'graph_review';
    }
    const [sev, , barStageLabel] = DRAFT_STAGE[draft.stage] || DRAFT_STAGE.explore;
    const workers = draft.parallel_workers || S.settings.authoring.parallel_workers || 3;
    const branch = draft.branch || 'main';
    const selectedNode = X.sel && g ? (g.nodes || []).find((n) => n.concept_id === X.sel) || null : null;
    if (!selectedNode && cd.scope === 'node') cd.scope = 'graph';
    const busyApprove = S.authorBusy.has(`approve:${seriesId}`);
    const busyPush = S.authorBusy.has(`push:${seriesId}`);
    const hasOrigin = Boolean(draft.remotes && draft.remotes.origin);
    const comments = Array.isArray(draft.graph_comments) ? draft.graph_comments : [];
    const nodeTitleOf = (cid) => {
      if (!cid) return 'Whole graph';
      const hit = g && (g.nodes || []).find((n) => n.concept_id === cid);
      return hit ? hit.title : cid;
    };

    const approveBtn = h('button', {
      type: 'button', class: 'btn btn-primary btn-small', id: 'cg-approve-btn', disabled: busyApprove,
      dataset: { fk: 'cg-approve' },
      onclick: async () => {
        if (S.authorBusy.has(`approve:${seriesId}`)) return;
        S.authorBusy.add(`approve:${seriesId}`);
        renderAuthorBar();
        try {
          const agent = (cd.agent || defaultAskAgent()).trim();
          const res = await api('/api/author/approve', { series_id: seriesId, parallel_workers: workers, agent });
          if (res && res.draft) upsertDraft(res.draft);
          await loadDrafts();
          await handOffAuthorPrompt(res, {
            seriesId, agent, title: `Build ${draft.title || seriesId}`,
            okMessage: `Approved concept graph (${workers} agents at a time)`,
          });
        } catch (e) {
          toast(errorText(e));
        } finally {
          S.authorBusy.delete(`approve:${seriesId}`);
          renderAuthorBar();
        }
      },
    }, busyApprove ? 'Approving…' : `Approve Graph & Build Lectures (${workers} at a time)`);

    let commentForm = null;
    if (cd.open) {
      const scopeSel = h('select', {
        id: 'cg-comment-scope', 'aria-label': 'Feedback scope', dataset: { fk: 'cg-comment-scope' },
        onchange: (e) => { cd.scope = e.target.value; },
      },
      h('option', { value: 'graph', selected: cd.scope === 'graph' }, 'Whole graph'),
      selectedNode ? h('option', { value: 'node', selected: cd.scope === 'node' }, `Selected concept: ${selectedNode.title}`) : null);
      scopeSel.value = cd.scope;
      const textArea = h('textarea', {
        id: 'cg-comment-text', placeholder: 'Describe concepts to add, split, reorder, or remove…',
        disabled: cd.busy, dataset: { fk: 'cg-comment-text' },
        oninput: (e) => { cd.text = e.target.value; },
      });
      textArea.value = cd.text;
      const urlsInput = h('textarea', {
        id: 'cg-comment-urls', class: 'field-mono-short', placeholder: 'Optional extra seed URLs (one per line)',
        disabled: cd.busy, dataset: { fk: 'cg-comment-urls' }, spellcheck: 'false',
        oninput: (e) => { cd.urls = e.target.value; },
      });
      urlsInput.value = cd.urls;
      const booksInput = h('textarea', {
        id: 'cg-comment-books', class: 'field-short', placeholder: 'Optional extra books (Title | Author | Link/Path | Chapters, one per line)',
        disabled: cd.busy, dataset: { fk: 'cg-comment-books' },
        oninput: (e) => { cd.books = e.target.value; },
      });
      booksInput.value = cd.books;
      const agentSel = buildAgentSelect({
        id: 'cg-comment-agent', value: cd.agent || '', disabled: cd.busy, fk: 'cg-comment-agent',
        ariaLabel: 'Agent for graph refinement',
        onchange: (v) => { cd.agent = v; },
      });
      const submitComment = async () => {
        if (cd.busy) return;
        const comment = textArea.value.trim();
        if (!comment) { cd.error = 'Enter your feedback before sending.'; renderAuthorBar(); return; }
        cd.text = comment;
        cd.urls = urlsInput.value;
        cd.books = booksInput.value;
        cd.scope = scopeSel.value;
        cd.agent = agentSel.value;
        cd.busy = true;
        cd.error = null;
        renderAuthorBar();
        try {
          const res = await api('/api/author/comment', {
            series_id: seriesId,
            concept_id: cd.scope === 'node' && selectedNode ? selectedNode.concept_id : null,
            comment,
            additional_urls: splitLines(cd.urls),
            books: parseBookLines(cd.books),
            agent: (cd.agent || '').trim(),
          });
          if (res && res.draft) upsertDraft(res.draft);
          cd.text = '';
          cd.urls = '';
          cd.books = '';
          await loadDrafts();
          await handOffAuthorPrompt(res, {
            seriesId, agent: cd.agent, title: `Refine ${draft.title || seriesId}`,
            okMessage: 'Saved graph feedback',
          });
        } catch (e) {
          cd.error = errorText(e);
        } finally {
          cd.busy = false;
          renderAuthorBar();
        }
      };
      commentForm = h('div', { class: 'cg-comment-form', id: 'cg-comment-form' },
        h('div', { class: 'row' },
          h('strong', { class: 'small' }, 'Comment / Refine Graph'),
          h('label', { class: 'muted small', for: 'cg-comment-scope' }, 'Scope:'),
          scopeSel,
          h('span', { class: 'spacer' }),
          h('label', { class: 'muted small', for: 'cg-comment-agent' }, 'Agent:'),
          agentSel),
        textArea,
        h('div', { class: 'field-grid' }, urlsInput, booksInput),
        cd.error ? h('div', { class: 'notice', dataset: { tone: 'err' }, role: 'alert' }, cd.error) : null,
        h('div', { class: 'row' },
          h('button', { type: 'button', class: 'btn btn-primary btn-small', id: 'cg-comment-submit', disabled: cd.busy, dataset: { fk: 'cg-comment-submit' }, onclick: submitComment }, cd.busy ? 'Sending…' : 'Send feedback & refine'),
          h('button', { type: 'button', class: 'btn btn-small btn-ghost', disabled: cd.busy, onclick: () => { cd.open = false; cd.openTouched = true; renderAuthorBar(); } }, 'Hide form')));
    }

    const history = comments.length ? disclosure(`cg-hist:${seriesId}`, true, 'more', `Feedback history (${comments.length})`,
      h('div', { class: 'cg-comments-list', id: 'cg-comments-list' },
        [...comments].reverse().map((c) => h('div', { class: 'cg-comment-item', dataset: { id: c.id || '' } },
          h('div', { class: 'cg-comment-head' },
            h('span', { class: 'badge', dataset: { sev: c.concept_id ? 'primary' : 'quiet' } }, nodeTitleOf(c.concept_id)),
            c.created_at ? h('span', null, dateLabel(c.created_at)) : null),
          h('p', null, c.comment || ''),
          Array.isArray(c.additional_urls) && c.additional_urls.length ? h('div', { class: 'muted small mono' }, c.additional_urls.join(' · ')) : null,
          Array.isArray(c.books) && c.books.length ? h('div', { class: 'muted small' }, `Books: ${c.books.map((b) => [b.title, b.chapters].filter(Boolean).join(' · ')).join('; ')}`) : null)))) : null;

    keepFocus(() => {
      add(clear(bar),
        h('div', { class: 'cg-author-row' },
          h('span', { class: 'badge', dataset: { sev: 'quiet' } }, draft.mode === 'evolve' ? 'Course evolution' : 'Course draft'),
          h('span', { class: 'badge', id: 'cg-draft-stage', dataset: { sev } }, barStageLabel),
          h('span', { class: 'chip chip-quiet mono', id: 'cg-draft-branch' }, branch),
          h('span', { class: 'chip chip-quiet', id: 'cg-draft-workers' }, `parallel_workers = ${workers}`),
          h('span', { class: 'spacer' }),
          h('button', {
            type: 'button', class: 'btn btn-small', id: 'cg-comment-toggle', 'aria-expanded': String(cd.open),
            dataset: { fk: 'cg-comment-toggle' },
            onclick: () => { cd.open = !cd.open; cd.openTouched = true; renderAuthorBar(); },
          }, cd.open ? 'Hide comment form' : 'Comment / Refine Graph'),
          approveBtn,
          hasOrigin ? h('button', {
            type: 'button', class: 'btn btn-small', id: 'cg-push-btn', disabled: busyPush, dataset: { fk: 'cg-push' },
            onclick: () => pushDraftBranch(seriesId, branch, renderAuthorBar),
          }, busyPush ? 'Pushing…' : 'Push to Fork') : null,
          installed ? h('button', { type: 'button', class: 'btn btn-small btn-ghost', id: 'cg-evolve-btn', dataset: { fk: 'cg-evolve' }, onclick: () => openEvolveCourseModal(seriesId) }, 'Update / Evolve') : null),
        renderPushResult(seriesId),
        commentForm,
        history);
    });
  }

  function renderInspector() {
    const root = $('cg-inspector');
    if (!root) return;
    clear(root);
    const g = X.graph;
    if (!g) { add(root, h('p', { class: 'muted' }, X.graphBusy ? 'Loading…' : 'Choose a course to see its concept map.')); return; }
    const byId = new Map(g.nodes.map((n) => [n.concept_id, n]));
    const chips = (ids, empty) => (ids.length ? h('div', { class: 'linklist' }, ids.filter((id) => byId.has(id)).map((id) => {
      const o = byId.get(id);
      return h('button', { type: 'button', class: 'cg-chip', dataset: { status: o.status, id }, title: `${o.title} · Tier ${o.tier} · ${CG_STATUS_LABEL[o.status] || o.status}`, onclick: () => selectGraphNode(id, { toggle: false, reveal: true }) }, o.title);
    })) : h('span', { class: 'muted' }, empty));
    const n = X.sel ? byId.get(X.sel) : null;
    if (!n) {
      const gaps = g.nodes.filter((x) => x.status === 'gap_open' || x.status === 'remediating');
      add(root,
        h('div', { class: 'eyebrow' }, g.live_mastery ? 'Your course' : 'Preview course'),
        h('h3', null, g.title),
        g.subtitle ? h('p', { class: 'muted small' }, g.subtitle) : null,
        g.live_mastery ? null : h('div', { class: 'notice', style: 'margin-top:8px' }, 'This is the preview published in the catalog. Nothing here is tracked until the course is added and you start studying.'),
        h('dl', { class: 'kv' },
          h('dt', null, 'Concepts'), h('dd', null, String(g.stats.concept_count)),
          h('dt', null, 'Prerequisite links'), h('dd', null, String(g.stats.edge_count)),
          g.live_mastery ? [h('dt', null, 'Open gaps'), h('dd', null, String(g.stats.open_gaps))] : null),
        gaps.length ? h('div', { class: 'insp-block' }, h('div', { class: 'eyebrow' }, 'Open gaps'), chips(gaps.map((x) => x.concept_id), 'none')) : null,
        h('p', { class: 'muted small', style: 'margin-top:10px' }, 'Prerequisites sit above what they unlock. Select a concept to see what it needs and what it unlocks. Arrow keys move between concepts.'));
      return;
    }
    const m = n.mastery;
    const taught = n.taught_in;
    const gapTone = n.status === 'gap_open' ? 'gap' : n.status === 'remediating' ? 'amber' : null;
    const mine = g.source === 'mounted' && g.active && S.seriesId === g.series_id;
    const activeTitle = S.course && S.course.course ? S.course.course.title : 'your current course';
    const general = `In the course “${g.title}”, what is “${n.title}” and what should I know before studying it?`;
    add(root,
      h('div', { class: 'insp-head' },
        h('div', { class: 'row' },
          h('span', { class: 'badge', dataset: { sev: 'primary' } }, `Tier ${n.tier}`),
          h('span', { class: 'badge', id: 'insp-status', dataset: { sev: CG_STATUS_SEV[n.status] || 'quiet' } }, CG_STATUS_LABEL[n.status] || n.status),
          n.gap ? h('span', { class: 'badge', dataset: { sev: n.gap.severity || 'moderate' } }, `${SEVERITY_LABEL[n.gap.severity] || 'Gap'} · ${n.gap.status}`) : null),
        X.scope === 'full' ? h('button', { type: 'button', class: 'btn btn-small btn-ghost', 'aria-label': 'Clear selection', title: 'Clear selection', onclick: () => selectGraphNode(null) }, icon('close', '')) : null),
      h('h3', { id: 'insp-title' }, n.title),
      n.summary ? h('p', { class: 'insp-summary' }, n.summary) : null,
      g.live_mastery ? [
        // Evidence first: the number of observations is more honest than a decimal estimate.
        h('div', { class: 'insp-evidence', id: 'insp-evidence' }, observations(n)),
        h('div', { class: 'meter', dataset: gapTone ? { tone: gapTone } : null, role: 'img', 'aria-label': m === null ? 'No mastery evidence yet' : `Mastery estimate ${Math.round(m * 100)} percent` }, h('i', { style: `width:${Math.round((m === null ? 0 : m) * 100)}%` })),
        h('div', { class: 'small muted' }, m === null ? 'An estimate appears after your first answer or question.' : `Rough estimate ${Math.round(m * 100)}%, from ${observations(n).toLowerCase()}`)] : null,
      n.gap && n.gap.first_lecture_id ? h('div', { class: 'small', style: 'margin-top:4px' }, `Gap first seen in ${lectureDisplay(n.gap.first_lecture_id)}.`) : null,
      h('dl', { class: 'kv' },
        h('dt', null, 'Needs first'), h('dd', null, chips(n.prerequisites, 'nothing: a starting point')),
        h('dt', null, 'Unlocks'), h('dd', null, chips(n.dependents, 'nothing yet: an end goal')),
        h('dt', null, 'Taught in'),
        h('dd', null, taught
          ? h('button', { type: 'button', class: 'cg-lecture', id: 'insp-lecture', title: taught.status === 'full' ? 'Open this lecture' : 'This lecture is planned; show its outline', onclick: () => openGraphLecture(taught.lecture_id, taught.status === 'full') },
            h('span', { class: 'mono' }, taught.lecture_id), h('span', null, plain(taught.title)),
            h('span', { class: 'badge', dataset: { sev: taught.status === 'full' ? 'ok' : 'quiet' } }, taught.status === 'full' ? 'Available' : 'Planned'))
          : h('span', { class: 'muted' }, g.live_mastery ? 'assumed background' : 'add the course to see lectures')),
        n.used_in && n.used_in.length ? h('dt', null, 'Also used in') : null,
        n.used_in && n.used_in.length ? h('dd', null, h('span', { class: 'mono small' }, n.used_in.join(' · '))) : null),
      n.remedial_bridge_summary ? disclosure('insp-bridge', Boolean(n.gap), 'more', 'Short review', md(n.remedial_bridge_summary, 'prose compact')) : null,
      n.remedial_resources && n.remedial_resources.length ? h('div', { class: 'insp-block' }, h('div', { class: 'eyebrow' }, 'Verified resources'), resourceList(n.remedial_resources)) : null,
      n.remedial_pop_questions && n.remedial_pop_questions.length ? h('details', { class: 'more' }, h('summary', null, `Check questions (${n.remedial_pop_questions.length})`),
        h('ol', { class: 'insp-questions' }, n.remedial_pop_questions.map((q) => h('li', null, q.prompt)))) : null,
      mine ? renderInspectorPropositions(n.concept_id) : null,
      mine
        ? h('div', { class: 'card-foot' },
          h('button', { type: 'button', class: 'btn btn-primary', id: 'insp-ask', onclick: () => askFromCard({ item_id: n.concept_id }, `Can we review ${n.title}? `) }, 'Ask about this concept'),
          resumeStepButton('btn', 'insp-resume'))
        // Never log a question about another course against the one being studied.
        : h('div', { class: 'notice insp-guard', id: 'insp-guard' },
          h('p', null, g.source === 'mounted'
            ? `This is not the course you are studying. Questions are saved to the study plan of ${activeTitle}, so nothing can be asked and saved from here.`
            : `Preview course. Questions about it are not saved to your ${activeTitle} study plan.`),
          h('div', { class: 'row', style: 'margin-top:8px' },
            h('button', { type: 'button', class: 'btn btn-small', id: 'insp-copy', onclick: async () => toast(await copyText(general) ? 'Copied. Paste it into any chat. Nothing was saved to your study plan.' : 'Copy failed.') }, 'Copy a general chat question'),
            g.source === 'mounted' ? h('button', { type: 'button', class: 'btn btn-small', onclick: () => { const c = courseById(g.series_id); if (c) openCourse(c); } }, 'Open this course') : null),
          h('p', { class: 'muted small', style: 'margin-top:6px' }, `“${general}”`)));
  }

  function renderGraphPane() {
    const pane = $('ex-pane-graph');
    if (!$('cg-toolbar')) {
      const legend = (cls, text) => h('span', null, h('i', { class: cls }), text);
      add(clear(pane),
        h('div', { class: 'cg-toolbar', id: 'cg-toolbar', role: 'toolbar', 'aria-label': 'Concept map controls' }),
        h('div', { class: 'cg-author-bar', id: 'cg-author-bar', hidden: true }),
        h('div', { class: 'cg-main' },
          h('div', { class: 'cg-stage' },
            h('div', { class: 'cg-canvas', id: 'cg-canvas', tabindex: '-1' }),
            h('div', { class: 'cg-legend', 'aria-label': 'Legend' },
              legend('lg-gap', 'Open gap'), legend('lg-mastered', 'Mastered'), legend('lg-proficient', 'Proficient'),
              legend('lg-developing', 'Developing'), legend('lg-unseen', 'Unseen / preview'),
              h('span', { class: 'lg-sep' }),
              h('span', null, h('i', { class: 'lg-line lg-up' }), 'prerequisites (upstream)'), h('span', null, h('i', { class: 'lg-line lg-down' }), 'dependents (downstream)'),
              h('span', { class: 'spacer' }),
              // Zoom lives in the footer so it never covers a concept.
              h('div', { class: 'cg-zoomer', role: 'group', 'aria-label': 'Zoom' },
                h('button', { type: 'button', class: 'btn btn-small', id: 'cg-zoom-out', 'aria-label': 'Zoom out', title: 'Zoom out', onclick: () => setZoom(X.zoom / 1.15) }, '−'),
                h('span', { class: 'mono', id: 'cg-zoom' }, `${Math.round(X.zoom * 100)}%`),
                h('button', { type: 'button', class: 'btn btn-small', id: 'cg-zoom-in', 'aria-label': 'Zoom in', title: 'Zoom in', onclick: () => setZoom(X.zoom * 1.15) }, '+'),
                h('button', { type: 'button', class: 'btn btn-small', id: 'cg-zoom-fit', title: 'Fit the map to the pane', onclick: () => setZoom(0, true) }, 'Fit'),
                h('button', { type: 'button', class: 'btn btn-small', id: 'cg-zoom-reset', title: 'Reset to 100%', onclick: () => setZoom(1) }, 'Reset')))),
          h('aside', { class: 'cg-inspector', id: 'cg-inspector', 'aria-label': 'Concept inspector', 'aria-live': 'polite' })));
    }
    renderGraphToolbar();
    renderGraphBody();
    renderAuthorBar();
    renderInspector();
  }

  // ---------------------------------------------------------------------
  // Study Companion (compact AuxPane view): the same one-shot pin, no second composer
  // ---------------------------------------------------------------------
  async function openStudioFromCompanion() {
    const path = `/view/${encodeURIComponent('sidecar/learning-studio/learning_studio:/')}`;
    const ok = sc && sc.ui && sc.ui.openHostRoute ? await sc.ui.openHostRoute(path) : false;
    if (ok) return;
    const isStandalone = PREVIEW || document.documentElement.dataset.previewHost === 'true'
      || (window.parent === window && /^https?:$/.test(window.location.protocol));
    if (isStandalone) {
      const origin = window.location && /^https?:/.test(window.location.origin) ? window.location.origin : '';
      const dest = `${origin}/${window.location.search || ''}`;
      if (window.location && typeof window.location.assign === 'function') window.location.assign(dest);
      else if (window.location) window.location.href = dest;
      return;
    }
    toast('Open Learning Studio from Extensions in the left sidebar.');
  }

  function renderCompanion() {
    if (VIEW !== 'companion') return;
    const root = $('companion');
    if (noCourseMounted()) {
      add(clear(root), h('div', { class: 'companion-inner' },
        h('div', { class: 'pin' },
          h('div', { class: 'eyebrow' }, 'No course mounted yet'),
          h('h1', { class: 'companion-title' }, 'Connect a course repository in Learning Studio'),
          h('div', { class: 'pin-note muted small' }, 'Mount a course Git repository from Explore or Settings, or create a new course from a topic or book.')),
        h('div', { class: 'row' },
          h('button', {
            type: 'button', class: 'btn btn-primary', id: 'companion-open-studio',
            onclick: openStudioFromCompanion,
          }, 'Open Learning Studio'))));
      return;
    }
    if (!base()) return;
    const b = base();
    const seg = currentSegment();
    const next = overlayOps().find((o) => o.status === 'active');
    // The Studio owns the saved position. The Companion follows it on every refresh and never writes it:
    // choosing a step here only changes where the next question is pinned, in this pane.
    const studio = S.course.learner_state.current;
    const apart = Boolean(studio && studio.lecture_id) && (studio.lecture_id !== S.lectureId || (Boolean(studio.segment_id) && studio.segment_id !== S.segmentId));
    const segPick = h('select', {
      class: 'btn', 'aria-label': 'Step your next question is pinned to', dataset: { fk: 'co-step' },
      onchange: (e) => {
        S.segmentId = e.target.value;
        S.detour = null;
        renderCompanion();
      },
    }, b.segments.map((s, i) => h('option', { value: s.segment_id, selected: s.segment_id === S.segmentId }, `${i + 1} · ${stepDisplayTitle(s)}`)));
    const rejoin = h('button', {
      type: 'button', class: 'btn btn-small', dataset: { fk: 'co-rejoin' }, disabled: Boolean(S.ask),
      title: S.ask ? 'Finish or cancel your question first' : 'Show the step that is open in the Studio',
      onclick: () => { S.coSeen = null; sync({ force: true }); },
    }, 'Back to the Studio’s step');
    keepFocus(() => {
      add(clear(root), h('div', { class: 'companion-inner' },
        h('div', { class: 'pin' },
          h('div', { class: 'eyebrow' }, seg ? `Step ${stepIndex() + 1} of ${steps().length}` : 'Planned lecture'),
          h('h1', { class: 'companion-title pin-obj' }, isSupplemental() ? `Supplemental · ${lectureName(b)}` : `${b.lecture_id} · ${lectureName(b)}`),
          b.segments.length ? h('div', { class: 'pin-row' }, segPick, apart ? rejoin : null) : null,
          h('div', { class: 'pin-note muted small', id: 'co-follow' }, apart
            ? 'Your next question is pinned to the step chosen here. The Studio’s own position is not changed.'
            : 'Following the step that is open in the Studio.'),
          objectiveOf(seg) ? inline(objectiveOf(seg).text, h('div', { class: 'pin-obj muted' })) : null),
        h('div', { class: 'row' },
          h('button', { type: 'button', class: 'btn btn-primary', id: 'ask-open', dataset: { fk: 'ask-open' }, 'aria-expanded': String(Boolean(S.ask)), onclick: () => openAsk() }, icon('chat', ''), h('span', null, 'Ask about this')),
          h('button', {
            type: 'button', class: 'btn', id: 'companion-open-studio',
            onclick: openStudioFromCompanion,
          }, 'Open full Studio')),
        h('div', { id: 'ask-slot' }),
        h('div', { id: 'ask-status' }),
        next ? h('div', null, h('div', { class: 'eyebrow', style: 'margin-bottom:6px' }, 'Optional review for you'), opCard(next, S.lectureId))
          : h('p', { class: 'muted' }, 'No reviews waiting. Use Ask about this whenever something does not click; follow-ups belong in this chat.')));
      renderAsk();
      renderAskStatus();
    });
  }

  // ---------------------------------------------------------------------
  // Paint and boot
  // ---------------------------------------------------------------------
  function renderTopbar() {
    if (!S.course) return;
    $('course-title').textContent = S.course.course ? S.course.course.title : 'Learning Studio';
    const b = base();
    $('lecture-label').textContent = b
      ? (isSupplemental() ? `Supplemental · ${lectureName(b)}` : `${b.lecture_id} · ${lectureName(b)}`)
      : (noCourseMounted() ? 'No course mounted' : 'Choose a lecture');
    const preview = $('preview-chip');
    preview.hidden = !PREVIEW;
    preview.textContent = SIMULATED ? 'Preview · simulated tutor' : 'Preview';
    preview.title = SIMULATED ? 'Standalone preview: synthetic learner data and a simulated tutor. No agent is contacted.' : 'Standalone preview: synthetic learner data. No tutor is connected.';
    const pace = S.course.learner_state.pace;
    const chip = $('pace-chip');
    const n = openGaps().length;
    chip.hidden = !n;
    chip.textContent = n ? `${plural(n, 'open gap')}${pace && pace.mode === 'remedial' ? ' · remedial pace' : ''}` : '';
    chip.className = n ? 'chip chip-accent' : 'chip';
    // Quiet access to the conversation that already exists; the transcript lives in the host.
    $('tutor-chat-button').hidden = !(canSplit() && (tutorId() || (sc && sc.conversationId)));
    const compBtn = $('open-companion');
    if (compBtn) compBtn.hidden = VIEW === 'companion';
    const notesBtn = $('notes-btn');
    if (notesBtn) notesBtn.hidden = VIEW === 'companion';
    document.title = b ? (isSupplemental() ? `Supplemental · ${lectureName(b)} · Learning Studio` : `${b.lecture_id} · Learning Studio`) : 'Learning Studio';
    if (sc && sc.ui && typeof sc.ui.setTabTitle === 'function' && VIEW === 'companion') sc.ui.setTabTitle(b ? (isSupplemental() ? `Study Companion · Supplemental · ${lectureName(b)}` : `Study Companion · ${b.lecture_id}`) : null);
    const src = S.course.host.course_source;
    if (src === 'bundled_read_only' && S.course.host.git !== 'ok' && S.course.host.git !== 'disabled') $('repo-dot').hidden = false;
    if (src === 'submodule_modified' || src === 'submodule_drifted') $('repo-dot').hidden = false;
  }
  function openCompanion() {
    const bridge = window.sidecar || sc;
    const inPreview = document.documentElement.dataset.previewHost === 'true';
    if (!inPreview && bridge && bridge.ui && typeof bridge.ui.toggleAuxPane === 'function') {
      bridge.ui.toggleAuxPane({ tabType: 'sidecarView', uri: 'sidecar://learning-studio/learning_studio/companion' });
      const convId = tutorId() || (bridge && bridge.conversationId) || null;
      if (convId && canSplit()) {
        toast('Study Companion toggled.', { label: 'Focus tutor chat', run: () => requestSplit(convId) });
      } else {
        toast('Study Companion toggled in the side panel.');
      }
      return;
    }
    window.open(`/companion${window.location.search || ''}`, '_blank', 'noopener');
  }
  const ACTION_CAT_MAP = {
    lessons: new Set(['lecture_open', 'segment_visit', 'segment_done', 'segment_undone', 'lecture_completed', 'video_play', 'resource_open', 'layout_switch']),
    checks: new Set(['quiz_submit', 'exercise_update', 'prediction_submit', 'probe_start', 'probe_answer']),
    papers: new Set(['paper_open', 'paper_pdf_fetch', 'paper_pdf_upload', 'paper_pdf_delete', 'paper_pdf_view', 'paper_progress', 'paper_probe', 'paper_code_save', 'paper_delete']),
    notes: new Set(['note_create', 'note_update', 'note_delete', 'question_ask', 'overlay_mutate']),
  };
  const ACTION_LABEL = {
    lecture_open: 'Opened lesson', segment_visit: 'Visited section', segment_done: 'Completed', segment_undone: 'Unmarked',
    lecture_completed: 'Lesson finished', quiz_submit: 'Check', exercise_update: 'Lab', prediction_submit: 'Prediction',
    question_ask: 'Question', probe_start: 'Probe', probe_answer: 'Probe answer', overlay_mutate: 'Study plan',
    paper_open: 'Paper', paper_pdf_fetch: 'PDF fetched', paper_pdf_upload: 'PDF uploaded', paper_pdf_delete: 'PDF deleted',
    paper_pdf_view: 'PDF viewed', paper_progress: 'Paper progress', paper_probe: 'Paper probe', paper_code_save: 'Paper code',
    paper_delete: 'Paper deleted', note_create: 'Note added', note_update: 'Note edited', note_delete: 'Note deleted',
    resource_open: 'Resource', video_play: 'Video', layout_switch: 'View',
  };
  const ACTION_SEV = {
    segment_done: 'ok', lecture_completed: 'ok', paper_pdf_fetch: 'ok', paper_pdf_upload: 'ok',
    segment_visit: 'minor', lecture_open: 'minor', paper_open: 'minor', paper_pdf_view: 'minor',
    quiz_submit: 'primary', exercise_update: 'primary', prediction_submit: 'primary',
    question_ask: 'stretch', paper_probe: 'stretch',
    note_delete: 'severe', paper_delete: 'severe', paper_pdf_delete: 'severe',
  };
  function formatActionTime(iso) {
    if (!iso) return '';
    try {
      const d = new Date(iso);
      const diffS = Math.round((Date.now() - d.getTime()) / 1000);
      if (diffS < 60) return 'just now';
      if (diffS < 3600) return `${Math.floor(diffS / 60)}m ago`;
      if (diffS < 86400) return `${Math.floor(diffS / 3600)}h ago`;
      return d.toISOString().slice(0, 10);
    } catch { return ''; }
  }
  async function openStatsDialog() {
    const dlg = $('stats-dialog');
    if (!dlg) return;
    renderStatsDialog();
    if (!dlg.open) dlg.showModal();
    await loadActivityStats({ limit: 100 });
    if (dlg.open) renderStatsDialog();
  }
  function renderStatsDialog() {
    const dlg = $('stats-dialog');
    if (!dlg) return;
    const stats = S.activity.stats || {};
    const actions = S.activity.recentActions || [];
    const filter = S.activity.filter || 'all';
    const hasCourse = !noCourseMounted() && S.course && S.course.course && Array.isArray(S.course.roadmap);
    const roadMetas = hasCourse ? S.course.roadmap.map((r) => ({ meta: r, info: lectureProgressInfo(r.lecture_id) })) : [];
    const lecDone = roadMetas.filter((x) => x.info.state === 'completed').length;
    const lecVisited = roadMetas.filter((x) => x.info.state === 'visited').length;
    const secDone = roadMetas.reduce((n, x) => n + x.info.done, 0);
    const secVisitedOnly = roadMetas.reduce((n, x) => n + Math.max(0, x.info.visited - x.info.done), 0);
    const totalTimeS = Math.max(stats.total_time_s || 0, roadMetas.reduce((n, x) => n + x.info.time_spent_s, 0));
    const todayTimeS = stats.today_time_s || 0;
    const totalActions = stats.actions_count || actions.length;
    const papersOpened = stats.papers_opened || 0;

    const kpi = h('div', { class: 'stats-grid' },
      h('div', { class: 'stats-card' }, h('b', null, formatDuration(totalTimeS)), h('span', null, 'Total time spent')),
      h('div', { class: 'stats-card' }, h('b', null, formatDuration(todayTimeS)), h('span', null, 'Spent today')),
      h('div', { class: 'stats-card', dataset: { tone: 'done' } }, h('b', null, String(lecDone)), h('span', null, hasCourse ? `Lessons done / ${roadMetas.length}` : 'Lessons done')),
      h('div', { class: 'stats-card', dataset: { tone: 'visited' } }, h('b', null, String(lecVisited)), h('span', null, 'Lessons visited')),
      h('div', { class: 'stats-card', dataset: { tone: 'done' } }, h('b', null, String(secDone)), h('span', null, 'Sections done')),
      h('div', { class: 'stats-card', dataset: { tone: 'visited' } }, h('b', null, String(secVisitedOnly)), h('span', null, 'Sections visited')),
      h('div', { class: 'stats-card' }, h('b', null, String(totalActions)), h('span', null, 'Tracked actions')),
      h('div', { class: 'stats-card' }, h('b', null, String(papersOpened)), h('span', null, 'Papers opened')));

    const body = h('div', { class: 'dlg-body', style: 'display:grid;gap:14px' }, kpi);

    if (hasCourse && S.lecture && steps().length) {
      const allSegs = steps();
      const dCount = allSegs.filter((s) => isDone(s.segment_id)).length;
      const vOnlyCount = allSegs.filter((s) => !isDone(s.segment_id) && isVisited(s.segment_id)).length;
      const dPct = (dCount / allSegs.length) * 100;
      const vPct = (vOnlyCount / allSegs.length) * 100;
      add(body, h('section', { style: 'display:grid;gap:8px' },
        h('div', { class: 'row' },
          h('h3', { style: 'font-size:13px;font-weight:600' }, `Current lesson · ${S.lectureId}`),
          h('span', { class: 'muted small' }, `${dCount} done · ${vOnlyCount} visited · ${allSegs.length} total`),
          h('span', { class: 'spacer' }),
          h('span', { class: 'small kbd-time muted' }, formatDuration(S.lecture.time_spent_s || 0))),
        h('div', { class: 'progress-bar-track', 'aria-hidden': 'true' },
          dPct > 0 ? h('div', { class: 'progress-bar-fill-done', style: `width:${dPct.toFixed(1)}%` }) : null,
          vPct > 0 ? h('div', { class: 'progress-bar-fill-visited', style: `width:${vPct.toFixed(1)}%` }) : null),
        h('div', { class: 'stats-sec-list' }, allSegs.map((seg, i) => {
          const st = segmentStatus(seg.segment_id);
          const tS = S.lecture.segment_time_s ? (S.lecture.segment_time_s[seg.segment_id] || 0) : 0;
          return h('button', {
            type: 'button', class: 'stats-sec-row', dataset: { status: st },
            onclick: () => { dlg.close(); setLayout('lecture'); goStep(seg.segment_id); },
          },
          st === 'done' ? icon('check', 'ol-check') : st === 'visited' ? h('span', { class: 'ol-visited', 'aria-hidden': 'true' }) : h('span', { class: 'muted small mono' }, '·'),
          h('span', null, `${i + 1}. ${stepDisplayTitle(seg)}`),
          tS >= 1 ? h('span', { class: 'muted small kbd-time' }, formatDuration(tS)) : h('span', { class: 'muted small' }, '—'),
          st === 'done'
            ? h('span', { class: 'status-pill', dataset: { status: 'done' } }, 'Done')
            : st === 'visited'
              ? h('span', { class: 'status-pill', dataset: { status: 'visited' } }, 'Visited')
              : h('span', { class: 'badge', dataset: { sev: 'quiet' } }, 'New'));
        }))));
    }

    if (hasCourse && roadMetas.length) {
      add(body, h('section', { style: 'display:grid;gap:6px' },
        h('h3', { style: 'font-size:13px;font-weight:600' }, 'All lessons'),
        h('div', { class: 'stats-sec-list' }, roadMetas.map(({ meta, info }) => h('button', {
          type: 'button', class: 'stats-sec-row', dataset: { progress: info.state },
          onclick: () => { dlg.close(); studyLecture(meta.lecture_id); },
        },
        info.state === 'completed' ? icon('check', 'ol-check') : info.state === 'visited' ? h('span', { class: 'ol-visited', 'aria-hidden': 'true' }) : h('span', { class: 'muted small mono' }, '·'),
        h('span', null, `${meta.lecture_id} · ${lectureName(meta)}`),
        info.time_spent_s >= 1 ? h('span', { class: 'muted small kbd-time' }, formatDuration(info.time_spent_s)) : h('span', { class: 'muted small' }, '—'),
        info.state === 'completed'
          ? h('span', { class: 'status-pill', dataset: { status: 'done' } }, 'Done')
          : info.state === 'visited'
            ? h('span', { class: 'status-pill', dataset: { status: 'visited' } }, info.total ? `${info.done}/${info.total}` : 'Visited')
            : h('span', { class: 'badge', dataset: { sev: 'quiet' } }, 'Unvisited'))))));
    }

    const catSet = filter === 'all' ? null : ACTION_CAT_MAP[filter];
    const shownActions = actions.filter((a) => !catSet || catSet.has(a.type));
    const filterPills = [['all', 'All'], ['lessons', 'Lessons'], ['checks', 'Checks & Labs'], ['papers', 'Papers'], ['notes', 'Notes & Tutor']].map(([id, label]) =>
      h('button', {
        type: 'button', class: filter === id ? 'btn btn-small btn-primary' : 'btn btn-small',
        dataset: { fk: `stats-filter-${id}` },
        onclick: () => { S.activity.filter = id; renderStatsDialog(); },
      }, label));

    add(body, h('section', { style: 'display:grid;gap:8px' },
      h('div', { class: 'row' },
        h('h3', { style: 'font-size:13px;font-weight:600' }, `Recent activity (${shownActions.length})`),
        h('span', { class: 'spacer' }),
        h('button', { type: 'button', class: 'btn btn-small btn-ghost', onclick: async () => { await loadActivityStats({ limit: 100 }); renderStatsDialog(); } }, 'Refresh')),
      h('div', { class: 'activity-filters' }, filterPills),
      S.activity.loading && !actions.length
        ? h('p', { class: 'muted small' }, 'Loading activity…')
        : shownActions.length
          ? h('div', { class: 'activity-list', id: 'stats-activity-list' }, shownActions.slice(0, 60).map((a) =>
            h('div', { class: 'activity-row', dataset: { type: a.type } },
              h('span', { class: 'badge', dataset: { sev: ACTION_SEV[a.type] || 'quiet' } }, ACTION_LABEL[a.type] || a.type),
              h('span', { class: 'activity-label' }, a.label || [a.lecture_id, a.segment_id, a.paper_id].filter(Boolean).join(' · ') || a.type),
              h('span', { class: 'activity-time', title: a.timestamp || '' }, formatActionTime(a.timestamp)))))
          : h('p', { class: 'muted small' }, 'No tracked actions in this category yet. Visit a section, complete a check, or open a paper to start tracking.')));

    add(clear(dlg), h('div', { class: 'dlg' },
      h('div', { class: 'dlg-head' },
        h('h2', { id: 'stats-dialog-title' }, 'Study Stats & Activity'),
        h('button', { type: 'button', class: 'btn btn-small', onclick: () => dlg.close() }, 'Close')),
      body));
  }

  $('tutor-chat-button').addEventListener('click', () => requestSplit(tutorId() || (sc && sc.conversationId) || null));
  if ($('stats-btn')) $('stats-btn').addEventListener('click', () => openStatsDialog());
  if ($('notes-btn')) $('notes-btn').addEventListener('click', () => openNotesDrawer());
  if ($('open-companion')) $('open-companion').addEventListener('click', openCompanion);
  if ($('settings-btn')) $('settings-btn').addEventListener('click', () => openSettings('repos'));

  /** Everything that depends on server data. Never the player, the step cursor, the ask draft or focus. */
  function renderData() {
    S.repaintOwed = false;
    renderTopbar();
    if (VIEW === 'companion') { renderCompanion(); return; }
    if (noCourseMounted() || $('lesson-empty')) {
      renderStep();
    } else {
      renderOutline();
      refreshStep();
    }
    if (S.layout === 'gaps') renderGaps();
    if (S.layout === 'papers') renderPapers();
    if (S.layout === 'explore') refreshExplore();
  }
  function renderAll() {
    renderTopbar();
    if (VIEW === 'companion') { renderCompanion(); return; }
    renderStep();
    if (S.layout === 'gaps') renderGaps();
    if (S.layout === 'papers') renderPapers();
    if (S.layout === 'explore') refreshExplore();
    if (S.layout === 'topics' && !Y.data) openTopics();
  }

  // Player clock and pause timer: text only, once a second.
  window.setInterval(() => {
    updateMediaTime();
    const t = $('break-timer');
    if (t && S.timerEnd) t.textContent = timerText();
    // A background refresh that was held back for a text selection is painted once the selection is released.
    if (S.repaintOwed && !selectingInLesson()) renderData();
  }, 1000);

  function setTabsEnabled(enabled) {
    const tabs = $('layout-tabs');
    if (!tabs) return;
    for (const b of tabs.querySelectorAll('button')) b.disabled = !enabled;
  }
  function retryBoot() {
    $('app').dataset.state = 'loading';
    if ($('lecture-label')) $('lecture-label').textContent = 'Loading…';
    banner('');
    start();
  }
  function renderBootError(msg) {
    if ($('lecture-label')) $('lecture-label').textContent = 'Unavailable';
    setTabsEnabled(false);
    banner(msg, { id: 'boot-retry', label: 'Retry', run: retryBoot });
    const card = h('div', { class: 'empty-course-card', id: 'boot-error-card', role: 'alert', style: 'max-width:640px;margin:48px auto;padding:28px;border:1px solid var(--border);border-radius:12px;background:var(--card)' },
      h('div', { class: 'eyebrow' }, 'Learning Studio'),
      h('h1', { style: 'margin:6px 0 8px' }, 'Could not connect to Learning Studio'),
      h('p', { class: 'muted', style: 'margin-bottom:16px' }, msg),
      h('div', { class: 'row' },
        h('button', { type: 'button', class: 'btn btn-primary', id: 'boot-error-retry', onclick: retryBoot }, 'Retry')));
    if (VIEW === 'companion') {
      const comp = $('companion');
      if (comp) add(clear(comp), h('div', { class: 'companion-inner' }, card));
    } else {
      const panelMap = { lecture: 'lesson', gaps: 'gaps', papers: 'papers', explore: 'explore' };
      const targetId = panelMap[S.layout] || 'lesson';
      const panel = $(targetId);
      if (panel) {
        if (targetId === 'lesson') {
          for (const id of LESSON_SHELL_IDS) { const el = $(id); if (el) el.hidden = true; }
          let empty = $('lesson-empty');
          if (!empty) { empty = h('div', { id: 'lesson-empty', class: 'lesson-empty' }); add(panel, empty); }
          empty.hidden = false;
          add(clear(empty), card);
        } else {
          add(clear(panel), card);
        }
      }
    }
  }

  /** Loads the active course and the place to resume. Resolves to true once the Studio is painted. */
  async function start() {
    try {
      await loadCourse();
      setTabsEnabled(true);
      const bootErr = $('boot-error-card');
      if (bootErr) bootErr.remove();
      if (noCourseMounted()) {
        await Promise.all([loadGaps(), loadSettings(), loadActivityStats({ limit: 40 })]);
        startActivityTimer();
        S.version = S.course.version || 0;
        S.stale = false;
        S.coSeen = null;
        $('app').dataset.state = 'ready';
        banner('');
        if (VIEW === 'studio' && S.layout !== 'explore' && S.layout !== 'papers' && S.layout !== 'topics') setLayout('explore');
        else if (VIEW === 'studio' && S.layout === 'papers') openPapers();
        renderAll();
        return true;
      }
      const cur = S.course.learner_state.current;
      const first = S.course.roadmap.find((l) => l.status === 'full') || S.course.roadmap[0];
      const sup = cur && cur.lecture_id ? supplementalMeta(cur.lecture_id) : null;
      // Resume where the learner was, except in a lesson they dismissed or one whose file cannot be read.
      const resumable = Boolean(cur && cur.lecture_id) && (Boolean(lectureMeta(cur.lecture_id)) || (Boolean(sup) && sup.status !== 'dismissed' && sup.status !== 'unavailable' && !sup.unavailable));
      let id = resumable ? cur.lecture_id : (sup ? fallbackLectureId(S.course, cur.lecture_id) : (first ? first.lecture_id : null));
      let notice = !resumable && sup && id ? `Your last supplemental lesson is ${sup.status === 'dismissed' ? 'dismissed' : 'unavailable'}. Showing ${id} instead.` : null;
      if (id) {
        try { await loadLecture(id); } catch (e) {
          // One lecture or lesson that cannot be opened must not take the whole Studio down.
          const alt = fallbackLectureId(S.course, id);
          if (!alt || alt === id) throw e;
          try { await loadLecture(alt); } catch { throw e; }
          notice = `${id.startsWith('SUP-') ? 'Your last supplemental lesson' : id} could not be opened. Showing ${alt} instead.`;
          id = alt;
        }
      }
      await Promise.all([loadGaps(), loadSettings(), loadActivityStats({ limit: 40 })]);
      startActivityTimer();
      if (S.layout === 'gaps' && !noCourseMounted()) {
        await Promise.all([loadFsrsDue(), loadPropositions()]);
      }
      // The first complete snapshot: only now does the rendered version exist.
      S.version = snapshotVersion(S.course, S.lecture);
      S.stale = false;
      S.coSeen = cur && cur.lecture_id === S.lectureId ? cursorKey(cur) : null;
      $('app').dataset.state = 'ready';
      banner('');
      S.today = VIEW === 'studio' && !todaySeen();
      renderAll();
      if (notice) toast(notice);
      if (S.course.host.course_source === 'bundled_read_only' && S.course.host.git === 'git_unavailable') {
        toast('Git is not installed: running on the bundled course with plain-file progress.', { label: 'Details', run: openRepo });
      }
      return true;
    } catch (e) {
      $('app').dataset.state = 'error';
      renderBootError(describeFailure(e));
      return false;
    }
  }

  (async () => {
    if (VIEW === 'studio') {
      let saved = null;
      try { saved = window.sessionStorage.getItem('ls.layout'); } catch { saved = null; }
      if (saved === 'gaps' || saved === 'papers' || saved === 'explore' || saved === 'topics') setLayout(saved);
    } else {
      for (const id of ['lesson', 'gaps', 'papers', 'explore', 'topics']) if ($(id)) $(id).hidden = true;
    }
    updateSkipLink();
    await start();
    schedulePoll();
  })();
})();
