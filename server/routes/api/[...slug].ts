import { createError, defineHandler } from "nitro/h3";

/** Unknown API paths must stay JSON 404s instead of falling back to the SPA HTML. */
export default defineHandler((event) => {
    throw createError({
        statusCode: 404,
        statusMessage: "API route not found",
        data: { path: event.url.pathname },
    });
});
