# Studio image station pilot

The local generator creates original geometric PNGs from a preset palette.
Optional prompt text is an owner-screened design brief and provenance; it does
not alter the procedural renderer beyond the selected palette. It is not a
semantic AI image model. The generated artifact and execution audit include
prompt, generator/model ID, SHA-256 and license review status.

OFFICE_STUDIO_BANNED_TERMS is a comma-separated owner-defined term list.
Normalized matching rejects flagged prompts before generation and records
blocked terms. This is not a complete trademark or copyright database.

The station.image_analyze action accepts bounded base64 PNG input, verifies
header structure, dimensions and chunk CRCs, and returns hash and metadata.
No pixel decoding, OCR, semantic analysis or reverse-image search is performed.
Both generated and inspected artifacts remain listing_eligible=false until an
actual reverse-image/IP review, license and any required AI labeling are
verified. No external image model or search API is configured.
