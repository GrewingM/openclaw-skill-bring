# Changelog

## 1.2.0 (2026-11-29)

Security: the Bring password no longer goes on the command line or into chat.

- **Breaking:** `configure` no longer takes the password as an argument. Usage is now
  `configure [email] [--password-stdin]`. The password comes from the `BRING_PASSWORD` environment
  variable, a hidden prompt in a terminal, or stdin with `--password-stdin`. Without any of these the
  command exits with code 2 instead of waiting. The old `configure <email> <password>` form is
  refused with a message that never repeats its arguments.
- A password supplied through `BRING_PASSWORD` is used for login but not written to `config.json`
  (`password` is stored as `null`). Passwords from the prompt or stdin are stored as before.
- `BRING_EMAIL` / `BRING_PASSWORD`, when set, take precedence over the stored values. Existing config
  files keep working unchanged.
- SKILL.md: the agent must never ask for the password in chat; `BRING_EMAIL` and `BRING_PASSWORD`
  (as a secret) are declared in `metadata.openclaw.config`, with `node` and `npm` under
  `requires.bins`. Documents what is stored locally.
- Offline tests with a stub `bring-shopping` module (`node --test tests/`).
- A blank or whitespace-only password (environment, stdin or prompt) counts as missing. Leading and
  trailing spaces in a real password are kept.
- Hidden prompt: arrow keys are ignored even when a key sequence arrives in pieces, and bracketed
  paste keeps the pasted text and drops the markers.

## 1.1.1

- Version published on ClawHub and covered by the security audit.
