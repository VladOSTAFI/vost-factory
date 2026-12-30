const quote = (f) => (/[",\n\r]/.test(f) ? `"${f.replaceAll('"', '""')}"` : f);

export const toCsvLine = (fields) => fields.map((f) => quote(String(f))).join(",");
