/**
 * Canonical public site URL for links in emails, redirects, and metadata.
 * Prefers NEXT_PUBLIC_SITE_URL; falls back to the production domain so
 * Vercel's *.vercel.app deployment URL is never exposed to users.
 */
export function getSiteUrl(): string {
  const url =
    process.env.NEXT_PUBLIC_SITE_URL ||
    (process.env.NODE_ENV === "production" ? "https://eqb.info" : "http://localhost:3000");
  return url.replace(/\/+$/, "");
}
