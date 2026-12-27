import { defineHandler, fromWebHandler } from "nitro/h3";
import { getRuntime } from "../../runtime-singleton";
import { handleOAuthAuthorize } from "../../mcp/oauth-routes";

export default defineHandler(fromWebHandler(async (request) => handleOAuthAuthorize(request, { runtime: getRuntime() })));
