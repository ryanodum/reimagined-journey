import { signedIngressHeaders } from "../../../../../../../packages/contracts/src/ingress";

export async function GET(request: Request) {
  const path = "/v1/hub/brand/logo";
  const target = new URL(
    path,
    process.env.FSM_API_ORIGIN ?? "http://127.0.0.1:4000",
  );
  const query = new URL(request.url).searchParams;
  target.searchParams.set("tenant", query.get("tenant") ?? "");
  target.searchParams.set("v", query.get("v") ?? "");
  const response = await fetch(target, {
    headers: signedIngressHeaders(request.headers, "GET", path),
    redirect: "error",
    signal: AbortSignal.timeout(8000),
  });
  return new Response(response.body, {
    status: response.status,
    headers: {
      "content-type": response.ok ? "image/png" : "application/json",
      "cache-control": response.ok
        ? "public, max-age=3600, immutable"
        : "no-store",
      "x-content-type-options": "nosniff",
    },
  });
}
