import { createServerClient } from "@supabase/ssr";
import { NextResponse, type NextRequest } from "next/server";
import { getSupabaseConfig } from "@/lib/supabase/config";
import type { Database } from "@/lib/supabase/database.types";
import { isDriverPath, isDriverPwaEnabled } from "@/lib/driver/test-runtime";
import { sessionCookieName } from "@/lib/supabase/session";

export async function proxy(request: NextRequest) {
  if (process.env.NODE_ENV === "production") {
    const headers = { "Cache-Control": "no-store, max-age=0", "Retry-After": "3600" };
    if (request.nextUrl.pathname.startsWith("/api/")) {
      return NextResponse.json({ error: "系统维护中，请稍后再试。" }, { status: 503, headers });
    }
    return new NextResponse(
      `<!doctype html><html lang="zh"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>系统维护中</title><style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#f4f7fb;color:#18324a;font-family:system-ui,sans-serif}main{max-width:34rem;margin:1.5rem;padding:2rem;border-radius:1rem;background:white;box-shadow:0 10px 30px #18324a1a}h1{font-size:1.5rem}p{line-height:1.7}</style></head><body><main><h1>系统维护中</h1><p>系统正在更新，请暂时不要使用。维护完成后请刷新页面。</p><p>システムメンテナンス中です。完了後にページを再読み込みしてください。</p></main></body></html>`,
      { status: 503, headers: { ...headers, "Content-Type": "text/html; charset=utf-8" } },
    );
  }
  if (process.env.NODE_ENV === "development" && request.nextUrl.pathname === "/_next/hmr") {
    return NextResponse.next();
  }
  const { url, publishableKey } = getSupabaseConfig();
  const pathname = request.nextUrl.pathname;
  const sessionPath = pathname.startsWith("/auth/confirm")
    ? new URL(safeNextPath(request.nextUrl.searchParams.get("next")), request.url).pathname : pathname;
  let response = NextResponse.next({ request });
  const supabase = createServerClient<Database>(url, publishableKey, {
    cookieOptions: { name: sessionCookieName(url, isDriverPath(sessionPath) ? "driver" : "staff") },
    cookies: {
      getAll() {
        return request.cookies.getAll();
      },
      setAll(cookiesToSet, headers) {
        cookiesToSet.forEach(({ name, value }) => request.cookies.set(name, value));
        response = NextResponse.next({ request });
        cookiesToSet.forEach(({ name, value, options }) =>
          response.cookies.set(name, value, options),
        );
        Object.entries(headers).forEach(([name, value]) =>
          response.headers.set(name, value),
        );
      },
    },
  });

  const { data, error } = await supabase.auth.getClaims();
  if (error && error.name !== "AuthSessionMissingError") throw error;

  const isPublicRoute =
    pathname === "/login" ||
    pathname === "/forgot-password" ||
    pathname.startsWith("/auth/confirm") ||
    (pathname === "/driver/login" && isDriverPwaEnabled());

  if (data?.claims?.sub && (pathname === "/login" || (pathname === "/driver/login" && isDriverPwaEnabled()))) {
    const target = await signedInDestination(pathname);
    if (target) {
      const redirect = NextResponse.redirect(new URL(target, request.url));
      response.cookies.getAll().forEach((cookie) => redirect.cookies.set(cookie));
      redirect.headers.set("Cache-Control", "private, no-store, max-age=0");
      return redirect;
    }
  }

  // Skips the login form for an existing session; any failed role check falls back to showing the form.
  async function signedInDestination(loginPath: string) {
    if (!isDriverPwaEnabled()) return safeNextPath(request.nextUrl.searchParams.get("next"));
    if (loginPath === "/login") {
      const { data: isStaff, error: staffError } = await supabase.rpc("is_staff");
      return !staffError && isStaff === true ? safeNextPath(request.nextUrl.searchParams.get("next")) : null;
    }
    const { data: driver, error: driverError } = await supabase.rpc("driver_identity");
    return !driverError && driver?.length === 1 ? "/driver" : null;
  }

  if (!data?.claims?.sub && !isPublicRoute) {
    if (pathname.startsWith("/api/")) {
      return NextResponse.json(
        { error: "请先登录。" },
        {
          status: 401,
          headers: { "Cache-Control": "private, no-store, max-age=0" },
        },
      );
    }
    const loginUrl = new URL(
      isDriverPath(pathname) && isDriverPwaEnabled() ? "/driver/login" : "/login",
      request.url,
    );
    loginUrl.searchParams.set(
      "next",
      `${request.nextUrl.pathname}${request.nextUrl.search}`,
    );
    return NextResponse.redirect(loginUrl);
  }

  if (
    data?.claims?.sub &&
    isDriverPwaEnabled() &&
    !isPublicRoute &&
    !isDriverPath(pathname)
  ) {
    const { data: isStaff, error: staffError } = await supabase.rpc("is_staff");
    if (staffError) {
      console.error("Failed to verify test staff access.", { code: staffError.code });
      return NextResponse.json(
        { error: "无法核验账号权限，请稍后重试。" },
        { status: 503, headers: { "Cache-Control": "private, no-store, max-age=0", Vary: "Cookie" } },
      );
    }
    if (isStaff !== true) {
      return NextResponse.json(
        { error: "当前账号无权访问后台，请使用司机专属入口。" },
        { status: 403, headers: { "Cache-Control": "private, no-store, max-age=0", Vary: "Cookie" } },
      );
    }
  }

  return response;
}

function safeNextPath(value: string | null) {
  if (!value || !value.startsWith("/") || value.startsWith("//")) return "/";
  const origin = "http://localhost";
  const destination = new URL(value, origin);
  if (destination.origin !== origin || destination.pathname === "/login" || destination.pathname === "/driver/login") return "/";
  return `${destination.pathname}${destination.search}${destination.hash}`;
}

export const config = {
  matcher: "/:path*",
};
