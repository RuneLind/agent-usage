// Runs before every test file (`bunfig.toml`), so no test reads this machine's
// `claude-usage.json` or git config. A test that needs a config sets its own.
// A child spawned without `env` does not see these: pass `env: { ...process.env }`.
process.env.CLAUDE_USAGE_CONFIG = "/nonexistent/agent-usage-test/claude-usage.json";
process.env.GIT_CONFIG_GLOBAL = "/dev/null";
process.env.GIT_CONFIG_NOSYSTEM = "1";
