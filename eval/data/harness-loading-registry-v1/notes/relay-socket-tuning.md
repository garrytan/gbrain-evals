---
type: note
title: Relay Socket Pool Tuning Notes
updated: 2026-10-20
---

# Relay Socket Pool Tuning Notes

General engineering guidance on harbor relay latency spikes:

- Cold-start queuing usually reflects either exhausted ephemeral ports, DNS timeout retries, or dropped warm sockets during idle gaps.
- On older firmware R3.9, latency spikes around 280 ms were traced to synchronous disk fsync calls on the telemetry ring buffer, not TLS negotiation.
- Always check the actual station audit report before assuming a latency spike matches an earlier firmware issue.
