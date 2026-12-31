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
| [Internal service](https://github.com/duavia/duavia-php/tree/main/runtime/) | Executes plans, reads connected databases and processes inbound and outbound deliveries. C and Go use a compiled coordinator over a private Unix socket. |

The [core submodule](https://github.com/duavia/duavia-core) supplies the shared React source, translations, database schema, worker and CLI. The JavaScript build supplies its own HTTP server and requires no PHP runtime. The [integration guide](https://github.com/duavia/duavia-php/blob/main/docs/integrations.md) covers the partner portal, MCP, SDKs, business logic and change capture.

## Installation

Clone the project with its shared source on the target Linux host.

```sh
git clone --recurse-submodules https://github.com/duavia/duavia-js.git
cd duavia-js
```

Prepare MySQL 8.4 with InnoDB, ROW binlogging and FULL row images. Reserve local port 8080. Install OpenSSL and curl. Select **C** or **Go** for an installation that uses no Python during build, setup or operation.

### Docker

Use Compose v2 and Buildx with Bake. Pick either worker with `--connector c` or `--connector go`.

```sh
sh duavia install --docker --connector c
```

### Native Linux

Install Nginx, Node.js 22.13+ with npm and matching Node headers, a C++20 compiler and the [shared native dependencies](https://github.com/duavia/duavia-php/blob/main/docs/operations.md#select-a-host). Set `NODE_INCLUDE_DIR` if `node.h` is outside the Node installation prefix. The installer compiles the Unix socket module directly without node-gyp.

```sh
sh duavia install --native --connector go
```

The same commands work with either worker. Both use a compiled Go coordinator. For the optional Python service, assemble the packaged installer with `python3 build.py --mode native` using Python 3.11+, build and saxonche 13.1.1, then run `./dist/duavia install --native --connector python`.

Open `https://localhost:8080/setup` locally. Compare the certificate fingerprint with the one in the terminal, enter the single-use token and configure the database and HTTPS origins. Review the migration plan before applying it, then enroll the first administrator.

[Connected databases](https://duavia.eu/en/compatibility/) · [Operations](https://duavia.eu/en/operations/) · [Apache 2.0](LICENSE)
