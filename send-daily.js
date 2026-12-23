const { createClient } = require('@supabase/supabase-js');
const webpush = require('web-push');

const {
  SUPABASE_URL,
  SUPABASE_SECRET_KEY,
  VAPID_PUBLIC_KEY,
  VAPID_PRIVATE_KEY,
  EVENT_NAME,
  MANUAL_MODE
} = process.env;

if (!SUPABASE_URL || !SUPABASE_SECRET_KEY || !VAPID_PUBLIC_KEY || !VAPID_PRIVATE_KEY) {
  console.error('Variables secrètes manquantes dans GitHub Actions.');
  process.exit(1);
}

const now = new Date();
const parisHour = Number(
  new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/Paris',
    hour: '2-digit',
    hour12: false
  }).format(now)
);

// Détermine s'il s'agit de l'envoi du matin (8h) ou du rappel du soir (22h)
let mode = MANUAL_MODE || 'morning';
if (EVENT_NAME === 'schedule') {
  if (parisHour === 8) {
    mode = 'morning';
  } else if (parisHour === 22) {
    mode = 'reminder';
  } else {
    console.log(`Il est ${parisHour}h à Paris (ni 8h ni 22h). Envoi ignoré.`);
    process.exit(0);
  }
}

const parisDate = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Europe/Paris'
}).format(now);

const db = createClient(SUPABASE_URL, SUPABASE_SECRET_KEY);
webpush.setVapidDetails('mailto:daily@example.com', VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY);

async function sendPushToAll(payloadObj) {
  const { data: subs, error: subErr } = await db
    .from('push_subscriptions')
    .select('*');

  if (subErr) throw subErr;
  if (!subs || subs.length === 0) {
    console.log('Aucun appareil trouvé dans push_subscriptions.');
    return;
  }

  const payload = JSON.stringify(payloadObj);
  let sentCount = 0;

  for (const sub of subs) {
    try {
      await webpush.sendNotification(
        {
          endpoint: sub.endpoint,
          keys: { p256dh: sub.p256dh, auth: sub.auth }
        },
        payload
      );
      sentCount++;
    } catch (err) {
      console.error('Erreur envoi push :', err.statusCode, err.body || err.message);
      if (err.statusCode === 404 || err.statusCode === 410) {
        await db.from('push_subscriptions').delete().eq('id', sub.id);
        console.log(`Abonnement expiré supprimé (id=${sub.id}).`);
      }
    }
  }

  console.log(`Terminé (${mode}) : ${sentCount}/${subs.length} notification(s) envoyée(s).`);
}

async function main() {
  let { data: todayLog, error: logErr } = await db
    .from('daily_logs')
    .select('*')
    .eq('challenge_date', parisDate)
    .maybeSingle();

  if (logErr) throw logErr;

  // MODE RAPPEL (22h30) : envoie uniquement si le défi est encore "pending"
  if (mode === 'reminder') {
    if (!todayLog) {
      console.log(`Aucun défi trouvé pour ${parisDate}. Rappel ignoré.`);
      return;
    }
    if (todayLog.status !== 'pending') {
      console.log(`Défi du ${parisDate} déjà complété (${todayLog.status}). Aucun rappel envoyé.`);
      return;
    }

    await sendPushToAll({
      title: '🌙 Rappel · Défi du jour',
      body: `Tu n'as pas encore noté ton défi : "${todayLog.title}". Pense à le compléter !`
    });
    return;
  }

  // MODE MATIN (8h30) : crée le défi s'il n'existe pas encore et envoie la notif
  if (!todayLog) {
    const { data: pool, error: poolErr } = await db
      .from('challenge_pool')
      .select('*')
      .eq('active', true);

    if (poolErr) throw poolErr;
    if (!pool || pool.length === 0) {
      console.log('Aucun défi actif dans challenge_pool.');
      return;
    }

    const { data: recentLogs } = await db
      .from('daily_logs')
      .select('challenge_id')
      .order('challenge_date', { ascending: false })
      .limit(14);

    const recentIds = (recentLogs || []).map((l) => l.challenge_id);
    let candidates = pool.filter((c) => !recentIds.includes(c.id));
    if (candidates.length === 0) candidates = pool;

    const picked = candidates[Math.floor(Math.random() * candidates.length)];

    const { data: inserted, error: insertErr } = await db
      .from('daily_logs')
      .insert({
        challenge_date: parisDate,
        challenge_id: picked.id,
        title: picked.title,
        category: picked.category,
        status: 'pending',
        note: ''
      })
      .select()
      .single();

    if (insertErr) throw insertErr;
    todayLog = inserted;
    console.log(`Nouveau défi créé pour ${parisDate} : ${todayLog.title}`);
  } else {
    console.log(`Défi déjà présent pour ${parisDate} : ${todayLog.title}`);
  }

  await sendPushToAll({
    title: `⚡ Défi du jour · ${todayLog.category}`,
    body: todayLog.title
  });
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
