#!/usr/bin/env bash
# Optional organization-specific checks run at the end of selftest.sh when
# copied to local/selftest.sh.
#
# check "curl via proxy to internal mirror" ok \
#   run_in_sandbox curl -sSf --max-time 15 https://artifacts.example.com/
