import { defineHandler, fromWebHandler } from "nitro/h3";
import { getRuntime } from "../../runtime-singleton";
import { handleAuthorizationServerMetadata } from "../../mcp/oauth-routes";

export default defineHandler(fromWebHandler(async (request) => handleAuthorizationServerMetadata(request, { runtime: getRuntime() })));
