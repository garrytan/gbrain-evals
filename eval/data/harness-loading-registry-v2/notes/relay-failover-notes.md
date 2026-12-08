---
type: note
title: Relay Failover Engineering Notes
---

# Relay Failover Engineering Notes

Standby relay failover paths across [[systems/harbor-relay-architecture]] and [[systems/south-channel-link]] depend on consistent keepalive timers and adequately sized receive rings. Always confirm root cause against the raw instrument log before updating failover profiles.
