# Configuration

> **Beta (0.9).** The server reads and validates this file on every tool call (`cpi_tenants` shows the result). Names
> and defaults may still change before 1.0; changes are listed in the [CHANGELOG](../CHANGELOG.md).

The server reads one JSON file with general settings and a list of tenants. Service keys stay in their own files;
the configuration only points to them, so it never contains secrets itself.

**Paths** in the file are resolved from the folder the configuration file is in; `~` is your home folder. The file is
read again on every tool call, so changes apply without restarting the server.

## Where the file is read from

The first one found is used:

1. the path in the environment variable `CPI_MCP_CONFIG`
2. `.cpi/config.json` in the project folder (keep `.cpi/` out of git: it is next to your service keys). The project
   folder is the first folder the client reports as open (MCP roots) that has this file, else the server's working folder
3. `~/.config/cpi-saper-dev-mcp/config.json` (one configuration for all projects)

## Tenants (`tenants.<name>`)

| Parameter | What it does | Default |
|---|---|---|
| `role` | `development`: the agent may push, save versions, deploy and run scripts. `readonly`: reading only; every changing tool refuses (for example a second development or test tenant to compare with). **Never configure a production tenant**: the server is for development tenants only | `readonly` |
| `apiKey` | Path to the service key JSON (*Process Integration Runtime*, plan `api`): packages, pull and push, deploy, message logs | required |
| `runtimeKey` | Path to the service key JSON (plan `integration-flow`): calling deployed iFlows (`cpi_send_message`, the script runner) | optional; without it those tools are unavailable |
| `deploy` | `api`: the agent deploys and waits for the result. `manual`: the agent pushes and saves a version, then asks you to deploy in the designer and continues when you confirm (useful on BTP trial tenants, where API deploys often fail for lack of resources) | `api` |
| `allowedPackages` | Packages the agent may change, by ID or display name, `*` as wildcard (for example `["Z01*"]`). Other packages stay read-only even on a development tenant | all |
| `scriptRunner` | Where `script_run` runs scripts: the [script runner iFlow](https://github.com/devstylator/CPI_Iflow_GroovyScriptExe). On this tenant: its path, `"/v2/test/script"` or `{ "path": "/v2/test/script" }`, called with `runtimeKey`. On another tenant (for example a separate trial, so script runs stay off this tenant's runtime and message monitor): `{ "url": "https://<runtime host>/http/v2/test/script", "key": "keys/runner-runtime.json" }`, where `key` is that tenant's service key with plan `integration-flow`. Without it, `script_run` is off. Only allowed with `role: development`. A mistake in this setting switches off `script_run` only (`cpi_tenants` shows the error); the other tools keep working | off |
| `guidelines` | Before a deploy: `block` runs SAP's design guideline check and stops on new High findings (High findings the deployed version does not already have; everything counts as new when the iFlow is not deployed); `warn` runs it and reports; `off` skips it | `warn` |
| `login` | `client`: the agent works as the service key's technical client (client credentials); the tenant records the client id as the one who changed content. `user`: you log in with your own SAP account (`cpi_login`), and the tenant records you; needs a service instance that allows the authorization code grant (see below) | `client` |
| `loginPort` | Local port SAP's login page returns to (`http://localhost:<port>/callback`); must match the instance's `redirect-uris` | 8765 |
| `label` | Free text shown to the agent, for example "Personal trial" | — |

## General settings

| Parameter | What it does | Default |
|---|---|---|
| `defaultTenant` | Tenant used when a tool call names none | the only tenant, if there is one |
| `workspace` | Folder for pulled iFlows: `<workspace>/<package>/<iflow>/`, with SAP's file layout inside | the project folder |
| `confirm` | Actions that need your explicit approval before they run: `create`, `delete`, `push`, `save_version`, `update_resource`, `deploy`, `undeploy`, `config_set`, `runtime_data` (deleting data store entries, variables and other runtime data). The server asks you directly through the MCP client (elicitation), showing what will change. Clients without elicitation support are refused for these actions; remove an action from the list to allow it without a question | `["create", "delete", "push", "deploy", "undeploy", "runtime_data"]` |
| `experimental.trace` | Enables `cpi_trace`, which switches on tracing through an undocumented SAP endpoint | `false` |
| `auditLog` | File recording every change to a tenant: time, tenant, tool, artifact, result | `audit.log` next to the configuration file |
| `toolLog` | **For debugging.** `true` (file `tools.log` next to the configuration file) or a file path: every tool call as one JSON line with time, tool, arguments, duration, error flag and the result (cut after 20000 characters). Shows what an agent asked for and what it got back, for example to see why a model does not use a tool as intended. The results can contain message payloads and runtime data that tools returned, so keep the file local | `false` (off) |
| `catalog` | Path to your own step catalog instead of the bundled one | bundled |
| `output.maxChars` | Longest body or payload returned to the agent before it is cut | 20000 |
| `redact` | Extra header and property names whose values are hidden, in addition to the built-in list (names containing auth, passport, password, secret, token, cookie or credential) | — |
| `timeouts.deploySeconds` | How long `cpi_deploy` waits before reporting "still deploying" | 180 |
| `timeouts.dialogSeconds` | How long a confirmation or version dialog may stay open before the action ends with "not answered" (the MCP SDK's own limit, 60 s, was too short) | 600 |
| `unattendedTestMode` | **Test only, not for real development.** `true` removes every question to you: confirmations (`confirm`) are skipped and the agent's version number and comment are used without the dialog. See [Unattended test mode](#unattended-test-mode-test-only) | `false` |
| `recheckBeforeUpload` | Checks the tenant again after you answer the version dialog, right before the upload (`cpi_push`, `cpi_save_version`, `script_collection_push`): if the artifact changed on the tenant (a designer save, "Configure") or was opened in the designer while the dialog was open, nothing is uploaded, so those changes are not overwritten. Costs one download and one lock query per upload; skipped in `unattendedTestMode`, which shows no dialog | `true` |
| `versioning.rules` | Your own versioning rules (Markdown, like a skill): when to raise the major, minor or patch part, and how to write the comment. Replaces the [default rules](../packages/core/rules/versioning.md) completely | default |

## Example

```json
{
  "defaultTenant": "trial",
  "tenants": {
    "trial": {
      "label": "Personal BTP trial",
      "role": "development",
      "apiKey": "keys/api.json",
      "runtimeKey": "keys/runtime.json",
      "login": "user",
      "deploy": "manual",
      "allowedPackages": ["Z01*"],
      "scriptRunner": "/v2/test/script",
      "guidelines": "block"
    },
    "team-dev": {
      "role": "readonly",
      "apiKey": "~/keys/team-dev-api.json"
    },
    "demo": {
      "label": "Development tenant whose scripts run on a separate trial",
      "role": "development",
      "apiKey": "keys/demo-api.json",
      "scriptRunner": {
        "url": "https://<runner tenant>.it-cpitrial03-rt.cfapps.ap21.hana.ondemand.com/http/v2/test/script",
        "key": "keys/runner-runtime.json"
      }
    }
  },
  "experimental": { "trace": true }
}
```

## Recording changes under your name

With the default `"login": "client"`, Cloud Integration shows the service key's client id (for example
`sb-…!b141479|it!b196`) as the one who changed, saved or deployed content: the tenant takes the user from the OAuth
token, and a client-credentials token belongs to the technical client. To have your own user recorded:

1. In the BTP cockpit (or with `cf create-service it-rt api <name> -c params.json`), create a **new** instance of
   *Process Integration Runtime*, plan `api`, with:
   ```json
   {
     "grant-types": ["authorization_code", "refresh_token"],
     "redirect-uris": ["http://localhost:8765/**"],
     "roles": ["…the same roles as your client-credentials instance…"]
   }
   ```
   Grant types cannot be changed on an existing instance (the broker refuses the update), so create a new one.
   Plain `http` redirect addresses are accepted for `localhost` only.
2. Create a service key for it and point the tenant's `apiKey` to that file, with `"login": "user"`.
3. Call `cpi_login` (ask your agent to log you in). Your client opens SAP's login page, or the agent gives you the
   link. After that, the tenant records your user, with the rights of your own role collections.

Without `refresh_token` in the grant types, a login lasts as long as one token (the instance's `token-validity`,
12 hours by default); with it, the login is renewed automatically. The login is stored in `tokens/` next to the
configuration, readable only by you. Calling deployed iFlows (`runtimeKey`) still uses the technical client.

## Versions

In Cloud Integration every upload is an entry in the iFlow's version history (labelled with the number in the iFlow's
manifest, with the upload's comment and the uploading user); there is no unversioned draft through the API. So each
`cpi_push` is one version: the agent proposes the number and a one-line comment by the versioning rules (it reads them
with `cpi_version_proposal`, which also lists the local changes since the last version and a technical hint), and you
confirm or edit both in a dialog. The agent should therefore collect and check related edits locally and push them
together. `cpi_save_version` records the tenant's current content as a new version, for example after work in the
designer. Write your own rules as a Markdown file and point `versioning.rules` to it, for example:

```markdown
# Our versioning rules
- Moving a script to Groovy 4 is minor.
- Any change to a mapping is at least minor.
- Comments in English, at most 80 characters.
```

A copy of every comment goes to a changelog next to the iFlow in your workspace (`<workspace>/<package>/<iflow>.CHANGELOG.md`,
newest first, with date and user), so the history is also in git; the API cannot read the version history itself.

## Unattended test mode (test only)

> **Warning: for testing the server with AI agents only. Do not use it for real development.** With it, an agent
> creates, uploads, versions and deploys iFlows without anyone checking what it does.

```json
{ "unattendedTestMode": true }
```

What changes:

- No confirmation is asked for any action, whatever `confirm` says.
- `cpi_push` and `cpi_save_version` use the version number and comment the agent passes (or, if it passes none, the
  hint and a generated comment) without the dialog. The number must still be valid and higher than the last one.
- Clients without MCP elicitation support work too.

What stays: every [fixed rule](#fixed-rules-not-configurable), `role`, `allowedPackages`, the guideline gate
(`guidelines`), `deploy: manual`, and the checks before a push (validation, designer lock, tenant changed since
the pull). The audit log marks each entry with `"mode": "unattendedTestMode"`, the iFlow changelogs mark the
versions, `cpi_tenants` shows a warning and the server writes one to its log.

For agents to run fully on their own, also consider:

- `login: "user"` needs a browser login (`cpi_login`), which an agent cannot do: log in before the test run (it lasts
  as long as your login session) or use `login: "client"`.
- `deploy: "manual"` leaves deploying to you: use `deploy: "api"` if the agents should deploy.
- `guidelines: "block"` stops deploys of iFlows with new High findings of SAP's design guideline check: use
  `"warn"` if that should not stop a test.
- Limit `allowedPackages` to a package made for the test.

Turn it off (`false` or remove the line) when testing is done.

## Fixed rules (not configurable)

- Service key values are never returned to the agent and never written to logs.
- A `readonly` tenant is never changed.
- A push stops when the iFlow is locked in the designer or when the tenant's version changed since the last pull.
- The script runner cannot be used on a `readonly` tenant.

## Conventions

Team conventions such as step naming or required error handling are not server settings. Describe them in your
agent's own instructions, for example a Claude Code skill in your project.
