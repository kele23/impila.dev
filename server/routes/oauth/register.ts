import { defineHandler, fromWebHandler } from "nitro/h3";
import { getRuntime } from "../../runtime-singleton";
import { handleOAuthRegister } from "../../mcp/oauth-routes";

export default defineHandler(fromWebHandler(async (request) => handleOAuthRegister(request, { runtime: getRuntime() })));
