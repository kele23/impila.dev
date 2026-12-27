import { defineHandler, fromWebHandler } from "nitro/h3";
import { getRuntime } from "../../runtime-singleton";
import { handleOAuthRevoke } from "../../mcp/oauth-routes";

export default defineHandler(fromWebHandler(async (request) => handleOAuthRevoke(request, { runtime: getRuntime() })));
