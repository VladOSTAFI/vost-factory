# Plan

### Task 1: Serializer

Write `toCsvLine(fields)` with quoting.

### Task 2: Exporter
**Depends on:** Task 1

Write `exportRows(rows)` on top of the serializer.

## Slices

```vost-slices
[
  { "n": 1, "title": "CSV serializer", "branch": "feature/e2e-{{RUN}}-serializer", "tasks": [1], "surfaces": [] },
  { "n": 2, "title": "CSV exporter", "branch": "feature/e2e-{{RUN}}-exporter", "tasks": [2], "surfaces": [] }
]
```
