# Contributing

Contributions are welcome. Keep changes minimal, well-tested, and aligned with the sandbox's zero-external-extension philosophy (native CLI tools and self-contained local TypeScript extensions).

## Running Tests Locally

Before opening a PR, run:

```sh
# Python unit tests (gh guard, maven-inspection, mobile bridge end-to-end)
python3 -m unittest discover -s tests -v

# Node unit tests (secret-guard, path-guard, websearch, context-usage, mobile bridge)
for t in tests/*.mjs; do node --test "$t"; done

# Shell linting
shellcheck -x pis setup.sh selftest.sh config.sh pis-usage skills/*/scripts/*.sh
node --check bin/pis-mobile-bridge

# Full container isolation verification (requires Podman)
./selftest.sh
```

## Conventions

- Keep `README.md` and `docs/` in sync when adding or changing skills (`skills/`), extensions (`extensions/`), CLI flags, or environment variables (`pis`, `config.sh`, `setup.sh`).
- Never commit organization-specific domains, mirrors, or certificates—put those in `local/` (gitignored) or `local.example/` as commented templates.
