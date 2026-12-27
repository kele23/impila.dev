import { defineHandler, fromWebHandler } from "nitro/h3";
import { getRuntime } from "../../runtime-singleton";
import { handleOAuthToken } from "../../mcp/oauth-routes";

export default defineHandler(fromWebHandler(async (request) => handleOAuthToken(request, { runtime: getRuntime() })));
