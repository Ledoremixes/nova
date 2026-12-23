import { calculateTeacherMonth } from '../src/lib/teacherMonth.js'
import { createClient } from '@supabase/supabase-js'

const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/

function createAdmin(url, key) {
  return createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } })
}

function fail(message, status = 400) {
  return Object.assign(new Error(message), { status })
}

async function requireNovaOperator(req) {
  const url = process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY
  if (!url || !key) throw fail('Configurazione server Nova mancante.', 503)

  const authorization = String(req.headers.authorization || '')
  if (!authorization.startsWith('Bearer ')) throw fail('Sessione Nova mancante.', 401)

  const nova = createAdmin(url, key)
  const { data, error } = await nova.auth.getUser(authorization.slice(7))
  if (error || !data?.user) throw fail('Sessione Nova non valida.', 401)

  let lookup = await nova.from('users').select('role,is_active').eq('id', data.user.id).maybeSingle()
  if (lookup.error) throw fail('Impossibile verificare i permessi Nova.', 503)
  if (!lookup.data && data.user.email) {
    lookup = await nova.from('users').select('role,is_active').eq('email', data.user.email).maybeSingle()
    if (lookup.error) throw fail('Impossibile verificare i permessi Nova.', 503)
  }
  const role = String(lookup.data?.role || '').toLowerCase()
  if (!['admin', 'user'].includes(role) || lookup.data?.is_active === false) {
    throw fail('Accesso non autorizzato.', 403)
  }
  return { nova, role }
}

function orchideaAdmin() {
  const novaUrl = process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL || ''
  const url = process.env.ORCHIDEA_SUPABASE_URL || process.env.VITE_ORCHIDEA_SUPABASE_URL || novaUrl
  const key = process.env.ORCHIDEA_SUPABASE_SERVICE_ROLE_KEY ||
    (url === novaUrl ? process.env.SUPABASE_SERVICE_ROLE_KEY : '')
  if (!url || !key) throw fail('Configurazione server Orchidea mancante.', 503)
  return createAdmin(url, key)
}

async function all(query) {
  const rows = []
  for (;;) {
    const { data, error, count } = await query().range(rows.length, rows.length + 499)
    if (error) throw error
    if (!Array.isArray(data) || count == null) throw fail('Lettura incompleta.', 503)
    rows.push(...data)
    if (rows.length === count) return rows
    if (!data.length || rows.length > count) throw fail('Dati cambiati durante la lettura.', 409)
  }
}

async function compute(nova, db, month) {
  const start = month + '-01'
  const end = new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5)), 0)).toISOString().slice(0, 10)
  const read = (client, table, columns, configure = q => q, key = 'id') =>
    all(() => configure(client.from(table).select(columns, { count: 'exact' })).order(key))
  const [teachers, courses, links, enrollments, history, payments, catalog, tokenRules, allocations] = await Promise.all([
    read(db, 'insegnanti', 'id,pagamento_tipo,percentuale_compenso,percentuale_default,compenso_fisso_mensile,compenso_default_mensile,compenso_orario'),
    read(db, 'corsi', 'id,nome,livello,disciplina,prezzo_mensile,giorno_settimana,ora_inizio,ora_fine'),
    read(db, 'insegnanti_corsi', 'id,insegnante_id,corso_id,attivo,percentuale_compenso'),
    read(db, 'iscrizioni_corsi', 'id,stato,tesseramento_id,corso_id,tariffa_mensile,quota_allievo_mensile,data_iscrizione,data_inizio,data_fine,rinnovo_attivo,created_at', q => q.order('created_at')),
    read(db, 'nova_package_pricing_history', 'id,enrollment_id,effective_from,quota_allievo_mensile', q => q.lte('effective_from', end)),
    read(db, 'pagamenti', 'id,tesseramento_id,corso_id,periodo,mese,scadenza,descrizione,importo,tipo,stato,nova_package_name,nova_package_type,nova_package_id,nova_coverage_complete,updated_at,created_at',
      q => q.or('periodo.eq.' + month + ',and(mese.gte.' + start + ',mese.lte.' + end + '),and(scadenza.gte.' + start + ',scadenza.lte.' + end + ')')),
    read(nova, 'lookup_options', 'id,label,value,sort_order,is_active', q => q.eq('section_key','pagamenti').eq('list_key','pacchetti_corsi').eq('is_active',true).order('sort_order').order('label')),
    read(nova, 'teacher_token_compensation_rules', 'course_id,include_tokens,effective_from', q => q, 'course_id'),
    read(db, 'nova_teacher_paid_courses', 'payment_id,corso_id,mese', q => q.eq('mese',month).order('payment_id'), 'corso_id'),
  ])
  if (!teachers.length || !courses.length || !links.length || !catalog.length || !enrollments.length) {
    throw fail('Dati incompleti. Nessun compenso modificato.', 409)
  }
  return calculateTeacherMonth({ month, teachers, courses, links, enrollments, history, payments, catalog, tokenRules, allocations })
}

const fields = 'teacher_id,mese,totale,breakdown,synced_at'
function verified(row) {
  const detail = row.breakdown
  if (!Array.isArray(detail) || !Number.isFinite(Number(row.totale)) || row.totale == null ||
      detail.some(d => d.compenso == null || !Number.isFinite(Number(d.compenso)) || d.compenso < 0) ||
      detail.reduce((n, d) => n + Math.round(100 * d.compenso), 0) !== Math.round(100 * row.totale)) {
    throw fail('Il dettaglio dei corsi non coincide con il totale.', 409)
  }
  return row
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'private, no-store')
  if (req.method !== 'POST') return res.status(405).json({ error: 'Metodo non consentito' })
  try {
    const { nova, role } = await requireNovaOperator(req)
    const month = String(req.body?.month || '')
    if (!MONTH.test(month)) throw fail('Mese non valido.')
    if (req.body?.payouts || !['read','sync'].includes(req.body?.action)) {
      throw fail('Ricarica Nova per aggiornare i compensi.', 409)
    }
    const db = orchideaAdmin()
    let rows, result
    if (req.body.action === 'sync') {
      if (role !== 'admin') throw fail('Sincronizzazione riservata agli amministratori.', 403)
      result = await compute(nova, db, month)
      const now = new Date().toISOString()
      const payload = result.summaries.map(item => verified({
        teacher_id: item.teacher_id, mese: month, totale: item.total, breakdown: item.breakdown, synced_at: now,
      }))
      const { data, error } = await db.from('nova_teacher_payout_snapshots')
        .upsert(payload, { onConflict: 'teacher_id,mese' }).select(fields)
      if (error) throw error
      if (data?.length !== payload.length) throw fail('Sincronizzazione incompleta.', 409)
      rows = data
    } else {
      rows = await all(() => db.from('nova_teacher_payout_snapshots')
        .select(fields, { count: 'exact' }).eq('mese', month).order('teacher_id'))
    }
    const payouts = rows.map(verified).map(row => {
      const info = result?.summaries.find(p => p.teacher_id === row.teacher_id)
      return { ...info, teacher_id: row.teacher_id, total: Number(row.totale),
        breakdown: row.breakdown, synced_at: row.synced_at,
        attributed_tuition: info?.attributed_tuition ?? row.breakdown.reduce((sum,c) => sum + Number(c.incasso_attribuito || 0), 0) }
    })
    return res.status(200).json({ ok: true, month, payouts, unmatched: result?.unmatched, retained: result?.retained })
  } catch (error) {
    console.error('nova-teacher-compensation-sync', error.code || error.status)
    const status = error.status || 500
    return res.status(status).json({ error: status < 500 ? error.message : 'Lettura compensi non riuscita. Riprova.' })
  }
}
