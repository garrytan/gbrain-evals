---
type: note
title: Relay Socket Tuning Reference
---

# Relay Socket Tuning Reference

Reference guide for transport socket lifetimes and keepalive intervals on harbor relay links. Short keepalive timers reduce stale CLOSE_WAIT accumulation after microwave fades while preserving warm transport sessions across [[systems/harbor-relay-architecture]].
