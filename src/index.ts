#!/usr/bin/env node

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { readFileSync } from "fs";
import { AdtClient } from "./adt-client.js";

// ── Configuration ────────────────────────────────────────────────────

function getConfig() {
  const url = process.env.SAP_URL;
  const username = process.env.SAP_USER;
  const password = process.env.SAP_PASSWORD;
  const client = process.env.SAP_CLIENT || "100";
  const language = process.env.SAP_LANGUAGE || "EN";

  if (!url || !username || !password) {
    console.error(
      "Missing required environment variables: SAP_URL, SAP_USER, SAP_PASSWORD"
    );
    process.exit(1);
  }

  // Default deny: writes only when the value is exactly "true".
  const allowWrites = process.env.SAP_ALLOW_WRITES === "true";

  // Optional corporate CA (PEM file). Added to the trusted roots for this server only; never disables verification.
  let ca: string | undefined;
  if (process.env.SAP_CA_FILE) {
    try {
      ca = readFileSync(process.env.SAP_CA_FILE, "utf8");
    } catch {
      console.error("SAP_CA_FILE is set but cannot be read.");
      process.exit(1);
    }
  }

  return { url, username, password, client, language, allowWrites, ca };
}

// ── Server Setup ─────────────────────────────────────────────────────

const server = new McpServer({
  name: "sap-adt",
  version: "1.0.0",
});

const config = getConfig();
const adt = new AdtClient(config);

// Write-capable tools are not even registered unless writes are enabled (the client also blocks them).
const registerWriteTool: typeof server.tool = config.allowWrites
  ? server.tool.bind(server)
  : ((() => undefined) as unknown as typeof server.tool);
if (!config.allowWrites) {
  console.error("sap-adt: read-only mode (SAP_ALLOW_WRITES is not 'true'); write tools are not registered.");
}

// ── Tool: Test Connection ────────────────────────────────────────────

server.tool(
  "sap_test_connection",
  "Test the connection to the SAP system and verify credentials",
  {},
  async () => {
    try {
      const result = await adt.testConnection();
      return { content: [{ type: "text", text: result }] };
    } catch (err: any) {
      return { content: [{ type: "text", text: `Error: ${err.message}` }], isError: true };
    }
  }
);

// ── Tool: Read Source ────────────────────────────────────────────────

server.tool(
  "sap_read_source",
  "Read the ABAP source code of a program from the SAP system",
  {
    program_name: z
      .string()
      .describe("ABAP program name (e.g., ZREP_SALES_OVERVIEW)"),
  },
  async ({ program_name }) => {
    try {
      const source = await adt.readSource(program_name);
      return {
        content: [
          {
            type: "text",
            text: `Source code of ${program_name.toUpperCase()}:\n\n${source}`,
          },
        ],
      };
    } catch (err: any) {
      return { content: [{ type: "text", text: `Error: ${err.message}` }], isError: true };
    }
  }
);

// ── Tool: Write Source ───────────────────────────────────────────────

registerWriteTool(
  "sap_write_source",
  "Write/push ABAP source code to an existing program in SAP. Handles locking and unlocking automatically.",
  {
    program_name: z
      .string()
      .describe("ABAP program name (e.g., ZREP_SALES_OVERVIEW)"),
    source_code: z
      .string()
      .describe("The complete ABAP source code to write"),
  },
  async ({ program_name, source_code }) => {
    try {
      const result = await adt.writeSource(program_name, source_code);
      return { content: [{ type: "text", text: result }] };
    } catch (err: any) {
      return { content: [{ type: "text", text: `Error: ${err.message}` }], isError: true };
    }
  }
);

// ── Tool: Activate Program ───────────────────────────────────────────

registerWriteTool(
  "sap_activate",
  "Activate an ABAP program in the SAP system",
  {
    program_name: z
      .string()
      .describe("ABAP program name to activate (e.g., ZREP_SALES_OVERVIEW)"),
  },
  async ({ program_name }) => {
    try {
      const result = await adt.activateProgram(program_name);
      return { content: [{ type: "text", text: result }] };
    } catch (err: any) {
      return { content: [{ type: "text", text: `Error: ${err.message}` }], isError: true };
    }
  }
);

// ── Tool: Create Program ─────────────────────────────────────────────

registerWriteTool(
  "sap_create_program",
  "Create a new ABAP program in the SAP system under a specified package",
  {
    program_name: z
      .string()
      .describe("New program name (e.g., ZREP_MATERIAL_LIST)"),
    description: z
      .string()
      .describe("Short description of the program"),
    package_name: z
      .string()
      .default("$TMP")
      .describe("Package name (default: $TMP for local objects)"),
  },
  async ({ program_name, description, package_name }) => {
    try {
      const result = await adt.createProgram(
        program_name,
        description,
        package_name
      );
      return { content: [{ type: "text", text: result }] };
    } catch (err: any) {
      return { content: [{ type: "text", text: `Error: ${err.message}` }], isError: true };
    }
  }
);

// ── Tool: Search Objects ─────────────────────────────────────────────

server.tool(
  "sap_search",
  "Search for ABAP objects (programs, classes, tables, etc.) in the SAP system by name",
  {
    query: z
      .string()
      .describe("Search query — supports wildcards (e.g., Z*SALES*, CL_ABAP*)"),
    max_results: z
      .number()
      .default(20)
      .describe("Maximum number of results (default: 20)"),
  },
  async ({ query, max_results }) => {
    try {
      const result = await adt.searchObject(query, max_results);
      return { content: [{ type: "text", text: result }] };
    } catch (err: any) {
      return { content: [{ type: "text", text: `Error: ${err.message}` }], isError: true };
    }
  }
);

// ── Tool: List Package ───────────────────────────────────────────────

server.tool(
  "sap_list_package",
  "List all objects inside a SAP package (e.g., $TMP, ZPACKAGE)",
  {
    package_name: z
      .string()
      .describe("Package name (e.g., $TMP)"),
  },
  async ({ package_name }) => {
    try {
      const result = await adt.listPackage(package_name);
      return { content: [{ type: "text", text: result }] };
    } catch (err: any) {
      return { content: [{ type: "text", text: `Error: ${err.message}` }], isError: true };
    }
  }
);

// ── Tool: Full Deploy (Create + Write + Activate) ────────────────────

registerWriteTool(
  "sap_deploy_program",
  "Full deployment: create a new ABAP program, write source code, and activate it in one step",
  {
    program_name: z
      .string()
      .describe("Program name (e.g., ZREP_NEW_REPORT)"),
    description: z
      .string()
      .describe("Short description of the program"),
    source_code: z
      .string()
      .describe("Complete ABAP source code"),
    package_name: z
      .string()
      .default("$TMP")
      .describe("Package name (default: $TMP)"),
  },
  async ({ program_name, description, source_code, package_name }) => {
    const steps: string[] = [];
    try {
      // Step 1: Create
      const createResult = await adt.createProgram(
        program_name,
        description,
        package_name
      );
      steps.push(`1. ${createResult}`);

      // Step 2: Write source
      const writeResult = await adt.writeSource(program_name, source_code);
      steps.push(`2. ${writeResult}`);

      // Step 3: Activate
      const activateResult = await adt.activateProgram(program_name);
      steps.push(`3. ${activateResult}`);

      return {
        content: [
          {
            type: "text",
            text: `Deployment complete:\n${steps.join("\n")}`,
          },
        ],
      };
    } catch (err: any) {
      steps.push(`ERROR: ${err.message}`);
      return {
        content: [
          {
            type: "text",
            text: `Deployment failed at step ${steps.length + 1}:\n${steps.join("\n")}`,
          },
        ],
        isError: true,
      };
    }
  }
);

// ── Start Server ─────────────────────────────────────────────────────

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  console.error("Server failed to start:", err);
  process.exit(1);
});
