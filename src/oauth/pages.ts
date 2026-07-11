export function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

export const PAGE_STYLE = `
  body { font-family: -apple-system, system-ui, sans-serif; background: #f4f4f5; color: #18181b;
         display: grid; place-items: center; min-height: 100vh; margin: 0; }
  .card { background: #fff; border-radius: 12px; padding: 2rem; max-width: 22rem; width: 90%;
          box-shadow: 0 4px 16px rgba(0,0,0,.08); }
  h1 { font-size: 1.15rem; margin: 0 0 .5rem; }
  p { font-size: .9rem; color: #52525b; line-height: 1.4; }
  input[type=password] { width: 100%; box-sizing: border-box; padding: .6rem; font-size: 1rem;
          border: 1px solid #d4d4d8; border-radius: 8px; margin: .75rem 0; }
  button { width: 100%; padding: .65rem; font-size: 1rem; border: 0; border-radius: 8px;
          background: #18181b; color: #fff; cursor: pointer; }
  .err { color: #dc2626; font-size: .85rem; }
  .ok { color: #16a34a; }
`;

export function passwordPage(options: {
  title: string;
  intro: string;
  action: string;
  hiddenFields?: Record<string, string | undefined>;
  error?: string | null;
  buttonLabel?: string;
}): string {
  const hidden = Object.entries(options.hiddenFields ?? {})
    .filter((entry): entry is [string, string] => !!entry[1])
    .map(([key, value]) => `<input type="hidden" name="${escapeHtml(key)}" value="${escapeHtml(value)}">`)
    .join('\n');
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(options.title)}</title><style>${PAGE_STYLE}</style></head><body>
<form class="card" method="post" action="${escapeHtml(options.action)}">
  <h1>${escapeHtml(options.title)}</h1>
  <p>${escapeHtml(options.intro)}</p>
  ${options.error ? `<p class="err">${escapeHtml(options.error)}</p>` : ''}
  ${hidden}
  <input type="password" name="password" placeholder="Setup password" autofocus required>
  <button type="submit">${escapeHtml(options.buttonLabel ?? 'Approve')}</button>
</form></body></html>`;
}

export function messagePage(title: string, message: string, ok = false): string {
  return `<!doctype html><html><head><meta charset="utf-8"><title>${escapeHtml(title)}</title>
<style>${PAGE_STYLE}</style></head><body><div class="card"><h1${ok ? ' class="ok"' : ''}>${escapeHtml(title)}</h1>
<p>${escapeHtml(message)}</p></div></body></html>`;
}
