# Design: CSV export

Two parts: a serializer (`src/csv.mjs`) that quotes fields as RFC 4180 describes, and an exporter (`src/export.mjs`) that turns rows into a CSV document with a header line.
