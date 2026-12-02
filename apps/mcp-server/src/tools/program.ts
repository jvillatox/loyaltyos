import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

import type { LoyaltyOSClient } from "../client.js";
import { registerContract } from "../contracts.js";
import { mapAxiosError } from "../errors.js";

const programConfigGetInputSchema = z.object({});

const organizationScopeGetInputSchema = z.object({});

const webhooksListInputSchema = z.object({});

export async function organizationScopeGet(
  client: LoyaltyOSClient,
): Promise<{ content: { type: "text"; text: string }[] }> {
  try {
    const me = await client.get<{
      data: { organizationId: string | null; organizations: unknown; programId: string };
    }>("/api/v1/admin/me");
    return {
      content: [
        {
          type: "text" as const,
          text: JSON.stringify(
            {
              organizationId: me.data.organizationId,
              organizations: me.data.organizations,
              programId: me.data.programId,
            },
            null,
            2,
          ),
        },
      ],
    };
  } catch (error) {
    mapAxiosError(error);
  }
}

export function registerProgramTools(server: McpServer, client: LoyaltyOSClient): void {
  registerContract({
    name: "program_config_get",
    method: "GET",
    path: "/api/v1/admin/programs/:id",
    permission: "read",
    inputSchema: programConfigGetInputSchema,
  });
  server.tool(
    "program_config_get",
    "Get the current program configuration. Composes the admin's own program (via /admin/me), its details (/admin/programs/:id), and its tier list (/admin/tiers) into one result.",
    programConfigGetInputSchema.shape,
    async () => {
      try {
        const me = await client.get<{ data: { programId: string } }>("/api/v1/admin/me");
        const programId = me.data.programId;
        const [program, tiers] = await Promise.all([
          client.get(`/api/v1/admin/programs/${programId}`),
          client.get("/api/v1/admin/tiers"),
        ]);
        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify({ program, tiers }, null, 2),
            },
          ],
        };
      } catch (error) {
        mapAxiosError(error);
      }
    },
  );

  registerContract({
    name: "organization_scope_get",
    method: "GET",
    path: "/api/v1/admin/me",
    permission: "read",
    inputSchema: organizationScopeGetInputSchema,
  });
  server.tool(
    "organization_scope_get",
    "Read the authenticated admin's active organization and program scope (via /admin/me).",
    organizationScopeGetInputSchema.shape,
    async () => organizationScopeGet(client),
  );

  registerContract({
    name: "webhooks_list",
    method: "GET",
    path: "/api/v1/admin/webhooks",
    permission: "webhooks.manage",
    inputSchema: webhooksListInputSchema,
  });
  server.tool(
    "webhooks_list",
    "List configured webhooks for the loyalty program.",
    webhooksListInputSchema.shape,
    async () => {
      try {
        const result = await client.get("/api/v1/admin/webhooks");
        return { content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }] };
      } catch (error) {
        mapAxiosError(error);
      }
    },
  );
}
