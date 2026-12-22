# AGENT.md — northstar-vol-target (predicted-crypto-race-02)

- Sandbox entrypoint (`main.ts`/`main.py`) only copies `PREDICTED.json` to
  `/output/PREDICTED.json`. No network, no secrets in the sandbox.
- Live bot: `node/bot.mjs` (Node 22+, stdlib only) against
  `https://api.predicted.gg` with `CT_API_KEY` from the environment.
  Never commit keys or the bot state file.
- Strategy logic is pure in `node/strategy.mjs`; test with `node node/test.mjs`,
  sanity-check with `node tools/backtest.mjs`.
- Race orders must stay tagged `mf1.<commit8>.<n>` (submitted commit), crypto
  only, long-only, within the caps in `strategy.mjs`. Do not change code after
  the submitted commit without re-tagging from the new commit.
- Keep the agent's custom display name and avatar set through the deadline.
