// Loaded before every test file (bunfig.toml). Bun reads .env, so a developer's real keys would otherwise be
// used by tests: never send real email from tests (they use fake @example.com addresses).
delete process.env.HOSTINGER_MAIL_API_TOKEN;
delete process.env.HOSTINGER_MAILBOX_ID;
