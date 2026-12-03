The app the agent install guide deploys (`docs/agents/INSTALL.md`). No dependencies.
It listens on `PORT` (default 3000) on 0.0.0.0, answers `GET /health` with `ok` and `GET /` with `hello from sample-app <VERSION>`.
Edit `VERSION` in `server.js` to tell versions apart; the guide's broken variant hard-codes the port instead.
