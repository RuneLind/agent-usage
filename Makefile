# agent-usage — build/deploy/restart helpers.
#
# The dashboard runs as a per-user background job, and the two platforms spell
# that differently: a launchd LaunchAgent on macOS (deploy/*.plist), a systemd
# user unit on Linux (deploy/agent-usage-serve.service). Both are templates
# with __BUN__ / __REPO__ placeholders; the install target renders one of them
# with real paths and loads the job. Every verb below — install, restart,
# start, stop, status, logs, uninstall — is the same verb on both, so
# `make restart` is the answer to "I pulled, put the new code in" wherever you
# are, and the platform difference stays inside this file.
#
# Common flow after editing code:  make restart
# First-time setup on a new host:  make deploy
#
# A host with NO service manager (a container, WSL1, a minimal image) installs
# nothing: scripts/ensure-serve.sh starts the dashboard from a Claude Code
# SessionStart hook and needs neither launchd nor systemd. The service targets
# say so rather than failing obscurely.

SHELL := /bin/bash

# Absolute path to this checkout (dir containing this Makefile).
REPO  := $(patsubst %/,%,$(dir $(abspath $(lastword $(MAKEFILE_LIST)))))
# bun binary — override on the CLI if it lives elsewhere: make deploy BUN=/opt/bun
#
# EMPTY when bun is not on make's PATH, which is the point. This used to fall
# back to a hardcoded /Users/rune/.bun/bin/bun: on any other machine that path
# does not exist, and `make install-serve` rendered it into the plist and loaded
# the job without complaint. The failure then surfaced as a dashboard that never
# answered, with the reason four levels away in a launchd log. A version manager
# is enough to hit it — a mise/asdf shim is on an interactive PATH and not on
# make's — so the fallback was reachable on Rune's own hosts too, not only on a
# stranger's. `require-bun` below turns the empty case into a directed error.
BUN   ?= $(shell command -v bun 2>/dev/null)

# ON EVERY TARGET THAT SPENDS $(BUN), not only the one that bakes it into
# something outliving the run (the plist). An empty $(BUN) does not fail as
# "bun is missing" — it drops out of the recipe and leaves the shell reading
# the NEXT word as the command, so `make test` runs /usr/bin/install and
# answers with its usage block, and `make run` and `make backup` answer
# `run: No such file or directory`. Neither names bun or the fix, and both are
# worse than the hardcoded path they replace, which at least said which binary
# was not there. Measured on this branch before the guard spread past
# `install-serve` (commit 11aa708 — the guard's own parent still answers this
# way on any target it does not cover):
#
#   $ make typecheck BUN=      -> install: illegal option -- -  (+ a usage dump)
#   $ make run BUN=            -> make: run: No such file or directory
#
# `test` inherits it through `typecheck`; `restart` needs no guard because
# `typecheck-only` deliberately does not run bun.
#
# `-f` AS WELL AS `-x`, because `test -x` is true of a DIRECTORY and a directory
# is a realistic thing to be handed here — `BUN=$HOME/.bun/bin` (the dir, not the
# binary) or any tab completion that stopped one component short. Measured with
# `-x` alone: `make typecheck BUN=/tmp` printed `make: /tmp: Permission denied`,
# an undirected error naming neither bun nor the fix, which is the exact class
# this guard exists to remove.
define require-bun
	@test -n "$(BUN)" && test -f "$(BUN)" && test -x "$(BUN)" || { \
		echo "make: bun not found$(if $(BUN), at '$(BUN)')." >&2; \
		echo "  Pass an absolute path: make $@ BUN=/abs/path/to/bun" >&2; \
		echo "  (a mise/asdf shim works: BUN=\$$HOME/.local/share/mise/shims/bun)" >&2; \
		exit 1; }
endef

# The address the LaunchAgent's dashboard binds to, rendered into __HOST__.
#
# LOCALHOST BY DEFAULT, and that default is the security boundary rather than a
# preference: data/usage.db holds verbatim prompt text, tool inputs and tool
# results, and the server has no authentication in front of it. `serve`'s own
# default is loopback too. Reaching this copy from another machine takes saying so:
#
#   make install-serve SERVE_HOST=127.0.0.1,<your-tailscale-ip>   # + Tailscale
#
# A COMMA LIST, NOT 0.0.0.0, is the reachable spelling worth reaching for: serve
# binds one listener per address in the one process, so naming loopback and this
# host's Tailscale address keeps the mac pro, the phone and `make smoke` while
# leaving the home LAN refused. `0.0.0.0` still works and still means every
# interface.
#
# ALL THREE SPELLINGS RE-RENDER, so all three take it. `install` is an alias for
# `install-serve` and `deploy` depends on `install` — and `deploy` is what the
# header of this file advertises for a new host, while `install` is the older
# muscle memory on both of ours. A re-render that silently narrows the bind is
# the failure this variable exists to make deliberate, and it does not care
# which of the three names you reached it by:
#
#   make deploy SERVE_HOST=127.0.0.1,<your-tailscale-ip>
#   make install SERVE_HOST=127.0.0.1,<your-tailscale-ip>
#
# A HOST THAT ALWAYS SERVES TAILSCALE says so once, in a gitignored local.mk
# next to this file, and every re-render picks it up:
#
#   SERVE_HOST ?= 127.0.0.1,<your-tailscale-ip>
#
# The mini lost its Tailscale bind on 2026-10-06 to an install run without the
# argument. A SERVE_HOST on the command line or in the environment still wins
# over local.mk.
-include $(REPO)/local.mk
SERVE_HOST ?= 127.0.0.1

# AN EMPTY `SERVE_HOST=` IS REFUSED HERE, on both arms, rather than rendered.
#
# `serve` has its own guard for a host that names no address, and it is the
# right one for a hand-run command. But it is only reachable if the empty value
# survives as an ARGUMENT, and each template loses it differently: the plist
# renders `<string></string>` and does reach it, while the unit is one command
# line that systemd splits on whitespace, so an unquoted empty host disappears
# and `--host` swallows `--port` — `serve` then reads the host as "--port" and
# takes 8787 as an ingest root, under Restart=always.
#
# The unit quotes `__HOST__` so that its empty case reaches the same guard the
# plist's does. That fix depends on systemd preserving `""` as an empty argv
# element, which is true but untested here: no CI job starts systemd. This check does not depend on it:
# it stops the empty value before either template is rendered, so the guarantee
# holds on both arms whatever systemd's parser does with the quotes. The
# quoting stays as the second layer, for a unit installed by hand.
define require-host
	@test -n "$(strip $(SERVE_HOST))" || { \
		echo "make: SERVE_HOST is empty — that names no address to bind." >&2; \
		echo "  Leave it unset for loopback, or give one: make $@ SERVE_HOST=127.0.0.1" >&2; \
		echo "  A Tailscale-reachable host names both: SERVE_HOST=127.0.0.1,<tailscale ip>" >&2; \
		echo "  (Also check $(REPO)/local.mk and the environment for an empty SERVE_HOST.)" >&2; \
		exit 1; }
endef

UID       := $(shell id -u)

# WHICH SERVICE MANAGER THIS HOST USES. Everything below the build targets is
# written twice — once per platform — and this is the switch. Darwin is the
# only launchd platform; everything else this repo runs on is systemd, and a
# host without either is handled by `assert-service-mgr` rather than by
# guessing.
UNAME_S := $(shell uname -s)
ifeq ($(UNAME_S),Darwin)
SERVICE_MGR := launchd
else
SERVICE_MGR := systemd
endif

# `--config claude-usage.json` when that file EXISTS, and nothing at all when
# it does not. The config is a multi-machine feature (B3); a single-machine
# install has no such file, and `serve`/`backfill-search` both exit 1 when
# handed a `--config` that is not there. Passing it unconditionally — which is
# what `run`, `backfill-search` and the plist all used to do — turns every
# target that touches it into an error on any checkout but this deployment's,
# including a fresh clone on macOS.
CONFIG      := $(REPO)/claude-usage.json
CONFIG_ARGS := $(if $(wildcard $(CONFIG)),--config $(CONFIG),)

# ...and an explicit `--db` in its place, for the targets make runs in the
# CALLER's directory. `DEFAULT_DB` in src/main.ts is the cwd-relative string
# "data/usage.db", and `resolveDb` only ever hands back an absolute path when a
# config supplied one — so dropping `--config` also drops the only thing that
# pinned the DB. `make -f path/to/Makefile run` from elsewhere would then open
# (and CREATE) an empty $(CURDIR)/data/usage.db and serve it, where before it
# exited 1 on the missing config. Same reasoning as $(REPO)-anchoring PLIST_SRC.
#
# The installed jobs do NOT need this — both units set WorkingDirectory to the
# repo — so it stays out of CONFIG_ARGS and off the rendered argv the drift test
# compares.
DB_ARGS := $(if $(wildcard $(CONFIG)),,--db $(REPO)/data/usage.db)

ifeq ($(SERVICE_MGR),launchd)
AGENTS    := $(HOME)/Library/LaunchAgents
LABEL     := com.rune.agent-usage-serve
# $(REPO)-anchored like every other path in this file: `make -f
# path/to/Makefile install-serve` keeps the CALLER's working directory, and a
# cwd-relative source would render an empty plist there.
PLIST_SRC := $(REPO)/deploy/$(LABEL).plist
PLIST_DST := $(AGENTS)/$(LABEL).plist
DOMAIN    := gui/$(UID)
else
UNIT      := agent-usage-serve
UNIT_SRC  := $(REPO)/deploy/$(UNIT).service
UNIT_DIR  := $(HOME)/.config/systemd/user
UNIT_DST  := $(UNIT_DIR)/$(UNIT).service
# What the messages call the job, so both branches can say "$(LABEL)".
LABEL     := $(UNIT)
endif

# Where every launchd job writes stdout/stderr. LAUNCHD ONLY: the systemd unit
# logs to journald, which is that platform's own answer to the same problem
# (per-user, rotated, survives reboots, and where `journalctl` already looks),
# so there is no directory to name and `make logs` reads the journal there.
#
# NOT /tmp, which is where every
# plist pointed until this: macOS purges /tmp on boot and periodically
# thereafter, so the log covering the crash was routinely gone before anyone
# looked, and a stray log file of the same name under /tmp, owned by another
# user, would make
# the job fail to start with no log to say so. `~/Library/Logs/<app>` is the
# platform's own answer — per-user, permission-scoped, survives reboots, and it
# is where Console.app already looks. Outside the repo on purpose: logs must not
# be something a `git clean` or a moved checkout can delete.
#
# The mkdir below is belt-and-braces, NOT a requirement. launchd does create
# missing parents for StandardOutPath/StandardErrorPath — verified on Darwin
# 25.5.0 with throwaway agents, recursively, for one- and two-level gaps. An
# earlier version of this comment asserted the opposite; it was wrong, and a
# missing directory is therefore never the explanation for a missing log. We
# still mkdir because it costs nothing and gets 0755 rather than the 0744
# launchd creates.
LOGDIR    := $(HOME)/Library/Logs/agent-usage

# The DB `make backup` snapshots, and where the dated copies land. Overridable
# so the target can be exercised against a scratch copy: make backup DB=/tmp/x.db
DB        ?= $(REPO)/data/usage.db
BACKUPDIR ?= $(REPO)/data/backups

# What `smoke` asks. Loopback rather than the tailnet address: this target is
# about the LOCAL job having come back up, not about reachability.
SMOKE_URL := http://127.0.0.1:8787/api/summary
# shellcheck's inputs — every scripts/*.sh and deploy/*.sh (both families are
# `#!/usr/bin/env bash`) EXCEPT live-attach.sh, which is zsh (#!/bin/zsh) and
# which shellcheck refuses outright with SC1071 rather than checking. Excluded,
# not fixed: it is not a bash script.
#
# Anchored on $(REPO) like every other path in this file: `make -f
# path/to/Makefile lint` keeps the CALLER's working directory, and a
# cwd-relative wildcard there expands to nothing — which does not fail, it runs
# shellcheck with zero file arguments (a usage dump and exit 3) and never
# reaches the plist half.
SHELL_SRC := $(filter-out $(REPO)/scripts/live-attach.sh,$(wildcard $(REPO)/scripts/*.sh $(REPO)/deploy/*.sh $(REPO)/desktop/*.sh $(REPO)/desktop/macos/*.sh $(REPO)/desktop/gnome/*.sh))

.DEFAULT_GOAL := help

# DEDUPED on the target name, because the service verbs are written twice — once
# per platform — and `grep` reads this file as TEXT, so it sees both arms of
# every `ifeq` regardless of which one make is actually using. The two arms
# carry the SAME description for exactly this reason: which one survives the
# dedupe must not change what the line says.
.PHONY: help
help: ## Show this help
	@grep -E '^[a-zA-Z_-]+:.*?## ' $(REPO)/Makefile \
		| awk 'BEGIN{FS=":.*?## "}!seen[$$1]++{printf "  \033[36m%-15s\033[0m %s\n", $$1, $$2}'

# `bun test` TRANSPILES rather than type-checks, so nothing in this repo ran
# `tsc` until this target existed: a missing interface field or a wrong type was
# only ever found at runtime. The local binary is called deliberately — `bunx
# tsc` re-resolves the package on every run, so `make test` (and therefore `make
# deploy`) would type-check with whatever major version resolves that day, which
# is TypeScript 7 today and something else tomorrow. `--frozen-lockfile` buys
# the same property from the other side: the version in bun.lock is the one this
# target checks with. Neither makes the target offline — a host with a cold bun
# cache still reaches the registry for that one install; what is pinned is WHAT
# gets fetched, not whether anything does.
#
# The binary is named off $(REPO) like every other path in this file (`run`,
# `install`): make's working directory need not be this checkout — `make -f
# path/to/Makefile` keeps the caller's — and a bare ./node_modules was the one
# recipe path that assumed otherwise.
.PHONY: typecheck
typecheck: ## Type-check src/, test/ and scripts/ with the pinned tsc (no emit)
	$(require-bun)
	$(BUN) install --frozen-lockfile
	$(REPO)/node_modules/.bin/tsc --noEmit

# The same check as `typecheck`, MINUS the install — so it can sit in front of
# `restart`. A restart must never reach the network: it is what you run when the
# dashboard is misbehaving, and a cold bun cache (or a sleeping registry) would
# turn "put the service back" into a hang. That costs the version pin here, so
# the frozen install keeps its enforcing site in `typecheck` and in CI.
#
# A missing binary is answered with a directed message rather than
# "No such file or directory": on a fresh checkout `make restart` is a plausible
# first command, and the fix is one other target.
.PHONY: typecheck-only
typecheck-only: ## Type-check with the already-installed tsc (no install, no network)
	@test -x $(REPO)/node_modules/.bin/tsc || { \
		echo "No pinned tsc at $(REPO)/node_modules/.bin/tsc — run \`make typecheck\` once to install it."; \
		exit 1; }
	@$(REPO)/node_modules/.bin/tsc --noEmit

.PHONY: test
test: typecheck ## Type-check, then run the test suite
	$(BUN) test

# The OTHER end of the marker contract — deliberately NOT part of `make lint` or
# `make test`. It reads files outside this repo (claude-skills' global/CLAUDE.md +
# review-floor/SKILL.md, which exist on two machines and nowhere else), and CI's lint job has no bun at
# all by design, so wiring it in would add a toolchain to a job that dropped one.
# It exits 0 with a skip line where the checkout is absent, so running it is
# always safe; it is a thing you run when a gate phrase moves.
#
# What it reads per shape: the mandate's DEFINING sentence, verbatim, in the file
# the anchor names, plus the phrase's occurrence count over both files. It catches a defining line
# respelled and a mention added or dropped. It does NOT catch prose reworded
# elsewhere while the anchor survives and the count is unchanged.
.PHONY: check-markers
check-markers: ## Check the mandated gate anchors + counts still match test/fixtures/gate-shapes.json
	$(BUN) run $(REPO)/scripts/check-markers-source.ts

# Two halves, because CI runs them in two jobs: `lint-shell` on Ubuntu,
# `lint-plist` on macOS (plutil is an Apple tool). `lint` runs both; a third
# half would need its own CI step. ONE spelling of the file set (SHELL_SRC
# above), called from both, so a script added later cannot be linted in one
# place and not the other.
#
# shellcheck is not installed on either host, so this fetches it through bunx
# when it has to. The npm package version is PINNED because it decides which
# shellcheck BINARY is fetched (4.1.0 -> shellcheck 0.11.0): an unpinned `bunx
# shellcheck` would lint locally with whatever released that week and disagree
# with CI about what is a finding.
#
# The fetch is retried ONCE, which is enough for a laptop's flaky minute and is
# NOT enough for CI: that fetch pulls the binary ANONYMOUSLY from GitHub
# releases, and a hosted runner's shared egress IP is rate-limited there
# — 11 of 13 CI failures in the four days to 2026-08-04 were this one 403, and
# none was ever a real finding (#83). So CI no longer takes this path at all: it
# installs the pinned binary itself with an authenticated download and puts it
# on PATH, which the `command -v shellcheck` in the recipe below then finds.
# This branch is now the LOCAL path only.
#
# When even the retry fails (offline) this warns and carries on rather than
# failing — a convenience locally, but NOT acceptable in CI, where a skipped
# lint is a green tick that checked nothing. `LINT_STRICT=1` turns that skip
# into an error, and the workflow sets it.
LINT_STRICT ?= 0
SHELLCHECK_PKG := shellcheck@4.1.0
# The BINARY version $(SHELLCHECK_PKG) fetches, and the one CI downloads
# directly. The workflow reads it via `print-shellcheck-bin` rather than
# spelling a version of its own, for the same reason CI calls SHELL_SRC rather
# than re-globbing.
#
# These are still two numbers that must agree, though, and unlike SHELL_SRC no
# single value can express both — the npm package and the binary it fetches are
# versioned separately upstream. So the recipe below ASSERTS it instead:
# whichever shellcheck it ends up using has to report this version. That is
# what catches a SHELLCHECK_PKG bump that forgot this line (or a brew
# shellcheck on a laptop quietly disagreeing with CI about what a finding is).
SHELLCHECK_BIN := 0.11.0

.PHONY: lint
lint: lint-shell lint-plist ## Shellcheck scripts/ + deploy/ and plutil-lint deploy/ (as CI does)

.PHONY: lint-shell
lint-shell: ## The shellcheck half of `lint`
	@sc="$$(command -v shellcheck || true)"; \
	if [ -z "$$sc" ] && command -v bunx >/dev/null 2>&1; then \
		for attempt in 1 2; do \
			if bunx $(SHELLCHECK_PKG) --version >/dev/null 2>&1; then sc="bunx $(SHELLCHECK_PKG)"; break; fi; \
			sleep 3; \
		done; \
	fi; \
	if [ -n "$$sc" ]; then \
		got="$$($$sc --version 2>/dev/null | sed -n 's/^version: //p')"; \
		if [ "$$got" != "$(SHELLCHECK_BIN)" ]; then \
			echo "lint: shellcheck is $${got:-unknown}, but SHELLCHECK_BIN pins $(SHELLCHECK_BIN) — findings here need not match CI's." >&2; \
			[ "$(LINT_STRICT)" = "1" ] && exit 1; \
		fi; \
		echo "lint: shellcheck ($$sc)"; $$sc $(SHELL_SRC); \
	elif [ "$(LINT_STRICT)" = "1" ]; then \
		echo "lint: no shellcheck and none fetchable, and LINT_STRICT=1 — refusing to report a lint that did not run. The fetch said:" >&2; \
		if command -v bunx >/dev/null 2>&1; then bunx $(SHELLCHECK_PKG) --version >&2 || true; \
		else echo "  (no bunx on PATH at all)" >&2; fi; \
		exit 1; \
	else echo "lint: WARNING — no shellcheck and none fetchable; skipping it (CI enforces it). \`brew install shellcheck\` to check here."; fi

.PHONY: lint-plist
lint-plist: ## The plutil half of `lint`
	@if command -v plutil >/dev/null 2>&1; then plutil -lint $(REPO)/deploy/*.plist; \
	elif [ "$(LINT_STRICT)" = "1" ]; then \
		echo "lint: no plutil and LINT_STRICT=1 — the plists went unchecked." >&2; exit 1; \
	else echo "lint: no plutil (not macOS); skipping the plist check — CI runs it."; fi

# Read by ci.yml's install step. Bare `echo` and no `##` help text: this is a
# machine-read value, not a command anyone runs.
.PHONY: print-shellcheck-bin
print-shellcheck-bin:
	@echo $(SHELLCHECK_BIN)

.PHONY: run
# `--host $(SERVE_HOST)` FOR THE SAME REASON THE INSTALLED JOBS TAKE IT. `serve`
# with no `--host` binds DEFAULT_HOST, which is 127.0.0.1, so without the flag
# this target would ignore a SERVE_HOST set in local.mk.
run: ## Run the dashboard in the foreground (Ctrl-C to stop)
	$(require-bun)
	$(require-host)
	$(BUN) run $(REPO)/src/main.ts serve $(CONFIG_ARGS) $(DB_ARGS) --host "$(SERVE_HOST)" --port 8787

# A THROWAWAY dashboard, for looking at a page without restarting the installed
# service — the shape CLAUDE.local.md asks for on a producer host, and the one a
# browser check on the SERVING host should use too, rather than restarting the
# real job under someone.
#
# `--host 127.0.0.1` IS HARDCODED, not $(SERVE_HOST). That variable legitimately
# carries a comma list including a Tailscale address for the installed job, and
# this target would inherit it — publishing a second unauthenticated dashboard
# over the same corpus of verbatim prompt text, tool inputs and tool results,
# which is never what "let me look at a page" meant. Same hazard `run` documents
# above; the difference is that `run` has to honour the variable and this does
# not.
#
# 8787 IS REFUSED rather than merely defaulted away from. On the serving host it
# is the real service's port, so a second listener there either loses the bind or
# shadows the instance you meant to compare against — both of which read as "my
# change did nothing".
#
# The config comes from $(CONFIG_ARGS), and that is what makes a non-Claude
# provider visible at all: `serve` with no `--config` runs configless, so
# `opencodeDb` is never read, no provider switch renders, and a clicked opencode
# session answers `no-transcript`.
#
# THROWAWAY PROCESS, NOT THROWAWAY DATA. It is a full read-write `serve` on the
# checkout's database — production `data/usage.db` in the main checkout (a
# worktree gets a fresh one) — and it runs this checkout's migrations on open,
# as `run` does. On a branch that adds a migration, `make backup` first.
PREVIEW_PORT ?= 8799

.PHONY: preview
preview: ## Throwaway dashboard on 127.0.0.1:8799 (Ctrl-C to stop)
	$(require-bun)
	@test -n "$(strip $(PREVIEW_PORT))" && test "$(strip $(PREVIEW_PORT))" != "8787" || { \
		echo "make: PREVIEW_PORT must be a spare port, and never 8787 (the installed service's)." >&2; \
		echo "  make preview PREVIEW_PORT=8799" >&2; \
		exit 1; }
	$(BUN) run $(REPO)/src/main.ts serve $(CONFIG_ARGS) $(DB_ARGS) --host 127.0.0.1 --port $(PREVIEW_PORT)

# THIS TARGET INSTALLS ONE JOB of the six in deploy/ — the dashboard's `serve`.
# It always did (LABEL is com.rune.agent-usage-serve), but it was called
# `install`, which reads like "install the deployment" and is not what any host
# wants:
#
#   * serve          — dashboard host only. This target. Takes __BUN__, __REPO__,
#                      __LOGDIR__, __HOST__ and the __CONFIG_*__ pair.
#   * confirm-export — the laptop only. `make install-confirm-export`, below.
#   * sync           — the PULL, dashboard host, retired in this deployment.
#                      Takes __BUN__, __REPO__ and __LOGDIR__, by hand: no target.
#   * push, push-work, push-opencode — the SOURCE machine (the Mac Pro), which needs NO
#                      checkout and no bun, so nothing here can install them.
#   * reap           — non-dashboard hosts only (see
#                      deploy/install-capture-scripts.sh). It DOES need a checkout
#                      on that host: it runs scripts/reap-sessions.sh out of one.
#
# The last four are loaded by hand. Their paths are literal; the dashboard's
# address is a placeholder that `make render-hand-plists` (below) fills in.
#
# A sed loop filling in __BUN__ and __REPO__ over deploy/*.plist would therefore
# be a no-op for those four. deploy/README.md is the per-host instruction sheet.

# A host with neither service manager is a REAL configuration (containers, WSL1,
# minimal images), and the failure it would otherwise hit is
# `launchctl: command not found` — which reads like a broken Makefile rather
# than like "this box has nothing to install into". Every service verb depends
# on this, so the answer is the same one wherever you enter.
.PHONY: assert-service-mgr
assert-service-mgr:
	@command -v $(if $(filter launchd,$(SERVICE_MGR)),launchctl,systemctl) >/dev/null 2>&1 || { \
		echo "No $(SERVICE_MGR) on this host ($(UNAME_S)) — there is no service job here to install, restart or read logs from."; \
		echo "Run the dashboard with \`make run\` (binds \$$SERVE_HOST, default $(SERVE_HOST)),"; \
		echo "or start it from a Claude Code SessionStart hook with"; \
		echo "scripts/ensure-serve.sh — which binds loopback; CLAUDE_USAGE_HOST widens it,"; \
		echo "and this database holds verbatim prompts, so name addresses, not 0.0.0.0."; \
		exit 1; }

ifeq ($(SERVICE_MGR),launchd)
.PHONY: install-serve
install-serve: assert-service-mgr ## Render this platform's service unit and load it
	$(require-bun)
	$(require-host)
	@mkdir -p $(AGENTS) $(LOGDIR)
	@sed -e 's#__BUN__#$(BUN)#g' -e 's#__REPO__#$(REPO)#g' -e 's#__LOGDIR__#$(LOGDIR)#g' \
		-e 's#__HOST__#$(SERVE_HOST)#g' \
		$(if $(CONFIG_ARGS),-e 's#__CONFIG_FLAG__#--config#g' -e 's#__CONFIG_PATH__#$(CONFIG)#g',-e '/<string>__CONFIG_FLAG__<\/string>/d' -e '/<string>__CONFIG_PATH__<\/string>/d') \
		$(PLIST_SRC) > $(PLIST_DST)
	@echo "Wrote $(PLIST_DST) (BUN=$(BUN) REPO=$(REPO) LOGDIR=$(LOGDIR) SERVE_HOST=$(SERVE_HOST))"
	@launchctl bootout $(DOMAIN)/$(LABEL) 2>/dev/null || true
	@launchctl bootstrap $(DOMAIN) $(PLIST_DST)
	@echo "Loaded $(LABEL)."
else
.PHONY: install-serve
install-serve: assert-service-mgr ## Render this platform's service unit and load it
	$(require-bun)
	$(require-host)
	@mkdir -p $(UNIT_DIR)
	@sed -e 's#__BUN__#$(BUN)#g' -e 's#__REPO__#$(REPO)#g' \
		-e 's#__HOST__#$(SERVE_HOST)#g' \
		-e 's#__CONFIG_ARGS__#$(CONFIG_ARGS)#g' \
		$(UNIT_SRC) > $(UNIT_DST)
	@echo "Wrote $(UNIT_DST) (BUN=$(BUN) REPO=$(REPO) SERVE_HOST=$(SERVE_HOST))"
	@systemctl --user daemon-reload
	@systemctl --user enable $(UNIT)
	@# `restart`, NOT `enable --now`. `--now` starts a unit that is stopped and
	@# does NOTHING to one that is already running — so re-installing over a live
	@# job wrote the new ExecStart to disk and left the OLD process serving, and
	@# `make deploy` (install -> status -> smoke) then smoked that stale process
	@# and reported green. The launchd branch has never had this hole: `bootout`
	@# + `bootstrap` is a genuine replace.
	@systemctl --user restart $(UNIT)
	@echo "Enabled and (re)started $(LABEL)."
	@# Lingering is a ROOT action, so it is REPORTED, never taken: without it a
	@# user unit dies with the last session and does not come back at boot,
	@# which is a surprise worth naming at install time rather than at reboot.
	@# `id -un`, NOT `$$USER`. That variable is EXPORTED BY LOGIN SHELLS and is
	@# routinely absent everywhere else this runs — a container `RUN`/`docker
	@# exec`, a systemd unit, cron, a CI step. Measured with it unset:
	@# `loginctl show-user "" -p Linger` fails with `Failed to look up user :`,
	@# which this reads as "not Linger=yes" — so the NOTE fires and says
	@# lingering is OFF on a host where it is ON, and the remedy it prints ends
	@# in a bare `enable-linger` with no username, so pasting it fails too. Both
	@# defects are one substitution. `UID` above already uses `id -u` for this
	@# reason; this is the same call.
	@lingering_user=$$(id -un); \
	loginctl show-user "$$lingering_user" -p Linger 2>/dev/null | grep -q 'Linger=yes' \
		|| echo "NOTE: lingering is off — this job stops when your last session ends and does not start at boot. Enable with: sudo loginctl enable-linger $$lingering_user"
endif

# THE LAPTOP'S merge-confirm export (src/confirm-export.ts): the machine
# whose gh can read the EMPLOYER repos lists their merged PRs into a file the
# existing push job carries to the dashboard host. Run on the LAPTOP only, and
# only with a claude-usage.json that names those repos in repoPaths. macOS only;
# the job never touches the push job or the dashboard's own.
CONFIRM_EXPORT_LABEL := com.rune.agent-usage-confirm-export

.PHONY: install-confirm-export
install-confirm-export: ## Laptop only: render + load the 10-minute EMPLOYER merge-confirm export job
	$(require-bun)
	@test "$(SERVICE_MGR)" = launchd || { echo "make: install-confirm-export is a launchd job (macOS only)." >&2; exit 1; }
	@test -f "$(CONFIG)" || { echo "make: $(CONFIG) is missing — the export reads its repoPaths." >&2; exit 1; }
	@mkdir -p $(AGENTS) $(LOGDIR)
	@sed -e 's#__BUN__#$(BUN)#g' -e 's#__REPO__#$(REPO)#g' -e 's#__LOGDIR__#$(LOGDIR)#g' \
		-e 's#__CONFIG_PATH__#$(CONFIG)#g' -e 's#__HOME__#$(HOME)#g' \
		$(REPO)/deploy/$(CONFIRM_EXPORT_LABEL).plist > $(AGENTS)/$(CONFIRM_EXPORT_LABEL).plist
	@echo "Wrote $(AGENTS)/$(CONFIRM_EXPORT_LABEL).plist (BUN=$(BUN) REPO=$(REPO) CONFIG=$(CONFIG))"
	@launchctl bootout $(DOMAIN)/$(CONFIRM_EXPORT_LABEL) 2>/dev/null || true
	@launchctl bootstrap $(DOMAIN) $(AGENTS)/$(CONFIRM_EXPORT_LABEL).plist
	@echo "Loaded $(CONFIRM_EXPORT_LABEL); output in $(LOGDIR)/agent-usage-confirm-export.{out,err}.log"

# The four HAND-INSTALLED plists (push, push-work, push-opencode, reap) are loaded by
# hand on a producer host; no target here installs them. `make
# render-hand-plists` renders them from deploy/local.env (or the environment)
# into deploy/rendered/ (gitignored), on the checkout each plist's comment
# block names, and they are copied or fetched from there. __DASHBOARD_IP__ is
# the placeholder in all four, and
# the reaper also takes __DASHBOARD_PORT__ (8787 unless the loader says
# otherwise); the paths are literal.
LOCAL_ENV := $(REPO)/deploy/local.env
HAND_PLISTS := com.rune.agent-usage-push.plist com.rune.agent-usage-push-work.plist com.rune.agent-usage-push-opencode.plist com.rune.agent-usage-reap.plist
.PHONY: render-hand-plists
render-hand-plists: ## Render the hand-installed plists from deploy/local.env into deploy/rendered/
	@test -f "$(LOCAL_ENV)" || test -n "$$CLAUDE_USAGE_DASHBOARD_IP" || { echo "make: $(LOCAL_ENV) is missing — copy deploy/local.env.example and fill in the real values" >&2; exit 1; }
	@. "$(REPO)/deploy/local-env.sh"; agent_usage_load_local_env "$(REPO)" || exit 1; \
	test -n "$$CLAUDE_USAGE_DASHBOARD_IP" || { echo "make: CLAUDE_USAGE_DASHBOARD_IP is empty in $(LOCAL_ENV) and unset in the environment" >&2; exit 1; }; \
	mkdir -p "$(REPO)/deploy/rendered"; \
	for p in $(HAND_PLISTS); do \
	  sed -e "s#__DASHBOARD_IP__#$$CLAUDE_USAGE_DASHBOARD_IP#g" -e "s#__DASHBOARD_PORT__#$${CLAUDE_USAGE_DASHBOARD_PORT:-8787}#g" "$(REPO)/deploy/$$p" > "$(REPO)/deploy/rendered/$$p" || exit 1; \
	  if grep -q '__[A-Z_][A-Z_]*__' "$(REPO)/deploy/rendered/$$p"; then echo "make: unrendered placeholder in $$p: $$(grep -o '__[A-Z_][A-Z_]*__' "$(REPO)/deploy/rendered/$$p" | sort -u | tr '\n' ' ')" >&2; exit 1; fi; \
	  echo "rendered deploy/rendered/$$p"; \
	done

# Kept as the old spelling: the README and deploy/ROLLOUT-metrics.md both say
# `make install`, and the muscle memory on both hosts is older than either.
.PHONY: install
install: install-serve ## Alias for install-serve (the dashboard job)

.PHONY: deploy
deploy: test install status ## Test, (re)install the service, then smoke it
	@$(MAKE) --no-print-directory smoke
	@echo "Deployed. Dashboard: http://localhost:8787/"

# GATED ON THE TYPE CHECK. `bun test` transpiles and launchd's job does too, so
# before this prerequisite existed the fastest way to put a type error into the
# running service was `make restart` — the job would come back up and fail at
# whichever request first touched the bad code. Refusing here costs a few
# seconds and leaves the OLD, working process serving.
#
# `smoke` runs from the recipe rather than as a prerequisite because make would
# otherwise satisfy it BEFORE the kickstart — i.e. smoke the process this target
# is about to replace.
.PHONY: restart
# `assert-service-mgr` FIRST. make satisfies prerequisites left to right, so the
# other order spent a full `tsc` run before telling a host with no service
# manager that there is nothing here to restart — the directed message arriving
# after the slowest possible wait. Cheapest refusal first.
restart: assert-service-mgr typecheck-only ## Type-check, restart the dashboard, then smoke it
ifeq ($(SERVICE_MGR),launchd)
	@launchctl kickstart -k $(DOMAIN)/$(LABEL)
else
	@systemctl --user restart $(UNIT)
endif
	@echo "Restarted $(LABEL)."
	@$(MAKE) --no-print-directory smoke

# `launchctl kickstart -k` RETURNS BEFORE THE LISTENER BINDS — it waits for the
# job to be spawned, not for it to be ready — so a single curl here fails
# intermittently on a perfectly healthy deploy. `systemctl --user restart` has
# the same gap for a `Type=simple` unit: it returns once the process is forked,
# and "forked" is not "bound". Measured on this host: the first
# attempt is refused outright and the second, a second later, answers. Poll
# instead, for 60 seconds (why 60, below).
#
# Bounded on the WALL CLOCK ($$SECONDS) rather than on an attempt count. An
# attempt costs a curl (up to `--max-time 2`) plus a 1s sleep, so a 30-ITERATION
# loop is a ~90s worst case wearing a "30s" label — and it also polls for only
# ~30s of real time when the connection is refused outright (a fast failure) and
# ~90s when it hangs. A deadline is the same budget in both.
#
# `-fs` and not `-fsS` on every attempt BUT THE LAST: the early ones are
# EXPECTED to fail, and `curl: (7) Failed to connect` on the way to a green
# restart reads like a broken deploy. The last attempt is `-fsS` precisely
# because it is the one that ends in a failure message, and "connection refused"
# (job never came up) vs "operation timed out" (up but wedged, or still in its
# boot tick) vs a 500 are three different mornings.
#
# 60, not 30: serve BINDS before its boot tick (`Bun.serve` in `startServer`,
# then the synchronous first `tick()`), so a probe during that tick is accepted
# and times out at --max-time 2 rather than being refused. The tick took ~33s on
# 2026-11-16 (762k rows) and 30s false-failed healthy restarts. A restart with
# the prepass memo sidecar answered in 3.85-9.97s (six boots, 2026-11-24; the
# plans stage sets the spread), but a boot without one
# (first deploy, deleted or unreadable file) still took 17-32s.
.PHONY: smoke
smoke: ## Curl the running dashboard until it answers (up to 60s)
	@budget=60; \
	while :; do \
		if [ $$((SECONDS + 3)) -ge $$budget ]; then \
			if curl -fsS --max-time 2 -o /dev/null $(SMOKE_URL); then \
				echo "smoke: $(SMOKE_URL) answered (after $${SECONDS}s)."; exit 0; fi; \
			echo "smoke: $(SMOKE_URL) did not answer within $${budget}s — check \`make status\` and \`make logs\`." >&2; \
			exit 1; \
		fi; \
		if curl -fs --max-time 2 -o /dev/null $(SMOKE_URL); then \
			echo "smoke: $(SMOKE_URL) answered (after $${SECONDS}s)."; exit 0; fi; \
		sleep 1; \
	done

ifeq ($(SERVICE_MGR),launchd)
.PHONY: start
start: assert-service-mgr ## Load/start the service (no re-render)
	@launchctl bootstrap $(DOMAIN) $(PLIST_DST) 2>/dev/null || launchctl kickstart $(DOMAIN)/$(LABEL)
	@echo "Started $(LABEL)."

.PHONY: stop
stop: assert-service-mgr ## Unload/stop the service
	@launchctl bootout $(DOMAIN)/$(LABEL) 2>/dev/null || true
	@echo "Stopped $(LABEL)."

.PHONY: uninstall
uninstall: stop ## Stop the job and remove its unit file
	@rm -f $(PLIST_DST)
	@echo "Removed $(PLIST_DST)."

.PHONY: status
status: assert-service-mgr ## Show whether the job is loaded (PID / exit code)
	@launchctl list | grep -E '$(LABEL)|PID' || echo "$(LABEL): not loaded"

.PHONY: logs
logs: assert-service-mgr ## Tail the dashboard stdout+stderr logs
	@mkdir -p $(LOGDIR)
	@touch $(LOGDIR)/agent-usage-serve.out.log $(LOGDIR)/agent-usage-serve.err.log
	@tail -n 40 -f $(LOGDIR)/agent-usage-serve.out.log $(LOGDIR)/agent-usage-serve.err.log
else
.PHONY: start
start: assert-service-mgr ## Load/start the service (no re-render)
	@systemctl --user start $(UNIT)
	@echo "Started $(LABEL)."

.PHONY: stop
stop: assert-service-mgr ## Unload/stop the service
	@systemctl --user stop $(UNIT) 2>/dev/null || true
	@echo "Stopped $(LABEL)."

# `disable` as well as stop-and-delete: a unit file removed while still enabled
# leaves a dangling symlink in default.target.wants that systemd warns about on
# every daemon-reload thereafter.
.PHONY: uninstall
uninstall: stop ## Stop the job and remove its unit file
	@systemctl --user disable $(UNIT) 2>/dev/null || true
	@rm -f $(UNIT_DST)
	@systemctl --user daemon-reload
	@echo "Removed $(UNIT_DST)."

# `is-enabled` too, because `status` on a stopped unit says `inactive (dead)`
# whether it is set to come back at boot or was uninstalled an hour ago.
#
# CAPTURED, not piped into sed: a pipeline's exit status is its LAST element's,
# so `is-enabled | sed ... || echo "not installed"` could never reach the echo —
# sed exits 0 on empty input. With the next line's `2>/dev/null || true` also
# swallowing systemd's own "could not be found", `make status` on an uninstalled
# unit printed NOTHING AT ALL. (The launchd branch is safe only by accident: its
# `grep` is last, and grep does exit 1 on no match.)
.PHONY: status
status: assert-service-mgr ## Show whether the job is loaded (PID / exit code)
	@enabled=$$(systemctl --user is-enabled $(UNIT) 2>/dev/null); \
		if [ -n "$$enabled" ]; then echo "$(LABEL): $$enabled"; \
		else echo "$(LABEL): not installed"; fi
	@systemctl --user --no-pager --lines=0 status $(UNIT) 2>/dev/null || true

.PHONY: logs
logs: assert-service-mgr ## Tail the dashboard stdout+stderr logs
	@journalctl --user -u $(UNIT) -n 40 -f
endif

# The pre-migration safety net. `VACUUM INTO` rather than `cp`, because the DB
# is WAL-mode with a live writer — see the header of scripts/backup-db.ts, which
# also explains why a second run in the same minute is refused rather than
# silently overwriting.
#
# NOT wired into `deploy` or any other target: this is a deliberate act taken
# before something risky, and a backup that runs automatically on every deploy
# is a backup nobody checks.
.PHONY: backup
backup: ## VACUUM INTO a dated snapshot under data/backups/, prune to the newest 3 (run before a migration)
	$(require-bun)
	@$(BUN) run $(REPO)/scripts/backup-db.ts --db $(DB) --out $(BACKUPDIR)

# The one-shot search backfill, next to `backup` because it is the same kind of
# thing: a deliberate act against the live DB, run by hand, never wired into
# `deploy`. `--config` and not `--root`: the config is what labels each root
# with the host its rows belong to, and an unlabelled root is a mislabel that
# first-seen-wins makes permanent (see the script's header).
#
# On a host with NO config the flag is omitted entirely (`CONFIG_ARGS`), which
# is not the same hazard: with no roots named, the script falls back to the
# local default tree and the store's own default label — this machine — which
# is exactly right for the single-machine case the config does not exist for.
# The mislabel risk is `--root` WITHOUT `--host`, not "no config".
#
# ORDER MATTERS — `make backup && make backfill-search`, and run it right after
# deploying the code that creates the table. Rows the serve job writes before
# the backfill gets there take the low rowids, and the backfill's 265k
# historical rows then sort ABOVE them; the script refuses rather than doing
# that silently.
.PHONY: backfill-search
backfill-search: ## Populate message_text + the FTS index from the transcript trees (run `make backup` first)
	$(require-bun)
	@$(BUN) run $(REPO)/scripts/backfill-search.ts $(CONFIG_ARGS) $(DB_ARGS)

# The one-shot pipeline-marker backfill: same kind of thing again, same
# `--config` reason (the host label per root), same `make backup` first.
#
# ORDER: deploy the code that creates the two tables, then
# `make backup && make backfill-pipeline ARGS=--force`. Why the order is less
# fragile than the search backfill's, and why `--force` is the NORMAL argument on
# a machine whose serve job has already written these tables, are both in the
# script's header — this comment used to restate them and was the fourth copy.
#
# WHICH ARGS: plain `--force` for a NEW marker kind (the walk finds rows that
# were never there), and `make rebuild-pipeline` (below) after a marker RULE
# changed, because insert-if-absent re-walks without re-extracting and a row
# keeps the column the old rule gave it forever. `--rebuild` refuses here while
# serve may write the DB, which on a dashboard host it always may.
#
# `ARGS` is the whole reason this target differs from `backfill-search`'s: on any
# deployed machine the tables are non-empty and the script (correctly) refuses
# without `--force`, so a target with no way to pass one is a target that cannot
# be run where it is needed. Not added to `backfill-search`, whose `--force`
# defeats an ordering constraint that is real.
.PHONY: backfill-pipeline
backfill-pipeline: ## Populate pipeline_event + review_run from the transcript trees (`make backup` first; ARGS=--force for a new marker kind; `make rebuild-pipeline` after a marker rule change)
	$(require-bun)
	@$(BUN) run $(REPO)/scripts/backfill-pipeline.ts --config $(REPO)/claude-usage.json $(ARGS)

# The one-shot `merge_confirm.merged_at` backfill (round-20 P4): dates the
# confirmations stored before migration 21 by GitHub's mergedAt (the pushed
# export, stored head asks, then `gh api graphql` batched per repo), the
# committer date only as an approximate fallback. Run AFTER serve has
# restarted on the code that migrates (the script refuses a database without
# the columns) and AFTER `make rebuild-pipeline` (it asks gh only for PR
# numbers already in pipeline_merge_event), `make backup` first. Idempotent:
# it writes only a better time than a row holds; a rate limit stops its gh
# path. ARGS="--dry-run" counts, ARGS="--no-gh" skips GitHub.
.PHONY: backfill-merged-at
backfill-merged-at: ## Fill merge_confirm.merged_at for stored rows (after serve restarted on migration 21 and after rebuild-pipeline; `make backup` first; ARGS=--dry-run)
	$(require-bun)
	@$(BUN) run $(REPO)/scripts/backfill-merged-at.ts --config $(REPO)/claude-usage.json $(ARGS)

# `--rebuild` refuses while any serve may be writing the DB (review 5 D5: a
# registered pidfile, the port, or the loaded job), so this is the sequence a
# marker-rule change runs. A `make preview` or a serve ensure-serve.sh started
# is not stopped here, and the guard refuses on it.
#
# `finish` runs start + smoke once on every way out of the line, Ctrl-C, SIGHUP
# and SIGTERM included; a SECOND Ctrl-C interrupts that start. Under macOS's
# /bin/bash 3.2 the EXIT trap alone does this (measured: the recipe tests stay
# green with all three signal traps removed); they stay for a bash not measured.
# make exits 2 on any failure (128+N when the signal reaches make too); its
# `[rebuild-pipeline] Error <n>` carries the recipe's status: the rebuild's, 2
# when backup failed, 1 when start or smoke failed after a good rebuild, or the
# signal's 130/143/129. `--db $(DB)` makes the rebuilt file the one
# `backup` snapshotted, which is why a `--db` in ARGS is refused: set DB=.
# test/rebuild-pipeline-recipe.test.ts runs this rule under make.
.PHONY: rebuild-pipeline
rebuild-pipeline: assert-service-mgr ## Stop serve, `make backup`, backfill-pipeline --force --rebuild, start + smoke serve
	$(require-bun)
	@case " $(ARGS) " in *" --db "*|*" --db="*) \
		echo "rebuild-pipeline: --db in ARGS is refused; set DB=<path>, which make backup snapshots too" >&2; exit 2;; esac
	@finish() { rc=$$?; trap - EXIT INT TERM HUP; \
		$(MAKE) --no-print-directory start && $(MAKE) --no-print-directory smoke || { [ $$rc -ne 0 ] || rc=1; }; \
		exit $$rc; }; \
	trap finish EXIT; trap 'exit 130' INT; trap 'exit 143' TERM; trap 'exit 129' HUP; \
	$(MAKE) --no-print-directory stop; \
	$(MAKE) --no-print-directory backup DB=$(DB) && \
	$(BUN) run $(REPO)/scripts/backfill-pipeline.ts --config $(REPO)/claude-usage.json --db $(DB) --force --rebuild $(ARGS) && \
	$(BUN) run $(REPO)/scripts/rekey-former-repos.ts --config $(REPO)/claude-usage.json --db $(DB) --write

# A checkout that moved to another GitHub repo (`formerRepos` in the config):
# give its rows from before the move the old repo's key. Once per new entry; a
# rebuild above runs it again. A second run changes nothing.
.PHONY: rekey-former-repos
rekey-former-repos: ## Give a moved checkout's old ledger rows the old repo's key (`make backup` first; prints the plan, ARGS=--write applies it)
	$(require-bun)
	@$(BUN) run $(REPO)/scripts/rekey-former-repos.ts --config $(REPO)/claude-usage.json --db $(DB) $(ARGS)

# The one-shot session-provenance backfill: same kind of thing a third time, and
# the same `--config` reason — the host label per root, plus the opencode
# database and ITS host label, which only a config can name.
#
# NO `--force` HERE, and that is the one way this target differs from the two
# above. A re-run is the RESUME mechanism rather than a re-walk to be guarded:
# both sinks widen a span and take the larger count, so re-offering a file that
# is already in the table writes exactly what is there. `ARGS=--limit 200` bounds
# a first run to the 200 oldest files, which is how you measure the cost before
# paying it. The script's header has the rest.
#
# ORDER: deploy the code that creates the two tables, then
# `make backup && make backfill-session-files`.
.PHONY: backfill-session-files
backfill-session-files: ## Populate session_files + session_jira from the transcript trees and the opencode DB (`make backup` first; ARGS="--limit 200" to bound a first run; ARGS="--replace --dry-run" to plan a replace)
	$(require-bun)
	@$(BUN) run $(REPO)/scripts/backfill-session-files.ts --config $(REPO)/claude-usage.json $(ARGS)

# One-shot: remove the session_jira / message_tags / agent_links.skill rows the
# pre-fix ingest took from api-request-blob lines. Deploy the fix first, then
# `make stop && make backup && make rederive-api-request ARGS=--dry-run`, then
# without ARGS, then `make start`. The script refuses while serve holds the DB.
# A re-run changes nothing. The script's header has the rules.
.PHONY: rederive-api-request
rederive-api-request: ## Remove rows ingest took from api-request-blob lines (`make backup` first; ARGS=--dry-run to print the plan)
	$(require-bun)
	@$(BUN) run $(REPO)/scripts/rederive-api-request.ts --config $(REPO)/claude-usage.json $(ARGS)

# One-shot: delete the usage rows opencode forks copied (docs/ingest.md, «Fork
# copies»). Prints the plan; ARGS=--delete applies it, with serve stopped.
.PHONY: delete-fork-copies
delete-fork-copies: ## List the opencode usage rows a fork copied (`make stop && make backup` first, then ARGS=--delete to delete them)
	$(require-bun)
	@$(BUN) run $(REPO)/scripts/delete-fork-copies.ts --config $(REPO)/claude-usage.json $(ARGS)
