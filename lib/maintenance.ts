export function isMaintenanceEnabled(value: string | undefined) {
  return value === "true";
}

export function maintenanceResponse(pathname: string) {
  const headers = { "Cache-Control": "no-store, max-age=0", "Retry-After": "300" };
  if (pathname === "/api" || pathname.startsWith("/api/")) {
    return { status: 503, headers, body: { error: "系统维护中，请稍后再试。" }, html: false as const };
  }
  return {
    status: 503, headers, html: true as const,
    body: `<!doctype html><html lang="zh"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>系统维护中</title><style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#f4f7fb;color:#18324a;font-family:system-ui,sans-serif}main{max-width:34rem;margin:1.5rem;padding:2rem;border-radius:1rem;background:white;box-shadow:0 10px 30px #18324a1a}h1{font-size:1.5rem}p{line-height:1.7}</style></head><body><main><h1>系统维护中</h1><p>系统正在更新，请暂时不要使用。维护完成后请刷新页面。</p><p>システムメンテナンス中です。完了後にページを再読み込みしてください。</p></main></body></html>`,
  };
}
