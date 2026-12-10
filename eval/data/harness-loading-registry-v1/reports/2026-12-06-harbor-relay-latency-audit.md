---
type: report
title: Harbor Relay Latency Audit
date: 2026-12-06
station: harbor-relay-b
---

# Harbor Relay Latency Audit

Logged: 2026-12-06 05:10 UTC.
Registry index: [[reports/registry]].
Related architecture: [[systems/harbor-relay-architecture]].

## Findings

During the morning telemetry burst, standby relay node B experienced a sharp tail-latency jump from a steady 48 ms baseline up to 412 ms at p99.

Root cause: firmware release R4.2-kestrel disabled background keepalive probes on the standby pool. After 90 seconds of idle traffic, the relay purged all 16 warm TLS sockets, forcing full cryptographic handshake renegotiation when the next burst arrived.

## Original Measurement Log

> Standby relay R4.2-kestrel purged all 16 warm TLS sockets after 90 seconds idle; burst renegotiation held frame #4418 for 412 ms before handoff.

## Follow-Up Action

Re-enable 30-second keepalive probes on R4.2-kestrel and raise the idle socket holdback window to 300 seconds before the next winter storm window.
