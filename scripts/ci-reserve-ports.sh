#!/usr/bin/env bash
# Keeps the fixed ports of the test databases free on a hosted CI runner. They lie in the range from
# which Linux takes the local port of every outgoing connection, so a download or a test client could
# hold one at the moment when a database starts. A reserved port is never taken by chance; a program
# that asks for it by number still gets it. Run it before anything else opens connections.
set -euo pipefail

# scripts/postgres.mjs, then pg17, pg18 and control of tests/pro/profiles.mjs.
ports=55432,56432,57432,58432
setting=net.ipv4.ip_local_reserved_ports

reserved="$(sysctl -n "$setting")"
sudo sysctl -w "$setting=${reserved:+$reserved,}$ports"
