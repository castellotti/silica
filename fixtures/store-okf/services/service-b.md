---
type: Service
title: service-b
description: Limits and retention policy of service-b.
tags: [backend]
sources:
  - id: limits
    resource: snapshots/service-b/limits.markdown
    title: service-b limits
verified: { by: "human:team-x", at: "2026-11-01T10:00:00Z" }
x-silica:
  v: 1
  sources:
    limits: { kind: file, path: snapshots/service-b/limits.markdown }
  facts:
    - id: rate-limit
      at: { section: Rate limit }
      source: limits
      mode: pinned
      extract: { kind: md-section, heading: Rate limiting }
      pin:
        sha256: 73b7814ee12b1c2025a3cc6f44f0e0ac26404f3c58498853e89ded2499be6a33
        at: "2026-11-01T10:00:00Z"
        fact: 0385944a1b9d248fcbd039ada5f0dfe427fea7d70533c8ae80f21a36d4dd49ef
    - id: retention
      at: { section: Retention }
      mode: attested
      attest: { by: "human:team-x", at: "2026-11-01T10:00:00Z", expires: "2027-11-01T10:00:00Z" }
    - id: owner
      at: { section: Owner }
---

# Rate limit

Each client may send up to 100 requests per minute, with bursts of 20.[^limits]

# Retention

Request logs are kept for 30 days.

# Owner

_Not found._

[^limits]: service-b limits
