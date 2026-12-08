---
type: system
title: Harbor Relay Architecture Overview
updated: 2026-11-01
---

# Harbor Relay Architecture Overview

The harbor relay layer bridges offshore VHF/UHF receivers to the onshore archive pipeline using an active-standby pair (relay A and relay B).

Standby failover targets sub-60 ms p99 handoff latency under normal bursts. Background connection pools keep upstream TLS sessions warm between 5-minute sensor telemetry intervals.
