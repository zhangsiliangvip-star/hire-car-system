import { NextResponse, type NextRequest } from "next/server";

const headers = {
  "Cache-Control": "no-store, max-age=0",
  "X-Robots-Tag": "noindex, nofollow",
};

const maintenancePage = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>系统维护中 | システムメンテナンス中</title>
  <style>
    body { margin: 0; background: #f5f7fb; color: #172033; font-family: system-ui, sans-serif; }
    main { max-width: 32rem; margin: 15vh auto; padding: 2rem; }
    h1, h2 { font-size: 1.5rem; }
    section + section { margin-top: 2rem; }
    p { line-height: 1.8; }
  </style>
</head>
<body>
  <main>
    <section lang="zh-CN">
      <h1>系统维护中</h1>
      <p>系统正在维护，请暂时停止操作。维护完成后，请刷新页面并重新登录。</p>
      <p>给您带来不便，敬请谅解。</p>
    </section>
    <section lang="ja">
      <h2>システムメンテナンス中</h2>
      <p>現在、システムのメンテナンスを行っております。操作をお控えください。メンテナンス終了後、ページを更新し、再度ログインしてください。</p>
      <p>ご不便をおかけいたしますが、ご理解のほどよろしくお願いいたします。</p>
    </section>
  </main>
</body>
</html>`;

export function proxy(request: NextRequest) {
  const pathname = request.nextUrl.pathname;
  if (pathname === "/api" || pathname.startsWith("/api/")) {
    return NextResponse.json(
      { error: "系统维护中，请稍后再试。" },
      { status: 503, headers },
    );
  }

  return new NextResponse(maintenancePage, {
    status: 503,
    headers: { ...headers, "Content-Type": "text/html; charset=utf-8" },
  });
}

export const config = {
  matcher: "/:path*",
};
