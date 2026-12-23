-- Sanitized opencode fixture — SYNTHETIC, hand-built, not a trimmed copy.
--
-- A trimmed real opencode.db could not be checked in: its `part` table carries
-- full prompt text and tool output, and even the `message` blobs name real
-- repositories and directories. So this file rebuilds the two tables the reader
-- actually reads (`session`, `message`) from the real DDL, with invented
-- content. `test/opencode-ingest.test.ts`'s "golden fixture is sanitized" test
-- scans this text: every absolute path in it must start with `/repo` or
-- `/synthetic-home`, or be exactly `/`.
--
-- The message ids are 30 characters (`msg_` + 26), matching the real database's
-- ASSISTANT ids and the id-length claim the reader's dedupKey comment makes.
-- (opencode's user-row ids are not uniformly 30 in the real database; the claim
-- the reader states, and this fixture pins, is about assistant ids.)
--
-- WHAT EACH ROW IS FOR (the reader has no other corpus):
--   01  dotted Claude model id (`claude-opus-4.8`) + cache-write tokens — the
--       row whose cost is wrong without the dot->dash normalization.
--   02  a message in a CHILD session — root-session attribution + agent_id.
--   03  role "user" — must produce NO row at all.
--   04  the `<repo>-claude` worktree sibling — must key as itself.
--   05  class B (`path.root` = "/") landing in the sentinel.
--   06  class B (`path.root` = "/") rescued by the session directory.
--   07  a zero-cost provider message with real tokens — the priced-but-free
--       class that makes our total EXCEED opencode's.
--   08  the newest `time_updated` — the incremental-read probe, and one half of
--       the watermark TIE with row 14.
--   09  ADVERSARIAL: role "user" WITH a modelID, so the role filter is
--       observable at all (see the row's own note).
--   10  `path.root` and the session's directory naming different repositories,
--       so the candidate ORDER is observable at all.
--   11  a MALFORMED JSON blob — must be skipped without killing the read.
--   12  `data.time.created` out of Date's range, a sane `time_created` column —
--       must fall back to the column rather than throw.
--   13  no usable `time.created` in the blob AND an out-of-range `time_created`
--       column — must be skipped.
--   14  the other half of the watermark tie: same `time_updated` as row 08.
--   15  a non-"/" `path.root` that is NOT a project root — must key as ITSELF,
--       the way production's Claude ingest keys a non-repo cwd.
--   16  negative and fractional token counts — must clamp, never go negative.
--   17  role "assistant" with NO modelID — must be skipped.
--   18  `data.time.created` and the `time_created` column DIFFERENT, so which
--       one the reader prefers is observable at all.
--
-- Rows 11-18 all use an UNPRICED model and `"cost":0`, so adding them leaves the
-- cost-parity arithmetic below untouched: `costForTokens` is 0 for every one of
-- them, and so is opencode's own reported cost.
--
-- Costs are hand-computed from the published per-1M rates ($5 in / $25 out for
-- the Opus tier, cache read x0.1, 5-minute cache write x1.25), NOT emitted by
-- `costForTokens`, so the parity test compares two independent derivations.

CREATE TABLE `session` (
	`id` text PRIMARY KEY,
	`project_id` text NOT NULL,
	`parent_id` text,
	`slug` text NOT NULL,
	`directory` text NOT NULL,
	`title` text NOT NULL,
	`version` text NOT NULL,
	`share_url` text,
	`time_created` integer NOT NULL,
	`time_updated` integer NOT NULL
);
CREATE INDEX `session_parent_idx` ON `session` (`parent_id`);

CREATE TABLE `message` (
	`id` text PRIMARY KEY,
	`session_id` text NOT NULL,
	`time_created` integer NOT NULL,
	`time_updated` integer NOT NULL,
	`data` text NOT NULL
);
CREATE INDEX `message_session_time_created_id_idx` ON `message` (`session_id`,`time_created`,`id`);

INSERT INTO `session`
  (`id`, `project_id`, `parent_id`, `slug`, `directory`, `title`, `version`, `time_created`, `time_updated`)
VALUES
  ('ses_fixturerootmainxxxxxxxxxxx', 'prj_example', NULL,
   'root-main', '/repo/example', 'Example root session', '0.0.0-fixture',
   1788163090000, 1788163098000),
  ('ses_fixturechildagentxxxxxxxxx', 'prj_example', 'ses_fixturerootmainxxxxxxxxxxx',
   'child-agent', '/repo/example', 'Child agent session', '0.0.0-fixture',
   1788163091000, 1788163092000),
  ('ses_fixturerootworktreexxxxxxx', 'prj_example', NULL,
   'root-worktree', '/repo/example-claude', 'Worktree pair session', '0.0.0-fixture',
   1788163093000, 1788163094000),
  ('ses_fixtureroothomexxxxxxxxxxx', 'prj_none', NULL,
   'root-home', '/synthetic-home/dev', 'Unattributed home session', '0.0.0-fixture',
   1788163094000, 1788163095000),
  ('ses_fixturerootclassbxxxxxxxxx', 'prj_none', NULL,
   'root-classb', '/repo/example/data/subdir', 'Class B rescued by directory', '0.0.0-fixture',
   1788163095000, 1788163096000);

-- 01 — dotted Claude id. cost = 2*5e-6 + 135*25e-6 + 34606*5e-6*1.25 = 0.2196725
INSERT INTO `message` (`id`, `session_id`, `time_created`, `time_updated`, `data`) VALUES
  ('msg_fixture01dottedopus48xxxxx', 'ses_fixturerootmainxxxxxxxxxxx', 1788163090547, 1788163091547,
   '{"role":"assistant","modelID":"claude-opus-4.8","providerID":"anthropic","mode":"build","path":{"cwd":"/repo/example/src","root":"/repo/example"},"cost":0.2196725,"tokens":{"input":2,"output":135,"reasoning":0,"cache":{"read":0,"write":34606}},"time":{"created":1788163090547,"completed":1788163091000}}');

-- 02 — child session. cost = 10*5e-6 + (200 + 40 reasoning)*25e-6 + 1000*5e-7 + 500*6.25e-6 = 0.009675
INSERT INTO `message` (`id`, `session_id`, `time_created`, `time_updated`, `data`) VALUES
  ('msg_fixture02childsubagentxxxx', 'ses_fixturechildagentxxxxxxxxx', 1788163091547, 1788163092547,
   '{"role":"assistant","modelID":"claude-opus-5","providerID":"anthropic","mode":"explore","agent":"explore","path":{"cwd":"/repo/example","root":"/repo/example"},"cost":0.009675,"tokens":{"total":1750,"input":10,"output":200,"reasoning":40,"cache":{"read":1000,"write":500}},"time":{"created":1788163091547,"completed":1788163092000}}');

-- 03 — role "user": no modelID, no path, no tokens. Emits nothing.
INSERT INTO `message` (`id`, `session_id`, `time_created`, `time_updated`, `data`) VALUES
  ('msg_fixture03userrolenorowsxxx', 'ses_fixturerootmainxxxxxxxxxxx', 1788163092547, 1788163093547,
   '{"role":"user","time":{"created":1788163092547},"summary":{"diffs":[]},"agent":"build","model":{"providerID":"anthropic","modelID":"claude-opus-4.8"},"tools":{"task":false}}');

-- 04 — worktree sibling. cost = 50*5e-6 + 300*25e-6 + 20000*5e-7 + 1000*6.25e-6 = 0.024
INSERT INTO `message` (`id`, `session_id`, `time_created`, `time_updated`, `data`) VALUES
  ('msg_fixture04worktreepairxxxxx', 'ses_fixturerootworktreexxxxxxx', 1788163093547, 1788163094547,
   '{"role":"assistant","modelID":"claude-opus-5","providerID":"anthropic","mode":"build","path":{"cwd":"/repo/example-claude","root":"/repo/example-claude"},"cost":0.024,"tokens":{"input":50,"output":300,"reasoning":0,"cache":{"read":20000,"write":1000}},"time":{"created":1788163093547,"completed":1788163094000}}');

-- 05 — class B, no repository anywhere above the session directory. Unpriced
--      model, so opencode's own cost of 0 is also OUR cost of 0.
INSERT INTO `message` (`id`, `session_id`, `time_created`, `time_updated`, `data`) VALUES
  ('msg_fixture05classbsentinelxxx', 'ses_fixtureroothomexxxxxxxxxxx', 1788163094547, 1788163095547,
   '{"role":"assistant","modelID":"gpt-5.2-codex","providerID":"openai","mode":"build","path":{"cwd":"/synthetic-home/dev","root":"/"},"cost":0,"tokens":{"input":100,"output":50,"reasoning":0,"cache":{"read":0,"write":0}},"time":{"created":1788163094547,"completed":1788163095000}}');

-- 06 — class B rescued by the session directory. cost = 5*5e-6 + 10*25e-6 = 0.000275
INSERT INTO `message` (`id`, `session_id`, `time_created`, `time_updated`, `data`) VALUES
  ('msg_fixture06classbrealrepoxxx', 'ses_fixturerootclassbxxxxxxxxx', 1788163095547, 1788163096547,
   '{"role":"assistant","modelID":"claude-opus-4.8","providerID":"anthropic","mode":"build","path":{"cwd":"/repo/example/data/subdir","root":"/"},"cost":0.000275,"tokens":{"input":5,"output":10,"reasoning":0,"cache":{"read":0,"write":0}},"time":{"created":1788163095547,"completed":1788163096000}}');

-- 10 — the message's `path.root` and its SESSION's directory name DIFFERENT
--      repositories (a session started in the worktree, a message whose project
--      root is the main checkout). `path.root` must win. Without this row the
--      two candidates always agree and their ORDER is unobservable.
--      cost = 2*5e-6 + 4*25e-6 = 0.00011
INSERT INTO `message` (`id`, `session_id`, `time_created`, `time_updated`, `data`) VALUES
  ('msg_fixture10rootbeatssessdirx', 'ses_fixturerootworktreexxxxxxx', 1788163096600, 1788163096600,
   '{"role":"assistant","modelID":"claude-opus-5","providerID":"anthropic","mode":"build","path":{"cwd":"/repo/example/src","root":"/repo/example"},"cost":0.00011,"tokens":{"input":2,"output":4,"reasoning":0,"cache":{"read":0,"write":0}},"time":{"created":1788163096600,"completed":1788163096601}}');

-- 07 — real tokens, zero reported cost. costForTokens = 1000*5e-6 + 2000*25e-6 = 0.055,
--      which is the entire fixture's excess over opencode's own total.
INSERT INTO `message` (`id`, `session_id`, `time_created`, `time_updated`, `data`) VALUES
  ('msg_fixture07zerocostcopilotxx', 'ses_fixturerootmainxxxxxxxxxxx', 1788163096547, 1788163097547,
   '{"role":"assistant","modelID":"claude-opus-4.6","providerID":"github-copilot","mode":"build","path":{"cwd":"/repo/example","root":"/repo/example"},"cost":0,"tokens":{"input":1000,"output":2000,"reasoning":0,"cache":{"read":0,"write":0}},"time":{"created":1788163096547,"completed":1788163097000}}');

-- 09 — ADVERSARIAL, and deliberately unlike anything the real database holds: a
--      role "user" message that DOES carry a top-level modelID and tokens. Real
--      user rows carry neither, so without this row the role filter is invisible
--      — the reader's "no modelID, no row" guard would swallow every user row on
--      its own and a dropped `role = 'assistant'` filter would change nothing an
--      assertion could see. This row makes ROLE the property under test.
INSERT INTO `message` (`id`, `session_id`, `time_created`, `time_updated`, `data`) VALUES
  ('msg_fixture09userrolewithmodel', 'ses_fixturerootmainxxxxxxxxxxx', 1788163097000, 1788163098000,
   '{"role":"user","modelID":"claude-opus-5","providerID":"anthropic","path":{"cwd":"/repo/example","root":"/repo/example"},"cost":9.99,"tokens":{"input":9999,"output":9999,"reasoning":0,"cache":{"read":0,"write":0}},"time":{"created":1788163097000}}');

-- 08 — newest time_updated. cost = 1*5e-6 + 1*25e-6 = 0.00003
INSERT INTO `message` (`id`, `session_id`, `time_created`, `time_updated`, `data`) VALUES
  ('msg_fixture08newestwatermarkxx', 'ses_fixturerootmainxxxxxxxxxxx', 1788163097547, 1788163098547,
   '{"role":"assistant","modelID":"claude-opus-5","providerID":"anthropic","mode":"build","path":{"cwd":"/repo/example","root":"/repo/example"},"cost":0.00003,"tokens":{"input":1,"output":1,"reasoning":0,"cache":{"read":0,"write":0}},"time":{"created":1788163097547,"completed":1788163098000}}');

-- 11 — MALFORMED blob: the JSON is truncated mid-string. `json_extract` RAISES
--      "malformed JSON" on this rather than returning NULL, so an unguarded
--      role filter in SQL aborts the WHOLE read — including every good row, and
--      every future read, forever. Placed FIRST by `time_updated` so it is
--      inside every window any test reads.
INSERT INTO `message` (`id`, `session_id`, `time_created`, `time_updated`, `data`) VALUES
  ('msg_fixture11malformedblobxxxx', 'ses_fixturerootmainxxxxxxxxxxx', 1788163090100, 1788163090100,
   '{"role":"assistant","modelID":"claude-opus-5","tokens":{"input":1,"outp');

-- 12 — `data.time.created` is 1e21: a finite number, so a `typeof === "number"`
--      test lets it through, and `new Date(1e21).toISOString()` throws a
--      RangeError that aborts the read. The `time_created` COLUMN is sane, so
--      the row must survive with the column's timestamp.
INSERT INTO `message` (`id`, `session_id`, `time_created`, `time_updated`, `data`) VALUES
  ('msg_fixture12badcreatedfallbck', 'ses_fixturerootmainxxxxxxxxxxx', 1788163096700, 1788163096700,
   '{"role":"assistant","modelID":"gpt-5.2-codex","providerID":"openai","mode":"build","path":{"cwd":"/repo/example","root":"/repo/example"},"cost":0,"tokens":{"input":0,"output":0,"reasoning":0,"cache":{"read":0,"write":0}},"time":{"created":1e21,"completed":1788163096700}}');

-- 13 — no usable stamp anywhere: the blob's `time.created` is null (not a
--      number, so the fallback is taken) and the `time_created` column is year
--      5138. `new Date` accepts that one, so nothing throws — the row would
--      simply land 3000 years in the future and stretch every date axis. Must
--      be SKIPPED, which is what makes the fallback's guard observable.
INSERT INTO `message` (`id`, `session_id`, `time_created`, `time_updated`, `data`) VALUES
  ('msg_fixture13bothtimestampsbad', 'ses_fixturerootmainxxxxxxxxxxx', 99999999999999, 1788163096750,
   '{"role":"assistant","modelID":"gpt-5.2-codex","providerID":"openai","mode":"build","path":{"cwd":"/repo/example","root":"/repo/example"},"cost":0,"tokens":{"input":0,"output":0,"reasoning":0,"cache":{"read":0,"write":0}},"time":{"created":null,"completed":1788163096750}}');

-- 15 — `path.root` is absolute, is not "/", and is NOT a project root under the
--      test predicate. Production's Claude ingest keys such a directory by
--      ITSELF (measured 2026-08-31: 61 non-git-root project keys over 6095 rows
--      in the production database), so this reader must too. A stricter reader
--      sentinels it, which is the divergence this row pins.
INSERT INTO `message` (`id`, `session_id`, `time_created`, `time_updated`, `data`) VALUES
  ('msg_fixture15nonrepopathrootxx', 'ses_fixturerootmainxxxxxxxxxxx', 1788163096800, 1788163096800,
   '{"role":"assistant","modelID":"gpt-5.2-codex","providerID":"openai","mode":"build","path":{"cwd":"/repo/plain-dir/sub","root":"/repo/plain-dir"},"cost":0,"tokens":{"input":0,"output":0,"reasoning":0,"cache":{"read":0,"write":0}},"time":{"created":1788163096800,"completed":1788163096800}}');

-- 16 — hostile token counts: negative, fractional, and one of each in the cache
--      block. Must clamp to 0 / floor, never emit a negative token count into a
--      column the dashboard sums.
INSERT INTO `message` (`id`, `session_id`, `time_created`, `time_updated`, `data`) VALUES
  ('msg_fixture16badtokencountsxxx', 'ses_fixturerootmainxxxxxxxxxxx', 1788163096850, 1788163096850,
   '{"role":"assistant","modelID":"gpt-5.2-codex","providerID":"openai","mode":"build","path":{"cwd":"/repo/example","root":"/repo/example"},"cost":0,"tokens":{"input":-5,"output":7.9,"reasoning":0,"cache":{"read":-1,"write":3.7}},"time":{"created":1788163096850,"completed":1788163096850}}');

-- 17 — role "assistant" with NO modelID. `messages.model` is NOT NULL, so there
--      is nothing to store; the row must be skipped. Without this row the
--      `!modelId` guard is unobservable.
INSERT INTO `message` (`id`, `session_id`, `time_created`, `time_updated`, `data`) VALUES
  ('msg_fixture17nomodelidnorowxxx', 'ses_fixturerootmainxxxxxxxxxxx', 1788163096900, 1788163096900,
   '{"role":"assistant","providerID":"openai","mode":"build","path":{"cwd":"/repo/example","root":"/repo/example"},"cost":0,"tokens":{"input":3,"output":4,"reasoning":0,"cache":{"read":0,"write":0}},"time":{"created":1788163096900,"completed":1788163096900}}');

-- 18 — the blob's `time.created` and the `time_created` COLUMN name different
--      instants. Everywhere else in this fixture they agree, so which one the
--      reader prefers is unobservable; here the blob must win.
INSERT INTO `message` (`id`, `session_id`, `time_created`, `time_updated`, `data`) VALUES
  ('msg_fixture18blobtimewinsxxxxx', 'ses_fixturerootmainxxxxxxxxxxx', 1788163096950, 1788163096950,
   '{"role":"assistant","modelID":"gpt-5.2-codex","providerID":"openai","mode":"build","path":{"cwd":"/repo/example","root":"/repo/example"},"cost":0,"tokens":{"input":0,"output":0,"reasoning":0,"cache":{"read":0,"write":0}},"time":{"created":1788163096000,"completed":1788163096950}}');

-- 14 — the watermark TIE: exactly row 08's `time_updated`. A strict `>` cursor
--      seeded from the previous pass's MAX drops any such row written after
--      that snapshot, permanently. The real database has five shared
--      `time_updated` values, one of them shared by 257 rows.
INSERT INTO `message` (`id`, `session_id`, `time_created`, `time_updated`, `data`) VALUES
  ('msg_fixture14watermarktiexxxxx', 'ses_fixturerootmainxxxxxxxxxxx', 1788163098547, 1788163098547,
   '{"role":"assistant","modelID":"gpt-5.2-codex","providerID":"openai","mode":"build","path":{"cwd":"/repo/example","root":"/repo/example"},"cost":0,"tokens":{"input":0,"output":0,"reasoning":0,"cache":{"read":0,"write":0}},"time":{"created":1788163098547,"completed":1788163098547}}');
