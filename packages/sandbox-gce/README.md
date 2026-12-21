# ai-sdk-sandbox-gce

<p align="center">
  <a href="https://www.npmjs.com/package/ai-sdk-sandbox-gce"><img alt="npm" src="https://img.shields.io/npm/v/ai-sdk-sandbox-gce" /></a>
  <a href="https://github.com/fpasquet/ai-sdk-harness/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/fpasquet/ai-sdk-harness/actions/workflows/ci.yml/badge.svg" /></a>
  <img alt="Node &gt;= 24" src="https://img.shields.io/badge/node-%3E%3D24-3c873a" />
  <img alt="TypeScript strict" src="https://img.shields.io/badge/TypeScript-strict-3178c6?logo=typescript&logoColor=white" />
  <a href="https://github.com/fpasquet/ai-sdk-harness/blob/main/LICENSE"><img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-blue.svg" /></a>
</p>

Run [AI SDK harness agents](https://ai-sdk.dev/docs/ai-sdk-harnesses/harness-agent) (Claude Code, Codex…) in [Compute Engine](https://cloud.google.com/compute) virtual machines on Google Cloud: one machine per sandbox, Docker and Docker Compose included, stopped between turns.

The package gives `HarnessAgent.createSession({ sandboxSession })` what it expects, a `HarnessV1NetworkSandboxSession`, the same way [`ai-sdk-sandbox-cloud-run`](https://www.npmjs.com/package/ai-sdk-sandbox-cloud-run) does for Cloud Run sandboxes, and speaks the same protocol:

- **A virtual machine per sandbox**: the isolation boundary is a hypervisor, and the firewall is applied outside the guest, by the VPC. Docker, `docker compose` and PostgreSQL run in it as on any machine.
- **Nothing running between turns**: `stop()` stops the machine and keeps its disk; a resume starts it again on the same disk. A stopped sandbox costs its disk only.
- **No network of its own**: the machine has no external address and the firewall only lets it reach an egress proxy, which only lets out the hosts you allow, over HTTPS.
- **Credentials stay outside**: the harness hands the sandbox a placeholder, and the proxy swaps the real value in on the way to the model API. A real credential never enters the machine, nor any log. The machine has no service account either.
- **The harness is installed once**: pass `agent.getSandboxTemplate()` and the first sandbox's disk is saved as an image; every later sandbox boots from it.

## How it works

The package comes in four parts: the client your application calls, and three programs you deploy, all in the same package (`ai-sdk-sandbox-gce <serve|proxy|agent>`):

```mermaid
flowchart TB
  subgraph app["Your application"]
    agent["HarnessAgent"] --> client["createGceNetworkSandboxSession()"]
  end
  subgraph run["Cloud Run, VPC egress into the sandboxes' network"]
    service["ai-sdk-sandbox-gce serve"]
  end
  subgraph vpc["VPC of the sandboxes, no external address"]
    subgraph vm["One machine per sandbox, no service account"]
      vmagent["ai-sdk-sandbox-gce agent"] --> bridge["Harness bridge: Claude Code, Codex"]
      docker["Docker, docker compose"]
    end
    proxy["Egress proxy machine: ai-sdk-sandbox-gce proxy"]
  end
  compute[("Compute Engine API: machines, disks, images")]
  api["Model APIs, allowed hosts"]

  client -- "HTTPS, IAM identity token" --> service
  agent -. "WebSocket, through the service" .-> bridge
  service -- "create, stop, start, delete" --> compute
  service -- "commands, files, ports: port 8100" --> vmagent
  service -- "hosts, credentials: port 3129" --> proxy
  vm -- "the firewall's only way out: port 3128" --> proxy
  proxy -- "its own external address, HTTPS, real credentials put in" --> api
```

- **The client** (this package's API) creates, resumes, stops and deletes sandboxes, and runs commands, files and ports through the service. It is the client of `ai-sdk-sandbox-cloud-run`, under other names.
- **The sandbox service** (`ai-sdk-sandbox-gce serve`) runs in a Cloud Run service, with VPC egress into the sandboxes' network. It keeps nothing: what a machine is, Compute Engine says; what it may reach and its credentials, the proxy holds; its processes, its agent runs. Any instance serves any sandbox, and it scales to zero.
- **The agent** (`ai-sdk-sandbox-gce agent`) runs in every sandbox machine, started by systemd from the sandbox image. It runs the commands as the sandbox's user, and passes a tunnel on to a port of the machine. It only answers the service, with a token derived for its machine.
- **The egress proxy** (`ai-sdk-sandbox-gce proxy`) runs on a machine of its own, the only one with a way out, through an external address of its own. It knows each sandbox by its machine's internal address, and holds its allowed hosts and credentials in memory.

## Requirements

- Node.js 24 or later: in your application, the service's image, the sandbox image and the proxy's machine.
- A Google Cloud project with Compute Engine, Cloud Run and Cloud DNS, and the `gcloud` CLI.
- `@ai-sdk/harness` and a harness adapter, such as `@ai-sdk/harness-claude-code`.

## Deploying

The commands below set up everything once. Every name is yours to change.

```bash
PROJECT=my-project REGION=europe-west1 ZONE=europe-west1-b
gcloud config set project $PROJECT
```

### 1. The network

One VPC, three subnetworks: the sandboxes, the proxy, and the service's egress from Cloud Run.

```bash
gcloud compute networks create sandboxes --subnet-mode=custom
gcloud compute networks subnets create sandboxes --network=sandboxes --region=$REGION --range=10.8.0.0/20
gcloud compute networks subnets create proxy --network=sandboxes --region=$REGION --range=10.8.16.0/28
gcloud compute networks subnets create service --network=sandboxes --region=$REGION --range=10.8.17.0/26
gcloud compute addresses create sandbox-proxy --region=$REGION --subnet=proxy --addresses=10.8.16.2

# The sandboxes reach the proxy, and nothing else.
gcloud compute firewall-rules create sandboxes-deny-egress --network=sandboxes --direction=EGRESS \
  --action=DENY --rules=all --destination-ranges=0.0.0.0/0 --target-tags=ai-sdk-sandbox --priority=65000
gcloud compute firewall-rules create sandboxes-to-proxy --network=sandboxes --direction=EGRESS \
  --action=ALLOW --rules=tcp:3128 --destination-ranges=10.8.16.2/32 --target-tags=ai-sdk-sandbox --priority=1000
gcloud compute firewall-rules create proxy-from-sandboxes --network=sandboxes --direction=INGRESS \
  --action=ALLOW --rules=tcp:3128 --source-tags=ai-sdk-sandbox --target-tags=ai-sdk-sandbox-proxy

# Only the service reaches the agents and the proxy's administration API.
gcloud compute firewall-rules create agents-from-service --network=sandboxes --direction=INGRESS \
  --action=ALLOW --rules=tcp:8100 --source-ranges=10.8.17.0/26 --target-tags=ai-sdk-sandbox
gcloud compute firewall-rules create proxy-admin-from-service --network=sandboxes --direction=INGRESS \
  --action=ALLOW --rules=tcp:3129 --source-ranges=10.8.17.0/26 --target-tags=ai-sdk-sandbox-proxy
```

A sandbox resolves names through the metadata server, which the firewall does not filter: a DNS query for any name leaves the VPC, a channel for a few bytes at a time. Close it with a private zone for the root of the DNS on the network, which answers every name itself, for every type of query, so that no query leaves it. The service, on the same network, still reaches Google's APIs: a peering zone resolves `googleapis.com` in a network with no zone of its own, created for that alone and free without subnetworks.

```bash
gcloud services enable dns.googleapis.com
gcloud dns managed-zones create sandboxes-root --dns-name=. --visibility=private --networks=sandboxes \
  --description="Every name answered locally: DNS is no way out of a sandbox."
gcloud dns record-sets create "*." --zone=sandboxes-root --type=A --ttl=300 --rrdatas=0.0.0.0

gcloud compute networks create sandboxes-dns --subnet-mode=custom
gcloud dns managed-zones create sandboxes-googleapis --dns-name=googleapis.com. --visibility=private \
  --networks=sandboxes --target-network=sandboxes-dns --target-project=$PROJECT \
  --description="Google's APIs for the service, through a network that answers them."
```

An `A` query then gets `0.0.0.0`, any other type (`AAAA`, `TXT`, `MX`…) an empty answer, and none of them leaves the network. The names of Google Cloud (`metadata.google.internal`, the machines' internal names) still resolve, and `googleapis.com` too: its queries reach only Google's servers. Should the service reach another domain by name, give it a peering zone of its own the same way.

A network closed earlier with a response policy rule on `*.` (an earlier version of these steps) is not closed: such a rule answers only `A` queries, and the others leave the network. Create the zones above, then delete the policy:

```bash
gcloud dns response-policies rules delete every-name --response-policy=sandboxes-no-dns
gcloud dns response-policies update sandboxes-no-dns --networks=""
gcloud dns response-policies delete sandboxes-no-dns
```

Keep the `service` subnetwork for the service alone: whatever else runs in it, a Cloud Run job or a machine, reaches the agents and the proxy's administration API like the service does.

Every name then resolves to `0.0.0.0` in the sandboxes, which lose nothing by it: their commands reach hosts through the proxy, which resolves the names, and the metadata server is in their `/etc/hosts`. The proxy, on the same network, resolves names with public resolvers instead, which its startup script below sets up.

### 2. The egress proxy

A small machine, the sandboxes' only way out: always on, or started with the first sandbox and stopped with the last when the service drives it (`SANDBOX_PROXY_INSTANCE`). Its service account may only read its token, from Secret Manager, and write its logs: the token never sits in the machine's metadata, which anyone allowed to read the project's machines reads. Its ephemeral external address is its way out, billed only while it runs; no firewall rule lets anything in from outside.

```bash
printf '%s' "$(openssl rand -hex 32)" | gcloud secrets create sandbox-proxy-token --data-file=-

gcloud iam service-accounts create sandbox-proxy
gcloud secrets add-iam-policy-binding sandbox-proxy-token \
  --member=serviceAccount:sandbox-proxy@$PROJECT.iam.gserviceaccount.com --role=roles/secretmanager.secretAccessor
for role in roles/logging.logWriter roles/monitoring.metricWriter; do
  gcloud projects add-iam-policy-binding $PROJECT \
    --member=serviceAccount:sandbox-proxy@$PROJECT.iam.gserviceaccount.com --role=$role
done

gcloud compute instances create sandbox-proxy --zone=$ZONE --machine-type=e2-small \
  --subnet=proxy --private-network-ip=10.8.16.2 \
  --service-account=sandbox-proxy@$PROJECT.iam.gserviceaccount.com --scopes=cloud-platform \
  --tags=ai-sdk-sandbox-proxy --image-family=debian-12 --image-project=debian-cloud \
  --shielded-secure-boot --metadata-from-file=startup-script=proxy-startup.sh
```

```bash title="proxy-startup.sh"
#!/bin/sh
set -e
# The version of the proxy: the one your application depends on.
VERSION=0.10.0
# Writes $2 to the file $1 when it differs, and says whether it did.
changed() {
  mkdir -p "$(dirname "$1")"
  if printf '%b' "$2" | cmp -s - "$1"; then return 1; fi
  printf '%b' "$2" > "$1"
}
# Public resolvers, not the metadata server's, which the sandboxes' root zone answers.
# After gce-resolved.conf, which adds the metadata server: the empty DNS= resets the list.
dns=false
if changed /etc/systemd/resolved.conf.d/public-dns.conf '[Resolve]\nDNS=\nDNS=8.8.8.8 1.1.1.1\nDomains=~.\n'; then
  dns=true
fi
for network in /run/systemd/network/*.network; do
  if changed "/etc/systemd/network/$(basename "$network").d/no-dhcp-dns.conf" '[DHCPv4]\nUseDNS=false\n'; then
    dns=true
  fi
done
# Restarted on a change only: from the second boot on, the proxy already runs, resolving names.
if [ "$dns" = true ]; then systemctl restart systemd-networkd systemd-resolved; fi
# Node.js and the Ops Agent from their signed apt repositories: no script piped into a shell.
install -m 0755 -d /etc/apt/keyrings
if ! command -v npm >/dev/null; then
  curl -fsSL https://deb.nodesource.com/gpgkey/nodesource-repo.gpg.key -o /etc/apt/keyrings/nodesource.asc
  echo "deb [signed-by=/etc/apt/keyrings/nodesource.asc] https://deb.nodesource.com/node_24.x nodistro main" \
    > /etc/apt/sources.list.d/nodesource.list
  apt-get update
  apt-get install -y nodejs
fi
# Installed again whenever the pinned version changes: the proxy then restarts on it, below.
restart=false
if ! npm ls --global "ai-sdk-sandbox-gce@$VERSION" >/dev/null 2>&1; then
  npm install --global "ai-sdk-sandbox-gce@$VERSION"
  restart=true
fi
# Its logs, the refusals among them, sent to Cloud Logging by the Ops Agent.
if [ ! -d /opt/google-cloud-ops-agent ]; then
  curl -fsSL https://packages.cloud.google.com/apt/doc/apt-key.gpg -o /etc/apt/keyrings/google-cloud.asc
  echo "deb [signed-by=/etc/apt/keyrings/google-cloud.asc] https://packages.cloud.google.com/apt google-cloud-ops-agent-bookworm-all main" \
    > /etc/apt/sources.list.d/google-cloud-ops-agent.list
  apt-get update
  apt-get install -y google-cloud-ops-agent
fi
# Its token, read from Secret Manager as the machine's service account.
cat > /usr/local/bin/ai-sdk-sandbox-proxy-token <<'SCRIPT'
#!/bin/sh
set -e
metadata=http://metadata.google.internal/computeMetadata/v1
project=$(curl -fsS -H Metadata-Flavor:Google $metadata/project/project-id)
access=$(curl -fsS -H Metadata-Flavor:Google $metadata/instance/service-accounts/default/token \
  | python3 -c 'import json, sys; print(json.load(sys.stdin)["access_token"])')
curl -fsS -H "Authorization: Bearer $access" \
  "https://secretmanager.googleapis.com/v1/projects/$project/secrets/sandbox-proxy-token/versions/latest:access" \
  | python3 -c 'import base64, json, sys; print(base64.b64decode(json.load(sys.stdin)["payload"]["data"]).decode(), end="")'
SCRIPT
chmod 755 /usr/local/bin/ai-sdk-sandbox-proxy-token
cat > /tmp/ai-sdk-sandbox-proxy.service <<'UNIT'
[Unit]
Description=ai-sdk-sandbox-gce egress proxy
After=network-online.target
Wants=network-online.target

[Service]
# Started at boot only when it is the version this script pins: an earlier one would take the
# sandboxes the service registers meanwhile, and forget them as the script upgrades it.
ExecCondition=+/usr/local/bin/ai-sdk-sandbox-proxy-pinned
ExecStart=/bin/sh -c 'SANDBOX_PROXY_TOKEN=$(/usr/local/bin/ai-sdk-sandbox-proxy-token) exec ai-sdk-sandbox-gce proxy'
Restart=always
# With SANDBOX_PROXY_INSTANCE on the service: after 10 minutes with no sandbox, the proxy exits
# with 100 and its machine stops, should no sandbox come after prepareGceSandboxService(). Leave
# these three lines out for a proxy always on.
Environment=SANDBOX_PROXY_IDLE_EXIT_MINUTES=10
RestartPreventExitStatus=100
ExecStopPost=+/bin/sh -c 'if [ "$$EXIT_STATUS" = 100 ]; then systemctl poweroff; fi'
DynamicUser=yes
# Every sandbox holds up to 160 connections at once: SANDBOX_PROXY_MAX_CONNECTIONS (128) for its
# commands, SANDBOX_PROXY_ROUTE_CONNECTIONS (32) more for its base URL routes.
LimitNOFILE=65536

[Install]
WantedBy=multi-user.target
UNIT
if ! cmp -s /tmp/ai-sdk-sandbox-proxy.service /etc/systemd/system/ai-sdk-sandbox-proxy.service; then
  mv /tmp/ai-sdk-sandbox-proxy.service /etc/systemd/system/ai-sdk-sandbox-proxy.service
  systemctl daemon-reload
  restart=true
fi
# Whether the installed proxy is the version the startup script in the metadata pins: read anew at
# each boot, before this script runs again.
cat > /usr/local/bin/ai-sdk-sandbox-proxy-pinned <<'SCRIPT'
#!/bin/sh
set -e
pinned=$(curl -fsS -H Metadata-Flavor:Google \
  http://metadata.google.internal/computeMetadata/v1/instance/attributes/startup-script \
  | sed -n 's/^VERSION=//p')
# Read from its package.json, where Node.js from NodeSource installs it: npm itself takes some 20 s
# to start on a small machine as it boots.
installed=$(sed -n 's/^ *"version": *"\([^"]*\)".*/\1/p' \
  /usr/lib/node_modules/ai-sdk-sandbox-gce/package.json | head -n 1)
[ -n "$pinned" ] && [ "$installed" = "$pinned" ]
SCRIPT
chmod 755 /usr/local/bin/ai-sdk-sandbox-proxy-pinned
# Started by systemd as the machine boots, seconds before this script runs, when its package is
# the pinned one; started here otherwise, once upgraded.
systemctl enable --quiet ai-sdk-sandbox-proxy
if [ "$restart" = true ]; then
  systemctl restart ai-sdk-sandbox-proxy
else
  systemctl start ai-sdk-sandbox-proxy
fi
```

Pin `ai-sdk-sandbox-gce` to the version your application depends on, here and in the two images below: every side checks that the others speak its protocol. Every version published by the release workflow carries a [provenance attestation](https://docs.npmjs.com/generating-provenance-statements): `npm audit signatures` checks it, in a project that depends on the package. To upgrade the proxy, change `VERSION` in the script, hand it to the machine again, and reboot it, or let the service start it with the next sandbox if it is stopped:

```bash
gcloud compute instances add-metadata sandbox-proxy --zone=$ZONE \
  --metadata-from-file=startup-script=proxy-startup.sh
gcloud compute instances reset sandbox-proxy --zone=$ZONE
```

The proxy need not run when no sandbox does: set `SANDBOX_PROXY_INSTANCE=sandbox-proxy` on the service (step 4), which then starts it with the first sandbox, booting alongside it, and stops it once none runs and no prepared machine waits for one. A sandbox then waits some 40 s for the proxy to boot: call `prepareGceSandboxService()` (see [Usage](#usage)) as soon as one is likely to be asked for, and it finds the proxy up. Its startup script runs again at each boot, and its registrations, held in memory, are made again by the sandboxes that start.

### 3. The sandbox image

Every sandbox boots from it: put the tools your agent needs in it, and never a secret. Build it with [Packer](https://developer.hashicorp.com/packer/integrations/hashicorp/googlecompute) or by hand, from a machine that ran this script on Debian 12, then `gcloud compute images create --family=ai-sdk-sandbox`:

```bash title="sandbox-image.sh"
#!/bin/sh
set -e
apt-get update
apt-get install -y --no-install-recommends ca-certificates curl git gnupg procps python3 ripgrep sudo
# A project's Makefile and the native modules of its dependencies; the scripts and archives of the usual toolchains.
apt-get install -y --no-install-recommends build-essential jq unzip xz-utils

# Docker Engine and Compose.
install -m 0755 -d /etc/apt/keyrings
curl -fsSL https://download.docker.com/linux/debian/gpg -o /etc/apt/keyrings/docker.asc
echo "deb [signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/debian bookworm stable" \
  > /etc/apt/sources.list.d/docker.list
apt-get update
apt-get install -y docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin

# Node.js, the agent, and pnpm: the Claude Code and Codex bridges install their dependencies with it.
curl -fsSL https://deb.nodesource.com/gpgkey/nodesource-repo.gpg.key -o /etc/apt/keyrings/nodesource.asc
echo "deb [signed-by=/etc/apt/keyrings/nodesource.asc] https://deb.nodesource.com/node_24.x nodistro main" \
  > /etc/apt/sources.list.d/nodesource.list
apt-get update
apt-get install -y nodejs
npm install --global ai-sdk-sandbox-gce@0.10.0 pnpm@10

# The sandbox's user: sudo without a password, and Docker.
useradd --create-home --shell /bin/bash agent
usermod -aG docker agent
echo 'agent ALL=(ALL) NOPASSWD:ALL' > /etc/sudoers.d/agent

cat > /etc/systemd/system/ai-sdk-sandbox-agent.service <<'UNIT'
[Unit]
Description=ai-sdk-sandbox-gce agent
After=network-online.target
Wants=network-online.target

[Service]
ExecStart=/usr/bin/ai-sdk-sandbox-gce agent
Restart=always
OOMPolicy=continue

[Install]
WantedBy=multi-user.target
UNIT
systemctl enable ai-sdk-sandbox-agent
```

The agent runs as root and starts the commands as `agent`, in its own service: `OOMPolicy=continue` keeps it running when the kernel kills a command out of memory, which systemd's default, `stop`, answers by stopping the service, every other command of the sandbox killed with it (exit code 143). Keep this line in your image's unit. It does not wait for Docker to boot, some 10 s on a small machine: its socket answers the first `docker` command once the daemon is up. It points Docker at the proxy itself, the daemon and the client: images are pulled through the proxy, and containers get its address in their proxy variables. Rebuild the image every week or so for the security updates: the templates made on the previous one are made again on the next sandbox.

### 4. The service

The service's image is published on Docker Hub with each release, `docker.io/fpasquet/ai-sdk-sandbox-gce:<version>`: Node.js and the package, built by the release workflow from the version on npm. Deploy the version your application depends on. Each image carries a provenance attestation, which `gh attestation verify oci://docker.io/fpasquet/ai-sdk-sandbox-gce:0.10.0 --owner fpasquet` checks; its [`Dockerfile`](https://github.com/fpasquet/ai-sdk-harness/blob/main/packages/sandbox-gce/Dockerfile) builds the same image from your own registry.

Its service account gets a role of its own, with what the service calls and nothing else, limited by a condition to the names it uses: the sandboxes' machines and disks (`sbx-`), the proxy's machine, the sandbox images and templates (`ai-sdk-`).

```yaml title="sandbox-condition.yaml"
title: sandbox-resources
description: The sandboxes' machines and disks, the proxy's machine, the sandbox images and templates
expression: >-
  (resource.type != "compute.googleapis.com/Instance"
    || resource.name.extract("/instances/{name}").startsWith("sbx-")
    || resource.name.endsWith("/instances/sandbox-proxy"))
  && (resource.type != "compute.googleapis.com/Disk"
    || resource.name.extract("/disks/{name}").startsWith("sbx-"))
  && (resource.type != "compute.googleapis.com/Image"
    || resource.name.extract("/images/{name}").startsWith("ai-sdk-"))
```

```bash
gcloud iam service-accounts create sandboxes
gcloud iam roles create sandboxService --project=$PROJECT --title="Sandbox service" --permissions=\
compute.instances.create,compute.instances.get,compute.instances.list,compute.instances.start,\
compute.instances.stop,compute.instances.resume,compute.instances.delete,compute.instances.setLabels,\
compute.instances.setMetadata,compute.instances.setTags,compute.instances.setScheduling,\
compute.disks.create,compute.disks.delete,compute.disks.setLabels,compute.disks.useReadOnly,\
compute.images.create,compute.images.get,compute.images.getFromFamily,compute.images.useReadOnly,\
compute.images.setLabels,compute.images.delete,compute.subnetworks.use,\
compute.zoneOperations.get,compute.globalOperations.get
gcloud projects add-iam-policy-binding $PROJECT \
  --member=serviceAccount:sandboxes@$PROJECT.iam.gserviceaccount.com \
  --role=projects/$PROJECT/roles/sandboxService --condition-from-file=sandbox-condition.yaml

printf '%s' "$(openssl rand -hex 32)" | gcloud secrets create sandbox-agent-secret --data-file=-
printf '%s' "$(openssl rand -hex 32)" | gcloud secrets create sandbox-service-token --data-file=-
for secret in sandbox-agent-secret sandbox-proxy-token sandbox-service-token; do
  gcloud secrets add-iam-policy-binding $secret \
    --member=serviceAccount:sandboxes@$PROJECT.iam.gserviceaccount.com --role=roles/secretmanager.secretAccessor
done

gcloud run deploy sandboxes --region=$REGION --image=docker.io/fpasquet/ai-sdk-sandbox-gce:0.10.0 \
  --service-account=sandboxes@$PROJECT.iam.gserviceaccount.com \
  --network=sandboxes --subnet=service --vpc-egress=private-ranges-only \
  --no-allow-unauthenticated --min-instances=0 --timeout=3600 --concurrency=1000 \
  --set-env-vars=SANDBOX_ZONE=$ZONE,SANDBOX_IMAGE=family/ai-sdk-sandbox \
  --set-env-vars=SANDBOX_SUBNETWORK=regions/$REGION/subnetworks/sandboxes \
  --set-env-vars=SANDBOX_PROXY_URL=http://10.8.16.2:3128,SANDBOX_PROXY_ADMIN_URL=http://10.8.16.2:3129 \
  --set-env-vars=SANDBOX_ALLOWED_HOSTS=registry.npmjs.org \
  --set-env-vars=SANDBOX_PROXY_INSTANCE=sandbox-proxy,SANDBOX_MAX_RUNNING=5,SANDBOX_MAX_RUN_HOURS=12 \
  --set-secrets=SANDBOX_AGENT_SECRET=sandbox-agent-secret:latest,SANDBOX_PROXY_TOKEN=sandbox-proxy-token:latest \
  --set-secrets=SANDBOX_SERVICE_TOKEN=sandbox-service-token:latest
```

What these settings are for:

- `--network`, `--subnet`, `--vpc-egress`: Direct VPC egress, so that the service reaches the agents and the proxy on their internal addresses.
- `--image`: Cloud Run resolves the tag to its digest when it deploys a revision, which runs that image whatever is pushed under the tag later. Nothing is built in your project: no Cloud Build, and no build account to keep away from the agents' tokens.
- `sandboxService`: create, stop, start and delete the machines, save a template as an image, start and stop the proxy; nothing outside the names of the condition. A missing permission shows in `pnpm test:e2e`.
- `SANDBOX_PROXY_INSTANCE`: the proxy only runs while a sandbox does. `SANDBOX_MAX_RUNNING`: the machines running at once, a cap on the bill. `SANDBOX_MAX_RUN_HOURS`: Compute Engine stops a machine after so long, whatever happens.
- `SANDBOX_SERVICE_TOKEN`: a second lock beside Cloud Run's IAM, should the service ever be deployed open; the client hands it over as `serviceToken`. The service refuses to start on Cloud Run without it, unless `SANDBOX_INSECURE_NO_TOKEN=true`.
- `--min-instances=0`: no instance and no bill while no call comes; the sandboxes run on without the service.
- `--timeout=3600`: the longest a request lasts, so the longest a bridge WebSocket lasts. The harness reconnects beyond it.
- `--concurrency=1000`: every open bridge holds a request.

### 5. Who may call it

Cloud Run's IAM only lets through the identities granted `roles/run.invoker`:

```bash
gcloud run services add-iam-policy-binding sandboxes --region=$REGION \
  --member=serviceAccount:my-app@$PROJECT.iam.gserviceaccount.com --role=roles/run.invoker
```

Anyone with that role and the service token can run commands in every sandbox of the service: grant it to your application, not to people who only need to read logs, and hand the token to the client as `serviceToken` (`gcloud secrets versions access latest --secret=sandbox-service-token`). Each agent's token sits in its machine's metadata, which anyone allowed `compute.instances.get` on the project reads (`roles/viewer`, `roles/compute.viewer`): with a foothold in the `service` subnetwork as well, they run commands in that sandbox as root. Grant those roles sparingly, and keep the subnetwork to the service alone. Roles granted on the project's folder or organization count as well: `gcloud projects get-ancestors-iam-policy $PROJECT` lists them.

Read the service's URL with `gcloud run services describe sandboxes --region=$REGION --format='value(status.url)'`; the examples below read it from `GCE_SANDBOX_URL`.

## Installation

```bash
pnpm add ai-sdk-sandbox-gce @ai-sdk/harness @ai-sdk/harness-claude-code
```

## Usage

```ts title="agent.ts"
import { HarnessAgent } from '@ai-sdk/harness/agent';
import { createClaudeCode } from '@ai-sdk/harness-claude-code';
import { createGceNetworkSandboxSession } from 'ai-sdk-sandbox-gce';

// Authenticated from CLAUDE_CODE_OAUTH_TOKEN or ANTHROPIC_API_KEY, which stay in this process.
const agent = new HarnessAgent({ id: 'coder', harness: createClaudeCode() });

const sandboxSession = await createGceNetworkSandboxSession({
  // The service's URL: `gcloud run services describe` prints it.
  url: process.env.GCE_SANDBOX_URL!,
  // On Google Cloud, the workload's service account; `gcloud` on a developer's machine.
  auth: 'metadata',
  // The Claude Code bridge listens on the first port; the harness reaches it through the service.
  ports: [4000],
  // The bridge installs its dependencies from npm.
  allowedHosts: ['registry.npmjs.org'],
  // Saves a machine with Claude Code installed as an image the first time, reused afterwards.
  template: await agent.getSandboxTemplate(),
});
const session = await agent.createSession({ sandboxSession });

try {
  const result = await agent.generate({
    session,
    prompt: 'Write a docker-compose.yml with PostgreSQL, start it, and check it answers.',
  });
  console.log(result.text);
} finally {
  await session.destroy();
  await sandboxSession.destroy();
}
```

`auth` takes `'gcloud'` (the default: `gcloud auth print-identity-token`), `'metadata'` (the workload's service account on Google Cloud), `'none'`, or a function returning an identity token for the service's URL, such as one from `google-auth-library`.

A sandbox made after a quiet spell waits for machines to boot: its own, some 25 s, and the egress proxy's when the service starts and stops it (`SANDBOX_PROXY_INSTANCE`). Ask the service to boot them as soon as a sandbox is likely to be asked for, a person reading what is about to run, say, and the sandbox finds them up, created in a few seconds:

```ts
import { prepareGceSandboxService } from 'ai-sdk-sandbox-gce';

// A hint, not awaited: an error changes nothing for the sandboxes.
void prepareGceSandboxService({
  url: process.env.GCE_SANDBOX_URL!,
  auth: 'metadata',
  // The sandbox's template, setup and image, as it will be created: a machine boots from it.
  template: await agent.getSandboxTemplate(),
}).catch(() => undefined);
```

It never builds the template: until the first sandbox made from it, only the proxy boots. A proxy still stopping, the last sandbox just gone, is started once stopped. The service does not stop it while the prepared machine waits for its sandbox: it stops again with the next sandbox that stops once that machine is taken or gone, or by itself after 10 minutes when none comes (`SANDBOX_PROXY_IDLE_EXIT_MINUTES` in its unit); the machine, as [Speed or cost](#speed-or-cost) says. A service of an earlier version boots the proxy only, or nothing.

## Images and toolchains

Every sandbox boots from an image the service offers: `SANDBOX_IMAGE`, its default, and those `SANDBOX_IMAGES` names, one per toolchain say. A caller picks one by its name, never by its path:

```bash
--set-env-vars=SANDBOX_IMAGE=family/ai-sdk-sandbox \
--set-env-vars=SANDBOX_IMAGES=python=family/ai-sdk-sandbox-python,go=family/ai-sdk-sandbox-go
```

```ts
await createGceNetworkSandboxSession({ url, image: 'python', ports: [4000] });
```

Whatever the project's language, a harness needs **Node.js** in the sandbox, for its bridge (Claude Code installs its SDK with pnpm), and **git**, for the repositories. Build every image on the [sandbox image](#3-the-sandbox-image) script, then add the toolchain: `apt-get install -y python3-venv`, Go's tarball, `rustup`… The client checks the sandbox once its `setup` ran, which may install them: one lacking `node` or `git` fails the creation with `GceSandboxImageError`, which names what is missing, and the machine is deleted. `requiredCommands` changes the list, `[]` turns the check off.

A template is made on the image of its sandbox: `python` and `default` get one each.

## Templates

A harness bootstraps itself in the sandbox before its first turn: Claude Code installs `@anthropic-ai/claude-agent-sdk` and the `claude` CLI. Pass the agent's template and it happens once: the first call creates a throwaway sandbox, runs `setup` in it, lets the harness prepare it, stops it, saves its disk as an image and deletes it. Every later sandbox boots from that image.

The image is named after the template's id and a digest of this package's version and the base image, a family resolved to its latest image: `ai-sdk-harness-template-<digest>-<base>`. After a new sandbox image, or a new version of the package, the first sandbox makes the template again. Delete the old images (label `ai-sdk-sandbox=template`) now and then: each costs its storage.

A template whose sandboxes are made with a `setup` of their own, one per project say, outlives that setup when it changes or goes. Delete it then, with what the sandboxes were created with:

```ts
import { deleteGceSandboxTemplate } from 'ai-sdk-sandbox-gce';

await deleteGceSandboxTemplate({
  url: process.env.GCE_SANDBOX_URL!,
  template: await agent.getSandboxTemplate(),
  setup, // and `image`, when the sandboxes had one
});
```

The sandboxes made from it keep their disk. The next sandbox created from the same template, setup and image builds it again. A template that does not exist is no error.

A template can also be gone without your deleting it: a new base image, a new version of the service or a new harness version each name another template, and old ones get cleaned up. `gceSandboxTemplateExists()` says whether the template a sandbox would boot from is saved, with the same options: build it ahead when it is not, rather than have the next user wait for it.

```ts
import { gceSandboxTemplateExists } from 'ai-sdk-sandbox-gce';

const ready = await gceSandboxTemplateExists({
  url: process.env.GCE_SANDBOX_URL!,
  template: await agent.getSandboxTemplate(),
  setup,
});
```

A template is made from a sandbox no agent ever ran in: the client's throwaway one, where only `setup` and the harness's own installation run. Never save a sandbox an agent worked in as a template, through the API or otherwise: whatever the agent left on its disk, the `agent` service of the machine included, would start in every later sandbox.

Making a template takes a few minutes: the machine boots, the harness installs, Compute Engine saves the disk, and the first sandbox on a new image waits a minute more while Compute Engine spreads it. Make it when you deploy, rather than in the first user's session, with a script that creates a sandbox from the agent's template and deletes it:

```ts title="make-template.ts"
const agent = new HarnessAgent({ id: 'coder', harness: createClaudeCode() });
const sandboxSession = await createGceNetworkSandboxSession({
  url: process.env.GCE_SANDBOX_URL!,
  allowedHosts: ['registry.npmjs.org'],
  template: await agent.getSandboxTemplate(),
});
await sandboxSession.destroy();
```

## Speed or cost

`SANDBOX_PROFILE` on the service trades how fast a sandbox starts against what the service costs at rest. It only sets defaults: each setting below can be set on its own.

| Profile          | At rest                                                                                                                                                                                  | A sandbox from a template                                                               |
| ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| `cost` (default) | Nothing runs: the disks of stopped sandboxes and the templates' images only. With `SANDBOX_PROXY_INSTANCE`, the proxy runs while a sandbox does                                          | Some 35 to 40 s: a machine boots for it                                                 |
| `fast`           | One machine of `SANDBOX_MACHINE_TYPE` and its disk for each template used in the last 24 h, all the time, at its Spot price with `SANDBOX_SPOT=true`; and the proxy's machine, always on | A few seconds when the pool's machine has booted, less than a cold start while it boots |

`fast` keeps a machine booted from each template in use, the warm pool (`SANDBOX_WARM_POOL=1`, machines per template), and never stops the proxy (`SANDBOX_PROXY_ALWAYS_ON=true`). A creation from a template takes one of its machines as it is, and the service creates the next one in the same request, without waiting for it to boot: Cloud Run throttles the service's CPU once it has answered, so nothing is left to run after. Each machine runs some 730 hours a month: see [Compute Engine's prices](https://cloud.google.com/compute/vm-instance-pricing) for your machine type and region.

- Only a creation from a template takes from the pool: `template: await agent.getSandboxTemplate()`. A creation without one, or a resume, boots its machine as before.
- A machine of the pool never ran an agent: it boots from the template, as a new sandbox does. Once taken it is the sandbox's, and never goes back to the pool.
- Each template has its pool: two harnesses, Claude Code and Codex say, keep a machine each. A new template (a new version of the package or of the sandbox image) gets its own on its first creation.
- A machine that waited 24 h without a creation is deleted, without a replacement, by the next creation that meets it, whatever its template: a template no longer used costs a day of its machine at most.
- A creation takes a running machine of its template first, or else one still booting, the one booting longest: it is ready sooner than a machine booted for the creation. Two creations in a row: the second takes the machine the first one started.
- A machine taken from the pool keeps its name, `sbx-pool-<hex>`: Compute Engine cannot rename a running machine. The sandbox's name is on its label `ai-sdk-sandbox-name`, by which the service finds it.
- `SANDBOX_MAX_RUNNING` does not count the pool's machines, and they do not keep the proxy up.
- `SANDBOX_MAX_RUN_HOURS` applies to the pool's machines as to every other, the bill's guard: for a sandbox taken from the pool, Compute Engine counts it from the machine's boot in the pool, 24 h ago at most. How long a session lasts is the application's to decide, not the limit's. With `SANDBOX_SPOT=true`, Compute Engine may take a machine back. A machine stopped either way is deleted by the next creation that meets it, and the pool fills again.
- With `SANDBOX_PROXY_INSTANCE`, the service starts the proxy with the first sandbox and leaves it running: leave the three lines of `SANDBOX_PROXY_IDLE_EXIT_MINUTES` out of its unit, or the proxy stops itself after 10 minutes with no sandbox. Without `SANDBOX_PROXY_INSTANCE`, the proxy is always on anyway.
- Back to `cost`, the next creation from a template takes what is left in its pool, and makes nothing more.

With `cost`, a person who reads before a sandbox is launched, a summary of what will run say, gets it in a few seconds too, for no fixed cost: call `prepareGceSandboxService()` with the sandbox's template as the summary opens (see [Usage](#usage)). The service boots one machine from the template, labelled `ai-sdk-sandbox-prepared=true`, and the creation that follows takes it like a machine of the pool. One at a time: a template whose pool holds a machine, running or booting, gets none more, however many people open a summary.

A prepared machine no creation takes costs while it runs, and two bounds stop it. Its agent powers it off itself 16 minutes after its boot unless a sandbox took it (`systemctl poweroff`, read from its metadata key `ai-sdk-sandbox-idle-poweroff-minutes`, which only prepared machines have), whether any call comes or not: it then costs its disk alone, until the next creation or preparation that meets it deletes it. And the service deletes it, running or not, as the next creation or preparation meets it once it waited 15 minutes, a minute before its agent would: a creation never takes a machine about to power off.

The agent's bound comes with the sandbox image: rebuild it with this version of the package (step 3) for it to apply. A machine of an older image keeps only the service's bound: should no call come, it runs until `SANDBOX_MAX_RUN_HOURS` stops it, or until the next call that meets it after 24 h without the limit; set `SANDBOX_MAX_RUN_HOURS` when you prepare. The proxy the preparation started stops by itself after `SANDBOX_PROXY_IDLE_EXIT_MINUTES`.

## Stopping and resuming

`stop()` suspends the sandbox: the processes this session started are stopped, the proxy forgets its credentials, then the machine is stopped, its disk kept. Resume it later, from this process or another one:

```mermaid
stateDiagram-v2
  [*] --> Running: create, from a template or not
  Running --> Stopped: stop(), disk kept
  Stopped --> Running: resume, the machine started again on its disk
  Running --> Running: resume, as it is
  Running --> [*]: destroy()
  Stopped --> [*]: destroy(), disk deleted
```

```ts
import {
  createGceNetworkSandboxSession,
  GceSandboxNotFoundError,
  resumeGceNetworkSandboxSession,
} from 'ai-sdk-sandbox-gce';

const settings = { url, ports: [4000], allowedHosts: ['registry.npmjs.org'] };

async function openSandbox(sandboxId: string) {
  try {
    const sandbox = await resumeGceNetworkSandboxSession({ ...settings, sandboxId });
    // A previous run may have left a bridge behind, holding the port.
    await sandbox.killAllProcesses();
    return sandbox;
  } catch (error) {
    if (!(error instanceof GceSandboxNotFoundError)) throw error;
    return createGceNetworkSandboxSession({ ...settings, sandboxId });
  }
}
```

A running sandbox is resumed as it is, its credentials kept; a stopped one boots again, its files as they were, its processes and `/tmp` gone. Creation never resumes: a sandbox already named `sandboxId`, running or stopped, is a conflict. The service does not keep `ports`, `allowedHosts` nor `baseUrls`: pass the settings again on every resume.

**Stop idle sandboxes yourself**, after `session.stop()` of the harness session, whose state lets `agent.createSession({ sessionId, resumeFrom })` pick the conversation up again: a running machine is billed by the second. [`ai-sdk-harness-sessions`](https://ai-sdk-harness.pages.dev/docs/packages/harness-sessions) does so after an idle timeout. Delete the sandboxes you will not resume: a stopped machine's disk is billed until then.

**Should your application go away without stopping them**, a crash or a server stopped for good, `SANDBOX_IDLE_STOP_MINUTES` on the service has each machine stop itself: once it went so many minutes without a call of the service in flight nor a connection to one of its ports open, its agent powers it off, disk kept, and the next resume starts it again. A command still running does not keep it on, its caller gone; a session that streams its output, or holds a harness bridge's connection, does. Cloud Run tells the service neither of a caller gone nor of a request it cut: the service streams a command's output for `SANDBOX_STREAM_MAX_MINUTES` at most, the caller then waiting for its exit, so that a caller gone, a harness bridge's included, holds its machine on this long at most before the minutes start. Set it short with the idle stop, 10 minutes say. Set the idle stop longer than the idle timeout of your sessions, so that your application, alive, always stops them first: the machine stops as `SANDBOX_MAX_RUN_HOURS` does, without the service, and the egress proxy keeps its credentials until the next stop or deletion (see [Security](#security)). It comes with the sandbox image: rebuild it with this version of the package (step 3) for it to apply.

## Credentials

The real credentials of a harness, an API key or a subscription token, never enter the machine, where the agent could read them. The sandbox only ever sees a **placeholder**, and the proxy swaps the real value in on the request's way out.

1. The harness reads the credential where your application keeps it, makes a placeholder and starts the agent in the sandbox with it.
2. It hands the service a request transformation: on a request to the API's host carrying the placeholder, put the real value instead. The service passes it on to the proxy, which keeps it in memory, for that sandbox alone.
3. The API's client in the sandbox is pointed at the proxy, in plain HTTP inside the VPC, through its base URL variable: `ANTHROPIC_BASE_URL=https://api.anthropic.com` becomes `http://10.8.16.2:3128/https/api.anthropic.com`.
4. The proxy swaps the placeholder for the real value and sends the request on over HTTPS. The answer comes back without it, even when the API echoes it in a header.

Git over HTTPS goes the same way: the agent hands every command a `url.<proxy>/https/.insteadOf https://` setting, after the command's own `GIT_CONFIG_*` entries, so that a credential brokered for a Git server, such as a repository of [`ai-sdk-harness-workspace`](https://ai-sdk-harness.pages.dev/docs/packages/harness-workspace), is swapped in too. Through the `HTTPS_PROXY` tunnel, which the proxy cannot read, the server would get the placeholder.

The proxy applies a transformation to the letter: its host, path, method, query string and headers must all match, and a query parameter it names must have no other value in the request (`?service=git-upload-pack&service=git-receive-pack` matches no rule for `service=git-upload-pack`). A transformation added again for exactly the same match replaces the one before, so that a renewed token takes the place of the old one rather than piling up beside it. A request through a route that carries a placeholder of the sandbox where none of its rules applies — another path, method, query or host — is refused with a 403, rather than sent on. The session says so, for code that must know before it hands a credential over: `session.credentialBrokering` is `{ scope: 'request' }`. That is what lets `gitRepository({ readOnlyRemote: true })` of `ai-sdk-harness-workspace` leave a placeholder in a checkout for the whole session: the token only goes in the requests that read the repository, and a `git push` with the placeholder is refused by the proxy.

The service routes `ANTHROPIC_BASE_URL` (Claude Code) and `OPENAI_BASE_URL` (Codex) by default; add others with `baseUrls`. With a subscription, the refresh token never leaves your application: only the short-lived access token reaches the proxy.

| Protection                                 | What it prevents                                                                                                                                                                                                                                                   |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Brokering is always on**                 | A harness falling back to forwarding the real credential into the sandbox                                                                                                                                                                                          |
| **Commands carrying a credential refused** | A real credential entering the sandbox anyway, on a command line or in a variable: the service asks the proxy, which holds them, before running a command. The standard input, and so the files written, are not checked: a guard against a mistake, not a control |
| **One host per credential**                | The credential reaching another host: it is only put in requests to the host it is for                                                                                                                                                                             |
| **No placeholder out of its rules**        | A placeholder used where no rule of it applies, a push with the placeholder of a credential brokered to read a repository say: the proxy refuses the request with a 403                                                                                            |
| **HTTPS only**                             | The credential travelling in clear outside the VPC: a base URL in plain HTTP is refused                                                                                                                                                                            |
| **No private address**                     | The sandbox reaching the proxy's metadata server, the service or the rest of the VPC through the proxy: see [Network](#network)                                                                                                                                    |
| **No service account**                     | A Google credential in the machine: its metadata server has no token to give                                                                                                                                                                                       |
| **Forgotten when done**                    | The credential outliving its use: `release()`, `stop()` and `destroy()` drop it from the proxy's memory, and a proxy restart drops all                                                                                                                             |

## Network

The machine has no external address, and the VPC firewall, applied outside the guest, only lets it reach the proxy. Everything goes through it:

- `HTTPS_PROXY` points at the proxy: it tunnels a `CONNECT` to port 443 of an allowed host, end to end encrypted, and refuses anything else. The tunnel only carries TLS that names that host (SNI): a client cannot open it to an allowed host behind a CDN, then name another site of the same CDN. The proxy reads nothing past the ClientHello, an HTTP `Host` header inside the TLS included.
- The base URLs go to the proxy too, as above.
- `HTTP_PROXY` points at the proxy as well: plain HTTP to an allowed host, as Debian's package mirrors serve, is passed on as it is, no credential put in. Anything else in plain HTTP is refused.
- `NO_PROXY` covers the machine itself, the proxy and the private ranges Docker puts its containers in. A container reached by its Compose service name is not covered: add the names to `NO_PROXY` in the Compose file.
- Docker gives the containers these variables too. busybox `wget`, the one of Alpine images, ignores `NO_PROXY`: a healthcheck that probes its own container with it, `wget -qO- http://127.0.0.1:3000/health`, reaches the proxy, which refuses a private address, and the container never becomes healthy (`docker compose up --wait` fails). Probe without the proxy: `wget -Y off -qO- …`, or `curl --noproxy '*' …`.
- The proxy never connects to a private address, however it is named or allowed: loopback, link-local (its own metadata server), the private ranges of the VPC. It checks the address a name resolves to, at the moment it connects. In IPv6, it only reaches global unicast addresses (`2000::/3`), never one carrying a private IPv4 address (NAT64, 6to4, IPv4-mapped) nor a Teredo one.

`allowedHosts` adds hosts for one sandbox, on top of the service's `SANDBOX_ALLOWED_HOSTS`. `*.example.com` covers the subdomains of `example.com`. `setNetworkPolicy` replaces the sandbox's own hosts: `allow-all` lets it reach any host over HTTPS, `deny-all` none but the service's and the base URLs'. CIDR rules are not supported.

Docker pulls images from Docker Hub through the proxy: allow `registry-1.docker.io`, `auth.docker.io`, `production.cloudflare.docker.com` and `production.cloudfront.docker.com` (Docker Hub serves layers from either), or [`ai-sdk-harness-network`](https://ai-sdk-harness.pages.dev/docs/packages/harness-network)'s presets.

### Connections

The proxy counts the connections each sandbox's machine holds open through it, so that no sandbox takes the sockets of the others:

- **Its commands** — the tunnels of `HTTPS_PROXY` and the plain requests of `HTTP_PROXY` — hold up to `SANDBOX_PROXY_MAX_CONNECTIONS` (128) at once: package managers, test suites and their keep-alive pools. One more is refused with `503 Service Unavailable`, and a message that says so.
- **Its base URL routes** — the runtime's way to its model provider — always find a connection: they may take `SANDBOX_PROXY_ROUTE_CONNECTIONS` (32) more, which the commands never do. A command that calls a base URL route itself counts there too.
- A connection counts from the moment it opens, before it says what it carries: no machine holds more than both together, 160. One more is cut.
- **The proxy as a whole** holds up to `SANDBOX_PROXY_TOTAL_CONNECTIONS` at once, for all its sandboxes: by default what its descriptors allow, two for each connection, with 1024 kept apart — 32256 under `LimitNOFILE=65536`. Beyond it, a connection is refused with a `503` that says the proxy is full. Without this limit the system would reset it before the proxy saw it, for every sandbox alike and with nothing logged. A tenth of the total is kept for the base URL routes: the commands of all sandboxes together never take it.

The proxy logs a warning when a sandbox reaches a limit, with what it holds, and a line when it goes back under three quarters of it, with how many connections it refused meanwhile: `box reached its limit: its commands hold 128 connections, …`, then `box is back under its limit: …; 412 refused meanwhile`. It does the same for its own limit, naming the three sandboxes that hold the most: `The proxy reached its limit: … Holding the most: box (160), …`. A turn that fails while the sandbox or the proxy is at its limit is told apart from an outage of the provider.

The proxy keeps an idle connection open for 120 seconds, longer than the runtimes' clients keep theirs (Codex's, 90 seconds): the client always closes it first, so that no request is sent on it just as the proxy closes it, and reset. An idle connection still counts against the limits until then.

To raise them, add `Environment=SANDBOX_PROXY_MAX_CONNECTIONS=256` (and `SANDBOX_PROXY_ROUTE_CONNECTIONS`) to the `[Service]` section of the proxy's unit, in its startup script, and restart the proxy. For more sandboxes on one proxy, raise its `LimitNOFILE` instead: the total follows it. Set `SANDBOX_PROXY_TOTAL_CONNECTIONS` only to hold the proxy below what its descriptors allow.

### Node.js and the proxy

Package managers, git, curl and the harnesses (Claude Code, Codex) read `HTTPS_PROXY` themselves. Node.js's own `fetch` and `http` only do with `NODE_USE_ENV_PROXY=1`, which the sandbox does not set by default: with it, a test suite that mocks `fetch` with [MSW](https://mswjs.io) 3 sees its requests leave for the proxy, which refuses them (`fetch failed`, `Failed to establish tunnel … 403`), MSW's `onUnhandledRequest` saying nothing. MSW 3 catches a request at its socket, and Node.js then opens that socket to the proxy, with a `CONNECT`, rather than to the host the suite mocks.

Without it, code that calls an outside host with Node.js's `fetch` and has no proxy support of its own cannot reach it. Turn it on where it is needed:

- for a sandbox: `nodeUseEnvProxy: true`, at its creation and at each resume;
- for every sandbox of the service: `SANDBOX_NODE_USE_ENV_PROXY=true`, which a sandbox's `nodeUseEnvProxy: false` turns off;
- for one command: `NODE_USE_ENV_PROXY=1 node script.mjs`, or `node --use-env-proxy script.mjs`. In a sandbox that sets it, `NODE_USE_ENV_PROXY= npm test` runs a test suite without it.

The MCP servers that [`ai-sdk-harness-plugins`](https://ai-sdk-harness.pages.dev/docs/packages/harness-plugins) runs in the sandbox get it on their own. The agent sets the variables: a sandbox image built on an earlier version of this package still gives every command `NODE_USE_ENV_PROXY=1`, until it is built again.

To have both, Node.js's `fetch` reaching its hosts and MSW test suites passing, without `NODE_USE_ENV_PROXY`, let the sandboxes reach the proxy directly: see [Programs that ignore the proxy variables](#programs-that-ignore-the-proxy-variables).

### Programs that ignore the proxy variables

Optional. By default, only programs that read `HTTPS_PROXY` or `HTTP_PROXY` leave a sandbox: Node.js's own `fetch` without `NODE_USE_ENV_PROXY`, Go, Java, and any binary that ignores the variables connect directly, and the firewall refuses them. The proxy can take those direct connections too, on 443 for TLS and on 80 for plain HTTP, when every name resolves to its address in the sandboxes:

- **TLS, on 443**: the proxy reads the host the connection's ClientHello names (SNI), lets it through only to an allowed host and a public address, as it does a `CONNECT` tunnel, then relays the bytes to it on 443 without decrypting them;
- **plain HTTP, on 80**: the proxy reads `Host`, and sends the request on as one through `HTTP_PROXY`;
- the same connection limits, egress counters and refusal logs as through the proxy variables.

A program then connects to `host:443` as it would anywhere, and reaches the proxy. MSW 3 sees a request it can mock, with no `CONNECT`, and `NODE_USE_ENV_PROXY` is no longer needed for Node.js to reach its hosts. The programs that read the proxy variables go on using them.

To set it up:

1. Have the root zone answer every name with the proxy's address rather than `0.0.0.0`. No query leaves the network, as before:

   ```bash
   gcloud dns record-sets update "*." --zone=sandboxes-root --type=A --ttl=300 --rrdatas=10.8.16.2
   ```

2. Let the sandboxes reach the proxy on 80 and 443 as well:

   ```bash
   gcloud compute firewall-rules update sandboxes-to-proxy --rules=tcp:3128,tcp:80,tcp:443
   gcloud compute firewall-rules update proxy-from-sandboxes --rules=tcp:3128,tcp:80,tcp:443
   ```

3. Add to the `[Service]` section of the proxy's unit, in its startup script, then restart the proxy with no sandbox running (it forgets its sandboxes as it restarts):

   ```ini
   Environment=SANDBOX_PROXY_TLS_PORT=443
   Environment=SANDBOX_PROXY_HTTP_PORT=80
   # Ports below 1024, for a user that is not root.
   AmbientCapabilities=CAP_NET_BIND_SERVICE
   ```

Its limits:

- **HTTP/3** (QUIC, over UDP) does not go through: clients fall back to TCP;
- **a TLS connection that names no host** (no SNI), or that is no TLS, is cut: there is no HTTP to answer it with, and it shows in the proxy's refusals;
- **credentials** stay on the base URL routes: a direct connection is never decrypted, any more than a `CONNECT` tunnel is, so no request transformation applies to it;
- **a program that pins IP addresses, or resolves names elsewhere** (its own DNS over HTTPS, `/etc/hosts`), does not reach the proxy, and stays refused by the firewall;
- **ports other than 80 and 443**: refused by the firewall, as before.

## Ports

`ports` lists the ports inside the sandbox the harness may reach. `getPortEndpoint()` returns a WebSocket URL on the service, `wss://<service>/v1/sandboxes/<name>/ports/<port>`, with the identity token as a header, read anew at each connection. The service passes the connection on to the machine's agent, with the agent's token in place of the caller's, and the agent on to `127.0.0.1:<port>`. A port outside the list is refused with `HarnessCapabilityUnsupportedError`.

## Lifecycle

| Method                     | What it does                                                                                                      |
| -------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `release()`                | Stops the processes this session started and forgets its credentials, leaving the sandbox running                 |
| `killAllProcesses()`       | Stops every process the machine's agent started                                                                   |
| `stop()`                   | Stops the machine, its disk kept. Idempotent                                                                      |
| `destroy()`                | Deletes the machine and its disk. Idempotent                                                                      |
| `setNetworkPolicy(policy)` | Replaces the hosts the sandbox may reach                                                                          |
| `restricted()`             | The files-and-processes view of the same sandbox, to hand to tools                                                |
| `fork({ ports })`          | Another view of the same sandbox, with ports, processes and credentials of its own                                |
| `describe()`               | The sandbox's machine, as Compute Engine describes it: see [Its machine](#its-machine)                            |
| `usage()`                  | What its connections carried through the proxy: see [What its connections carried](#what-its-connections-carried) |
| `lastReport`               | The last measures the last `stop()` or `destroy()` of this view answered                                          |

`fork()` lets several harness sessions run side by side in one machine, each with a bridge on its own port, as with `ai-sdk-sandbox-cloud-run`.

`deleteGceSandbox({ url, sandboxId })` deletes a sandbox by its id, its machine and its disk, without a session: a stopped one is deleted as it is, where `destroy()` needs a session, which resumes it, starting the machine for a minute only to delete it. A sandbox that does not exist, or no longer does, is no error. It is the `remove` of `sandboxPerSession()` of [`ai-sdk-harness-sessions`](https://ai-sdk-harness.pages.dev/docs/packages/harness-sessions#sandboxes), for the sessions closed while suspended. `listGceSandboxes({ url })` lists the sandboxes the service holds, to find those to delete: see [Every sandbox of the service](#every-sandbox-of-the-service).

## Options

`createGceNetworkSandboxSession(options)` takes every option below; `resumeGceNetworkSandboxSession(options)` takes `sandboxId`, `abortSignal` and the connection settings.

| Option             | Default           | Description                                                                                                                   |
| ------------------ | ----------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `url`              | required          | _Connection._ The URL of the sandbox service                                                                                  |
| `auth`             | `'gcloud'`        | _Connection._ `'gcloud'`, `'metadata'`, `'none'`, or a function returning an identity token                                   |
| `ports`            | `[]`              | _Connection._ Ports the harness may reach, through the service                                                                |
| `allowedHosts`     | `[]`              | _Connection._ Hosts the sandbox may reach over HTTPS, on top of the service's                                                 |
| `baseUrls`         | `{}`              | _Connection._ Base URL variables routed through the proxy, on top of the service's                                            |
| `nodeUseEnvProxy`  | the service's     | _Connection._ `true` sets `NODE_USE_ENV_PROXY=1` for the commands: see [Node.js and the proxy](#nodejs-and-the-proxy)         |
| `serviceToken`     | none              | _Connection._ The service's `SANDBOX_SERVICE_TOKEN`, when it has one                                                          |
| `sandboxId`        | `ai-sdk-<hex>`    | The sandbox's name: lowercase letters, digits and dashes, 55 at most. Creation fails if it is taken                           |
| `template`         | none              | `await agent.getSandboxTemplate()`: prepare once, boot every later sandbox from it                                            |
| `image`            | `default`         | The image the machine boots from, by the name the service gives it in `SANDBOX_IMAGES`                                        |
| `labels`           | `{}`              | Labels put on the machine and its disk, for a billing export: see [Usage and cost of a sandbox](#usage-and-cost-of-a-sandbox) |
| `requiredCommands` | `['node', 'git']` | Commands the sandbox must have once `setup` ran                                                                               |
| `setup`            | `[]`              | Commands run once after creation, as the sandbox's user (who has `sudo`), saved in the template                               |
| `abortSignal`      | none              | Aborts the creation or the resume                                                                                             |

## Configuration

### The service (`serve`)

| Variable                     | Default                                                                                  | Description                                                                                                                                                                                                 |
| ---------------------------- | ---------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `SANDBOX_ZONE`               | required                                                                                 | The zone of the machines                                                                                                                                                                                    |
| `SANDBOX_IMAGE`              | required                                                                                 | The sandbox image: a name, `family/<family>`, or `projects/<project>/global/images/…`                                                                                                                       |
| `SANDBOX_IMAGES`             | none                                                                                     | Other images callers may pick by name, as `NAME=image` pairs: `python=family/ai-sdk-sandbox-python`                                                                                                         |
| `SANDBOX_AGENT_SECRET`       | required                                                                                 | 32 characters at least: the agents' tokens are derived from it. Keep it in Secret Manager                                                                                                                   |
| `SANDBOX_PROXY_URL`          | required                                                                                 | The proxy, as the machines reach it: `http://10.8.16.2:3128`                                                                                                                                                |
| `SANDBOX_PROXY_ADMIN_URL`    | required                                                                                 | Its administration API: `http://10.8.16.2:3129`                                                                                                                                                             |
| `SANDBOX_PROXY_TOKEN`        | required                                                                                 | The proxy's token                                                                                                                                                                                           |
| `SANDBOX_PROJECT`            | the service's project                                                                    | The project of the machines                                                                                                                                                                                 |
| `SANDBOX_NETWORK`            | the default network                                                                      | The machines' VPC network                                                                                                                                                                                   |
| `SANDBOX_SUBNETWORK`         | none                                                                                     | Their subnetwork: `regions/<region>/subnetworks/<name>`                                                                                                                                                     |
| `SANDBOX_NETWORK_TAGS`       | `ai-sdk-sandbox`                                                                         | Their network tags, which the firewall rules apply to                                                                                                                                                       |
| `SANDBOX_MACHINE_TYPE`       | `e2-standard-4`                                                                          | Their machine type, a custom one included: `e2-custom-4-8192`                                                                                                                                               |
| `SANDBOX_DISK_GB`            | `20`                                                                                     | The size of their disk                                                                                                                                                                                      |
| `SANDBOX_DISK_TYPE`          | `pd-balanced`                                                                            | Its type                                                                                                                                                                                                    |
| `SANDBOX_SPOT`               | `false`                                                                                  | `true` for Spot machines: cheaper, stopped when Compute Engine takes them back, resumable after                                                                                                             |
| `SANDBOX_SPOT_FALLBACK`      | `true`                                                                                   | With Spot, a machine the zone has no Spot capacity for is created or started as a standard one, billed as such; `false` fails instead                                                                       |
| `SANDBOX_INSTANCE_PREFIX`    | `sbx-`                                                                                   | Put before a sandbox's name to make its machine's, 8 characters at most                                                                                                                                     |
| `SANDBOX_AGENT_PORT`         | `8100`                                                                                   | The port of the agents                                                                                                                                                                                      |
| `SANDBOX_START_TIMEOUT`      | `300`                                                                                    | Seconds a machine has to boot and its agent to answer                                                                                                                                                       |
| `SANDBOX_MAX_RUNNING`        | none                                                                                     | The most sandboxes running at once: a creation or a resume beyond it is answered with a 429 (`GceSandboxCapacityError`, with `Retry-After`). Counted at each call, so two at the same instant may both pass |
| `SANDBOX_MAX_RUN_HOURS`      | none                                                                                     | The longest a machine runs at a time: Compute Engine stops it then (`maxRunDuration`), disk kept, whatever the service or the application do. 30 s at least                                                 |
| `SANDBOX_IDLE_STOP_MINUTES`  | none                                                                                     | The minutes a machine goes unused, no call nor port connection, before its agent powers it off, disk kept. From images of this version on                                                                   |
| `SANDBOX_STREAM_MAX_MINUTES` | `55`                                                                                     | The longest the service streams a command's output: the caller then waits for its exit by id, its output lost. Under the request timeout of the service                                                     |
| `SANDBOX_PROXY_INSTANCE`     | none                                                                                     | The egress proxy's machine, in the sandboxes' zone: started with the first sandbox that runs, stopped once none does and no prepared machine waits for one. Always on without it                            |
| `SANDBOX_PROFILE`            | `cost`                                                                                   | `cost` or `fast`: the defaults of the two settings below, see [Speed or cost](#speed-or-cost)                                                                                                               |
| `SANDBOX_WARM_POOL`          | `0`, `1` with `fast`                                                                     | How many machines are kept booted from each template used in the last 24 h, for the next creations from it to take at once. Each one is billed all the time                                                 |
| `SANDBOX_PROXY_ALWAYS_ON`    | `false`, `true` with `fast`                                                              | `true`: the service starts the proxy's machine of `SANDBOX_PROXY_INSTANCE` with the first sandbox, and never stops it. No sandbox waits for it to boot, and it is billed all the time                       |
| `SANDBOX_ALLOWED_HOSTS`      | none                                                                                     | Hosts every sandbox may reach over HTTPS, comma-separated; `*.domain` allowed. `*`, any host, is logged as a warning at startup                                                                             |
| `SANDBOX_BASE_URLS`          | `ANTHROPIC_BASE_URL=https://api.anthropic.com,OPENAI_BASE_URL=https://api.openai.com/v1` | Base URL variables routed through the proxy, as `NAME=url` pairs                                                                                                                                            |
| `SANDBOX_NODE_USE_ENV_PROXY` | `false`                                                                                  | `true` sets `NODE_USE_ENV_PROXY=1` for the commands of every sandbox that does not say otherwise: see [Node.js and the proxy](#nodejs-and-the-proxy)                                                        |
| `SANDBOX_SERVICE_TOKEN`      | required on Cloud Run                                                                    | A secret every call must carry, beside Cloud Run's IAM                                                                                                                                                      |
| `SANDBOX_INSECURE_NO_TOKEN`  | `false`                                                                                  | `true` to run on Cloud Run without `SANDBOX_SERVICE_TOKEN`, its IAM the only lock                                                                                                                           |
| `COMPUTE_AUTH`               | `metadata` on Cloud Run, `gcloud` elsewhere                                              | How the service gets its access tokens for the Compute Engine API                                                                                                                                           |
| `PORT`, `HOST`               | `8080`, `0.0.0.0` on Cloud Run and `127.0.0.1` elsewhere                                 | Where the service listens                                                                                                                                                                                   |
| `LOG_FORMAT`                 | `json` on Cloud Run, `text` elsewhere                                                    | JSON lines for Cloud Logging, or plain text                                                                                                                                                                 |

### The proxy (`proxy`)

| Variable                          | Default            | Description                                                                                                                                    |
| --------------------------------- | ------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `SANDBOX_PROXY_TOKEN`             | required           | The token the service proves itself with, 16 characters at least                                                                               |
| `SANDBOX_PROXY_PORT`              | `3128`             | The port the sandboxes reach                                                                                                                   |
| `SANDBOX_PROXY_ADMIN_PORT`        | `3129`             | The port of the administration API                                                                                                             |
| `SANDBOX_PROXY_TLS_PORT`          | none               | Where the proxy takes direct TLS connections, `443`: see [Programs that ignore the proxy variables](#programs-that-ignore-the-proxy-variables) |
| `SANDBOX_PROXY_HTTP_PORT`         | none               | Where it takes direct plain HTTP requests, `80`, likewise                                                                                      |
| `SANDBOX_ALLOW_PRIVATE_NETWORK`   | `false`            | For tests only: lets the sandboxes reach private addresses and plain HTTP base URLs                                                            |
| `SANDBOX_PROXY_MAX_CONNECTIONS`   | `128`              | The most connections the commands of a sandbox hold open through the proxy at once: [Connections](#connections)                                |
| `SANDBOX_PROXY_ROUTE_CONNECTIONS` | `32`               | The connections a sandbox holds beyond those, for its base URL routes alone: [Connections](#connections)                                       |
| `SANDBOX_PROXY_TOTAL_CONNECTIONS` | from `LimitNOFILE` | The most connections the proxy holds for all its sandboxes, a tenth kept for the routes: [Connections](#connections)                           |
| `HOST`, `LOG_FORMAT`              | `0.0.0.0`          | Where it listens; `text` for plain logs                                                                                                        |

### The agent (`agent`)

| Variable                   | Default                                      | Description                                                                                                                         |
| -------------------------- | -------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `SANDBOX_USER`             | `agent`                                      | The user the commands run as, when the agent is root                                                                                |
| `SANDBOX_HOME`             | `/home/<user>`                               | Their `HOME`                                                                                                                        |
| `SANDBOX_WORKDIR`          | `/workspace`                                 | Their working directory, made the user's                                                                                            |
| `SANDBOX_PATH`             | `/usr/local/sbin:/usr/local/bin:/usr/sbin:…` | Their `PATH`                                                                                                                        |
| `SANDBOX_AGENT_PORT`       | `8100`                                       | Where the agent listens                                                                                                             |
| `SANDBOX_AGENT_TOKEN`      | the instance's `ai-sdk-sandbox-agent-token`  | Its token: the service puts it in the instance metadata                                                                             |
| `SANDBOX_STATE_DIR`        | `/var/lib/ai-sdk-sandbox`                    | Where it keeps the network configuration and the samples of the machine, root's                                                     |
| `SANDBOX_CONFIGURE_DOCKER` | `true`                                       | `false` to leave Docker's proxy settings alone                                                                                      |
| `SANDBOX_METRICS_INTERVAL` | `30`                                         | Seconds between two samples of the machine; `0` for none but those a stop or a deletion takes                                       |
| `SANDBOX_RUN_DIR`          | `/run/ai-sdk-sandbox`                        | Where it marks it was configured since the machine booted, emptied at each boot: an agent restarted then never powers a machine off |

A sandbox's commands run with nothing of the agent's environment: only their `PATH`, `HOME`, `USER`, the proxy and base URL variables, and the variables the command sets.

## Errors

- `GceSandboxImageError`: the image of a new sandbox lacks a command of `requiredCommands`. Carries `sandboxId` and `missing`.
- `GceSandboxNotFoundError`: `resumeGceNetworkSandboxSession()` found no sandbox of that name, running or stopped. Carries `sandboxId`.
- `GceSandboxCapacityError`: the service runs as many sandboxes as `SANDBOX_MAX_RUNNING` allows, and refused to create or resume one more. Carries `running`, `max` and `retryAfterSeconds` (also the answer's `Retry-After`): queue the call and try again after it, or stop a sandbox. A `GceSandboxServiceError` with `status` 429, so code that checks the status goes on working. The count is made at each call: two calls at the same instant may both pass, and run one sandbox more than the most.
- `GceSandboxServiceError`: the service answered with an error status: 409 for a name already taken, 400 for an image it does not offer or a command carrying a credential, 504 for a machine whose agent did not answer in time. Carries `request` and `status`.
- `HarnessSandboxAuthenticationError` (from `@ai-sdk/harness`): Cloud Run refused the call (401 or 403), or the service token is missing or wrong.
- `HarnessCapabilityUnsupportedError` (from `@ai-sdk/harness`): a port that is not exposed, or a network policy with CIDR rules.

## Usage and cost of a sandbox

The machine has no service account, and reaches nothing but the egress proxy: what a sandbox costs is read from outside, from the service, by the application.

### Labels

`labels` puts labels of yours on the sandbox's machine and on its disk, beside the service's own (`ai-sdk-sandbox`, `ai-sdk-sandbox-name`…): a [Cloud Billing export](https://cloud.google.com/billing/docs/how-to/export-data-bigquery) or a budget then groups their cost by them.

```ts
const sandbox = await createGceNetworkSandboxSession({
  url,
  template: await agent.getSandboxTemplate(),
  labels: { app: 'studio', tenant: 'acme', session: 's-42' },
});
```

Keys start with a lowercase letter, then lowercase letters, digits, `_` or `-`; values take the same characters and may be empty; 63 characters at most each, 56 labels at most. Keys starting with `ai-sdk-` are the package's and are refused. A machine taken from the warm pool gets them as it is taken, and so does its disk, the pool's until then; a template's builder gets those of the creation that builds it. A resume keeps them as they are.

### Its machine

`describeGceSandbox({ url, sandboxId })`, or `describe()` of a session, reads the sandbox's machine from Compute Engine, running or stopped, without starting it:

```ts
import { describeGceSandbox } from 'ai-sdk-sandbox-gce';

const machine = await describeGceSandbox({ url, sandboxId: 'box' });
// {
//   name: 'box', instance: 'sbx-box', zone: 'europe-west1-b', status: 'TERMINATED',
//   creationTimestamp: '2026-11-25T10:00:00.000-08:00',
//   lastStartTimestamp: '2026-11-25T10:00:20.000-08:00',
//   lastStopTimestamp: '2026-11-25T11:00:00.000-08:00',
//   provisioningModel: 'STANDARD', spotFallback: true,
//   machineType: 'e2-standard-4', diskSizeGb: 20, image: 'default', fromPool: false,
//   labels: { app: 'studio', tenant: 'acme', session: 's-42' },
// }
```

`provisioningModel` is what the machine is billed as: a service of Spot machines (`SANDBOX_SPOT`) creates or starts a standard one when the zone has no Spot capacity left (`SANDBOX_SPOT_FALLBACK`), and `spotFallback` says so. The machine of a sandbox taken from the warm pool (`fromPool`) was made before the sandbox took it: `creationTimestamp` is the pool's. `labels` leaves the package's own out. It throws `GceSandboxNotFoundError` once the sandbox is deleted: Compute Engine deletes the machine some 50 s after the deletion returns, and it is answered `STOPPING` meanwhile, as a stopped one is until it is `TERMINATED`, its `lastStopTimestamp` set then. A service of an earlier version answers 405.

### Every sandbox of the service

`listGceSandboxes({ url })` reads from Compute Engine every sandbox of the service, running or stopped, without starting any, each as `describeGceSandbox()` describes it, by name, and the machines of its warm pool no sandbox took yet, oldest first: what an application reads to find the sandboxes whose owner it no longer has, the machines that have run for too long, or what the pool costs. `labels` keeps only the sandboxes holding each of them, which Compute Engine filters, and leaves the pool out, whose machines hold no label of yours until a sandbox takes them:

```ts
import { deleteGceSandbox, listGceSandboxes } from 'ai-sdk-sandbox-gce';

const { sandboxes, pool } = await listGceSandboxes({ url, labels: { env: 'prod' } });
// sandboxes: [{ name: 'box', instance: 'sbx-box', status: 'RUNNING',
//   creationTimestamp: '2026-11-25T10:00:00.000-08:00',
//   lastStartTimestamp: '2026-11-25T10:00:20.000-08:00', fromPool: false,
//   labels: { env: 'prod', owner: 'u-42' }, … }]
// pool: [] with labels; without, [{ instance: 'sbx-pool-1a2b3c4d', status: 'RUNNING',
//   creationTimestamp: '…', template: 'ai-sdk-harness-template-…', prepared: false, retired: false, … }]

const day = 24 * 3_600_000;
for (const sandbox of sandboxes) {
  const started = Date.parse(sandbox.lastStartTimestamp ?? '');
  if (sandbox.status === 'RUNNING' && Date.now() - started > day) {
    await deleteGceSandbox({ url, sandboxId: sandbox.name });
  }
}
```

A machine is the service's when it holds the package's label (`ai-sdk-sandbox`) and its name starts with the service's prefix (`SANDBOX_INSTANCE_PREFIX`): the egress proxy's machine, and those of another service of another prefix in the same zone, are not listed. A template's builder, named `ai-sdk-harness-template-…`, is a sandbox while it builds, deleted once its template is saved. A sandbox being deleted is listed `STOPPING` for some 50 s, as `describeGceSandbox()` answers it. The machines of the pool cost while they run, as a sandbox does, and the service deletes them itself: a `prepared` one (`prepareGceSandboxService()`) after 15 minutes unused, the others after 24 hours, and a `retired` one is on its way out already. It takes `compute.instances.list`, which the service's role holds; a service of an earlier version answers 405.

### How long it took

`timings` of the session returned by `createGceNetworkSandboxSession()` or `resumeGceNetworkSandboxSession()` says how long the call took on the service, in milliseconds, step by step:

```ts
const sandbox = await createGceNetworkSandboxSession({ url, template });
console.log(sandbox.timings);
// { fromPool: true, proxyMs: 3, insertMs: 412, bootMs: 1210, agentMs: 95, totalMs: 1890 }
```

| Field      | What it measures                                                                                                                      |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `fromPool` | The creation took a machine of the warm pool, booted ahead of it. Always `false` on a resume                                          |
| `proxyMs`  | Waiting for the egress proxy, booting when the service had stopped it (`SANDBOX_PROXY_INSTANCE`). It overlaps the steps below         |
| `insertMs` | Compute Engine creating the machine, or the warm pool handing one over; on a resume, starting the stopped machine, or waiting for one |
| `bootMs`   | The machine running and its guest booting, until its agent answers, while the proxy is waited for                                     |
| `agentMs`  | Registering the sandbox with the proxy and configuring its agent, the waits for either left out                                       |
| `totalMs`  | The whole call on the service, its checks included                                                                                    |

A template built by the creation is not counted: the creation of its builder, its setup and the image take minutes, once. A service of an earlier version answers no `timings`.

### What its connections carried

The egress proxy counts the bytes each sandbox's connections carry, outside the machine, where nothing the sandbox runs changes them: `bytesRead`, what the proxy read from the sandbox (its requests, its uploads, the TLS it sent through its tunnels), and `bytesWritten`, what it wrote to it (answers, downloads). `usage()` of a session, or `getGceSandboxUsage({ url, sandboxId })`, reads them while the sandbox runs:

```ts
import { getGceSandboxUsage } from 'ai-sdk-sandbox-gce';

const usage = await getGceSandboxUsage({ url, sandboxId: 'box' });
// { bytesRead: 48211, bytesWritten: 9134877, connections: 12, openConnections: 2,
//   since: '2026-11-25T18:00:21.120Z' }
```

The count starts when the proxy registers the sandbox, at its creation or its resume from a stop, and covers the connections still open as they stand. The proxy keeps it in memory only: it forgets it with the sandbox, at a stop or a deletion, and loses it when it restarts. So **a stop and a deletion answer the last count**, read just before the proxy forgets the sandbox, in a report:

```ts
const sandbox = await createGceNetworkSandboxSession({
  url,
  // Each time a view of the sandbox stops or destroys it, ai-sdk-harness-sessions included.
  onUsageReport: async (report) => {
    // { name: 'box', event: 'suspend', at: '2026-11-25T19:02:00.000Z', egress: { … } }
    await saveUsage(report);
  },
});
await sandbox.stop();
console.log(sandbox.lastReport);

// Deleting a sandbox by its id reports too.
await deleteGceSandbox({ url, sandboxId: 'box', onUsageReport: saveUsage });
```

`onUsageReport` is awaited, an error it throws ignored. `lastReport` holds the report of the last `stop()` or `destroy()` of that view. Reading the count of a stopped sandbox fails with `GceSandboxServiceError` (404): its stop answered it. A proxy of an earlier version counts nothing: its reports have no `egress`, and `usage()` fails with a 404.

### What its machine went through

The agent of each machine samples it every 30 s, from `/proc` alone: the share of the CPUs busy (`cpuPercent`) and stolen by the hypervisor (`cpuStealPercent`) since the sample before, the memory in use (`memoryUsedBytes` of `memoryTotalBytes`), the pressure on both when the kernel reports it (`cpuPressure`, `memoryPressure`, from `/proc/pressure`), and the processes the kernel killed for want of memory since the boot (`oomKills`). It keeps the last day of samples in its state directory (`/var/lib/ai-sdk-sandbox/metrics.jsonl`), on the machine's disk: they outlive a stop. A machine made from a template does not inherit the samples of the machine that built it: the agent keeps only those of its own machine, by the id of the instance. `metrics()` of a session, or `getGceSandboxMetrics({ url, sandboxId, since })`, reads them while the sandbox runs, those after `since` when given:

```ts
import { getGceSandboxMetrics } from 'ai-sdk-sandbox-gce';

let since: string | undefined;
const { intervalSeconds, samples } = await getGceSandboxMetrics({ url, sandboxId: 'box', since });
// samples: [{ at: '2026-11-25T18:01:00.000Z', cpuPercent: 37.5, cpuStealPercent: 0, cpuCount: 4,
//   memoryUsedBytes: 2147483648, memoryTotalBytes: 16777216000,
//   cpuPressure: { someAvg10: 2.1, someAvg60: 1.3, fullAvg10: 0, fullAvg60: 0 },
//   memoryPressure: { someAvg10: 0, someAvg60: 0, fullAvg10: 0, fullAvg60: 0 }, oomKills: 0 }, …]
since = samples.at(-1)?.at ?? since;
```

A stop and a deletion read the last ones before the machine goes, a sample taken then, those since the machine last started: the report handed to `onUsageReport` holds them in `metrics`, beside `egress`. The agent runs in the machine, where the sandbox's user has `sudo`: what it reports is fit for sizing the machines and `SANDBOX_MAX_RUNNING`, never for billing, which [the labels](#labels) and the proxy's count are for. An image built with an earlier version of the package samples nothing: `metrics()` fails with a 501, and the reports have no `metrics`. Build the image again to get them.

### Its logs

The service logs each creation, resume, suspension and deletion as a JSON line (`LOG_FORMAT=json`, the default on Cloud Run), which Cloud Logging reads as a structured entry, for a log-based metric or a BigQuery sink:

```json
{
  "event": "create",
  "sandbox": "box",
  "at": "2026-11-25T18:00:21.120Z",
  "instance": "sbx-pool-1a2b3c4d",
  "image": "default",
  "template": "ai-sdk-harness-template-…",
  "labels": { "app": "studio" },
  "timings": {
    "fromPool": true,
    "proxyMs": 3,
    "insertMs": 412,
    "bootMs": 1210,
    "agentMs": 95,
    "totalMs": 1890
  },
  "severity": "INFO",
  "message": "box created in 1890 ms on sbx-pool-1a2b3c4d of the warm pool",
  "time": "2026-11-25T18:00:21.120Z"
}
```

`resume` carries `instance` and `timings`; `suspend` and `delete` carry `instance`, its `status`, `egress` (the proxy's last count) and `samples` (how many samples the report holds). With `LOG_FORMAT=text`, only the message is written. A Spot machine Compute Engine took back is in its audit logs (`compute.instances.preempted`), not in the service's.

## Cost

A machine is billed by the second while it runs, and only for its disk once stopped: in `europe-west1`, an `e2-standard-4` is in the order of $0.15 an hour, Spot much less, and a stopped 20 GB balanced disk about $2 a month. The proxy machine, an `e2-small`, is about $15 a month when always on, its external address a few dollars more; with `SANDBOX_PROXY_INSTANCE`, both are billed only while a sandbox runs. The service scales to zero. Check the current [Compute Engine pricing](https://cloud.google.com/compute/vm-instance-pricing).

To keep the bill down: stop idle sandboxes early, delete finished ones, delete old template images, and cap the region's vCPU quota: unlike a budget alert, a quota really stops the spending.

## Security

- **A virtual machine per sandbox**: its kernel is its own; the firewall rules apply outside it, and no rule written inside the guest weakens them.
- **Nothing leaves the machine but through the proxy**, which only opens allowed hosts and the base URLs' APIs, and never a private address, once DNS is closed as [the network](#1-the-network) shows.
- **No service account, no external address**: the machine holds no Google credential, and nothing on the internet reaches it.
- **The agents answer the service alone**: the firewall lets only the service's subnetwork reach their port, and every call carries a token derived from `SANDBOX_AGENT_SECRET` for that machine and its run, drawn anew when the machine is made and at each `stop()`: a token read once serves until the next stop. A machine only ever learns its own token, from its metadata, which whoever may read the project's machines reads too: see [Who may call it](#5-who-may-call-it).
- **Inside the VPC, traffic is plain HTTP**: the service's calls to the agents and to the proxy's administration API, real credentials included, and the sandboxes' requests to the base URL routes. Google Cloud encrypts traffic between its hosts and lets no machine listen to another's; nothing of the package adds TLS on top.
- **The sandbox's user has `sudo`, and Docker**: inside the machine, the agent's code can do anything. The machine is the boundary, not the user. What the agent changes on the disk, the machine's own `agent` service included, survives a stop: never hand a sandbox to another user, and never save one an agent worked in as a template.
- **An allowed host is a way out for data**: the allow list says where the sandbox's requests may go, not what they carry. An agent led astray by a prompt injection may push the sandbox's files to `github.com`, or publish them to a registry, with credentials of its own. Allow only the hosts a task needs; keep `*` and wildcards on shared domains (`*.googleapis.com`, `*.amazonaws.com`, `*.githubusercontent.com`, `*.cloudfront.net`) out of production, since anyone can own a bucket or a site under them. The service logs a warning when `SANDBOX_ALLOWED_HOSTS` holds `*`.
- **A credential goes to every request its transformation matches**: the harnesses' own transformations match the placeholder the sandbox sends, so only a request carrying it gets the real value. A transformation of yours that names a host alone puts the credential in any request to that host. An agent led astray can still use a credential, without ever reading it: cap it at the provider, a budget and the narrowest scope a token takes, as [Limiting what a credential can do](https://ai-sdk-harness.pages.dev/docs/securing-credentials#limiting-what-a-credential-can-do) shows.
- **The proxy holds the credentials of every running sandbox**, in memory. Keep it a machine of its own, with nothing else on it, a service account that may only read its token and write logs, and its administration port open to the service alone.
- **The service trusts its callers**: anyone granted `roles/run.invoker` can run commands in any sandbox. It has no notion of a user: your application decides which sandbox a user reaches. Name sandboxes after a random id, kept beside the user's session on the server, never after anything a user can guess or send. Never deploy it with `--allow-unauthenticated`; `SANDBOX_SERVICE_TOKEN` is the second lock, required on Cloud Run.
- **A machine stopped outside the service keeps its credentials in the proxy for a while**: a Spot machine taken back, one stopped at `SANDBOX_MAX_RUN_HOURS`, by `SANDBOX_IDLE_STOP_MINUTES` or from the console. The application stopping or deleting the sandbox makes the proxy forget them at once, and so does the proxy restarting. A new machine that gets the same address takes the place of the old one in the proxy, so it never reaches them. Stop idle sandboxes from the application even when their machine already stopped.
- **Disks and template images hold the sandbox's files**: the agent's work and its transcript. They stay in your project; delete them with the sandbox.
- **Metadata**: a machine reads its own metadata, project metadata included. Keep secrets out of the project's metadata, and SSH keys too (the service blocks project SSH keys on the machines).

## Security checklist

What the sandbox does, or does not, against the essential risks of running an agent's code: ✅ covered, ⚠️ partly or with care, ❌ not covered. The same table describes every sandbox package of this repository.

| Control                        | Status | How                                                                                                                                    |
| ------------------------------ | ------ | -------------------------------------------------------------------------------------------------------------------------------------- |
| Isolation boundary             | ✅     | A Compute Engine virtual machine per sandbox                                                                                           |
| Nothing of the host by default | ✅     | The machine sees its image and its disk, nothing of the service or the proxy                                                           |
| Writes to the host             | ✅     | No host: files go through the agent                                                                                                    |
| Privileges                     | ⚠️     | The sandbox's user has `sudo` and Docker: root in the machine, and only in it                                                          |
| Docker and Compose             | ✅     | Docker Engine and Compose in the image, pulled through the proxy                                                                       |
| Outbound allow list            | ⚠️     | `allowedHosts` and `setNetworkPolicy()`, applied by the proxy; the VPC firewall closes all else. An allowed host is a way out for data |
| Private networks and metadata  | ⚠️     | Refused by the proxy after DNS resolution; the machine's own metadata server stays readable, with no token in it                       |
| Inbound ports                  | ✅     | Through the service only, behind Cloud Run's IAM, `SANDBOX_SERVICE_TOKEN` and the agent token                                          |
| Credentials out of the sandbox | ✅     | The real value only lives in the proxy's memory                                                                                        |
| Credential scope               | ⚠️     | Only to its API's host, in the headers its transformation names; echoed back in a body, not taken out                                  |
| Environment                    | ✅     | The commands never see the agent's environment                                                                                         |
| Resource limits                | ✅     | The machine type: vCPUs, memory and disk of its own                                                                                    |
| Lifetime limits                | ✅     | `SANDBOX_MAX_RUN_HOURS` stops a machine after so long, `SANDBOX_IDLE_STOP_MINUTES` once unused; `stop()` sooner                        |
| Teardown                       | ✅     | `destroy()` deletes the machine and its disk; the proxy forgets its credentials                                                        |

## Before production

The steps above set up the network, the proxy and the service as they ran on Google Cloud: DNS closed, the proxy on demand with a service account of its own, a narrow role for the service, the limits and the service token. What they leave to you:

- [ ] **Run `pnpm test:e2e` against your deployment**: a missing permission, a closed host or a wrong token fails it.
- [ ] **Stop idle sandboxes** from your application: `stop()` after a few minutes without a turn, `destroy()` when done, and a timeout on every turn. A stopped machine starts again in some 30 s.
- [ ] **Automate in CI** what keeps the sandboxes current, rather than by hand:
  - make the template on every deploy (see [Templates](#templates)): the first user then waits some 40 s, not 5 minutes, and a new harness version gets its template there;
  - rebuild the sandbox image every week for the security updates, with [Packer](https://developer.hashicorp.com/packer/integrations/hashicorp/googlecompute) or the script of [step 3](#3-the-sandbox-image) on a throwaway machine: the next deploy makes the template again on it;
  - delete the template images made on the previous ones (label `ai-sdk-sandbox=template`), which bill their storage.

  Give the CI its Google identity through [Workload Identity Federation](https://cloud.google.com/iam/docs/workload-identity-federation-with-deployment-pipelines), not a service account key.

- [ ] **Set a budget alert** on the project, and keep the region's vCPU quota low: unlike an alert, a quota stops the spending.
- [ ] **Restrict the service's ingress** when your application runs on Google Cloud: `gcloud run services update sandboxes --region=$REGION --ingress=internal`, the application then reaching it through the VPC (Direct VPC egress with `--vpc-egress=all-traffic`). Called from outside Google Cloud, the service stays public, guarded by IAM and its token.
- [ ] **Review the allowed hosts**: no `*`, no wildcard on a shared domain, a package registry only where the agent installs packages. Each is a way out for the sandbox's files.
- [ ] **Grant `roles/viewer` and `roles/compute.viewer` sparingly**: they read the agents' tokens in the machines' metadata. Check the roles inherited from the folder and the organization too (`gcloud projects get-ancestors-iam-policy $PROJECT`), and that no service account, the Compute Engine default one first, holds `roles/editor`.
- [ ] **Authenticate your users** before anything reaches the service: whoever can call your application runs commands in its sandboxes. With Google accounts, a sign-in limited to your domain (Google OAuth, the `hd` claim checked on the server); on Google Cloud, [Identity-Aware Proxy](https://cloud.google.com/iap/docs/enabling-cloud-run) in front of the application. Either way, `roles/run.invoker` on the service goes to the application's service account alone, and the application checks on the server, at every call, that the sandbox belongs to the user.

## Limitations

- **Booting takes time**: expect tens of seconds from an image, a template included, against seconds for a container. No machine is kept warm.
- **The proxy is one machine**: while it restarts, the sandboxes have no network, and it forgets every credential and allowed host. Resume the running sandboxes afterwards: the harness hands its credentials over again when its session resumes.
- **HTTPS, and plain HTTP to allowed hosts.** The proxy only tunnels to port 443: no SSH, no `git` over SSH, no other port.
- **32 MiB per request.** Cloud Run limits HTTP/1 request bodies: a larger file cannot be written in one call.
- **A process's output stops after `SANDBOX_STREAM_MAX_MINUTES`**, 55 by default, under the request timeout of the service. Its exit code is still found.
- **One bridge per port.** Run one harness session at a time per sandbox view, and give each session a view of its own with `fork()`.
- **A writable stdin costs a request per write.** `spawn({ stdin: true })` hands a process a writable `stdin`, but each write reaches the service in a request of its own: what is written meanwhile leaves with the next one, and a request that fails on the way is sent again without writing anything twice. Fine for the messages of a protocol; for a large input written in small pieces, write a file first.

## Development

This package lives in the [`ai-sdk-harness`](https://github.com/fpasquet/ai-sdk-harness) monorepo.

- `pnpm test` runs the client against the real service and the real proxy, over a fake Compute Engine API whose machines are agent processes of this host, isolating nothing.
- `pnpm test:e2e` runs against a service deployed on Google Cloud. Set `GCE_SANDBOX_URL` to its URL, sign gcloud in with an account granted `roles/run.invoker`, and set `GCE_SANDBOX_SERVICE_TOKEN` if the service has a token. It boots real machines, runs Docker in one and saves a template.

## License

[MIT](https://github.com/fpasquet/ai-sdk-harness/blob/main/LICENSE)
