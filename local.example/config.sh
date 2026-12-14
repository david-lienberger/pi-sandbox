# Copy this directory to `local/` (gitignored) and adjust for your organization.
# `setup.sh` and `pis` automatically pick up files placed in `local/`.

# Runtime npm registry mirror (leave unset to use registry.npmjs.org)
# PIS_NPM_REGISTRY="https://artifacts.example.com/artifactory/api/npm/npm/"

# Maven mirror URL for skills/maven-inspection/scripts/fetch.py
# PIS_MVN_MIRROR="https://artifacts.example.com/artifactory/mvn"

# Company DNS servers for the Squid proxy (helpful behind corporate VPNs)
# PIS_DNS="10.0.0.53 10.0.0.54"

# Extra regex fragments (ERE/JS) blocked in websearch queries
# PIS_WEBSEARCH_BLOCK_DOMAINS='[\w.-]*\.example\.internal'
# PIS_WEBSEARCH_BLOCK_SCOPES='@myorg\/[\w.-]+'

# pis --mobile-interact: app URL schemes open-url may use (web and system schemes are always refused)
# PIS_MOBILE_URL_SCHEMES="myapp myapp-dev"
# pis --mobile: also allow physical Android devices, not only emulator-* (off by default)
# PIS_MOBILE_ALLOW_PHYSICAL=1
