import { defineHandler, fromWebHandler } from "nitro/h3";
import { getRuntime } from "../../../runtime-singleton";
import { handleProtectedResourceMetadata } from "../../../mcp/oauth-routes";

export default defineHandler(fromWebHandler(async (request) => handleProtectedResourceMetadata(request, { runtime: getRuntime() })));
