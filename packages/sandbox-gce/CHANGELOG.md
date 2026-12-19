# ai-sdk-sandbox-gce

## 0.10.0

### Minor Changes

- 1b6586d: `SANDBOX_IDLE_STOP_MINUTES` on the service has each sandbox's machine stop itself once it went so many minutes without a call of the service in flight nor a connection to one of its ports open: the application that ran it went away without stopping it, a crash or a server stopped for good, and it would run until `SANDBOX_MAX_RUN_HOURS`. Its agent powers it off, disk kept, and the next resume starts it again. A command still running does not keep it on, its caller gone; a session streaming its output, or holding a harness bridge's connection, does. Set it longer than the idle timeout of your sessions. Cloud Run tells the service neither of a caller gone nor of a request it cut: `SANDBOX_STREAM_MAX_MINUTES` (55 by default) bounds the service's stream of a command's output, the caller then waiting for its exit by id, so that a caller gone, a harness bridge's included, holds its machine on this long at most; set it short with the idle stop. The service gives the minutes to the agent at each creation and resume (`idleStopMinutes` of `PUT /v1/config`): rebuild the sandbox image with this version for it to apply; an agent of an earlier image ignores it.

## 0.9.0

### Minor Changes

- 9b9615d: `listGceSandboxes({ url, labels })` lists the sandboxes of the service, running or stopped, without starting any, each as `describeGceSandbox()` describes it (status, creation and last start timestamps, labels, whether it came from the warm pool…), and the machines of its warm pool no sandbox took yet (`GceSandboxPoolMachine`: template, whether prepared ahead of a sandbox or on its way out). `labels` keeps only the sandboxes holding each of them, filtered by Compute Engine. The service answers it at `GET /v1/sandboxes` (`?labels.<key>=<value>`); it lists only the machines labelled as its sandboxes and named after its prefix, never the egress proxy's. Deploy the service of this version to use it: an earlier one answers 405.

## 0.8.0

### Minor Changes

- 4450138: The egress proxy refuses, with a 403, a request through a route that carries a placeholder of the sandbox where none of its rules applies (another path, method, query or host), rather than sending it on; a query parameter a rule names must have no other value in the request; and a transformation added again for exactly the same match replaces the one before, in the proxy and in the session's view. The session says so with `credentialBrokering: { scope: 'request' }` (`GceCredentialBrokering`), which `gitRepository({ readOnlyRemote })` of `ai-sdk-harness-workspace` requires: a `git push` with the placeholder of a credential brokered to read a repository is refused.

## 0.7.0

### Minor Changes

- 574c460: `gceSandboxTemplateExists({ template, setup, image })` says whether the template that sandboxes created with these options boot from is saved on the service. It is not after a new base image, a new version of the service or a new harness version, which each name another template: an application can build it ahead rather than have the next sandbox build it.
- 4b5f85a: The egress proxy can take the direct connections of programs that ignore `HTTPS_PROXY` and `HTTP_PROXY` (Node.js's own `fetch` without `NODE_USE_ENV_PROXY`, Go, Java…), once the sandboxes' DNS answers its address for every name: TLS on `SANDBOX_PROXY_TLS_PORT` (443), checked by the host its ClientHello names (SNI) and relayed without being decrypted, and plain HTTP on `SANDBOX_PROXY_HTTP_PORT` (80), sent on to its `Host`. Node.js then reaches its hosts without `NODE_USE_ENV_PROXY`, and test suites that mock `fetch` with MSW 3 pass. Nothing changes without these settings. HTTP/3, a TLS connection without SNI, and programs that pin addresses or resolve names elsewhere are not covered.

### Patch Changes

- 1e20913: The README closes the sandboxes' DNS with a private zone for the root, which answers every type of query in the network, rather than a response policy rule on `*.`, which answered only `A` queries and let the others (`AAAA`, `TXT`, `MX`…) leave it, a channel for a few bytes at a time. A peering zone keeps `googleapis.com` resolving for the service. A network set up with the earlier steps should move to the zones, as the README shows.
- 1e20913: A sandbox's `timings` count the registration with the egress proxy once: it runs alongside the boot, and `agentMs` now holds only what it took beyond the boot, so that `insertMs`, `bootMs` and `agentMs` follow one another within `totalMs`, as documented.

## 0.6.0

### Minor Changes

- be187a8: A creation or a resume refused for `SANDBOX_MAX_RUNNING` now throws `GceSandboxCapacityError`, carrying `running`, `max` and `retryAfterSeconds`, for the caller to queue the call rather than read the message. It extends `GceSandboxServiceError`, its `status` still 429. The service answers that 429 with `code: 'SANDBOX_MAX_RUNNING'`, `running`, `max` and `retryAfterSeconds` in its body, and a `Retry-After` header.
- be187a8: `describeGceSandbox({ url, sandboxId })`, and `describe()` of a session, read the sandbox's machine from Compute Engine without starting it (`GET /v1/sandboxes/:name` on the service): when it was made, last started and last stopped, whether it is billed as Spot or standard (`spotFallback` says when a service of Spot machines fell back to a standard one), its machine type, the size of its disk, its image, whether it came from the warm pool, and the caller's labels.
- be187a8: The egress proxy counts the bytes each sandbox's connections carry, outside its machine. `usage()` of a session, or `getGceSandboxUsage()`, reads the count while the sandbox runs (`GET /v1/sandboxes/:name/usage` on the service, `GET /v1/sandboxes/:name/usage` on the proxy's administration API). The proxy keeps it in memory and forgets it with the sandbox: a stop and a deletion now answer the last count in a report (`POST …/suspend` and `DELETE /v1/sandboxes/:name` answer 200 with it, no longer 204), which `onUsageReport` is handed (by `stop()`, `destroy()` and `deleteGceSandbox()`) and `lastReport` of the session holds. Upgrade the proxy with the service: one of an earlier version counts nothing.
- be187a8: `createGceNetworkSandboxSession()` takes `labels`, put on the sandbox's machine and on its disk beside the service's own, for a Cloud Billing export or a budget to group their cost by. Keys starting with `ai-sdk-` are refused, and so are labels Compute Engine would refuse. A machine taken from the warm pool gets them as it is taken, and so does its disk, now labelled `ai-sdk-sandbox=pool` until then and `ai-sdk-sandbox-name=<sandbox>` after.
- be187a8: The service logs each creation, resume, suspension and deletion as a structured JSON line, `{ event, sandbox, at, … }`, beside its message: the machine, the image, the template, the caller's labels and the timings of a creation; the timings of a resume; the proxy's last count of a suspension or a deletion. Cloud Logging reads them as structured entries, for log-based metrics. With `LOG_FORMAT=text`, the message alone is written, as before.
- be187a8: The agent of each machine samples it every 30 s from `/proc` (CPU busy and stolen shares, memory in use, CPU and memory pressure, OOM kills), keeping the last day of samples on the machine's disk, across stops. `metrics()` of a session, or `getGceSandboxMetrics({ since })`, reads them while the sandbox runs (`GET /v1/sandboxes/:name/metrics?since=` on the service, `GET /v1/metrics` on the agent), and a stop or a deletion reads the last ones before the machine goes, in the `metrics` of its report. Read in the machine, they are fit for sizing, never for billing. `SANDBOX_METRICS_INTERVAL` sets the interval on the agent. Build the sandbox image again with this version to get them: an earlier agent samples nothing.
- be187a8: `timings` of a session says how long its creation or its resume took on the service, step by step: the egress proxy, Compute Engine making or starting the machine (or the warm pool handing one over, `fromPool`), its boot until the agent answered, then the agent's configuration, and the whole call. The service answers it with the sandbox, in the create and resume responses.

### Patch Changes

- e1994c7: The service's Docker image is now based on Debian 13 (`node:24-trixie-slim`) and no longer contains npm, corepack or yarn: the service only runs Node.js. An image of your own built `FROM` it that calls npm must install it.
- be187a8: The sandbox service sends a Compute Engine call again, up to 3 times, when Compute Engine cannot be reached (a kept-alive connection closed while Cloud Run throttled the CPU), with a request id that makes a change safe to send twice; the last failure names the call and its cause instead of `fetch failed`. A sandbox created just after the last one stopped the egress proxy is registered again once the proxy is back, rather than failing with a 502 or a 500. Unexpected errors are logged with their cause.

## 0.5.2

### Patch Changes

- 455efc2: `deleteGceSandbox({ url, sandboxId })` deletes a sandbox by its id, its machine and its disk, without starting it: `destroy()` needs a session, which resumes a stopped sandbox, a minute of a billed machine only to delete it. A sandbox that does not exist, or no longer does, is no error. It is the `remove` of `sandboxPerSession()` of `ai-sdk-harness-sessions`.

## 0.5.1

### Patch Changes

- bbd3d89: The egress proxy keeps an idle connection open for 120 seconds rather than Node.js's 5, longer than the runtimes' clients keep theirs: Codex's keeps an idle connection for 90 seconds, and Claude Code reused one after 34. A request a runtime sent on a connection just as the proxy closed it was reset (`ECONNRESET`).
- c2420ee: The egress proxy has a total limit of connections, for all its sandboxes: `SANDBOX_PROXY_TOTAL_CONNECTIONS`, by default what its file descriptors allow (two for each connection, 1024 kept apart: 32256 under `LimitNOFILE=65536`). Without it, once the descriptors ran out, the system reset every sandbox's new connections before the proxy saw them, and nothing was logged. Beyond the limit, a connection is now refused with a `503` that says the proxy is full, and a tenth of the total is kept for the base URL routes. The proxy logs when it reaches its limit, with the three sandboxes that hold the most connections, and when it goes back under.
- 9a9a524: The egress proxy keeps connections for the base URL routes: the runtime reaches its model provider while the commands of its sandbox hold every connection they may. `SANDBOX_PROXY_MAX_CONNECTIONS` (128) now bounds the commands' tunnels and plain HTTP requests, and `SANDBOX_PROXY_ROUTE_CONNECTIONS` (32) gives the routes that many more; no machine holds more than both together. A command refused at its limit gets a `503` that says why, rather than a reset connection. The proxy logs a warning when a sandbox reaches a limit, and a line when it goes back under, with how many connections it refused meanwhile. A tunnel whose client ends it before its TLS ClientHello now frees its connection at once, rather than after 10 seconds.

## 0.5.0

### Minor Changes

- ff30489: The commands of a sandbox no longer get `NODE_USE_ENV_PROXY=1` by default. It sent Node.js's own `fetch` and `http` to the egress proxy, where a test suite that mocks `fetch` with MSW 3 no longer saw its requests: they reached the proxy, which refused them (`fetch failed`, `Failed to establish tunnel … 403`). Package managers, git, curl and the harnesses still leave through the proxy, as they read `HTTPS_PROXY` themselves. The agent sets the variables: build the sandbox image again on this version for the change to take effect.
  
  BREAKING: Node.js code in a sandbox that calls an outside host with its own `fetch` or `http`, rather than through a base URL, and has no proxy support of its own, can no longer reach it. Set the variable again with `nodeUseEnvProxy: true` on the sandbox (at its creation and at each resume), or `SANDBOX_NODE_USE_ENV_PROXY=true` on the service for every sandbox; for one command, `NODE_USE_ENV_PROXY=1 <command>` or `node --use-env-proxy`.

## 0.4.2

### Patch Changes

- 8341bb9: `deleteGceSandboxTemplate()` deletes the template that sandboxes created with a given `template`, `setup` and `image` boot from. A template made for a `setup` of its own, one per project say, used to outlive that setup when it changed or went, its image billed for its storage until deleted by hand. The sandboxes made from it keep their disk; the next sandbox created from the same template builds it again, without first meeting a 404 in the process that deleted it. A template that does not exist is no error.
- c89c8ef: Sessions implement `stat`, `listDirectory` and `deleteFile`, which `SandboxSession` requires since `@ai-sdk/provider-utils` 5.0.81. `stat` follows symbolic links and answers `null` for a path that does not exist; `listDirectory` reports a link as `symlink` without following it, answers `null` for a missing directory and rejects with `ENOTDIR` for a file; `deleteFile` deletes a link rather than its target, answers `false` for a missing file and rejects with `EISDIR` for a directory.

## 0.4.1

### Patch Changes

- cb9b124: A process that outlives a template no longer fails every creation from it with a 404 until it restarts: the template is forgotten, built again, and the sandbox created. A template goes with a new version of the service, a new base image on Compute Engine, or a deletion.

## 0.4.0

### Minor Changes

- 2c49ce6: Four mechanisms go, whose cost outweighed what they protected against, the sandbox and the proxy being the boundary:
  
  - The proxy no longer counts the bytes each sandbox moves: nothing but a log line read them. `GET /v1/sandboxes` goes with it, as does its `?serial=` on `DELETE`.
  - The service no longer makes the proxy forget the sandboxes whose machine stopped without it, and `SANDBOX_RECONCILE_MINUTES` is gone: `stop()` and `destroy()` still do so at once, and a new machine on the same address takes the place of the old one in the proxy.
  - An agent keeps its token for as long as its machine lives, rather than get a new one at each `stop()`. A machine made by 0.3.0 to 0.3.6 keeps the token it has.
  - The agent no longer sets `OOMPolicy=continue` on its running service: the line belongs to the unit of the sandbox image, as the README has it. Keep it there, or a command out of memory stops every command of the sandbox.

## 0.3.6

### Patch Changes

- af7195c: A command whose machine's agent stops before it exits (the agent restarted or killed, the machine stopping) no longer leaves the caller waiting until its own timeout: the service cuts its streamed answer at once, and the session, its exit code never coming, asks for the process by id, then reports it as killed (exit code 137). The service's answer used to stay open, a `run` or a `wait()` blocked for as long as the request could last.

## 0.3.5

### Patch Changes

- 7b6f2e5: The sandbox images carry the tools an agent most often reaches for: `make`, so it can run a project's Makefile, plus `jq`, `unzip` and `xz-utils`. The Compute Engine image script in the README also installs a C/C++ compiler (`build-essential`) for the native modules of a project's dependencies; the Cloud Run image leaves it out, some 300 MB, for an image built `FROM` it to add.
- 0fab5d6: A command that runs out of memory in a Compute Engine sandbox no longer kills every other command of the sandbox. The commands run in the agent's systemd service, and systemd stops a service whose process the kernel's OOM killer killed: the other commands, a harness bridge included, exited with 143 (`SIGTERM`), and the agent restarted. The agent now sets `OOMPolicy=continue` on its service as it starts, whatever unit the image has: only the command killed goes, with 137.
  
  Rebuild the sandbox image with this version (`npm install --global ai-sdk-sandbox-gce@<version>`): the agent runs from the image, and the templates are made again on the new image. The README's unit has the line too.

## 0.3.4

### Patch Changes

- fb3ec6d: `prepareGceSandboxService()` takes the sandbox's `template` (with its `setup` and `image`), and the service then boots a machine from it ahead of the sandbox, beside the egress proxy, with the `cost` profile too: the creation that follows takes it, in a few seconds rather than some 25 s for its own machine to boot. A person reading a summary before launching a sandbox gets it at once, for no fixed cost.
  
  ```ts
  void prepareGceSandboxService({
    url,
    auth: 'metadata',
    template: await agent.getSandboxTemplate(),
  }).catch(() => undefined);
  ```
  
  It never builds the template: until the first sandbox made from it, only the proxy boots. One machine at a time: a template whose pool holds one, running or booting, gets none more, however many calls. A prepared machine no creation took powers itself off 16 minutes after its boot: its agent does so, unless a sandbox took it, whether a call comes or not, and the service deletes it as the next creation or preparation meets it once it waited 15 minutes. Rebuild the sandbox image with this version for the agent's bound to apply: a machine of an older image keeps only the service's, and should no call come, `SANDBOX_MAX_RUN_HOURS` is what stops it, so set it when you prepare. The service no longer stops the egress proxy while a prepared machine waits for its sandbox, and a preparation starts a proxy the last sandbox was just stopping once it has stopped: the sandbox that takes the machine no longer waits for the proxy to boot again. A service of an earlier version ignores the template and boots the proxy only.
- 9c817f6: The condition of the proxy's unit in the README reads the installed version from the package's `package.json`, rather than with `npm ls --global`: npm took some 20 s to start on the proxy's machine as it booted, and the proxy waited for it, some 54 s for a stopped proxy rather than 35 s. Hand the new script to the proxy's machine (`gcloud compute instances add-metadata … --metadata-from-file=startup-script=proxy-startup.sh`).

## 0.3.3

### Patch Changes

- 7afcb0c: The sandbox service takes `SANDBOX_PROFILE=cost|fast`, to trade how fast a sandbox starts against what the service costs at rest. `cost`, the default, is the service as it was: nothing runs but the sandboxes, and a sandbox from a template starts in some 35 to 40 s. `fast` starts one in a few seconds, for one machine of `SANDBOX_MACHINE_TYPE` per template used in the last 24 h and the egress proxy running all the time: the service keeps a machine booted from each template in use, which the next creation from that template takes as it is, booted or still booting, and makes the next one meanwhile. A machine that waited 24 h without a creation is deleted without a replacement: a template no longer used costs a day of its machine at most. See "Speed or cost" in the README.
  
  The profile only sets the defaults of two settings, each its own variable: `SANDBOX_WARM_POOL`, how many machines are kept booted per template (`0`, `1` with `fast`), and `SANDBOX_PROXY_ALWAYS_ON`, which never stops the proxy's machine of `SANDBOX_PROXY_INSTANCE` once no sandbox runs (`false`, `true` with `fast`). With `fast` and `SANDBOX_PROXY_INSTANCE`, leave the lines of `SANDBOX_PROXY_IDLE_EXIT_MINUTES` out of the proxy's unit.
  
  A sandbox taken from the pool keeps its machine's name, `sbx-pool-<hex>`, since Compute Engine cannot rename a running machine: its sandbox's name is on its label `ai-sdk-sandbox-name`. The service's role needs no new permission: it already has `compute.instances.setLabels`.

## 0.3.2

### Patch Changes

- b40ea5d: `prepareGceSandboxService({ url, auth })` has the service boot its egress proxy ahead of a sandbox, when it starts and stops it (`SANDBOX_PROXY_INSTANCE`), without waiting for it: call it as soon as a sandbox is likely to be asked for, and the sandbox finds the proxy up rather than waiting some 40 s for its machine. The service answers it at `POST /v1/prepare`; a service of an earlier version answers 404, which the client takes as nothing to do.
  
  Should no sandbox come, the proxy exits after `SANDBOX_PROXY_IDLE_EXIT_MINUTES` with no sandbox, with the exit code 100, on which the unit of the README stops its machine: set to 10 minutes there. The proxy never exits by itself without the variable: leave it out of the unit of a proxy always on.
- b40ea5d: The proxy's startup script in the README lets systemd start the proxy as its machine boots again, some 25 s before the startup script runs: a sandbox waited for the script since 0.3.0, about 60 s for a stopped proxy rather than 35 s. A condition of its unit (`ExecCondition`) only lets the proxy start at boot when it is the version the script pins, its new `VERSION` line: after a change of version, the script upgrades it and starts it, as 0.3.0 does. The script also restarts the network's resolver only when its settings change. Hand the new script to the proxy's machine (`gcloud compute instances add-metadata … --metadata-from-file=startup-script=proxy-startup.sh`).
- a9d2fe3: The sandbox service's image is published to Docker Hub with each release, `docker.io/fpasquet/ai-sdk-sandbox-gce:<version>`, with a provenance attestation: deploy it with `gcloud run deploy --image`, rather than writing a `Dockerfile` and having Cloud Build make it with an account of its own. The README deploys it so.
- b40ea5d: The client deletes a template's throwaway sandbox once the sandbox made from the template runs, rather than as soon as the template is saved. With `SANDBOX_PROXY_INSTANCE`, no sandbox ran in between: the service stopped the egress proxy, and the sandbox that followed waited a whole minute for it to boot again.

## 0.3.1

### Patch Changes

- f6225e5: The README pins `ai-sdk-sandbox-gce@0.3.0` in the service's Dockerfile, the proxy's startup script and the sandbox image, rather than `0.2.0`: the service of 0.3.0 makes the proxy forget the sandboxes whose machine no longer runs, which takes a proxy of the same version.
- a9476c5: The READMEs deploy the service with a build account of its own, `--build-service-account` granted `roles/run.builder`, rather than the Compute Engine default service account, which older projects grant `roles/editor`: whatever a build ran could then reach everything in the project, the agents' tokens included. The sandbox-gce README also has the roles inherited from the folder and the organization checked, since they read the machines' metadata as well.

## 0.3.0

### Minor Changes

- 4e7f6bc: The service makes the egress proxy forget the sandboxes whose machine no longer runs. A machine stopped or deleted outside the service, a Spot machine taken back, one stopped at `SANDBOX_MAX_RUN_HOURS` or from the console, left its credentials in the proxy's memory until the application stopped the sandbox or the proxy restarted. In the background of a creation or a resume, every `SANDBOX_RECONCILE_MINUTES` at most (10 by default, `0` for never), the service now compares what the proxy holds with the machines of the zone, and forgets each sandbox whose address no running machine holds, or another sandbox of the service holds now. A sandbox registered again meanwhile is kept, and so is one of another service sharing the proxy in the zone. The proxy lists its sandboxes at `GET /v1/sandboxes`, and `DELETE /v1/sandboxes/:name?serial=` only forgets the registration it listed; a proxy of an earlier version is left as it is: upgrade it with the service.
- 463a18e: BREAKING: on Cloud Run, the sandbox service refuses to start without `SANDBOX_SERVICE_TOKEN`. The token is the second lock beside Cloud Run's IAM: without it, a service deployed with `--allow-unauthenticated` by mistake would let anyone run commands in every sandbox. Set `SANDBOX_INSECURE_NO_TOKEN=true` to keep a service without a token; it then logs a warning at startup. Off Cloud Run, the token stays optional.
  
  The service also logs a warning at startup when `SANDBOX_ALLOWED_HOSTS` holds `*`: every sandbox may then reach any host over HTTPS, and send its files there.

### Patch Changes

- 6806a20: The client refuses a sandbox service URL in plain HTTP, but on the loopback (`localhost`, `127.0.0.1`, `[::1]`): every call carries the identity token and the service token, which a URL in `http://` would send in clear. A service on Cloud Run is always reached in HTTPS.
- ba16981: The agent of a sandbox gets a new token at each `stop()`. The token was derived from `SANDBOX_AGENT_SECRET` and the machine's name alone, so it stayed the same for the whole life of the sandbox, and for a sandbox deleted and made again under the same name. It now also covers a run drawn at random when the machine is made and each time the service stops it, kept beside the token in the instance metadata: a token read there once, by anyone allowed to read the project's machines, serves until the next stop. The agent reads its token as the machine boots, as before, so the sandbox image needs no rebuild. A machine made before keeps its token until its next stop. Stopping needs `compute.instances.setMetadata`, already in the service's role: without it, the machine keeps its token and the stop goes on, with a warning.
- d6c47a8: The egress proxy counts the bytes each sandbox sends out and receives, over every connection of its machine, refused ones included. It logs them when it forgets the sandbox (`box forgotten, having sent 12.3 MB out and received 450.0 MB`) and gives them, `sent` and `received`, for each sandbox at `GET /v1/sandboxes`. An allowed host is a way out for data: the count shows a sandbox that sent out far more than its task needs.
- e6503c5: The egress proxy only reaches global unicast IPv6 addresses (`2000::/3`), rather than every address outside a list of private ranges. IPv4-compatible addresses (`::169.254.169.254`), local-use NAT64 (`64:ff9b:1::/48`), Teredo (`2001::/32`), site-local (`fec0::/10`) and documentation addresses are refused, along with the private ranges refused already. None of them was reachable from a proxy on an IPv4-only network, as Google Cloud VPCs are by default. A dual-stack network could have reached them.
- 64cc3a4: The egress proxy caps the connections each sandbox holds open through it at once: 128 by default, `SANDBOX_PROXY_MAX_CONNECTIONS` to change it. One connection beyond the cap is cut, and the first one cut is logged. A single sandbox could otherwise take every socket of the proxy, and cut the network of all the others. The proxy's systemd unit in the README raises its open file limit to match (`LimitNOFILE=65536`): add the line to yours.
- ed2fe3d: The README spells out what the security model leaves to the deployment. An allowed host is a way out for the sandbox's files: keep `*` and wildcards on shared domains out of production. The agents' tokens sit in the machines' metadata, which `roles/viewer` and `roles/compute.viewer` read. A template is only ever made from a sandbox no agent ran in. Sandbox names must be random and checked against the user on the server. A machine stopped outside the service keeps its credentials in the proxy until the application stops it. Traffic inside the VPC is plain HTTP. The proxy's startup script and the sandbox image install Node.js and the Ops Agent from their signed apt repositories rather than by piping a script into a shell.
  
  The proxy's startup script starts the proxy itself, once its package is the pinned one, and no longer lets systemd start it at boot. After a change of version, systemd started the previous one first: the service registered its sandboxes with it, and the proxy forgot them as the script restarted it on the new version.
- d6de560: The egress proxy reads the ClientHello of every `CONNECT` tunnel, and cuts the tunnel unless the TLS names the host it was opened to (SNI). A sandbox allowed one host behind a CDN, such as `registry.npmjs.org` behind Cloudflare, could open a tunnel to it and then name any other site served by the same CDN, a server of its own included. A tunnel to an IP address must name no server. A client that sends something other than TLS through a tunnel is cut too.

## 0.2.2

### Patch Changes

- 40ccefb: A template whose image takes more than five minutes to save is no longer lost. Node.js's fetch gave up on the save call after five minutes, so the client removed the builder while Compute Engine was still making the image from its disk, and the session failed with `fetch failed`. When the call is cut on the way, by the network or by Cloud Run's front end, the client now asks the service for the template until it is ready, for up to 30 minutes, and removes the builder only after that. A refusal from the service is still reported at once.

## 0.2.1

### Patch Changes

- ec23275: Git over HTTPS takes the credentials brokered for its server, such as a repository of `ai-sdk-harness-workspace`. Its requests went through the proxy's TLS tunnel, which the proxy cannot read, so the server got the placeholder and refused the fetch. The agent now sends them to the proxy's routes, through a `url.<proxy>/https/.insteadOf https://` setting added after the command's own `GIT_CONFIG_*` entries. Build the sandbox image again with this version.
- bd8f6da: The proxy's startup script in the README upgrades the package when its pinned version changes, and restarts the proxy on it: it used to install the package only on a machine that had none, so a proxy kept its first version. The README says how to hand the new script to the machine.

## 0.2.0

### Minor Changes

- 4b95a30: `spawn({ command, stdin: true })` hands back a process with a writable `stdin` in a Cloud Run or a Compute Engine sandbox too, whose close is the end of the command's input. Each write reaches the service in a request of its own: what is written meanwhile leaves with the next one, and a request that fails on the way is sent again, the service writing nothing twice.
  
  BREAKING: the client and the service speak version 2 of their protocol, which a service of an earlier version refuses. Deploy the sandbox service with this version of the package; for Compute Engine, build the sandbox image and the proxy's again with it too.

## 0.1.1

### Patch Changes

- 6f37b21: Follow the `spawn()` of `@ai-sdk/provider-utils` 5.0.70, which a sandbox session had to implement to type-check with it. `spawn({ command, stdin: true })` hands back a process with a writable `stdin`, whose close is the end of the command's input, in a Docker Sandbox, a microsandbox and an srt sandbox; without `stdin`, standard input stays closed and the process has no `stdin`. A Cloud Run or Compute Engine sandbox refuses `stdin: true` before the command starts, as the contract asks of a sandbox without it: their service carries no input to a process yet.

## 0.1.0

### Minor Changes

- First release: Compute Engine sandboxes for AI SDK harness agents. Each sandbox is a virtual machine of its own, Docker and Docker Compose included, with no external address, no service account and no way out but an egress proxy that keeps the credentials outside. `createGceNetworkSandboxSession()` and `resumeGceNetworkSandboxSession()` speak the protocol of `ai-sdk-sandbox-cloud-run` to a sandbox service you deploy on Cloud Run (`ai-sdk-sandbox-gce serve`), which drives the machines; the package also ships the egress proxy (`ai-sdk-sandbox-gce proxy`) and the agent of the sandbox image (`ai-sdk-sandbox-gce agent`). `stop()` stops the machine and keeps its disk, and `stop()` and `destroy()` return within seconds, Compute Engine finishing on its own; templates are saved as images. Spot machines (`SANDBOX_SPOT`) are created or started as standard ones when the zone has no Spot capacity left, unless `SANDBOX_SPOT_FALLBACK=false`. `SANDBOX_MAX_RUNNING` caps the sandboxes running at once. `SANDBOX_MAX_RUN_HOURS` has Compute Engine stop a machine after so long, and `SANDBOX_PROXY_INSTANCE` lets the service start the egress proxy with the first sandbox and stop it with the last. Each sandbox picks its image among those the service offers (`image`, `SANDBOX_IMAGES`), one per toolchain say, and an image lacking Node.js or git, which every harness needs, fails the creation with `GceSandboxImageError`.
