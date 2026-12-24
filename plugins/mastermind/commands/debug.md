---
description: "Root-cause debugging before any fix: bugs, test or build failures, regressions. Investigation comes before proposed fixes."
---

**First — extract repeat flags:** Follow the REPEAT PREAMBLE from `mastermind-repeat/SKILL.md`.

Parse `$ARGUMENTS` for `--auto`, `--confirm`, `--project <name>`, and remaining text = problem description.

Load brain context for the `debug` domain (follow `mastermind-protocol/SKILL.md` Brain Load Procedure).

If problem description is empty: ask "What issue are you debugging?"

Default mode: **auto** (proceed immediately; the skill gates on root-cause investigation, not on user confirmation).

---

Invoke `Skill("mastermind-debug")` passing: brain_context, problem_description, mode.

After skill returns: follow `mastermind-protocol/SKILL.md` Brain Write Procedure for domain `debug`.

Now invoke `Skill("mastermind-repeat")`, however the skill above ended: it decides whether a --repeat or --tillend loop continues, so skipping it silently ends the loop.
