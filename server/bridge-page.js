// This page is served by the bridge even when the hub's HTML and assets are unavailable.
export const bridgePage = `<!doctype html>
<html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Reconnecting to the hub · app-ai</title>
<style>
  :root { color-scheme: light dark; font-family: system-ui, sans-serif; }
  main { max-width: 34rem; margin: 15vh auto; padding: 1.5rem; }
  button { font: inherit; margin-top: .5rem; padding: .4rem .8rem; }
</style>
<main>
  <h1>The laptop can’t reach the hub</h1>
  <p>The laptop bridge is running. Your inbox is still on the hub.</p>
  <p id="status" role="status">Checking the connection every two seconds. The inbox opens as soon as the hub answers.</p>
  <p>If this lasts, check that the hub is awake and the SSH tunnel is connected if you use one.</p>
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
      const response = await fetch('/api/health', { cache: 'no-store', signal: AbortSignal.timeout(2500) });
      if (response.ok && (await response.json()).ok) {
        document.getElementById('status').textContent = 'The hub is back. Opening the inbox…';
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
