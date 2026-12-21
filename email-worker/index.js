// Cloudflare Email Routing (catch-all) -> this Worker -> POST to the FastAPI app.
const MAX_SIZE = 5 * 1024 * 1024; // 5 MB, same limit as the backend

export default {
  async email(message, env) {
    if (message.rawSize > MAX_SIZE) return message.setReject('Message too large');

    let res;
    try {
      res = await fetch(env.INGEST_URL, {
        method: 'POST',
        headers: {
          'x-ingest-secret': env.INGEST_SECRET,
          'x-mail-from': message.from,
          'x-rcpt-to': message.to,
        },
        body: await new Response(message.raw).arrayBuffer(),
      });
    } catch (err) {
      console.error('Backend unreachable', err);
    }
    // Only addresses someone is using get mail. Everything else bounces as an unknown mailbox.
    if (res?.status === 404) return message.setReject('No such mailbox');
    // The sender gets a bounce, e.g. when the app or the tunnel is not running.
    if (!res?.ok) message.setReject(`Temp mail backend unavailable (${res?.status ?? 'no response'})`);
  },
};
