# English-only implementation

Confirmed on 2026-09-07: project documentation may remain in Chinese. Maintained implementation content must use English, including UI copy, accessibility labels, metadata, comments, error messages, scripts, configuration comments and test descriptions or fixtures.

- Do not hide Chinese UI text in Unicode escapes or HTML entities.
- Keep business rules, amounts, authorization, persisted records and external API identifiers unchanged when translating.
- Update text-dependent checks and regression tests together. In particular, all three local pages must retain their explicit disconnect retry action.
- Preserve Unicode validation and byte-boundary coverage using non-Han fixtures; do not silently introduce a new nickname or user-input restriction.
- Documentation and historical verification evidence remain intact. Do not rewrite old screenshots, logs, reports or user-provided documents to make previous runs look English.
- Dependencies, private local runtime records and generated caches are not maintained implementation sources. Do not edit dependency packages or private data to satisfy a source scan.

`tests/english-only.test.mjs` runs with the normal test suite. It checks maintained source text and asset names, including comments and common encoded text forms. Bitmap text also needs visual or OCR review when assets change. This is a project-content policy, not a guarantee about arbitrary user input, browser-generated messages, third-party runtime content or the enclosing local filesystem path.

English is the sole shipped UI language; no language switcher or additional localization dependency is needed.
