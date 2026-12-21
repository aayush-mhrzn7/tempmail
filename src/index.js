import PostalMime from 'postal-mime';

const MAX_SIZE = 5 * 1024 * 1024; // 5 MB
const TTL_MS = 24 * 60 * 60 * 1000; // mail is kept for 24 hours

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
  });

async function loadMessage(env, id) {
  const obj = await env.MAIL.get(id);
  return obj && PostalMime.parse(await obj.arrayBuffer());
}

export default {
  // Called by Cloudflare Email Routing (catch-all rule -> this Worker).
  async email(message, env) {
    if (message.rawSize > MAX_SIZE) return message.setReject('Message too large');

    const raw = await new Response(message.raw).arrayBuffer();
    const mail = await PostalMime.parse(raw);
    const id = crypto.randomUUID();

    await env.MAIL.put(id, raw);
    await env.DB.prepare(
      'INSERT INTO messages (id, address, sender, subject, received_at) VALUES (?, ?, ?, ?, ?)'
    )
      .bind(
        id,
        message.to.toLowerCase(),
        mail.from?.address || message.from,
        (mail.subject || '').slice(0, 500),
        Date.now()
      )
      .run();
  },

  async fetch(request, env) {
    const { pathname } = new URL(request.url);
    const parts = pathname.split('/').filter(Boolean).map(decodeURIComponent);
    if (request.method !== 'GET' || parts[0] !== 'api') return new Response('Not found', { status: 404 });

    // GET /api/config
    if (parts[1] === 'config') return json({ domain: env.DOMAIN, ttlMs: TTL_MS });

    // GET /api/inbox/:address
    if (parts[1] === 'inbox' && parts[2]) {
      const { results } = await env.DB.prepare(
        'SELECT id, sender, subject, received_at FROM messages WHERE address = ? ORDER BY received_at DESC LIMIT 50'
      )
        .bind(parts[2].toLowerCase())
        .all();
      return json(results);
    }

    // GET /api/message/:id
    if (parts[1] === 'message' && parts[2] && !parts[3]) {
      const mail = await loadMessage(env, parts[2]);
      if (!mail) return json({ error: 'Not found' }, 404);
      return json({
        from: mail.from,
        to: mail.to,
        subject: mail.subject,
        date: mail.date,
        text: mail.text,
        html: mail.html,
        attachments: mail.attachments.map((a) => ({
          filename: a.filename,
          mimeType: a.mimeType,
          size: a.content.byteLength,
        })),
      });
    }

    // GET /api/message/:id/attachment/:index
    if (parts[1] === 'message' && parts[3] === 'attachment') {
      const mail = await loadMessage(env, parts[2]);
      const att = mail?.attachments[Number(parts[4])];
      if (!att) return new Response('Not found', { status: 404 });
      // Always a download with a neutral type, so an HTML attachment can't run on our origin.
      return new Response(att.content, {
        headers: {
          'content-type': 'application/octet-stream',
          'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(att.filename || 'attachment')}`,
          'x-content-type-options': 'nosniff',
        },
      });
    }

    return json({ error: 'Not found' }, 404);
  },

  // Hourly cron: delete mail older than TTL from D1 and R2.
  async scheduled(_event, env) {
    const { results } = await env.DB.prepare('DELETE FROM messages WHERE received_at < ? RETURNING id')
      .bind(Date.now() - TTL_MS)
      .all();
    for (let i = 0; i < results.length; i += 1000) {
      await env.MAIL.delete(results.slice(i, i + 1000).map((r) => r.id));
    }
  },
};
