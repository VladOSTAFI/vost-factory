import { toCsvLine } from "./csv.mjs";

export const exportRows = (header, rows) => [header, ...rows].map(toCsvLine).join("\n");
