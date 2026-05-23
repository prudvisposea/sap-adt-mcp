# sap-adt-mcp

MCP (Model Context Protocol) server bridging Claude Code to SAP ABAP systems via the standard ADT (ABAP Development Tools) REST API. Lets Claude read and modify ABAP programs from outside the SAP system — no BTP, no plugin install on the SAP side.

## Tools exposed

| Tool | Purpose | Input |
|---|---|---|
| `sap_test_connection` | Verify credentials and connectivity to the SAP system | _none_ |
| `sap_read_source` | Read ABAP source of a program | `program_name` |
| `sap_write_source` | Write/update ABAP source on the SAP system | `program_name`, `source` |

## Install & run

```bash
git clone https://github.com/prudvisposea/sap-adt-mcp.git
cd sap-adt-mcp
npm install
npm run build
npm start
```

## Configuration (env vars)

| Var | Required | Default |
|---|---|---|
| `SAP_URL` | yes | — |
| `SAP_USER` | yes | — |
| `SAP_PASSWORD` | yes | — |
| `SAP_CLIENT` | no | `100` |
| `SAP_LANGUAGE` | no | `EN` |

The server exits with code 1 if any of `SAP_URL`, `SAP_USER`, `SAP_PASSWORD` is unset.

## Wiring into Claude Code

Add to your `.mcp.json`:

```json
{
  "mcpServers": {
    "sap-adt": {
      "command": "node",
      "args": ["/absolute/path/to/sap-adt-mcp/dist/index.js"],
      "env": {
        "SAP_URL": "https://your-sap-host:port",
        "SAP_USER": "YOUR_USER",
        "SAP_PASSWORD": "from-keyring-or-env",
        "SAP_CLIENT": "100"
      }
    }
  }
}
```

Do not commit `env` blocks containing real credentials — use a wrapper script or environment variable substitution.

## Stack

TypeScript · [`@modelcontextprotocol/sdk`](https://github.com/modelcontextprotocol/typescript-sdk) · `node-fetch`

## Related

[ZABAPilot](https://github.com/prudvisposea/zabapilot) — the **inside-SAP-GUI** counterpart to this outside-MCP approach (planning stage).

## License

MIT
