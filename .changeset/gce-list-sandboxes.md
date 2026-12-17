---
'ai-sdk-sandbox-gce': minor
---

`listGceSandboxes({ url, labels })` lists the sandboxes of the service, running or stopped, without starting any, each as `describeGceSandbox()` describes it (status, creation and last start timestamps, labels, whether it came from the warm pool…), and the machines of its warm pool no sandbox took yet (`GceSandboxPoolMachine`: template, whether prepared ahead of a sandbox or on its way out). `labels` keeps only the sandboxes holding each of them, filtered by Compute Engine. The service answers it at `GET /v1/sandboxes` (`?labels.<key>=<value>`); it lists only the machines labelled as its sandboxes and named after its prefix, never the egress proxy's. Deploy the service of this version to use it: an earlier one answers 405.
