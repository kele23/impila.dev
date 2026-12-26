import { defineHandler, fromWebHandler } from "nitro/h3";
import { handleMcpRequest } from "../mcp/handler";

/** Stateless Streamable HTTP MCP endpoint. Unknown methods are handled by the handler. */
export default defineHandler(fromWebHandler(async (request) => handleMcpRequest(request)));
