import { createClient } from '@supabase/supabase-js'

function json(res, status, payload) {
  res.status(status).json(payload)
}

function client(url, key) {
  return createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } })
}

async function requireNovaOperator(req) {
  const novaUrl = process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL || ''
  const novaKey = process.env.SUPABASE_SERVICE_ROLE_KEY || ''
  if (!novaUrl || !novaKey) {
    throw Object.assign(new Error('Configurazione server Nova incompleta.'), { status: 503 })
  }

  const nova = client(novaUrl, novaKey)
  const auth = String(req.headers.authorization || '')
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : ''
  if (!token) throw Object.assign(new Error('Sessione Nova mancante.'), { status: 401 })

  const { data, error } = await nova.auth.getUser(token)
  if (error || !data?.user) throw Object.assign(new Error('Sessione Nova non valida.'), { status: 401 })

  let { data: profile } = await nova
    .from('users')
    .select('role,is_active,email')
    .eq('id', data.user.id)
    .maybeSingle()

  if (!profile && data.user.email) {
    profile = (await nova
      .from('users')
      .select('role,is_active,email')
      .ilike('email', data.user.email)
      .maybeSingle()).data
  }

  const role = String(profile?.role || '').trim().toLowerCase()
  if (!profile || !['admin', 'user'].includes(role) || profile.is_active === false) {
    throw Object.assign(new Error('Operazione non consentita a questo utente.'), { status: 403 })
  }

  return { user: data.user, role }
}

function orchideaAdminClient() {
  const novaUrl = process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL || ''
  const orchideaUrl = process.env.ORCHIDEA_SUPABASE_URL || process.env.VITE_ORCHIDEA_SUPABASE_URL || novaUrl
  const dedicatedKey = process.env.ORCHIDEA_SUPABASE_SERVICE_ROLE_KEY || ''
  const sharedNovaKey = process.env.SUPABASE_SERVICE_ROLE_KEY || ''
  const orchideaKey = dedicatedKey || (orchideaUrl && orchideaUrl === novaUrl ? sharedNovaKey : '')

  if (!orchideaUrl || !orchideaKey) {
    throw Object.assign(new Error('Configurazione server Orchidea incompleta.'), { status: 503 })
  }

  return client(orchideaUrl, orchideaKey)
}


const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const PAYMENT_COLUMNS = new Set([
  'id','tesseramento_id','descrizione','importo','periodo','scadenza','stato','metodo','pagato_il',
  'sumup_checkout_id','sumup_payment_url','created_at','corso_id','iscrizione_id','tipo_quota',
  'billing_cycle','periodo_inizio','periodo_fine','copertura_mesi','note','updated_at',
  'pacchetto_id','pacchetto_nome','pacchetto_totale_mensile','quota_pacchetto_percentuale',
  'tipo','mese','data_pagamento','nova_package_id','nova_package_name','nova_package_type',
  'nova_package_total','nova_package_duration_months','nova_payment_group_id',
  'nova_coverage_from','nova_coverage_to','nova_coverage_complete','nova_cash_amount'
])
const FILTER_COLUMNS = new Set(['id','tesseramento_id','periodo','tipo','mese','scadenza','created_at','updated_at','stato'])
const allowedOr = /^periodo\.eq\.\d{4}-\d{2},and\(mese\.gte\.\d{4}-\d{2}-\d{2},mese\.lte\.\d{4}-\d{2}-\d{2}\),and\(scadenza\.gte\.\d{4}-\d{2}-\d{2},scadenza\.lte\.\d{4}-\d{2}-\d{2}\)$/
function badPaymentRequest(message) {
  throw Object.assign(new Error(message), { status: 400 })
}
async function handlePaymentGateway(req, res, orchidea) {
  const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {}
  const operation = String(body.operation || '').trim()
  if (!['select', 'insert', 'update', 'delete'].includes(operation)) badPaymentRequest('Operazione non valida.')
  const payload = body.payload
  const filters = Array.isArray(body.filters) ? body.filters : []
  if (filters.length > 8) badPaymentRequest('Troppi filtri.')
  const select = String(body.columns || '*').trim()
  if (select !== '*' && (!/^[a-z_]+(?:,\s*[a-z_]+)*$/.test(select) || select.split(',').some(col => !PAYMENT_COLUMNS.has(col.trim())))) {
    badPaymentRequest('Selezione campi non valida.')
  }
  if (JSON.stringify(body).length > 70000) badPaymentRequest('Richiesta troppo grande.')
  const cleanPayload = value => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) badPaymentRequest('Dati pagamento non validi.')
    if (Object.keys(value).some(col => !PAYMENT_COLUMNS.has(col))) badPaymentRequest('Campi pagamento non consentiti.')
    return value
  }
  let query
  if (operation === 'select') {
    query = orchidea.from('pagamenti').select(select)
  } else if (operation === 'insert') {
    const rows = Array.isArray(payload) ? payload : [payload]
    if (!rows.length || rows.length > 20) badPaymentRequest('Numero pagamenti non valido.')
    for (const row of rows) {
      cleanPayload(row)
      if (!UUID_RE.test(row.tesseramento_id || '')) badPaymentRequest('Tesserato non valido.')
    }
    query = orchidea.from('pagamenti').insert(rows)
    if (body.returning) query = query.select(select)
  } else {
    const ids = filters.filter(f => f?.op === 'eq' && f?.column === 'id')
    if (ids.length !== 1 || !UUID_RE.test(String(ids[0]?.value || ''))) {
      badPaymentRequest('Per modificare o eliminare un pagamento è richiesto il suo ID.')
    }
    if (operation === 'update') {
      query = orchidea.from('pagamenti').update(cleanPayload(payload))
    } else {
      query = orchidea.from('pagamenti').delete()
    }
    if (body.returning) query = query.select(select)
  }
  for (const f of filters) {
    if (!f || typeof f !== 'object') badPaymentRequest('Filtro mancante.')
    if (f.op === 'or') {
      if (operation !== 'select' || !allowedOr.test(String(f.value || ''))) badPaymentRequest('Filtro temporale non valido.')
      query = query.or(f.value)
    } else if (f.op === 'in') {
      if (!FILTER_COLUMNS.has(f.column) || !Array.isArray(f.value) || f.value.length > 24 || f.value.some(v => typeof v !== 'string' || v.length > 80)) badPaymentRequest('Filtro elenco non valido.')
      query = query.in(f.column, f.value)
    } else if (f.op === 'eq' || f.op === 'gte' || f.op === 'lte') {
      if (!FILTER_COLUMNS.has(f.column) || !['string','number','boolean'].includes(typeof f.value) || String(f.value).length > 100) badPaymentRequest('Filtro non valido.')
      query = query[f.op](f.column, f.value)
    } else {
      badPaymentRequest('Operatore filtro non consentito.')
    }
  }
  if (body.order) {
    if (operation !== 'select' || !FILTER_COLUMNS.has(body.order.column)) badPaymentRequest('Ordinamento non valido.')
    query = query.order(body.order.column, { ascending: body.order.ascending !== false, nullsFirst: body.order.nullsFirst === true })
  }
  if (body.limit) {
    if (operation !== 'select' || !Number.isInteger(body.limit) || body.limit > 20000 || body.limit < 1) badPaymentRequest('Limite non valido.')
    query = query.limit(body.limit)
  }
  if (body.single === 'single') query = query.single()
  else if (body.single === 'maybeSingle') query = query.maybeSingle()
  const { data, error } = await query
  if (error) {
    console.error('nova payments gateway DB error', error.code)
    return json(res, 409, { ok:false, code:error.code || '', error:error.message || 'Errore database.' })
  }
  res.setHeader('Cache-Control', 'no-store')
  return json(res, 200, { ok:true, data: data ?? null })
}


// Rest API bridge: the browser authenticates against Nova, then only the
// trusted server connects to the dedicated Orchidea database.
// No arbitrary destination URL or service-role key is accepted from clients.
const ORCHIDEA_REST_TABLES = new Set([
  'tesseramenti', 'pagamenti', 'iscrizioni_corsi', 'corsi',
  'insegnanti_corsi', 'nova_package_pricing_history'
])
const ORCHIDEA_REST_RPCS = new Set([
  'nova_create_corso', 'nova_update_corso', 'nova_delete_corso',
  'nova_corsi_list', 'nova_corso_partecipanti', 'nova_iscrivi_allievo_corso',
  'nova_rimuovi_iscrizione_corso', 'nova_aggiorna_quota_iscrizione',
  'nova_assegna_corso_insegnante', 'nova_rimuovi_corso_insegnante',
  'nova_pagamenti_allievi_mese', 'nova_set_pagamento_allievo_mese',
  'nova_tesseramenti_list', 'nova_tesseramento_details',
  'nova_update_tesseramento'
])
const REST_ALLOWED_METHODS = new Set(['GET','HEAD','POST','PATCH','DELETE'])
export function validateOrchideaBridgeRoute(path, method) {
  if (typeof path !== 'string' || path.length > 3000 ||
      !REST_ALLOWED_METHODS.has(method) ||
      !/^\/rest\/v1\/(?:[a-z][a-z0-9_]*|rpc\/[a-z][a-z0-9_]*)(?:\?[^#]*)?$/.test(path)) return false
  const name = path.split('?')[0].slice('/rest/v1/'.length)
  if (name.startsWith('rpc/')) {
    return (method === 'GET' || method === 'POST') && ORCHIDEA_REST_RPCS.has(name.slice(4))
  }
  if (!ORCHIDEA_REST_TABLES.has(name)) return false
  // Payments must use the dedicated ID-validated gateway for mutations.
  if (name === 'pagamenti') return method === 'GET' || method === 'HEAD'
  // Tesseramenti must never be deleted or batch-created through the generic
  // transport; new registrations go through the dedicated server API.
  if (name === 'tesseramenti') return ['GET', 'HEAD', 'PATCH'].includes(method)
  return true
}
const REST_HEADERS = ['accept', 'content-type', 'prefer', 'range', 'accept-profile', 'content-profile', 'if-match', 'if-none-match']
async function handleOrchideaPostgrestBridge(req, res) {
  const details = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {}
  const path = String(details.path || '')
  const method = String(details.httpMethod || '').toUpperCase()
  if (!validateOrchideaBridgeRoute(path, method)) {
    return json(res, 403, { message: 'Percorso REST Orchidea non autorizzato.' })
  }
  const outgoingBody = details.rawBody
  if (outgoingBody != null && (typeof outgoingBody !== 'string' || outgoingBody.length > 900000 || !['POST','PATCH','DELETE'].includes(method))) {
    return json(res, 413, { message: 'Richiesta non valida o troppo grande.' })
  }
  if (typeof details.headers !== 'object' || details.headers === null || Array.isArray(details.headers)) {
    return json(res, 400, { message: 'Intestazioni non valide.' })
  }
  const configUrl = String(process.env.ORCHIDEA_SUPABASE_URL || process.env.VITE_ORCHIDEA_SUPABASE_URL || process.env.SUPABASE_URL || '').trim().replace(/\/$/, '')
  const key = String(process.env.ORCHIDEA_SUPABASE_SERVICE_ROLE_KEY ||
      (configUrl === String(process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL || '').replace(/\/$/, '') ? process.env.SUPABASE_SERVICE_ROLE_KEY : '') || '').trim()
  if (!/^https:\/\//.test(configUrl) || !key) {
    throw Object.assign(new Error('Servizio Orchidea non configurato.'), { status: 503 })
  }
  const headers = { apikey: key, Authorization: 'Bearer ' + key }
  for (const name of REST_HEADERS) {
    const value = details.headers[name]
    if (value != null && typeof value === 'string' && value.length <= 250) headers[name] = value
  }
  // Do not allow the caller to set auth/admin roles, request host, profile
  // schemas, JWTs, or service-role privileges. Only public PostgREST.
  if (headers['accept-profile'] && headers['accept-profile'] !== 'public' ||
      headers['content-profile'] && headers['content-profile'] !== 'public') {
    return json(res, 403, { message: 'Schema non autorizzato.' })
  }
  const upstream = await fetch(configUrl + path, {
    method, headers,
    body: outgoingBody === undefined ? undefined : outgoingBody,
    redirect: 'error',
    signal: AbortSignal.timeout(20000),
  })
  res.setHeader('Cache-Control','no-store')
  for (const name of ['content-type','content-range','range-unit']) {
    const value = upstream.headers.get(name)
    if (value) res.setHeader(name, value)
  }
  const data = await upstream.text()
  if (data.length > 4000000) {
    return json(res, 502, { message: 'Risposta Orchidea troppo grande; ripetere con paginazione.' })
  }
  return res.status(upstream.status).send(data)
}


const TEACHER_WRITABLE_FIELDS = new Set([
  'nome','email','telefono','bio','corsi','foto_url','foto_path','attivo',
  'pagamento_tipo','compenso_fisso_mensile','percentuale_compenso','compenso_orario',
  'codice_fiscale','data_nascita','luogo_nascita','provincia_nascita',
  'comune_residenza','provincia_residenza','indirizzo_residenza','cap_residenza',
  'iban','intestatario_iban','contratto_data_inizio','contratto_data_fine',
  'contratto_ruolo','contratto_disciplina','contratto_mansioni','contratto_sede',
  'contratto_giorni_turni','contratto_fasce_orarie','contratto_ore_stimate',
  'contratto_preavviso_giorni','contratto_periodicita_compenso',
  'contratto_compenso_lordo_netto','contratto_descrizione_compenso',
  'contratto_luogo_firma','contratto_foro',
])
const TEACHER_NUMERIC_FIELDS = new Set([
  'compenso_fisso_mensile','percentuale_compenso','compenso_orario','contratto_preavviso_giorni',
])
const TEACHER_DATE_FIELDS = new Set(['data_nascita','contratto_data_inizio','contratto_data_fine'])
const teacherFail = (message, status = 400) => Object.assign(new Error(message), { status })

function cleanTeacherAdminPayload(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw teacherFail('Dati insegnante non validi.')
  const cleaned = {}
  for (const [field, value] of Object.entries(input)) {
    if (!TEACHER_WRITABLE_FIELDS.has(field)) throw teacherFail('Campo non modificabile: ' + field)
    if (TEACHER_NUMERIC_FIELDS.has(field)) {
      if (value === null || value === '') { cleaned[field] = null; continue }
      const number = Number(value)
      if (!Number.isFinite(number) || number < 0 || number > 10000000) throw teacherFail('Importo non valido: ' + field)
      if (field === 'contratto_preavviso_giorni' && !Number.isInteger(number)) throw teacherFail('Giorni di preavviso non validi.')
      cleaned[field] = number
    } else if (field === 'attivo') {
      if (typeof value !== 'boolean') throw teacherFail('Stato insegnante non valido.')
      cleaned[field] = value
    } else if (TEACHER_DATE_FIELDS.has(field)) {
      if (value != null && value !== '' && (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value))) {
        throw teacherFail('Data non valida: ' + field)
      }
      cleaned[field] = value || null
    } else {
      if (value !== null && typeof value !== 'string') throw teacherFail('Testo non valido: ' + field)
      if (value && value.length > (field === 'bio' ? 10000 : 4000)) throw teacherFail('Testo troppo lungo: ' + field)
      cleaned[field] = value
    }
  }
  if (!Object.keys(cleaned).length) throw teacherFail('Nessuna modifica da applicare.')
  if (Object.hasOwn(cleaned, 'nome') && !String(cleaned.nome || '').trim()) throw teacherFail('Il nome insegnante è obbligatorio.')
  return cleaned
}

async function handleTeacherAdmin(req, res, db, role) {
  if (role !== 'admin') throw teacherFail('Solo gli amministratori Nova possono modificare gli insegnanti.', 403)
  const details = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {}
  const action = String(details.action || '')
  if (!['create','update','delete'].includes(action)) throw teacherFail('Operazione insegnante non valida.')
  const teacherId = String(details.teacherId || '')
  if (action !== 'create' && !UUID_RE.test(teacherId)) throw teacherFail('Insegnante non valido.')

  if (action === 'delete') {
    const { error } = await db.from('insegnanti').delete().eq('id', teacherId)
    if (error) throw teacherFail('Impossibile eliminare insegnante: ' + error.message, 409)
    return json(res, 200, { ok: true, deleted: true })
  }

  const payload = cleanTeacherAdminPayload(details.payload)
  if (action === 'create') {
    if (!String(payload.nome || '').trim()) throw teacherFail('Il nome insegnante è obbligatorio.')
    const { data, error } = await db.from('insegnanti').insert(payload).select('*').single()
    if (error) throw teacherFail('Impossibile creare insegnante: ' + error.message, 409)
    return json(res, 200, { ok: true, teacher: data })
  }

  const { data, error } = await db.from('insegnanti')
    .update({ ...payload, updated_at: new Date().toISOString() })
    .eq('id', teacherId)
    .select('*')
    .maybeSingle()
  if (error) throw teacherFail('Impossibile salvare insegnante: ' + error.message, 409)
  if (!data) throw teacherFail('Scheda insegnante non trovata. Ricarica la pagina.', 404)
  return json(res, 200, { ok: true, teacher: data })
}


async function handleStudentCessation(req, res, db, operator) {
  if (!['admin', 'user'].includes(String(operator.role || '').toLowerCase())) {
    return json(res, 403, { error: 'Non autorizzato a terminare le iscrizioni dei corsisti.' })
  }
  const b = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {}
  const studentId = String(b.studentId || '')
  const month = String(b.month || '')
  if (!UUID_RE.test(studentId) || !/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) {
    return json(res, 400, { error: 'Seleziona un corsista e un mese di cessazione valido.' })
  }
  const { data, error } = await db.rpc('nova_cessa_corsista_dal_mese', {
    p_tesseramento_id: studentId,
    p_mese: month + '-01',
  })
  if (error) throw Object.assign(new Error(error.message || 'Cessazione corsista non riuscita.'), { status: 409 })
  return json(res, 200, { ok: true, result: data })
}

async function handleStudentCourseMonths(req, res, db) {
  // La chiave service-role resta sul server; il richiedente deve essere un
  // operatore Nova verificato da requireNovaOperator().
  const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {}
  const mode = String(body.mode || '')
  const studentId = String(body.studentId || '')
  const month = String(body.month || '')
  if (!UUID_RE.test(studentId) || !/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) {
    return json(res, 400, { error: 'Seleziona un allievo e un mese validi.' })
  }
  const monthDate = month + '-01'
  if (mode === 'replace') {
    const ids = body.courseIds
    if (!Array.isArray(ids) || ids.length > 80 || ids.some(id => !UUID_RE.test(String(id)))) {
      return json(res, 400, { error: 'Selezione corsi non valida.' })
    }
    const courseIds = [...new Set(ids.map(String))]
    const untilMonth = String(body.untilMonth || '')
    if (untilMonth && (!/^\d{4}-(0[1-9]|1[0-2])$/.test(untilMonth) || untilMonth < month)) {
      return json(res, 400, { error: 'Il mese finale deve essere valido e non precedente a quello iniziale.' })
    }
    const { data, error } = untilMonth
      ? await db.rpc('nova_imposta_corsi_con_scadenza', {
          p_tesseramento_id: studentId,
          p_mese: monthDate,
          p_corso_ids: courseIds,
          p_fino_al_mese: untilMonth + '-01',
        })
      : await db.rpc('nova_imposta_corsi_dal_mese', {
          p_tesseramento_id: studentId,
          p_mese: monthDate,
          p_corso_ids: courseIds,
        })
    if (error) throw Object.assign(new Error(error.message || 'Salvataggio corsi non riuscito.'), { status: 409 })
    return json(res, 200, { ok: true, result: data })
  }
  if (mode === 'add' || mode === 'remove') {
    const courseId = String(body.courseId || '')
    if (!UUID_RE.test(courseId)) return json(res, 400, { error: 'Corso non valido.' })
    const quota = body.monthlyPrice == null || body.monthlyPrice === '' ? null : Number(body.monthlyPrice)
    if (quota !== null && (!Number.isFinite(quota) || quota < 0 || quota > 10000)) {
      return json(res, 400, { error: 'Quota mensile non valida.' })
    }
    const { data, error } = await db.rpc('nova_cambia_corso_dal_mese', {
      p_tesseramento_id: studentId,
      p_corso_id: courseId,
      p_mese: monthDate,
      p_attivo: mode === 'add',
      p_tariffa_mensile: mode === 'add' ? quota : null,
    })
    if (error) throw Object.assign(new Error(error.message || 'Modifica corso non riuscita.'), { status: 409 })
    return json(res, 200, { ok: true, result: data })
  }
  return json(res, 400, { error: 'Operazione corsi non consentita.' })
}

async function handleSupplementalCoursePayments(req, res, db, operator) {
  if (operator.role !== 'admin' && operator.role !== 'user') {
    return json(res, 403, { error: 'Non autorizzato a registrare quote.' })
  }
  const b = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {}
  const studentId = String(b.studentId || '')
  const courseId = String(b.courseId || '')
  const month = String(b.month || '')
  const months = Number(b.months)
  const amount = Number(b.amount)
  if (!UUID_RE.test(studentId) || !UUID_RE.test(courseId) || !/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) {
    return json(res, 400, { error: 'Allievo, corso o mese non validi.' })
  }
  if (!Number.isInteger(months) || months < 1 || months > 12 || !Number.isFinite(amount) || amount <= 0 ||
      amount > 10000 || Math.abs(Math.round(amount * 100) - amount * 100) > 0.000001) {
    return json(res, 400, { error: 'Indica un importo positivo e un periodo valido.' })
  }
  if (!['singolo', 'conguaglio'].includes(b.formula) || typeof b.paid !== 'boolean') {
    return json(res, 400, { error: 'Seleziona la formula di pagamento e il relativo stato.' })
  }
  const method = String(b.method || '')
  const note = String(b.note || '')
  if (method.length > 80 || note.length > 2000) return json(res, 400, { error: 'Descrizione troppo lunga.' })
  const { data, error } = await db.rpc('nova_registra_quote_integrative', {
    p_tesseramento_id: studentId,
    p_corso_id: courseId,
    p_inizio: month + '-01',
    p_numero_mesi: months,
    p_importo_mese: amount,
    p_pagato: b.paid,
    p_metodo: b.paid ? method : '',
    p_formula: b.formula,
    p_note: note,
  })
  if (error) throw Object.assign(new Error(error.message || 'Salvataggio quota aggiuntiva fallito.'), { status: 409 })
  return json(res, 200, { ok: true, result: data })
}

export default async function handler(req, res) {
  if (req.method !== 'GET' && req.method !== 'POST') return json(res, 405, { error: 'Metodo non consentito' })

  try {
    const operator = await requireNovaOperator(req)
    if (req.method === 'POST' && req.body?.operation === 'supplemental-course-payment') {
      return await handleSupplementalCoursePayments(req, res, orchideaAdminClient(), operator)
    }
    if (req.method === 'POST' && req.body?.operation === 'student-cessation') {
      return await handleStudentCessation(req, res, orchideaAdminClient(), operator)
    }
    if (req.method === 'POST' && req.body?.operation === 'student-course-months') {
      return await handleStudentCourseMonths(req, res, orchideaAdminClient())
    }
    if (req.method === 'POST' && req.body?.operation === 'teacher-admin') {
      return await handleTeacherAdmin(req, res, orchideaAdminClient(), operator.role)
    }
    if (req.method === 'POST' && req.body?.operation === 'postgrest-bridge') {
      return await handleOrchideaPostgrestBridge(req, res)
    }
    const orchidea = orchideaAdminClient()
    if (req.method === 'POST') return await handlePaymentGateway(req, res, orchidea)

    // Lo storico e' consultabile solo da operatori Nova autenticati. I log
    // completi rimangono nel database e non sono esposti alle sessioni allievi.
    if (String(req.query?.history || '') === '1') {
      const historyStudentId = String(req.query?.studentId || '').trim()
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(historyStudentId)) {
        return json(res, 400, { error: 'Seleziona un allievo valido per lo storico.' })
      }
      const { data: changes, error: historyError } = await orchidea
        .from('nova_payment_change_history')
        .select('id,payment_id,periodo,event_type,changed_at,actor_email,actor_role,old_data,new_data')
        .eq('tesseramento_id', historyStudentId)
        .order('changed_at', { ascending: false })
        .order('id', { ascending: false })
        .limit(150)
      if (historyError) throw historyError

      const paymentState = (row) => row ? ({
        importo: row.importo,
        stato: row.stato,
        metodo: row.metodo,
        note: row.note,
        descrizione: row.descrizione,
        periodo: row.periodo,
        tipo: row.tipo,
        billing_cycle: row.billing_cycle,
        copertura_mesi: row.copertura_mesi,
        periodo_inizio: row.periodo_inizio,
        periodo_fine: row.periodo_fine,
        nova_package_name: row.nova_package_name,
        nova_package_type: row.nova_package_type,
        nova_package_total: row.nova_package_total,
        nova_package_duration_months: row.nova_package_duration_months,
        nova_coverage_from: row.nova_coverage_from,
        nova_coverage_to: row.nova_coverage_to,
        nova_cash_amount: row.nova_cash_amount,
        pacchetto_nome: row.pacchetto_nome,
      }) : null
      return json(res, 200, {
        ok: true,
        history: (changes || []).map((item) => ({
          id: item.id,
          payment_id: item.payment_id,
          periodo: item.periodo,
          event_type: item.event_type,
          changed_at: item.changed_at,
          actor_email: item.actor_email,
          actor_role: item.actor_role,
          before: paymentState(item.old_data),
          after: paymentState(item.new_data),
        })),
      })
    }

    const month = String(req.query?.month || '').slice(0, 7)
    const studentId = String(req.query?.studentId || '').trim()
    const monthStart = /^\d{4}-\d{2}$/.test(month) ? `${month}-01` : ''
    const monthEnd = monthStart
      ? new Date(Number(month.slice(0, 4)), Number(month.slice(5, 7)), 0).toISOString().slice(0, 10)
      : ''

    let paymentsQuery = orchidea
      .from('pagamenti')
      .select('*')
      .order('updated_at', { ascending: false, nullsFirst: false })
      .limit(studentId ? 1000 : monthStart ? 5000 : 20000)

    if (studentId) paymentsQuery = paymentsQuery.eq('tesseramento_id', studentId)
    if (monthStart) {
      paymentsQuery = paymentsQuery.or(`periodo.eq.${month},and(mese.gte.${monthStart},mese.lte.${monthEnd}),and(scadenza.gte.${monthStart},scadenza.lte.${monthEnd})`)
    }

    let pricingQuery = orchidea
      .from('nova_package_pricing_history')
      .select('*')
      .order('effective_from', { ascending: false })
      .limit(studentId ? 1000 : monthStart ? 10000 : 20000)

    if (studentId) pricingQuery = pricingQuery.eq('tesseramento_id', studentId)
    if (monthEnd) pricingQuery = pricingQuery.lte('effective_from', monthEnd)

    const [paymentsRes, pricingHistoryRes] = await Promise.all([paymentsQuery, pricingQuery])

    if (paymentsRes.error) throw paymentsRes.error

    return json(res, 200, {
      ok: true,
      payments: paymentsRes.data || [],
      pricingHistory: pricingHistoryRes.error ? [] : (pricingHistoryRes.data || []),
    })
  } catch (error) {
    console.error('orchidea-payments-read:', error?.message)
    return json(res, error?.status || 500, {
      error: error?.status && error.status < 500
        ? error.message
        : 'Servizio pagamenti temporaneamente non disponibile. Nessuna modifica confermata.',
    })
  }
}
