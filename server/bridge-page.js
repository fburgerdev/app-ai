// This page is served by the bridge even when the hub's HTML and assets are unavailable.
const escape = text => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
export const bridgePage = (peerName, endpoint = '/api/health') => `<!doctype html>
<html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Reconnecting to ${escape(peerName)} · app-ai</title>
<style>
  :root { color-scheme: light dark; font-family: system-ui, sans-serif; }
  main { max-width: 34rem; margin: 15vh auto; padding: 1.5rem; }
  button { font: inherit; margin-top: .5rem; padding: .4rem .8rem; }
</style>
<main>
  <h1>Reconnecting to ${escape(peerName)}</h1>
  <p>${endpoint === '/api/health' ? `Your inbox is still on ${escape(peerName)}.` : 'Waiting for the device that owns the inbox.'}</p>
  <p id="status" role="status">The inbox opens once the connection is back.</p>
  <button type="button" id="retry">Check now</button>
</main>
<script>
  const retry = document.getElementById('retry');
  let timer;
  async function check() {
    if (retry.disabled) return;
    clearTimeout(timer);
    retry.disabled = true;
    try {
      const response = await fetch(${JSON.stringify(endpoint)}, { cache: 'no-store', signal: AbortSignal.timeout(2500) });
      if (response.ok && (await response.json()).ok) {
        document.getElementById('status').textContent = 'Opening the inbox…';
        location.reload();
        return;
      }
    } catch { /* The bridge or hub may be restarting. */ }
    retry.disabled = false;
    timer = setTimeout(check, 2000);
  }
  retry.addEventListener('click', check);
  timer = setTimeout(check, 1000);
</script>
</html>`;
