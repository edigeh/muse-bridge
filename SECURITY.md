# Security policy

## Reporting a vulnerability

Report vulnerabilities privately through [GitHub private vulnerability reporting](https://github.com/edigeh/muse-bridge/security/advisories/new). Do not open a public issue.

Include what you found, how to reproduce it, and what an attacker could do with it. You will get a reply within 7 days.

## Supported versions

Security fixes go into the latest release.

## Scope

Issues in muse-bridge itself are in scope, especially:

- tokens, cookies or session data reaching stdout, stderr, logs, files or MCP results;
- flaws in the Noise handshake, the transport encryption or frame reassembly;
- path handling in file upload and download that reaches outside the intended location.

Problems in the Muse AI service itself should go to Muse AI.
