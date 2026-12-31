<p align="center">
  <a href="https://duavia.eu/en/"><img width="100%" src="https://raw.githubusercontent.com/duavia/.github/main/profile/duavia.svg" alt="Duavia · Information Exchange Layer. Define Once. Exchange both ways."></a>
</p>

<p align="center">
  <strong>JavaScript edition</strong> &nbsp; · &nbsp;
  <a href="https://duavia.eu/en/#demo">Try the demo</a> &nbsp; · &nbsp;
  <a href="#installation">Install</a> &nbsp; · &nbsp;
  <a href="https://duavia.eu/en/api/">API guide</a> &nbsp; · &nbsp;
  <a href="https://github.com/duavia/duavia-php">PHP edition</a>
</p>

**Duavia JS syncs data between legacy applications and partner systems through a Node.js REST API.** This open-source Information eXchange Layer (IXL) maps existing database fields to API objects. Partners can submit updates via REST and receive changes through signed webhooks, Cloudflare Queues, Amazon SNS or Amazon SQS.

[![Admin Center showing activity, delivery status and capture lag with sample data](https://raw.githubusercontent.com/duavia/duavia-php/main/docs/admin-center.webp)](https://duavia.eu/en/#gallery)

**Admin Center can stay entirely on your intranet.** Expose only the integration endpoints your partners need. The same React interface is available in [English](https://duavia.eu/en/), [Română](https://duavia.eu/ro/), [Deutsch](https://duavia.eu/de/), [Français](https://duavia.eu/fr/), [Español](https://duavia.eu/es/) and [Italiano](https://duavia.eu/it/).

## How it works

| Component | Responsibility |
| :--- | :--- |
| Nginx | Serves compiled React assets, terminates HTTPS and forwards dynamic requests over a private Unix socket. |
| [Node.js](web/) | Handles the API, WebAuthn, sessions, Server-Sent Events, audit records and compilation of visual mappings into JSON plans. |
| [Binlog reader](https://github.com/duavia/duavia-php/tree/main/connector) | Reads committed outbox changes from MySQL 8.4. Choose Python, Go or C at installation. |
| [Internal service](https://github.com/duavia/duavia-php/tree/main/runtime/duavia) | Executes plans, reads connected databases and processes inbound and outbound deliveries. Python has no HTTP listener. |

The [core submodule](https://github.com/duavia/duavia-core) supplies the shared React source, translations, database schema, worker and CLI. The JavaScript build supplies its own HTTP server and requires no PHP runtime. The [integration guide](https://github.com/duavia/duavia-php/blob/main/docs/integrations.md) covers the partner portal, MCP, SDKs, business logic and change capture.

## Installation

Clone the project with its shared source on the target Linux host.

```sh
git clone --recurse-submodules https://github.com/duavia/duavia-js.git
cd duavia-js
```

Prepare MySQL 8.4 with InnoDB, ROW binlogging and FULL row images. Reserve local port 8080. Both installation paths use Python 3.11+ for assembly and OpenSSL for local HTTPS.

### Docker

Use Docker Compose v2 and Buildx with Bake. The local image includes all three binlog readers.

```sh
docker buildx bake
python3 build.py --mode docker
./dist/duavia install --docker
```

### Native Linux

Install Nginx, Node.js 22.13+ with npm, Make, a C++ compiler, Python venv and ensurepip. Build on the target system with the same Node.js major version that will run the service. For a Go or C reader, install the [native build dependencies](https://github.com/duavia/duavia-php/blob/main/docs/operations.md#select-a-host) first.

```sh
python3 -m venv .build
.build/bin/python -m pip install build saxonche==13.1.1
.build/bin/python build.py --mode native
./dist/duavia install --native
```

At the reader prompt press Enter for Python or type `go` or `c`. You can also append `--connector go`, `--connector c` or `--connector python` to the install command. The internal event processor uses Python with every choice.

Open `https://localhost:8080/setup` locally. Compare the certificate fingerprint with the one in the terminal, enter the single-use token and configure the database and HTTPS origins. Review the migration plan before applying it, then enroll the first administrator.

[Connected databases](https://duavia.eu/en/compatibility/) · [Operations](https://duavia.eu/en/operations/) · [Apache 2.0](LICENSE)
