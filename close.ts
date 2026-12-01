/** Reading why a connection closed. */

export const LOGGED_OUT = 401;
/** WhatsApp refuses the WA Web version we announce. */
export const VERSION_REFUSED = 405;
export const RESTART_REQUIRED = 515;

/** The HTTP-like code Baileys puts on a close (a Boom error's `output.statusCode`). */
export function statusOf(error: unknown): number | null {
  const found = error as { output?: { statusCode?: unknown }; statusCode?: unknown } | null;
  const code = found?.output?.statusCode ?? found?.statusCode;
  return typeof code === "number" ? code : null;
}

export const messageOf = (caught: unknown): string =>
  caught instanceof Error ? caught.message : String(caught);

/** What the log says about a close: its code and a short message, null for what is not known. */
export const closeFields = (error: unknown) => ({
  code: statusOf(error),
  message: error === undefined ? null : messageOf(error).slice(0, 200),
});
