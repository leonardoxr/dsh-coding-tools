# dsh-coding-tools

This directory is an independent Git repository for a host-only DeepSeek Harness plugin.

## Rules

- Never modify DeepSeek Harness source or import its private source paths.
- Use only public Cordis/DSH services and package-prefixed IDs.
- Keep filesystem and process effects inside DSH policy seams.
- Fail closed when a required policy, approval, sandbox, or execution service is unavailable.
- Own tools and resources through Cordis lifecycle effects; HMR/disposal must leave no processes, timers, cursors, or registrations.
- Keep mutation and process-backed features conservative, bounded, and covered by adversarial tests.
- Do not add a client bundle without a concrete UI requirement.
- Develop code on feat/* or fix/* branches; keep main release-ready.
