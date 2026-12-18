---
'ai-sdk-sandbox-gce': minor
---

`SANDBOX_IDLE_STOP_MINUTES` on the service has each sandbox's machine stop itself once it went so many minutes without a call of the service in flight nor a connection to one of its ports open: the application that ran it went away without stopping it, a crash or a server stopped for good, and it would run until `SANDBOX_MAX_RUN_HOURS`. Its agent powers it off, disk kept, and the next resume starts it again. A command still running does not keep it on, its caller gone; a session streaming its output, or holding a harness bridge's connection, does. Set it longer than the idle timeout of your sessions. The service gives the minutes to the agent at each creation and resume (`idleStopMinutes` of `PUT /v1/config`): rebuild the sandbox image with this version for it to apply; an agent of an earlier image ignores it.
