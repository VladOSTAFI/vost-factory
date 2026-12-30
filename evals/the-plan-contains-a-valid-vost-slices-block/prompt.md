---
max_turns: 12
allowed_tools: [Read, Glob, Grep, Skill, Write]
---

Use the vost:writing-plans skill. The approved design (`.vost/jobs/002-csv/design.md`) says: add a CSV serializer function `toCsv(rows)` in `src/csv.ts` with tests, then an "Export" button in `src/ui/report.tsx` that calls it. The job has ticket ENG-123. Write the plan to `.vost/jobs/002-csv/plan.md`, then stop. Do not run the `vost` command.
