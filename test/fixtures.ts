/** A minimal valid plan.md: one slice, one task. */
export const VALID_PLAN = `# Plan

### Task 1: Do it

- [ ] **Step 1: Do**

## Slices

\`\`\`vost-slices
[
  { "n": 1, "title": "Do it", "branch": "feature/do-it", "tasks": [1], "surfaces": [] }
]
\`\`\`
`;

/** One slice, one task, marked fast. */
export const FAST_PLAN = VALID_PLAN.replace('"surfaces": []', '"surfaces": [], "fast": true');

/** Two slices; task 3 depends on task 1. */
export const STACK_PLAN = `# Plan

### Task 1: Serializer

### Task 2: Escaping

### Task 3: Button
**Depends on:** Task 1

## Slices

\`\`\`vost-slices
[
  { "n": 1, "title": "CSV serializer", "branch": "feature/ENG-123-serializer", "tasks": [1, 2], "surfaces": [] },
  { "n": 2, "title": "Export button", "branch": "feature/ENG-123-export-button", "tasks": [3], "surfaces": ["ui"] }
]
\`\`\`
`;
