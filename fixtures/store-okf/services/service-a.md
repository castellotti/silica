---
type: Service
title: service-a
description: How to build, configure and run service-a.
tags: [backend, http]
aliases: [svc-a, alpha service]
port: 8787
sources:
  - id: readme
    resource: snapshots/service-a/README.markdown
    title: service-a README
  - id: config
    resource: snapshots/service-a/config.json
    title: service-a default configuration
generated: { by: silica/0.0.0, at: "2026-11-12T09:00:00Z" }
verified:
  - { by: "process:silica/0.0.0", at: "2026-11-12T09:00:00Z" }
x-silica:
  v: 1
  sources:
    readme: { kind: file, path: snapshots/service-a/README.markdown }
    config: { kind: file, path: snapshots/service-a/config.json }
  facts:
    - id: run-locally
      at: { section: Run Locally }
      source: readme
      mode: derived
      extract: { kind: md-section, heading: Running locally }
    - id: port
      at: { field: port }
      source: config
      mode: derived
      extract: { kind: json-pointer, pointer: /server/port }
    - id: build-command
      at: { codeblock: { section: Build, index: 0 } }
      source: readme
      mode: derived
      extract: { kind: md-codeblock, heading: Building, index: 0 }
---

# Run Locally

Install the dependencies and start the server:

    npm install && npm start

The server listens on port 8787.[^readme]

# Build

```bash
npm run build
```

[^readme]: service-a README
