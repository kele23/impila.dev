import { defineHandler, fromWebHandler } from "nitro/h3";
import { getRuntime } from "../../../../runtime-singleton";
import { buildCertStoreAclContext } from "../../../../services/cert-store";
import { handleCertStoreRequest } from "../../../../services/cert-store-api";
import { gatewayRouteFromRow } from "../../../../services/gateway";

/** Internal certificate store API for the local gateway container (bearer token, no browser session). */
async function handleCertStore(request: Request): Promise<Response> {
    const runtime = getRuntime();
    if (!runtime) {
        return new Response(JSON.stringify({ ok: false, error: "not_ready" }), {
            status: 503,
            headers: { "content-type": "application/json; charset=utf-8" },
        });
    }
    return handleCertStoreRequest(request, {
        token: runtime.nodeIdentityRepo.get()?.gateway_internal_token ?? null,
        certStore: runtime.certStore,
        acl: () => buildCertStoreAclContext(runtime.gatewayRoutes.list().map(gatewayRouteFromRow)),
    });
}

export default defineHandler(fromWebHandler(handleCertStore));
