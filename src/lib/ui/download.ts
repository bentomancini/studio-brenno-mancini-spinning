// Downloads a same-origin private file (CSV/JSON) and saves it with the name
// the server sent. Errors are reported instead of saving an error page.
export class DownloadError extends Error { constructor(public status: number) { super(`DOWNLOAD_${status}`); } }

export function filenameFrom(disposition: string | null, fallback: string) {
  const match = disposition && /filename\*?=(?:UTF-8'')?"?([^";]+)"?/i.exec(disposition);
  return match ? decodeURIComponent(match[1]) : fallback;
}

export async function downloadFile(url: string, fallbackName: string): Promise<string> {
  let response: Response;
  try { response = await fetch(url, { credentials: 'same-origin', cache: 'no-store', signal: AbortSignal.timeout(30000) }); }
  catch { throw new DownloadError(0); }
  if (response.status === 401) window.dispatchEvent(new Event('studio:expired'));
  if (!response.ok) throw new DownloadError(response.status);
  const name = filenameFrom(response.headers.get('content-disposition'), fallbackName);
  const href = URL.createObjectURL(await response.blob());
  const link = document.createElement('a'); link.href = href; link.download = name; document.body.append(link); link.click(); link.remove();
  setTimeout(() => URL.revokeObjectURL(href), 10000);
  return name;
}
